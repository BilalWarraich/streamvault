import { JsonRpcProvider, type Log } from "ethers";
import { EVENT_TOPICS, vaultInterface } from "./abi.js";
import * as db from "./db.js";
import { LiveBus } from "./live.js";
import { fetchTokenMetadata } from "./tokens.js";
import type { EventKind, StreamEvent } from "./reducer.js";

export interface IndexerOptions {
  vaultAddress: string;
  startBlock: number;
  confirmations: number;
  batchSize: number;
  reorgWindow: number;
  logger?: Pick<Console, "info" | "warn" | "error">;
}

export interface SyncResult {
  fromBlock: number;
  toBlock: number;
  events: number;
  reorg?: { depth: number; ancestor: number };
  caughtUp: boolean;
}

/** Thrown when the chain changes underneath a batch; the batch is discarded and retried. */
export class ChainMovedError extends Error {}

export class Indexer {
  readonly metrics = { reorgs: 0, events: 0, batches: 0, lastBlock: -1, chainHead: -1 };
  /** Committed events and reorg notices, for live API subscribers. */
  readonly live = new LiveBus();
  private readonly log: Pick<Console, "info" | "warn" | "error">;

  constructor(
    private readonly provider: JsonRpcProvider,
    private readonly pool: db.Db,
    private readonly opts: IndexerOptions,
  ) {
    this.log = opts.logger ?? console;
  }

  /** Creates the state row, or refuses to run against a database that indexes something else. */
  async init(): Promise<void> {
    const { chainId } = await this.provider.getNetwork();
    const contract = this.opts.vaultAddress.toLowerCase();
    await db.initState(this.pool, chainId, contract, this.opts.startBlock - 1);
    const st = (await db.getState(this.pool))!;
    if (st.chainId !== chainId || st.contract !== contract) {
      throw new Error(
        `Database indexes ${st.contract} on chain ${st.chainId}, refusing to index ${contract} on chain ${chainId}. Use a fresh database.`,
      );
    }
    this.metrics.lastBlock = st.lastBlock;
  }

  /**
   * One step: detect and unwind a reorg if there is one, otherwise index the next
   * batch of confirmed blocks. Every step commits atomically, so a crash at any
   * point leaves the database at a consistent block boundary.
   */
  async syncOnce(): Promise<SyncResult> {
    const st = (await db.getState(this.pool))!;
    const head = await this.provider.getBlockNumber();
    this.metrics.chainHead = head;

    const reorg = await this.detectReorg(st.lastBlock);
    if (reorg) {
      const touched = await db.withTx(this.pool, async (c) => {
        const ids = await db.rollbackTo(c, reorg.ancestor);
        for (const id of ids) await db.refoldStream(c, id);
        return ids;
      });
      this.metrics.reorgs++;
      this.metrics.lastBlock = reorg.ancestor;
      this.live.emit("reorg", { ...reorg, streams: touched });
      this.log.warn(`reorg: rolled back ${reorg.depth} block(s) to #${reorg.ancestor}, re-folded ${touched.length} stream(s)`);
      return { fromBlock: reorg.ancestor, toBlock: reorg.ancestor, events: 0, reorg, caughtUp: false };
    }

    const target = head - this.opts.confirmations;
    const from = st.lastBlock + 1;
    if (from > target) return { fromBlock: from, toBlock: st.lastBlock, events: 0, caughtUp: true };
    const to = Math.min(target, from + this.opts.batchSize - 1);

    const logs = await this.provider.getLogs({
      address: this.opts.vaultAddress,
      fromBlock: from,
      toBlock: to,
      topics: [EVENT_TOPICS],
    });

    // Headers for: the first block (to check it links to our tip), every block
    // with logs, and the last block (our new tip). Fetched *after* getLogs so we
    // can prove the logs came from the chain we are about to commit to.
    const wanted = [...new Set([from, ...logs.map((l) => l.blockNumber), to])];
    const headers = new Map<number, db.BlockRow>();
    await Promise.all(
      wanted.map(async (n) => {
        const b = await this.provider.getBlock(n);
        if (!b?.hash) throw new ChainMovedError(`block ${n} disappeared`);
        headers.set(n, { number: n, hash: b.hash, parentHash: b.parentHash, timestamp: b.timestamp });
      }),
    );
    for (const l of logs) {
      if (headers.get(l.blockNumber)!.hash !== l.blockHash) throw new ChainMovedError(`log in #${l.blockNumber} is from another fork`);
    }
    const tipHash = st.lastBlock >= 0 ? await db.getBlockHash(this.pool, st.lastBlock) : undefined;
    if (tipHash && headers.get(from)!.parentHash !== tipHash) throw new ChainMovedError(`#${from} does not extend our tip`);

    const events = logs.map((l) => decode(l));
    const touched = [...new Set(events.map((e) => e.streamId))];

    // Token metadata is read outside the DB transaction (it is network I/O) and
    // only for tokens we have never seen. It does not depend on the fork, so a
    // reorg never needs to undo it.
    const newTokens = await db.unknownTokens(this.pool, [
      ...new Set(events.filter((e) => e.kind === "StreamCreated").map((e) => String(e.args.token).toLowerCase())),
    ]);
    const metadata = await Promise.all(newTokens.map((t) => fetchTokenMetadata(this.provider, t)));

    await db.withTx(this.pool, async (c) => {
      for (const n of [...new Set([...logs.map((l) => l.blockNumber), to])]) await db.upsertBlock(c, headers.get(n)!);
      for (const t of metadata) await db.upsertToken(c, t);
      await db.insertEvents(c, events);
      for (const id of touched) await db.refoldStream(c, id);
      await db.setLastBlock(c, to);
      await db.pruneBlocks(c, to - this.opts.reorgWindow);
    });

    this.metrics.batches++;
    this.metrics.events += events.length;
    this.metrics.lastBlock = to;
    if (events.length) this.live.emit("events", events);
    return { fromBlock: from, toBlock: to, events: events.length, caughtUp: to === target };
  }

