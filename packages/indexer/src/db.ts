import pg from "pg";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fold, type StreamEvent, type StreamState } from "./reducer.js";
import type { TokenMetadata } from "./tokens.js";

export type Db = pg.Pool;
type Q = pg.Pool | pg.PoolClient;

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

/**
 * With no URL, node-postgres reads PGHOST, PGPORT, PGUSER, PGPASSWORD and
 * PGDATABASE, so no credential ever needs to appear in code or config files.
 */
export function createPool(url?: string): Db {
  return new pg.Pool({ connectionString: url, max: 10 });
}

/** Applies migrations/*.sql in order, once each, under an advisory lock. */
export async function migrate(db: Db): Promise<void> {
  const c = await db.connect();
  try {
    await c.query("SELECT pg_advisory_lock(727274)");
    await c.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const done = new Set((await c.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
      if (done.has(file)) continue;
      await c.query("BEGIN");
      try {
        await c.query(readFileSync(join(MIGRATIONS_DIR, file), "utf8"));
        await c.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await c.query("COMMIT");
      } catch (e) {
        await c.query("ROLLBACK");
        throw e;
      }
    }
  } finally {
    await c.query("SELECT pg_advisory_unlock(727274)").catch(() => {});
    c.release();
  }
}

export async function withTx<T>(db: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

// ---------------------------------------------------------------- state

export interface IndexerState {
  chainId: bigint;
  contract: string;
  lastBlock: number;
}

export async function getState(q: Q): Promise<IndexerState | undefined> {
  const r = await q.query("SELECT chain_id, contract, last_block FROM indexer_state WHERE id = 1");
  const row = r.rows[0];
  return row && { chainId: BigInt(row.chain_id), contract: row.contract, lastBlock: Number(row.last_block) };
}

export async function initState(q: Q, chainId: bigint, contract: string, lastBlock: number): Promise<void> {
  await q.query(
    "INSERT INTO indexer_state (id, chain_id, contract, last_block) VALUES (1, $1, $2, $3) ON CONFLICT (id) DO NOTHING",
    [chainId.toString(), contract, lastBlock],
  );
}

export async function setLastBlock(q: Q, n: number): Promise<void> {
  await q.query("UPDATE indexer_state SET last_block = $1 WHERE id = 1", [n]);
}

// ---------------------------------------------------------------- blocks

export interface BlockRow {
  number: number;
  hash: string;
  parentHash: string;
  timestamp: number;
}

export async function upsertBlock(q: Q, b: BlockRow): Promise<void> {
  await q.query(
    `INSERT INTO blocks (number, hash, parent_hash, timestamp) VALUES ($1, $2, $3, $4)
     ON CONFLICT (number) DO UPDATE SET hash = EXCLUDED.hash, parent_hash = EXCLUDED.parent_hash, timestamp = EXCLUDED.timestamp`,
    [b.number, b.hash, b.parentHash, b.timestamp],
  );
}

export async function getBlockHash(q: Q, n: number): Promise<string | undefined> {
  const r = await q.query("SELECT hash FROM blocks WHERE number = $1", [n]);
  return r.rows[0]?.hash;
}

/** Stored blocks from newest to oldest, starting at or below `from`. */
export async function storedBlocksDesc(q: Q, from: number, limit: number): Promise<BlockRow[]> {
  const r = await q.query(
    "SELECT number, hash, parent_hash, timestamp FROM blocks WHERE number <= $1 ORDER BY number DESC LIMIT $2",
    [from, limit],
  );
  return r.rows.map((x) => ({ number: Number(x.number), hash: x.hash, parentHash: x.parent_hash, timestamp: Number(x.timestamp) }));
}

/** Drop hashes of event-less blocks that are now deeper than the reorg window. */
export async function pruneBlocks(q: Q, belowNumber: number): Promise<void> {
  await q.query(
    "DELETE FROM blocks b WHERE b.number < $1 AND NOT EXISTS (SELECT 1 FROM events e WHERE e.block_number = b.number)",
    [belowNumber],
  );
}

// ---------------------------------------------------------------- events

const toJson = (args: StreamEvent["args"]) =>
  JSON.stringify(Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])));

export async function insertEvents(q: Q, events: StreamEvent[]): Promise<void> {
  for (const e of events) {
    await q.query(
      `INSERT INTO events (block_number, log_index, tx_hash, stream_id, kind, args) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (block_number, log_index) DO NOTHING`,
      [e.blockNumber, e.logIndex, e.txHash, e.streamId.toString(), e.kind, toJson(e.args)],
    );
  }
}

/**
 * Removes everything above `ancestor` and returns the ids of streams whose
 * history changed, so the caller can re-fold them.
 */
export async function rollbackTo(q: Q, ancestor: number): Promise<bigint[]> {
  const r = await q.query("SELECT DISTINCT stream_id FROM events WHERE block_number > $1", [ancestor]);
  await q.query("DELETE FROM events WHERE block_number > $1", [ancestor]);
  await q.query("DELETE FROM blocks WHERE number > $1", [ancestor]);
  await setLastBlock(q, ancestor);
  return r.rows.map((x) => BigInt(x.stream_id));
}

