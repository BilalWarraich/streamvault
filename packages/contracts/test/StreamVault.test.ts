import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";
import { anyValue } from "@nomicfoundation/hardhat-chai-matchers/withArgs";
import { DAY, deployFixture, expectedStreamed, params } from "./helpers";

describe("StreamVault", () => {
  describe("create", () => {
    it("locks tokens, mints the stream NFT to the recipient and emits StreamCreated", async () => {
      const { vault, token, sender, recipient } = await loadFixture(deployFixture);
      const p = await params({ recipient: recipient.address, token: await token.getAddress() });

      const tx = vault.connect(sender).create(p);
      await expect(tx)
        .to.emit(vault, "StreamCreated")
        .withArgs(1n, sender.address, recipient.address, await token.getAddress(), p.amount, p.startTime, p.cliffTime, p.endTime, true);
      await expect(tx).to.changeTokenBalances(token, [sender, vault], [-BigInt(p.amount), BigInt(p.amount)]);

      expect(await vault.ownerOf(1n)).to.equal(recipient.address);
      expect(await vault.nextStreamId()).to.equal(2n);
      const s = await vault.getStream(1n);
      expect(s.sender).to.equal(sender.address);
      expect(s.deposited).to.equal(p.amount);
      expect(s.withdrawn).to.equal(0n);
      expect(s.canceled).to.equal(false);
    });

    it("rejects a zero recipient, a zero amount and an already-ended schedule", async () => {
      const { vault, token, sender, recipient } = await loadFixture(deployFixture);
      const t = await token.getAddress();
      const now = BigInt(await time.latest());

      await expect(vault.connect(sender).create(await params({ recipient: ethers.ZeroAddress, token: t })))
        .to.be.revertedWithCustomError(vault, "ZeroRecipient");
      await expect(vault.connect(sender).create(await params({ recipient: recipient.address, token: t, amount: 0n })))
        .to.be.revertedWithCustomError(vault, "ZeroAmount");
      await expect(
        vault.connect(sender).create(
          await params({ recipient: recipient.address, token: t, startTime: now - 100n, cliffTime: now - 100n, endTime: now }),
        ),
      ).to.be.revertedWithCustomError(vault, "StreamAlreadyEnded");
    });

    for (const [name, shape] of [
      ["cliff before start", { startTime: 100n, cliffTime: 99n, endTime: 200n }],
      ["cliff after end", { startTime: 100n, cliffTime: 201n, endTime: 200n }],
      ["zero duration", { startTime: 200n, cliffTime: 200n, endTime: 200n }],
      ["end before start", { startTime: 300n, cliffTime: 300n, endTime: 200n }],
    ] as const) {
      it(`rejects an invalid schedule: ${name}`, async () => {
        const { vault, token, sender, recipient } = await loadFixture(deployFixture);
        const now = BigInt(await time.latest());
        const p = await params({
          recipient: recipient.address,
          token: await token.getAddress(),
          startTime: now + shape.startTime,
          cliffTime: now + shape.cliffTime,
          endTime: now + shape.endTime,
        });
        await expect(vault.connect(sender).create(p)).to.be.revertedWithCustomError(vault, "InvalidSchedule");
      });
    }

    it("refuses fee-on-transfer tokens instead of under-collateralising the stream", async () => {
      const { vault, sender, recipient } = await loadFixture(deployFixture);
      const fee = await ethers.deployContract("FeeOnTransferToken");
      await fee.mint(sender.address, 10_000n);
      await fee.connect(sender).approve(await vault.getAddress(), ethers.MaxUint256);

      const p = await params({ recipient: recipient.address, token: await fee.getAddress(), amount: 10_000n });
      await expect(vault.connect(sender).create(p))
        .to.be.revertedWithCustomError(vault, "FeeOnTransferToken")
        .withArgs(10_000n, 9_900n);
    });

    it("creates many streams atomically with createBatch", async () => {
      const { vault, token, sender, recipient, other } = await loadFixture(deployFixture);
      const t = await token.getAddress();
      const ps = [
        await params({ recipient: recipient.address, token: t, amount: 100n }),
        await params({ recipient: other.address, token: t, amount: 200n }),
        await params({ recipient: other.address, token: t, amount: 300n }),
      ];
      await expect(vault.connect(sender).createBatch(ps)).to.changeTokenBalance(token, vault, 600n);
      expect(await vault.ownerOf(1n)).to.equal(recipient.address);
      expect(await vault.ownerOf(3n)).to.equal(other.address);
      expect(await vault.balanceOf(other.address)).to.equal(2n);
    });

    it("rolls back the whole batch if one entry is invalid", async () => {
      const { vault, token, sender, recipient } = await loadFixture(deployFixture);
      const t = await token.getAddress();
      const ps = [
        await params({ recipient: recipient.address, token: t, amount: 100n }),
        await params({ recipient: recipient.address, token: t, amount: 0n }),
      ];
      await expect(vault.connect(sender).createBatch(ps)).to.be.revertedWithCustomError(vault, "ZeroAmount");
      expect(await vault.nextStreamId()).to.equal(1n);
    });
  });

  describe("createWithPermit", () => {
    async function signPermit(owner: Awaited<ReturnType<typeof deployFixture>>["sender"], token: any, spender: string, value: bigint, deadline: bigint) {
      const { chainId } = await ethers.provider.getNetwork();
      const sig = await owner.signTypedData(
        { name: await token.name(), version: "1", chainId, verifyingContract: await token.getAddress() },
        {
          Permit: [
            { name: "owner", type: "address" },
            { name: "spender", type: "address" },
            { name: "value", type: "uint256" },
            { name: "nonce", type: "uint256" },
            { name: "deadline", type: "uint256" },
          ],
        },
        { owner: owner.address, spender, value, nonce: await token.nonces(owner.address), deadline },
      );
      return ethers.Signature.from(sig);
    }

    it("creates a stream from a signature with no prior approve()", async () => {
      const { vault, token, sender, recipient } = await loadFixture(deployFixture);
      const v = await vault.getAddress();
      await token.connect(sender).approve(v, 0n);
      const p = await params({ recipient: recipient.address, token: await token.getAddress() });
      const deadline = BigInt(await time.latest()) + 3600n;
      const sig = await signPermit(sender, token, v, BigInt(p.amount), deadline);

      await expect(vault.connect(sender).createWithPermit(p, deadline, sig.v, sig.r, sig.s)).to.emit(vault, "StreamCreated");
    });

    it("still succeeds when an attacker front-runs and consumes the permit", async () => {
      const { vault, token, sender, recipient, other } = await loadFixture(deployFixture);
      const v = await vault.getAddress();
      await token.connect(sender).approve(v, 0n);
      const p = await params({ recipient: recipient.address, token: await token.getAddress() });
      const deadline = BigInt(await time.latest()) + 3600n;
      const sig = await signPermit(sender, token, v, BigInt(p.amount), deadline);

      // Attacker copies the signature out of the mempool and submits it first.
      await token.connect(other).permit(sender.address, v, p.amount, deadline, sig.v, sig.r, sig.s);

      await expect(vault.connect(sender).createWithPermit(p, deadline, sig.v, sig.r, sig.s)).to.emit(vault, "StreamCreated");
    });

    it("reverts on a bad signature when there is no allowance to fall back on", async () => {
      const { vault, token, sender, recipient } = await loadFixture(deployFixture);
      const v = await vault.getAddress();
      await token.connect(sender).approve(v, 0n);
      const p = await params({ recipient: recipient.address, token: await token.getAddress() });
      const deadline = BigInt(await time.latest()) + 3600n;
      const sig = await signPermit(sender, token, v, 1n, deadline); // signed for the wrong value

      await expect(vault.connect(sender).createWithPermit(p, deadline, sig.v, sig.r, sig.s))
        .to.be.revertedWithCustomError(token, "ERC20InsufficientAllowance");  // gitleaks:allow (an error name, not a key)
    });
  });

  describe("unlock curve", () => {
    it("streams nothing before the cliff, jumps at the cliff and is linear afterwards", async () => {
      const { vault, token, sender, recipient } = await loadFixture(deployFixture);
      const now = BigInt(await time.latest());
      const start = now + 100n;
      const cliff = start + 25n * BigInt(DAY);
      const end = start + 100n * BigInt(DAY);
      const amount = 1_000_000n;
      await vault.connect(sender).create(
        await params({ recipient: recipient.address, token: await token.getAddress(), amount, startTime: start, cliffTime: cliff, endTime: end }),
      );

      expect(await vault.streamedAmountOf(1n)).to.equal(0n);
      await time.increaseTo(cliff - 1n);
      expect(await vault.streamedAmountOf(1n)).to.equal(0n);
      await time.increaseTo(cliff);
      expect(await vault.streamedAmountOf(1n)).to.equal(250_000n);
      await time.increaseTo(start + 50n * BigInt(DAY));
      expect(await vault.streamedAmountOf(1n)).to.equal(500_000n);
      await time.increaseTo(end);
      expect(await vault.streamedAmountOf(1n)).to.equal(amount);
      await time.increase(365 * DAY);
      expect(await vault.streamedAmountOf(1n)).to.equal(amount);
    });

    it("matches the reference formula at 40 random points, including awkward amounts", async () => {
      const { vault, token, sender, recipient } = await loadFixture(deployFixture);
      const now = BigInt(await time.latest());
      const start = now + 7n;
      const cliff = start + 1_337n;
      const end = start + 987_654n;
      const amount = 999_999_999_997n; // prime-ish, so rounding shows up
      await vault.connect(sender).create(
        await params({ recipient: recipient.address, token: await token.getAddress(), amount, startTime: start, cliffTime: cliff, endTime: end }),
      );

      let seed = 42n;
      const rand = () => (seed = (seed * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n);
      const points = Array.from({ length: 40 }, () => start + (rand() % (end - start + 5000n))).sort((a, b) => (a < b ? -1 : 1));
      for (const t of points) {
        if (t > BigInt(await time.latest())) await time.increaseTo(t);
        const chainNow = BigInt(await time.latest());
        expect(await vault.streamedAmountOf(1n)).to.equal(expectedStreamed(amount, start, cliff, end, chainNow));
      }
    });
  });

  describe("withdraw", () => {
    async function streaming() {
      const f = await deployFixture();
      const p = await params({ recipient: f.recipient.address, token: await f.token.getAddress(), amount: 100_000n });
      await f.vault.connect(f.sender).create(p);
      await time.increaseTo(BigInt(p.startTime) + 50n * BigInt(DAY)); // half streamed
      return { ...f, p };
    }

    it("lets the holder withdraw part of the streamed amount to any address", async () => {
      const { vault, token, recipient, other } = await loadFixture(streaming);
      const tx = vault.connect(recipient).withdraw(1n, other.address, 10_000n);
      await expect(tx).to.emit(vault, "Withdrawn").withArgs(1n, other.address, 10_000n);
      await expect(tx).to.changeTokenBalance(token, other, 10_000n);
      expect((await vault.getStream(1n)).withdrawn).to.equal(10_000n);
    });

    it("lets anyone push funds to the holder, but nowhere else", async () => {
      const { vault, token, recipient, keeper } = await loadFixture(streaming);
      await expect(vault.connect(keeper).withdraw(1n, recipient.address, 1_000n)).to.changeTokenBalance(token, recipient, 1_000n);
      await expect(vault.connect(keeper).withdraw(1n, keeper.address, 1_000n))
        .to.be.revertedWithCustomError(vault, "NotRecipientOrApproved")
        .withArgs(1n, keeper.address);
    });

    it("lets an approved operator redirect funds", async () => {
      const { vault, token, recipient, keeper } = await loadFixture(streaming);
      await vault.connect(recipient).approve(keeper.address, 1n);
      await expect(vault.connect(keeper).withdraw(1n, keeper.address, 1_000n)).to.changeTokenBalance(token, keeper, 1_000n);
    });

    it("never pays out more than has streamed", async () => {
      const { vault, recipient } = await loadFixture(streaming);
      const available = await vault.withdrawableAmountOf(1n);
      await expect(vault.connect(recipient).withdraw(1n, recipient.address, available + 1_000n)).to.be.revertedWithCustomError(
        vault,
        "AmountExceedsWithdrawable",
      );
      await expect(vault.connect(recipient).withdraw(1n, recipient.address, 0n)).to.be.revertedWithCustomError(vault, "ZeroAmount");
    });

    it("withdrawMax empties exactly what is available", async () => {
      const { vault, token, recipient } = await loadFixture(streaming);
      await vault.connect(recipient).withdrawMax(1n, recipient.address);
      const s = await vault.getStream(1n);
      expect(await vault.withdrawableAmountOf(1n)).to.equal(0n);
      expect(await token.balanceOf(recipient.address)).to.equal(s.withdrawn);
    });

    it("follows the NFT: a new holder collects, the old one cannot redirect", async () => {
      const { vault, token, recipient, other } = await loadFixture(streaming);
      await vault.connect(recipient).transferFrom(recipient.address, other.address, 1n);
      await expect(vault.connect(recipient).withdraw(1n, recipient.address, 1n)).to.be.revertedWithCustomError(
        vault,
        "NotRecipientOrApproved",
      );
      await expect(vault.connect(other).withdraw(1n, other.address, 5_000n)).to.changeTokenBalance(token, other, 5_000n);
    });

    it("rejects the zero address as a destination and reports the current recipient", async () => {
      const { vault, recipient } = await loadFixture(streaming);
      expect(await vault.recipientOf(1n)).to.equal(recipient.address);
      await expect(vault.connect(recipient).withdraw(1n, ethers.ZeroAddress, 1n)).to.be.revertedWithCustomError(vault, "ZeroRecipient");
    });

    it("reverts for a stream that does not exist", async () => {
      const { vault, recipient } = await loadFixture(streaming);
      await expect(vault.connect(recipient).withdraw(99n, recipient.address, 1n)).to.be.revertedWithCustomError(
        vault,
        "ERC721NonexistentToken",
      );
      await expect(vault.getStream(99n)).to.be.revertedWithCustomError(vault, "StreamNotFound");
    });
  });

  describe("cancel", () => {
    async function streaming() {
      const f = await deployFixture();
      const p = await params({ recipient: f.recipient.address, token: await f.token.getAddress(), amount: 100_000n });
      await f.vault.connect(f.sender).create(p);
      return { ...f, p };
    }

    it("refunds the unstreamed part to the sender and freezes the recipient's share", async () => {
      const { vault, token, sender, recipient, p } = await loadFixture(streaming);
      await time.setNextBlockTimestamp(BigInt(p.startTime) + 30n * BigInt(DAY));
      // 30% streamed at the cancel block.
      const tx = vault.connect(sender).cancel(1n);
      await expect(tx).to.emit(vault, "Canceled").withArgs(1n, 70_000n, 30_000n);
      await expect(tx).to.changeTokenBalance(token, sender, 70_000n);

      await time.increase(200 * DAY);
      expect(await vault.withdrawableAmountOf(1n)).to.equal(30_000n);
      await expect(vault.connect(recipient).withdrawMax(1n, recipient.address)).to.changeTokenBalance(token, recipient, 30_000n);
    });

    it("keeps prior withdrawals in the accounting", async () => {
      const { vault, sender, recipient, p } = await loadFixture(streaming);
      await time.increaseTo(BigInt(p.startTime) + 40n * BigInt(DAY));
      await vault.connect(recipient).withdraw(1n, recipient.address, 25_000n);
      await time.setNextBlockTimestamp(BigInt(p.startTime) + 50n * BigInt(DAY));
      await expect(vault.connect(sender).cancel(1n)).to.emit(vault, "Canceled").withArgs(1n, 50_000n, 25_000n);
    });

    it("only the sender can cancel, only once, and not after the stream has fully streamed", async () => {
      const { vault, sender, recipient, p } = await loadFixture(streaming);
      await expect(vault.connect(recipient).cancel(1n)).to.be.revertedWithCustomError(vault, "NotSender");
      await vault.connect(sender).cancel(1n);
      await expect(vault.connect(sender).cancel(1n)).to.be.revertedWithCustomError(vault, "NotCancelable");

      const { vault: v2, token: t2, sender: s2, recipient: r2 } = await deployFixture();
      const p2 = await params({ recipient: r2.address, token: await t2.getAddress(), amount: 10n });
      await v2.connect(s2).create(p2);
      await time.increaseTo(BigInt(p2.endTime));
      await expect(v2.connect(s2).cancel(1n)).to.be.revertedWithCustomError(v2, "AlreadySettled");
      void p;
    });

    it("cannot cancel a stream created as non-cancelable or after renouncing", async () => {
      const { vault, token, sender, recipient } = await loadFixture(streaming);
      const t = await token.getAddress();
      await vault.connect(sender).create(await params({ recipient: recipient.address, token: t, cancelable: false }));
      await expect(vault.connect(sender).cancel(2n)).to.be.revertedWithCustomError(vault, "NotCancelable");

      await expect(vault.connect(recipient).renounceCancelability(1n)).to.be.revertedWithCustomError(vault, "NotSender");
      await expect(vault.connect(sender).renounceCancelability(1n)).to.emit(vault, "CancelabilityRenounced").withArgs(1n);
      await expect(vault.connect(sender).cancel(1n)).to.be.revertedWithCustomError(vault, "NotCancelable");
      await expect(vault.connect(sender).renounceCancelability(1n)).to.be.revertedWithCustomError(vault, "NotCancelable");
    });
  });

  describe("burn", () => {
    it("only burns a stream that has been fully paid out", async () => {
      const { vault, token, sender, recipient, other } = await loadFixture(deployFixture);
      const p = await params({ recipient: recipient.address, token: await token.getAddress(), amount: 1_000n });
      await vault.connect(sender).create(p);

      await expect(vault.connect(recipient).burn(1n)).to.be.revertedWithCustomError(vault, "StreamNotDepleted");
      await time.increaseTo(BigInt(p.endTime));
      await vault.connect(recipient).withdraw(1n, recipient.address, 999n);
      await expect(vault.connect(recipient).burn(1n)).to.be.revertedWithCustomError(vault, "StreamNotDepleted");
      await vault.connect(recipient).withdraw(1n, recipient.address, 1n);
      await expect(vault.connect(other).burn(1n)).to.be.revertedWithCustomError(vault, "NotRecipientOrApproved");
      await expect(vault.connect(recipient).burn(1n)).to.emit(vault, "Transfer").withArgs(recipient.address, ethers.ZeroAddress, 1n);
      // History stays readable after the NFT is gone.
      expect((await vault.getStream(1n)).withdrawn).to.equal(1_000n);
    });
  });

  describe("security", () => {
    it("blocks a token that re-enters withdraw() during a payout", async () => {
      const { vault, sender, recipient } = await loadFixture(deployFixture);
      const evil = await ethers.deployContract("ReentrantToken");
      const v = await vault.getAddress();
      await evil.mint(sender.address, 1_000_000n);
      await evil.connect(sender).approve(v, ethers.MaxUint256);
      const p = await params({ recipient: recipient.address, token: await evil.getAddress(), amount: 1_000_000n });
      await vault.connect(sender).create(p);
      await time.increaseTo(BigInt(p.startTime) + 50n * BigInt(DAY));

      await evil.arm(v, 1, 1n); // Attack.Withdraw
      await vault.connect(recipient).withdraw(1n, recipient.address, 1_000n);

      expect(await evil.reentered()).to.equal(true);
      const selector = vault.interface.getError("ReentrancyGuardReentrantCall")!.selector;
      expect(await evil.lastRevert()).to.equal(selector);
      expect((await vault.getStream(1n)).withdrawn).to.equal(1_000n);
    });

    it("blocks a token that re-enters cancel() during a refund", async () => {
      const { vault, sender, recipient } = await loadFixture(deployFixture);
      const evil = await ethers.deployContract("ReentrantToken");
      const v = await vault.getAddress();
      await evil.mint(sender.address, 2_000_000n);
      await evil.connect(sender).approve(v, ethers.MaxUint256);
      const t = await evil.getAddress();
      await vault.connect(sender).create(await params({ recipient: recipient.address, token: t, amount: 1_000_000n }));
      await vault.connect(sender).create(await params({ recipient: recipient.address, token: t, amount: 1_000_000n }));

      await evil.arm(v, 2, 2n); // Attack.Cancel on stream 2 while stream 1 refunds
      await vault.connect(sender).cancel(1n);
      expect(await evil.reentered()).to.equal(true);
      expect((await vault.getStream(2n)).canceled).to.equal(false);
    });

    it("is not affected by tokens sent directly to the contract", async () => {
      const { vault, token, sender, recipient } = await loadFixture(deployFixture);
      const p = await params({ recipient: recipient.address, token: await token.getAddress(), amount: 1_000n });
      await vault.connect(sender).create(p);
      await token.connect(sender).transfer(await vault.getAddress(), 5_000n); // donation
      await time.increaseTo(BigInt(p.endTime));
      expect(await vault.withdrawableAmountOf(1n)).to.equal(1_000n);
    });

    it("emits the recipient in StreamCreated so indexers never need an extra call", async () => {
      const { vault, token, sender, recipient } = await loadFixture(deployFixture);
      await expect(vault.connect(sender).create(await params({ recipient: recipient.address, token: await token.getAddress() })))
        .to.emit(vault, "StreamCreated")
        .withArgs(1n, sender.address, recipient.address, anyValue, anyValue, anyValue, anyValue, anyValue, anyValue);
    });
  });
});
