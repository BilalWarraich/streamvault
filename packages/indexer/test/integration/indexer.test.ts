import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { ContractFactory, type Contract, type JsonRpcProvider } from "ethers";
import { Ajv } from "ajv";
import { buildApi } from "../../src/api.js";
import { generateSpec, responseSchema } from "../support/spec.js";
import * as db from "../../src/db.js";
import { streamedAmount, withdrawableAmount } from "../../src/math.js";
import { artifact, createStream, deploy, freshDb, latestTs, makeIndexer, mine, startChain, type Deployed } from "./harness.js";

/**
 * End-to-end against a real Hardhat node and a real Postgres. Each describe block
 * gets its own chain and its own database.
 */

async function expectMatchesChain(pool: db.Db, d: Deployed, id: bigint) {
  const row = await db.getStream(pool, id);
  assert.ok(row, `stream ${id} missing from read model`);
  const onChain = await d.vault.getStream(id);
  assert.equal(row.sender, onChain.sender.toLowerCase());
  assert.equal(row.token, onChain.token.toLowerCase());
  assert.equal(row.deposited, onChain.deposited);
  assert.equal(row.withdrawn, onChain.withdrawn);
  assert.equal(row.startTime, onChain.startTime);
  assert.equal(row.cliffTime, onChain.cliffTime);
  assert.equal(row.endTime, onChain.endTime);
  assert.equal(row.cancelable, onChain.cancelable);
  assert.equal(row.canceled, onChain.canceled);
  if (!row.burned) assert.equal(row.recipient, (await d.vault.ownerOf(id)).toLowerCase());
}

describe("indexing the full stream lifecycle", { timeout: 120_000 }, () => {
  let chain: Awaited<ReturnType<typeof startChain>>;
  let store: Awaited<ReturnType<typeof freshDb>>;
  let d: Deployed;

  before(async () => {
    chain = await startChain(8561);
    store = await freshDb();
    d = await deploy(chain.provider);
  });
  after(async () => {
    await store?.drop();
    await chain?.stop();
  });

  test("read model equals on-chain state after create, batch, withdraw, cancel, transfer, renounce and burn", async () => {
    const [, alice, bob, carol, dave] = d.signers as [unknown, ...typeof d.signers];
    const p = chain.provider;
    const vault = (s: typeof alice) => d.vault.connect(s) as Contract;

    await createStream(d, alice!, bob!.address, 1_000_000n);
    const now = await latestTs(p);
    await (
      await vault(alice!).createBatch([
        { recipient: carol!.address, token: d.token.target, amount: 500n, startTime: now, cliffTime: now, endTime: now + 100n, cancelable: true },
        { recipient: dave!.address, token: d.token.target, amount: 777n, startTime: now, cliffTime: now + 50n, endTime: now + 100n, cancelable: true },
      ])
    ).wait();
    await p.send("evm_increaseTime", [300]);
    await mine(p);
    await (await vault(bob!).withdraw(1n, bob!.address, 1_000n)).wait();
    await (await vault(alice!).cancel(1n)).wait();
    await (await vault(carol!).transferFrom(carol!.address, dave!.address, 2n)).wait();
    await (await vault(dave!).withdrawMax(2n, dave!.address)).wait();
    await (await vault(dave!).burn(2n)).wait();
    await createStream(d, alice!, bob!.address, 42n, { cancelable: true });
    await (await vault(alice!).renounceCancelability(4n)).wait();

    const ix = makeIndexer(p, store.pool, d);
    await ix.init();
    const results = await ix.catchUp();
    assert.ok(results.length > 1, "should take several batches with batchSize=5");

    for (const id of [1n, 2n, 3n, 4n]) await expectMatchesChain(store.pool, d, id);
    const burned = await db.getStream(store.pool, 2n);
    assert.equal(burned!.burned, true);
    assert.equal(burned!.recipient, dave!.address.toLowerCase(), "last holder before the burn");
  });

  test("off-chain math matches the contract at 25 random timestamps", async () => {
    const [, alice, bob] = d.signers;
    const p = chain.provider;
    await createStream(d, alice!, bob!.address, 987_654_321_123n, { cliffOffset: 37n, duration: 10_007n });
    const id = (await d.vault.nextStreamId()) - 1n;
    const ix = makeIndexer(p, store.pool, d);
    await ix.catchUp();
    const row = (await db.getStream(store.pool, id))!;

    let t = await latestTs(p);
    for (let i = 0; i < 25; i++) {
      t += BigInt(1 + Math.floor(Math.random() * 600));
      await p.send("evm_setNextBlockTimestamp", [Number(t)]);
      await mine(p);
      assert.equal(streamedAmount(row, t), await d.vault.streamedAmountOf(id), `streamed at ${t}`);
      assert.equal(withdrawableAmount(row, t), await d.vault.withdrawableAmountOf(id), `withdrawable at ${t}`);
    }
  });

  test("a restarted indexer resumes without duplicating anything", async () => {
    const [, alice, bob] = d.signers;
    const before = (await store.pool.query("SELECT count(*)::int AS n FROM events")).rows[0].n as number;
    await createStream(d, alice!, bob!.address, 5n);
    const fresh = makeIndexer(chain.provider, store.pool, d);
    await fresh.init();
    await fresh.catchUp();
    await fresh.catchUp(); // and again, for good measure
    const after = (await store.pool.query("SELECT count(*)::int AS n FROM events")).rows[0].n as number;
    assert.equal(after - before, 2, "mint Transfer + StreamCreated, exactly once");
  });

  test("indexes a batch withdrawal as one Withdrawn per stream", async () => {
    const [, alice, bob] = d.signers;
    const p = chain.provider;
    const first = await d.vault.nextStreamId();
    await createStream(d, alice!, bob!.address, 3_000n, { duration: 100n });
    await createStream(d, alice!, bob!.address, 5_000n, { duration: 100n });
    await p.send("evm_increaseTime", [200]);
    await mine(p);
    const ids = [first, first + 1n];
    await (await (d.vault.connect(bob!) as Contract).withdrawMultiple(ids, bob!.address)).wait();

    await makeIndexer(p, store.pool, d).catchUp();
    for (const id of ids) {
      await expectMatchesChain(store.pool, d, id);
      const evs = await db.eventsForStream(store.pool, id);
      assert.equal(evs.filter((e) => e.kind === "Withdrawn").length, 1);
    }
    assert.equal((await db.getStream(store.pool, first + 1n))!.withdrawn, 5_000n);
  });

  test("refuses to reuse a database that indexes another contract", async () => {
    const other = makeIndexer(chain.provider, store.pool, { ...d, vault: { target: "0x000000000000000000000000000000000000dEaD" } as Contract });
    await assert.rejects(other.init(), /refusing to index/);
  });
});

