import { readFileSync } from "node:fs";

export interface Config {
  rpcUrl: string;
  /** Undefined means: use the standard PGHOST / PGUSER / PGPASSWORD / PGDATABASE variables. */
  databaseUrl: string | undefined;
  vaultAddress: string;
  startBlock: number;
  confirmations: number;
  batchSize: number;
  pollIntervalMs: number;
  reorgWindow: number;
  port: number;
  host: string;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  return n;
}

/**
 * Reads config from the environment. VAULT_ADDRESS and START_BLOCK can instead
 * come from the deployment file the deploy script writes (DEPLOYMENT_FILE).
 */
export function loadConfig(env = process.env): Config {
  let vaultAddress = env.VAULT_ADDRESS ?? "";
  let startBlock = int("START_BLOCK", -1);
  if (env.DEPLOYMENT_FILE) {
    const dep = JSON.parse(readFileSync(env.DEPLOYMENT_FILE, "utf8")) as { streamVault: string; deployBlock: number };
    vaultAddress ||= dep.streamVault;
    if (startBlock < 0) startBlock = dep.deployBlock;
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(vaultAddress)) throw new Error("Set VAULT_ADDRESS or DEPLOYMENT_FILE");
  return {
    rpcUrl: env.RPC_URL ?? "http://127.0.0.1:8545",
    databaseUrl: env.DATABASE_URL || undefined,
    vaultAddress: vaultAddress.toLowerCase(),
    startBlock: Math.max(startBlock, 0),
    confirmations: int("CONFIRMATIONS", 2),
    batchSize: Math.max(int("BATCH_SIZE", 2000), 1),
    pollIntervalMs: int("POLL_INTERVAL_MS", 1000),
    reorgWindow: Math.max(int("REORG_WINDOW", 128), 1),
    port: int("PORT", 3000),
    host: env.HOST ?? "0.0.0.0",
  };
}
