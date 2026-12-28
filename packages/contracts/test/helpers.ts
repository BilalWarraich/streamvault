import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import type { StreamVault, MockERC20 } from "../typechain-types";

export const ONE = 10n ** 18n;
export const DAY = 24 * 60 * 60;

export type Params = StreamVault.CreateParamsStruct;

/** Reference implementation of the unlock curve, kept identical to the contract. */
export function expectedStreamed(
  deposited: bigint,
  start: bigint,
  cliff: bigint,
  end: bigint,
  now: bigint,
): bigint {
  if (now < cliff) return 0n;
  if (now >= end) return deposited;
  return (deposited * (now - start)) / (end - start);
}

export async function deployFixture() {
  const [deployer, sender, recipient, other, keeper] = await ethers.getSigners();

  const vault = (await ethers.deployContract("StreamVault")) as unknown as StreamVault;
  const token = (await ethers.deployContract("MockERC20", ["USD Coin (mock)", "mUSDC", 6])) as unknown as MockERC20;

  const supply = 1_000_000n * 10n ** 6n;
  await token.mint(sender.address, supply);
  await token.connect(sender).approve(await vault.getAddress(), ethers.MaxUint256);

  return { vault, token, deployer, sender, recipient, other, keeper, supply };
}

/** Build params for a stream starting at the next block. */
export async function params(overrides: Partial<Params> & { recipient: string; token: string }): Promise<Params> {
  const now = BigInt(await time.latest());
  const start = now + 10n;
  return {
    amount: 1_000n * 10n ** 6n,
    startTime: start,
    cliffTime: start,
    endTime: start + 100n * BigInt(DAY),
    cancelable: true,
    ...overrides,
  };
}