describe("reorgs", { timeout: 120_000 }, () => {
  let chain: Awaited<ReturnType<typeof startChain>>;
  let store: Awaited<ReturnType<typeof freshDb>>;
  let d: Deployed;

  before(async () => {
    chain = await startChain(8562);
    store = await freshDb();
    d = await deploy(chain.provider);
  });
  after(async () => {
    await store?.drop();
    await chain?.stop();
  });

  test("unwinds orphaned events and re-folds the streams they touched", async () => {
    const [, alice, bob, carol] = d.signers;
    const p = chain.provider;
    const ix = makeIndexer(p, store.pool, d);
    await ix.init();

    // Common history: stream 1, plus a withdrawal on it.
    await createStream(d, alice!, bob!.address, 10_000n, { start: (await latestTs(p)) - 10n });
    await ix.catchUp();
    const snapshot = await p.send("evm_snapshot", []);

    // Fork A (will be orphaned): bob withdraws from 1, stream 2 goes to bob.
    await (await (d.vault.connect(bob!) as Contract).withdraw(1n, bob!.address, 1n)).wait();
    await createStream(d, alice!, bob!.address, 111n);
    await ix.catchUp();
    assert.equal((await db.getStream(store.pool, 2n))!.recipient, bob!.address.toLowerCase());
    assert.equal((await db.getStream(store.pool, 1n))!.withdrawn, 1n);

    // Fork B (canonical): different stream 2, no withdrawal, and a longer chain.
    await p.send("evm_revert", [snapshot]);
    await mine(p, 2);
    await createStream(d, alice!, carol!.address, 222n);
    await mine(p, 3);

    const results = await ix.catchUp();
    assert.ok(results.some((r) => r.reorg), "a reorg should have been detected");
    assert.equal(ix.metrics.reorgs, 1);

    const s2 = (await db.getStream(store.pool, 2n))!;
    assert.equal(s2.recipient, carol!.address.toLowerCase());
    assert.equal(s2.deposited, 222n);
    assert.equal((await db.getStream(store.pool, 1n))!.withdrawn, 0n, "orphaned withdrawal must be gone");
    await expectMatchesChain(store.pool, d, 1n);
    await expectMatchesChain(store.pool, d, 2n);

    // Every stored event must exist on the canonical chain.
    const rows = (await store.pool.query("SELECT block_number, tx_hash FROM events")).rows;
    for (const r of rows) {
      const rc = await p.getTransactionReceipt(r.tx_hash);
      assert.ok(rc && rc.blockNumber === Number(r.block_number), `orphan event ${r.tx_hash}`);
    }
  });

  test("with confirmations, nothing is indexed until it is deep enough", async () => {
    const [, alice, bob] = d.signers;
    const p = chain.provider;
    const ix = makeIndexer(p, store.pool, d, { confirmations: 3 });
    await ix.catchUp();
    const id = await d.vault.nextStreamId();
    await createStream(d, alice!, bob!.address, 9n);
    await ix.catchUp();
    assert.equal(await db.getStream(store.pool, id), undefined, "0 confirmations deep: not yet");
    await mine(p, 3);
    await ix.catchUp();
    assert.ok(await db.getStream(store.pool, id), "3 confirmations deep: indexed");
  });
});

