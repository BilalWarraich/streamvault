import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";
import { DAY, deployFixture, params } from "./helpers";

describe("withdrawMultiple", () => {
  async function threeStreams() {
    const f = await deployFixture();
    const t = await f.token.getAddress();
    const now = BigInt(await time.latest());
    const start = now + 10n;
    const end = start + 100n * BigInt(DAY);
    const p = (amount: bigint, recipient = f.recipient.address) =>
      params({ recipient, token: t, amount, startTime: start, cliffTime: start, endTime: end });
    await f.vault.connect(f.sender).createBatch([await p(1_000n), await p(2_000n), await p(3_000n), await p(4_000n, f.other.address)]);
    await time.increaseTo(start + 50n * BigInt(DAY)); // everything half streamed
    return { ...f, start, end };
  }

  it("pays out every stream's available balance and emits one event per stream", async () => {
    const { vault, token, recipient } = await loadFixture(threeStreams);
    await time.setNextBlockTimestamp((await time.latest()) + 1);
    const tx = vault.connect(recipient).withdrawMultiple([1n, 2n, 3n], recipient.address);
    await expect(tx).to.changeTokenBalance(token, recipient, 500n + 1_000n + 1_500n);
    await expect(tx).to.emit(vault, "Withdrawn").withArgs(1n, recipient.address, 500n);
    await expect(tx).to.emit(vault, "Withdrawn").withArgs(3n, recipient.address, 1_500n);
    for (const id of [1n, 2n, 3n]) expect(await vault.withdrawableAmountOf(id)).to.equal(0n);
  });

  it("returns the amount paid per stream and skips streams with nothing available", async () => {
    const { vault, recipient } = await loadFixture(threeStreams);
    await vault.connect(recipient).withdrawMax(2n, recipient.address);
    const amounts = await vault.connect(recipient).withdrawMultiple.staticCall([1n, 2n, 3n], recipient.address);
    expect(amounts[1]).to.equal(0n);
    expect(amounts[0]).to.be.greaterThan(0n);

    // Duplicates are harmless: the second visit finds nothing left.
    await expect(vault.connect(recipient).withdrawMultiple([1n, 1n], recipient.address)).to.not.be.reverted;
    expect(await vault.withdrawableAmountOf(1n)).to.equal(0n);
  });

  it("lets a keeper sweep to the holder, but not redirect anywhere else", async () => {
    const { vault, token, recipient, keeper } = await loadFixture(threeStreams);
    await expect(vault.connect(keeper).withdrawMultiple([1n, 2n], recipient.address)).to.changeTokenBalance(token, recipient, 1_500n);
    await expect(vault.connect(keeper).withdrawMultiple([3n], keeper.address))
      .to.be.revertedWithCustomError(vault, "NotRecipientOrApproved")
      .withArgs(3n, keeper.address);
  });

  it("reverts the whole call if any stream is not the caller's to redirect", async () => {
    const { vault, recipient, other } = await loadFixture(threeStreams);
    // Stream 4 belongs to `other`; sending it to `recipient` is a redirect.
    await expect(vault.connect(recipient).withdrawMultiple([1n, 4n], recipient.address))
      .to.be.revertedWithCustomError(vault, "NotRecipientOrApproved")
      .withArgs(4n, recipient.address);
    expect(await vault.withdrawableAmountOf(1n)).to.be.greaterThan(0n); // nothing moved
    await vault.connect(other).setApprovalForAll(recipient.address, true);
    await expect(vault.connect(recipient).withdrawMultiple([1n, 4n], recipient.address)).to.not.be.reverted;
  });

  it("rejects the zero address, unknown ids, and accepts an empty list", async () => {
    const { vault, recipient } = await loadFixture(threeStreams);
    await expect(vault.connect(recipient).withdrawMultiple([1n], ethers.ZeroAddress)).to.be.revertedWithCustomError(vault, "ZeroRecipient");
    await expect(vault.connect(recipient).withdrawMultiple([99n], recipient.address)).to.be.revertedWithCustomError(
      vault,
      "ERC721NonexistentToken",
    );
    expect(await vault.connect(recipient).withdrawMultiple.staticCall([], recipient.address)).to.deep.equal([]);
  });

  it("blocks a token that re-enters during a batch payout", async () => {
    const { vault, sender, recipient } = await loadFixture(deployFixture);
    const evil = await ethers.deployContract("ReentrantToken");
    const v = await vault.getAddress();
    await evil.mint(sender.address, 2_000_000n);
    await evil.connect(sender).approve(v, ethers.MaxUint256);
    const t = await evil.getAddress();
    const p = await params({ recipient: recipient.address, token: t, amount: 1_000_000n });
    await vault.connect(sender).createBatch([p, p]);
    await time.increaseTo(BigInt(p.startTime) + 50n * BigInt(DAY));

    await evil.arm(v, 1, 2n); // try to withdraw from stream 2 while stream 1 pays out
    await vault.connect(recipient).withdrawMultiple([1n, 2n], recipient.address);
    expect(await evil.reentered()).to.equal(true);
    expect(await evil.lastRevert()).to.equal(vault.interface.getError("ReentrancyGuardReentrantCall")!.selector);
    // Both streams paid exactly once, by the outer call.
    const [s1, s2] = [await vault.getStream(1n), await vault.getStream(2n)];
    expect(s1.withdrawn).to.be.greaterThan(0n);
    expect(s2.withdrawn).to.be.greaterThan(0n);
    expect(await evil.balanceOf(v)).to.equal(2_000_000n - s1.withdrawn - s2.withdrawn);
  });
});