export async function eventsForStream(q: Q, id: bigint): Promise<StreamEvent[]> {
  const r = await q.query(
    "SELECT block_number, log_index, tx_hash, stream_id, kind, args FROM events WHERE stream_id = $1 ORDER BY block_number, log_index",
    [id.toString()],
  );
  return r.rows.map((x) => ({
    kind: x.kind,
    streamId: BigInt(x.stream_id),
    blockNumber: Number(x.block_number),
    logIndex: Number(x.log_index),
    txHash: x.tx_hash,
    args: x.args,
  }));
}

/** Re-derive one stream's row from its events. Deletes the row if no events remain. */
export async function refoldStream(q: Q, id: bigint): Promise<void> {
  const state = fold(await eventsForStream(q, id));
  if (!state) {
    await q.query("DELETE FROM streams WHERE id = $1", [id.toString()]);
    return;
  }
  await q.query(
    `INSERT INTO streams (id, sender, recipient, token, deposited, withdrawn, start_time, cliff_time, end_time,
                          cancelable, canceled, burned, created_block, created_tx, updated_block)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (id) DO UPDATE SET sender=$2, recipient=$3, token=$4, deposited=$5, withdrawn=$6, start_time=$7,
       cliff_time=$8, end_time=$9, cancelable=$10, canceled=$11, burned=$12, created_block=$13, created_tx=$14, updated_block=$15`,
    [
      state.id.toString(), state.sender, state.recipient, state.token, state.deposited.toString(), state.withdrawn.toString(),
      state.startTime.toString(), state.cliffTime.toString(), state.endTime.toString(), state.cancelable, state.canceled,
      state.burned, state.createdBlock, state.createdTx, state.updatedBlock,
    ],
  );
}

// ---------------------------------------------------------------- reads

function rowToStream(x: Record<string, unknown>): StreamState {
  return {
    id: BigInt(x.id as string),
    sender: x.sender as string,
    recipient: x.recipient as string,
    token: x.token as string,
    deposited: BigInt(x.deposited as string),
    withdrawn: BigInt(x.withdrawn as string),
    startTime: BigInt(x.start_time as string),
    cliffTime: BigInt(x.cliff_time as string),
    endTime: BigInt(x.end_time as string),
    cancelable: x.cancelable as boolean,
    canceled: x.canceled as boolean,
    burned: x.burned as boolean,
    createdBlock: Number(x.created_block),
    createdTx: x.created_tx as string,
    updatedBlock: Number(x.updated_block),
  };
}

export async function getStream(q: Q, id: bigint): Promise<StreamState | undefined> {
  const r = await q.query("SELECT * FROM streams WHERE id = $1", [id.toString()]);
  return r.rows[0] && rowToStream(r.rows[0]);
}

export interface StreamFilter {
  sender?: string;
  recipient?: string;
  token?: string;
  limit: number;
  afterId?: bigint;
}

export async function listStreams(q: Q, f: StreamFilter): Promise<StreamState[]> {
  const where: string[] = [];
  const vals: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    vals.push(v);
    where.push(sql.replace("?", `$${vals.length}`));
  };
  if (f.sender) add("sender = ?", f.sender.toLowerCase());
  if (f.recipient) add("recipient = ?", f.recipient.toLowerCase());
  if (f.token) add("token = ?", f.token.toLowerCase());
  if (f.afterId !== undefined) add("id > ?", f.afterId.toString());
  vals.push(f.limit);
  const sql = `SELECT * FROM streams ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id LIMIT $${vals.length}`;
  return (await q.query(sql, vals)).rows.map(rowToStream);
}

// ---------------------------------------------------------------- tokens

export async function unknownTokens(q: Q, addresses: string[]): Promise<string[]> {
  if (!addresses.length) return [];
  const r = await q.query("SELECT address FROM tokens WHERE address = ANY($1)", [addresses]);
  const known = new Set(r.rows.map((x) => x.address as string));
  return addresses.filter((a) => !known.has(a));
}

export async function upsertToken(q: Q, t: TokenMetadata): Promise<void> {
  await q.query(
    `INSERT INTO tokens (address, symbol, name, decimals) VALUES ($1, $2, $3, $4)
     ON CONFLICT (address) DO NOTHING`,
    [t.address, t.symbol, t.name, t.decimals],
  );
}

export async function getTokens(q: Q, addresses: string[]): Promise<Map<string, TokenMetadata>> {
  const out = new Map<string, TokenMetadata>();
  if (!addresses.length) return out;
  const r = await q.query("SELECT address, symbol, name, decimals FROM tokens WHERE address = ANY($1)", [[...new Set(addresses)]]);
  for (const x of r.rows) {
    out.set(x.address, { address: x.address, symbol: x.symbol, name: x.name, decimals: x.decimals === null ? null : Number(x.decimals) });
  }
  return out;
}
