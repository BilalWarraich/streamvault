import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ContractFactory, JsonRpcProvider, type Contract, type JsonRpcSigner } from "ethers";
import pg from "pg";
import { createPool, migrate, type Db } from "../../src/db.js";
import { Indexer, type IndexerOptions } from "../../src/indexer.js";

const CONTRACTS_DIR = fileURLToPath(new URL("../../../contracts/", import.meta.url));
// Connection comes from DATABASE_URL or the standard PG* variables (PGHOST, PGUSER,
// PGPASSWORD...). This database is only used to CREATE/DROP per-suite databases.
const ADMIN_URL = process.env.DATABASE_URL || undefined;

export function artifact(name: string, file = name) {
  const a = JSON.parse(readFileSync(`${CONTRACTS_DIR}artifacts/contracts/${file}.sol/${name}.json`, "utf8"));
  return { abi: a.abi, bytecode: a.bytecode as string };
}

/** Starts a throwaway Hardhat node on its own port. */
export async function startChain(port: number): Promise<{ provider: JsonRpcProvider; stop: () => Promise<void> }> {
  const child: ChildProcess = spawn("npx", ["hardhat", "node", "--port", String(port)], {
    cwd: CONTRACTS_DIR,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("hardhat node did not start")), 60_000);
    child.stdout!.on("data", (d: Buffer) => {
      if (d.toString().includes("Started HTTP")) {
        clearTimeout(t);
        resolve();
      }
    });
    child.on("exit", (code) => reject(new Error(`hardhat node exited ${code}`)));
  });
  const provider = new JsonRpcProvider(`http://127.0.0.1:${port}`, undefined, { staticNetwork: true, cacheTimeout: -1 });
  return {
    provider,
    stop: async () => {
      provider.destroy();
      try {
        process.kill(-child.pid!, "SIGTERM");
      } catch {
        /* already gone */
      }
    },
  };
}

/** Creates a fresh database per test file and drops it afterwards. */
export async function freshDb(): Promise<{ pool: Db; drop: () => Promise<void> }> {
  const name = `sv_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  let url: string | undefined;
  if (ADMIN_URL) {
    const u = new URL(ADMIN_URL);
    u.pathname = `/${name}`;
    url = u.toString();
  }
  const pool = url ? createPool(url) : new pg.Pool({ database: name, max: 10 });
  await migrate(pool);
  return {
    pool,
    drop: async () => {
      await pool.end();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}

export interface Deployed {
  vault: Contract;
  token: Contract;
  deployBlock: number;
  signers: JsonRpcSigner[];
}

export async function deploy(provider: JsonRpcProvider): Promise<Deployed> {
  const signers = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => provider.getSigner(i)));
  const deployer = signers[0]!;
  const V = artifact("StreamVault");
  const T = artifact("MockERC20", "mocks/MockERC20");
  const vault = (await new ContractFactory(V.abi, V.bytecode, deployer).deploy()) as unknown as Contract;
  const rc = await vault.deploymentTransaction()!.wait();
  const token = (await new ContractFactory(T.abi, T.bytecode, deployer).deploy("mUSDC", "mUSDC", 6)) as unknown as Contract;
  await token.waitForDeployment();
  const vaultAddr = await vault.getAddress();
  for (const s of signers.slice(1, 3)) {
    await (await (token.connect(deployer) as Contract).mint(s.address, 10n ** 15n)).wait();
    await (await (token.connect(s) as Contract).approve(vaultAddr, 2n ** 255n)).wait();
  }
  return { vault, token, deployBlock: rc!.blockNumber, signers };
}

export function makeIndexer(provider: JsonRpcProvider, pool: Db, d: Deployed, o: Partial<IndexerOptions> = {}) {
  return new Indexer(provider, pool, {
    vaultAddress: d.vault.target as string,
    startBlock: d.deployBlock,
    confirmations: 0,
    batchSize: 5,
    reorgWindow: 64,
    logger: { info() {}, warn() {}, error: console.error },
    ...o,
  });
}

export async function latestTs(provider: JsonRpcProvider): Promise<bigint> {
  return BigInt((await provider.getBlock("latest"))!.timestamp);
}

export async function mine(provider: JsonRpcProvider, n = 1): Promise<void> {
  for (let i = 0; i < n; i++) await provider.send("evm_mine", []);
}

export async function createStream(
  d: Deployed,
  from: JsonRpcSigner,
  to: string,
  amount: bigint,
  opts: { start?: bigint; cliffOffset?: bigint; duration?: bigint; cancelable?: boolean } = {},
): Promise<void> {
  const now = await latestTs(from.provider as JsonRpcProvider);
  const start = opts.start ?? now + 5n;
  const duration = opts.duration ?? 1000n;
  await (
    await (d.vault.connect(from) as Contract).create({
      recipient: to,
      token: d.token.target,
      amount,
      startTime: start,
      cliffTime: start + (opts.cliffOffset ?? 0n),
      endTime: start + duration,
      cancelable: opts.cancelable ?? true,
    })
  ).wait();
}
