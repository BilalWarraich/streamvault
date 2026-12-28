import { ethers, network } from "hardhat";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Creates a handful of demo streams (payroll batch, a vesting grant with a cliff,
 * a canceled stream and a transferred one) so the indexer and API have data.
 * Uses Hardhat's well-known test accounts only.
 */
async function main() {
  const file = process.env.DEPLOYMENT_FILE ?? join(__dirname, "..", "deployments", `${network.name}.json`);
  const dep = JSON.parse(readFileSync(file, "utf8"));
  const [, employer, alice, bob, carol, dave] = await ethers.getSigners();
  const vault = await ethers.getContractAt("StreamVault", dep.streamVault);
  const token = await ethers.getContractAt("MockERC20", dep.token);
  const usd = (n: number) => BigInt(n) * 10n ** 6n;

  await (await token.mint(employer.address, usd(1_000_000))).wait();
  await (await token.connect(employer).approve(dep.streamVault, ethers.MaxUint256)).wait();

  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  const month = 30 * 24 * 3600;
  const base = { token: dep.token, startTime: now, cliffTime: now, endTime: now + month, cancelable: true };

  await (
    await vault.connect(employer).createBatch([
      { ...base, recipient: alice.address, amount: usd(8_000) },
      { ...base, recipient: bob.address, amount: usd(6_500) },
      { ...base, recipient: carol.address, amount: usd(7_200) },
    ])
  ).wait();

  // 4-year vesting grant with a 1-year cliff, irrevocable.
  await (
    await vault.connect(employer).create({
      ...base,
      recipient: dave.address,
      amount: usd(120_000),
      cliffTime: now + 12 * month,
      endTime: now + 48 * month,
      cancelable: false,
    })
  ).wait();

  // Let a week pass, then exercise withdraw, cancel and an NFT transfer.
  await network.provider.send("evm_increaseTime", [7 * 24 * 3600]);
  await network.provider.send("evm_mine");
  await (await vault.connect(alice).withdrawMax(1, alice.address)).wait();
  await (await vault.connect(employer).cancel(2)).wait();
  await (await vault.connect(carol).transferFrom(carol.address, dave.address, 3)).wait();

  console.log(`Seeded ${(await vault.nextStreamId()) - 1n} streams on ${network.name}`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
