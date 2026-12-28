import { ethers, network } from "hardhat";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Deploys StreamVault and a mock 6-decimals stablecoin to the local chain and
 * writes the addresses to deployments/<network>.json (and DEPLOYMENT_FILE if set),
 * which the indexer reads on startup.
 */
async function main() {
  if (network.config.chainId !== 31337) {
    throw new Error(`Refusing to deploy to chainId ${network.config.chainId}: this project is local-only.`);
  }
  const [deployer] = await ethers.getSigners();
  const vault = await ethers.deployContract("StreamVault");
  await vault.waitForDeployment();
  const token = await ethers.deployContract("MockERC20", ["USD Coin (mock)", "mUSDC", 6]);
  await token.waitForDeployment();
  const receipt = await vault.deploymentTransaction()!.wait();

  const out = {
    chainId: 31337,
    streamVault: await vault.getAddress(),
    token: await token.getAddress(),
    deployBlock: receipt!.blockNumber,
    deployer: deployer.address,
  };
  const dir = join(__dirname, "..", "deployments");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${network.name}.json`), JSON.stringify(out, null, 2));
  if (process.env.DEPLOYMENT_FILE) writeFileSync(process.env.DEPLOYMENT_FILE, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
