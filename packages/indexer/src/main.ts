import { JsonRpcProvider } from "ethers";
import { buildApi } from "./api.js";
import { loadConfig } from "./config.js";
import { createPool, migrate } from "./db.js";
import { Indexer } from "./indexer.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Same shape as the API's pino logs, so one log pipeline can read both. */
const line = (level: number) => (msg: string) =>
  process.stdout.write(JSON.stringify({ level, time: Date.now(), name: "indexer", msg }) + "\n");
const jsonLogger = { info: line(30), warn: line(40), error: line(50) };

async function main() {
  const cfg = loadConfig();
  const provider = new JsonRpcProvider(cfg.rpcUrl, undefined, { staticNetwork: true, batchMaxCount: 20 });
  const pool = createPool(cfg.databaseUrl);
  await migrate(pool);

  const indexer = new Indexer(provider, pool, {
    vaultAddress: cfg.vaultAddress,
    startBlock: cfg.startBlock,
    confirmations: cfg.confirmations,
    batchSize: cfg.batchSize,
    reorgWindow: cfg.reorgWindow,
    logger: jsonLogger,
  });
  const app = buildApi({ pool, provider, indexer, logger: true });
  const log = app.log;

  // Wait for the chain (docker-compose starts us alongside the node).
  for (let i = 0; ; i++) {
    try {
      await indexer.init();
      break;
    } catch (e) {
      if (i >= 60) throw e;
      log.warn(`waiting for chain: ${(e as Error).message}`);
      await sleep(1000);
    }
  }

  await app.listen({ port: cfg.port, host: cfg.host });

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log.info("shutting down");
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  let backoff = cfg.pollIntervalMs;
  while (!stopping) {
    try {
      const r = await indexer.step();
      if (r && r.events) log.info({ from: r.fromBlock, to: r.toBlock, events: r.events }, "indexed batch");
      backoff = cfg.pollIntervalMs;
      if (!r || r.caughtUp) await sleep(cfg.pollIntervalMs);
    } catch (e) {
      log.error({ err: e }, "sync failed, backing off");
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
