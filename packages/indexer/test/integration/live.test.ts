import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Contract } from "ethers";
import { buildApi } from "../../src/api.js";
import type { Indexer } from "../../src/indexer.js";
import { createStream, deploy, freshDb, makeIndexer, mine, startChain, type Deployed } from "./harness.js";

interface Frame {
  event: string;
  id?: string;
  data: any;
}

/** Minimal SSE client over fetch, enough to assert on frames in order. */
async function subscribe(url: string) {
  const ctrl = new AbortController();
  const res = await fetch(url, { signal: ctrl.signal });
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const queue: Frame[] = [];

  const pump = async (deadline: number) => {
    while (!queue.length) {
      const left = deadline - Date.now();
      if (left <= 0) return;
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), left)),
      ]);
      if (chunk.done) return;
      buf += decoder.decode(chunk.value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (block.startsWith(":")) continue; // keep-alive comment
        const f: Frame = { event: "message", data: undefined };
        for (const line of block.split("\n")) {
          const [k, ...rest] = line.split(": ");
          const v = rest.join(": ");
          if (k === "event") f.event = v;
          else if (k === "id") f.id = v;
          else if (k === "data") f.data = JSON.parse(v);
        }
        queue.push(f);
      }
    }
  };

  return {
    /** Next frame, or undefined if none arrives within `ms`. */
    async next(ms = 5_000): Promise<Frame | undefined> {
      await pump(Date.now() + ms);
      return queue.shift();
    },
    close: () => ctrl.abort(),
  };
}

describe("live updates over SSE", { timeout: 120_000 }, () => {
  let chain: Awaited<ReturnType<typeof startChain>>;
  let store: Awaited<ReturnType<typeof freshDb>>;
  let d: Deployed;
  let ix: Indexer;
  let app: ReturnType<typeof buildApi>;
  let base: string;

  before(async () => {
    chain = await startChain(8564);
    store = await freshDb();
    d = await deploy(chain.provider);
    ix = makeIndexer(chain.provider, store.pool, d);
    await ix.init();
    await ix.catchUp();
    app = buildApi({ pool: store.pool, provider: chain.provider, indexer: ix, heartbeatMs: 200 });
    base = await app.listen({ port: 0, host: "127.0.0.1" });
  });
  after(async () => {
    await app?.close();
    await store?.drop();
    await chain?.stop();
  });

  test("/events/live greets, then pushes each committed event in chain order", async () => {
    const [, alice, bob] = d.signers;
    const sub = await subscribe(`${base}/events/live`);
    try {
      const hello = await sub.next();
      assert.equal(hello?.event, "hello");
      assert.equal(hello?.data.indexedBlock, ix.metrics.lastBlock);

      await createStream(d, alice!, bob!.address, 1_000n);
      await ix.catchUp();

      const mint = await sub.next();
      const created = await sub.next();
      assert.equal(mint?.data.kind, "Transfer");
      assert.equal(created?.event, "event");
      assert.equal(created?.data.kind, "StreamCreated");
      assert.equal(created?.data.streamId, "1");
      assert.equal(created?.data.args.amount, "1000", "bigints arrive as strings");
      assert.match(created!.id!, /^\d+:\d+$/);
    } finally {
      sub.close();
    }
  });

  test("/streams/:id/live only carries that stream", async () => {
    const [, alice, bob] = d.signers;
    await createStream(d, alice!, bob!.address, 2_000n, { start: BigInt((await chain.provider.getBlock("latest"))!.timestamp) - 10n });
    await ix.catchUp();
    const sub = await subscribe(`${base}/streams/2/live`);
    try {
      assert.equal((await sub.next())?.event, "hello");
      await createStream(d, alice!, bob!.address, 3_000n); // stream 3: must not show up
      await chain.provider.send("evm_increaseTime", [100]);
      await mine(chain.provider);
      await (await (d.vault.connect(bob!) as Contract).withdrawMax(2n, bob!.address)).wait();
      await ix.catchUp();

      const f = await sub.next();
      assert.equal(f?.data.kind, "Withdrawn");
      assert.equal(f?.data.streamId, "2");
      assert.equal(await sub.next(500), undefined, "nothing for other streams");
    } finally {
      sub.close();
    }
  });

  test("a reorg is announced to every subscriber whose stream it touched", async () => {
    const all = await subscribe(`${base}/events/live`);
    const one = await subscribe(`${base}/streams/2/live`);
    const other = await subscribe(`${base}/streams/1/live`);
    try {
      for (const s of [all, one, other]) assert.equal((await s.next())?.event, "hello");
      ix.live.emit("reorg", { ancestor: 7, depth: 2, streams: [2n] });

      const r = await all.next();
      assert.equal(r?.event, "reorg");
      assert.deepEqual(r?.data, { ancestor: 7, depth: 2, streams: ["2"] });
      assert.equal((await one.next())?.event, "reorg");
      assert.equal(await other.next(500), undefined, "stream 1 was not affected");
    } finally {
      for (const s of [all, one, other]) s.close();
    }
  });

  test("disconnected clients are unsubscribed", async () => {
    const listeners = () => ix.live.listenerCount("events");
    const waitFor = async (n: number) => {
      for (let i = 0; i < 100 && listeners() !== n; i++) await new Promise((r) => setTimeout(r, 20));
      return listeners();
    };
    assert.equal(await waitFor(0), 0, "earlier tests' clients are gone");
    const sub = await subscribe(`${base}/events/live`);
    await sub.next();
    assert.equal(listeners(), 1);
    sub.close();
    assert.equal(await waitFor(0), 0);
  });
});

describe("reorg notices from the indexer itself", { timeout: 120_000 }, () => {
  test("a real fork emits one reorg message naming the re-folded streams", async () => {
    const chain = await startChain(8565);
    const store = await freshDb();
    try {
      const d = await deploy(chain.provider);
      const [, alice, bob] = d.signers;
      const p = chain.provider;
      const ix = makeIndexer(p, store.pool, d);
      await ix.init();
      await createStream(d, alice!, bob!.address, 10n);
      await ix.catchUp();
      const snap = await p.send("evm_snapshot", []);
      await createStream(d, alice!, bob!.address, 20n); // stream 2 on the doomed fork
      await ix.catchUp();
      await p.send("evm_revert", [snap]);
      await mine(p, 4);

      const seen: { ancestor: number; streams: bigint[] }[] = [];
      ix.live.on("reorg", (r) => seen.push(r));
      await ix.catchUp();
      assert.equal(seen.length, 1);
      assert.deepEqual(seen[0]!.streams, [2n]);
    } finally {
      await store.drop();
      await chain.stop();
    }
  });
});