  /** Runs syncOnce until caught up. Convenience for tests and the first boot. */
  async catchUp(maxSteps = 10_000): Promise<SyncResult[]> {
    const out: SyncResult[] = [];
    for (let i = 0; i < maxSteps; i++) {
      const r = await this.step();
      if (r) out.push(r);
      if (r?.caughtUp) return out;
    }
    throw new Error("catchUp did not converge");
  }

  /** syncOnce, but a ChainMovedError just means "try again". */
  async step(): Promise<SyncResult | undefined> {
    try {
      return await this.syncOnce();
    } catch (e) {
      if (e instanceof ChainMovedError) {
        this.log.warn(`chain moved during batch, retrying: ${e.message}`);
        return undefined;
      }
      throw e;
    }
  }

  /**
   * Compares our tip with the canonical chain. On mismatch, walks back through the
   * stored block hashes until one still matches: that is the common ancestor.
   */
  private async detectReorg(lastBlock: number): Promise<{ depth: number; ancestor: number } | undefined> {
    if (lastBlock < this.opts.startBlock) return undefined;
    const stored = await db.getBlockHash(this.pool, lastBlock);
    const live = await this.provider.getBlock(lastBlock);
    if (stored && live?.hash === stored) return undefined;
    if (!stored) return undefined; // nothing to compare (pruned); next batch's parent check covers it

    for (const b of await db.storedBlocksDesc(this.pool, lastBlock - 1, this.opts.reorgWindow + 1)) {
      const chain = await this.provider.getBlock(b.number);
      if (chain?.hash === b.hash) return { depth: lastBlock - b.number, ancestor: b.number };
    }
    // Deeper than anything we kept: start over from the deploy block.
    const ancestor = this.opts.startBlock - 1;
    return { depth: lastBlock - ancestor, ancestor };
  }
}

function decode(l: Log): StreamEvent {
  const parsed = vaultInterface.parseLog({ topics: [...l.topics], data: l.data });
  if (!parsed) throw new Error(`undecodable log ${l.transactionHash}:${l.index}`);
  const args: StreamEvent["args"] = {};
  parsed.fragment.inputs.forEach((input, i) => {
    args[input.name] = parsed.args[i] as string | bigint | boolean;
  });
  const streamId = (parsed.name === "Transfer" ? args.tokenId : args.streamId) as bigint;
  return {
    kind: parsed.name as EventKind,
    streamId,
    blockNumber: l.blockNumber,
    logIndex: l.index,
    txHash: l.transactionHash,
    args,
  };
}