describe("REST API", { timeout: 120_000 }, () => {
  let chain: Awaited<ReturnType<typeof startChain>>;
  let store: Awaited<ReturnType<typeof freshDb>>;
  let d: Deployed;
  let app: ReturnType<typeof buildApi>;
  let p: JsonRpcProvider;

  before(async () => {
    chain = await startChain(8563);
    p = chain.provider;
    store = await freshDb();
    d = await deploy(p);
    const [, alice, bob, carol] = d.signers;
    await createStream(d, alice!, bob!.address, 1_000n, { duration: 100n });
    await createStream(d, alice!, bob!.address, 2_000n, { duration: 100n });
    await createStream(d, alice!, carol!.address, 3_000n, { duration: 100n });
    const ix = makeIndexer(p, store.pool, d);
    await ix.init();
    await ix.catchUp();
    app = buildApi({ pool: store.pool, provider: p, indexer: ix });
  });
  after(async () => {
    await app?.close();
    await store?.drop();
    await chain?.stop();
  });

  test("GET /health reports lag", async () => {
    const r = await app.inject("/health");
    assert.equal(r.statusCode, 200);
    const body = r.json();
    assert.equal(body.status, "ok");
    assert.equal(body.lag, 0);
  });

  test("GET /streams filters by recipient and paginates", async () => {
    const bob = d.signers[2]!.address;
    const page1 = (await app.inject(`/streams?recipient=${bob}&limit=1`)).json();
    assert.equal(page1.data.length, 1);
    assert.equal(page1.next, "1");
    const page2 = (await app.inject(`/streams?recipient=${bob}&limit=1&after=${page1.next}`)).json();
    assert.equal(page2.data[0].id, "2");
    const all = (await app.inject(`/streams?recipient=${bob}`)).json();
    assert.equal(all.data.length, 2);
    assert.equal(all.next, null);
  });

  test("GET /streams/:id computes amounts at a given time", async () => {
    const s = (await app.inject("/streams/1")).json();
    const mid = s.startTime + 50;
    const r = (await app.inject(`/streams/1?at=${mid}`)).json();
    assert.equal(r.streamed, "500");
    assert.equal(r.withdrawable, "500");
    assert.equal(r.status, "streaming");
    assert.equal((await app.inject(`/streams/1?at=${s.endTime}`)).json().status, "settled");
  });

  test("GET /accounts/:address/incoming sums per token", async () => {
    const bob = d.signers[2]!.address;
    const s = (await app.inject("/streams/1")).json();
    const r = (await app.inject(`/accounts/${bob}/incoming?at=${s.endTime + 1000}`)).json();
    assert.equal(r.tokens.length, 1);
    assert.equal(r.tokens[0].streams, 2);
    assert.equal(r.tokens[0].withdrawable, "3000");
  });

  test("validates input and returns 404 for unknown streams", async () => {
    assert.equal((await app.inject("/streams/999")).statusCode, 404);
    assert.equal((await app.inject("/streams/abc")).statusCode, 400);
    assert.equal((await app.inject("/streams?recipient=0xnope")).statusCode, 400);
    assert.equal((await app.inject("/streams?limit=0")).statusCode, 400);
  });

  test("stream responses carry token symbol, decimals and formatted amounts", async () => {
    const s = (await app.inject("/streams/1")).json();
    assert.equal(s.tokenSymbol, "mUSDC");
    assert.equal(s.tokenDecimals, 6);
    assert.equal(s.deposited, "1000");
    assert.equal(s.formatted.deposited, "0.001");
    const at = (await app.inject(`/streams/1?at=${s.endTime}`)).json();
    assert.equal(at.formatted.withdrawable, "0.001");
    const incoming = (await app.inject(`/accounts/${d.signers[2]!.address}/incoming`)).json();
    assert.equal(incoming.tokens[0].symbol, "mUSDC");
    assert.equal(incoming.tokens[0].decimals, 6);
  });

  test("tokens without standard metadata still index, with nulls instead of guesses", async () => {
    const [deployer, alice, bob] = d.signers;
    const L = artifact("LegacyToken", "mocks/LegacyToken");
    const legacy = (await new ContractFactory(L.abi, L.bytecode, deployer).deploy()) as unknown as Contract;
    await legacy.waitForDeployment();
    await (await (legacy.connect(deployer) as Contract).mint(alice!.address, 10_000n)).wait();
    await (await (legacy.connect(alice) as Contract).approve(d.vault.target, 10_000n)).wait();
    const now = await latestTs(p);
    await (
      await (d.vault.connect(alice) as Contract).create({
        recipient: bob!.address, token: legacy.target, amount: 10_000n,
        startTime: now + 5n, cliffTime: now + 5n, endTime: now + 105n, cancelable: true,
      })
    ).wait();
    await makeIndexer(p, store.pool, d).catchUp();

    const id = (await d.vault.nextStreamId()) - 1n;
    const s = (await app.inject(`/streams/${id}`)).json();
    assert.equal(s.tokenSymbol, "MKR", "bytes32 symbol decoded");
    assert.equal(s.tokenDecimals, null);
    assert.equal(s.formatted, null);
    assert.equal(s.deposited, "10000");
    const rows = (await store.pool.query("SELECT count(*)::int AS n FROM tokens")).rows[0].n;
    assert.equal(rows, 2, "each token fetched and stored once");
  });

  test("every JSON response matches the schema its OpenAPI entry documents", async () => {
    const spec = await generateSpec();
    const ajv = new Ajv({ strict: false, allErrors: true });
    const check = async (url: string, path: string, status = 200) => {
      const r = await app.inject(url);
      assert.equal(r.statusCode, status, url);
      const validate = ajv.compile(responseSchema(spec, path, String(status)));
      assert.ok(validate(r.json()), `${url}: ${ajv.errorsText(validate.errors)}`);
    };
    const bob = d.signers[2]!.address;
    await check("/health", "/health");
    await check("/streams", "/streams");
    await check(`/streams?recipient=${bob}&limit=1`, "/streams");
    await check("/streams/1", "/streams/{id}");
    await check("/streams/999", "/streams/{id}", 404);
    await check("/streams/1/events", "/streams/{id}/events");
    await check(`/accounts/${bob}/incoming`, "/accounts/{address}/incoming");
  });

  test("GET /docs serves the interactive API reference", async () => {
    const r = await app.inject("/docs/");
    assert.equal(r.statusCode, 200);
    assert.match(r.headers["content-type"] as string, /text\/html/);
  });

  test("GET /metrics speaks Prometheus", async () => {
    const r = await app.inject("/metrics");
    assert.match(r.body, /^streamvault_indexed_block \d+$/m);
    assert.match(r.body, /^streamvault_reorgs_total 0$/m);
  });
});
