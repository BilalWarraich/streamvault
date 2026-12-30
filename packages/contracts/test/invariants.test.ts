import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { DAY, deployFixture, expectedStreamed } from "./helpers";

/**
 * Stateful randomized test ("invariant fuzzing" without Foundry).
 *
 * A seeded PRNG drives a long sequence of random actions (create, withdraw,
 * batch withdraw, cancel, transfer NFT, renounce, time travel) from random actors. After every
 * step we check properties that must hold no matter what happened:
 *
 *  I1  vault token balance == sum over streams of (deposited - withdrawn)
 *  I2  withdrawn <= streamed <= deposited, for every stream
 *  I3  streamed matches the off-chain reference formula
 *  I4  total token supply held by actors + vault never changes (no mint/burn leak)
 *
 * Set FUZZ_RUNS / FUZZ_SEED to go wider; CI uses the defaults so failures reproduce.
 */
const RUNS = Number(process.env.FUZZ_RUNS ?? 3);
const STEPS = Number(process.env.FUZZ_STEPS ?? 60);
const BASE_SEED = BigInt(process.env.FUZZ_SEED ?? 20261227);

function prng(seed: bigint) {
  let s = seed;
  // 64-bit LCG. Its low bits have very short periods (the lowest 3 bits repeat
  // every 8 calls, which starved some actions), so only the high 32 bits are used.
  const next = () => {
    s = (s * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n;
    return s >> 32n;
  };
  return {
    int: (max: number) => Number(next() % BigInt(max)),
    big: (max: bigint) => next() % max,
  };
}

describe("StreamVault invariants (seeded random walk)", function () {
  this.timeout(300_000);

  for (let run = 0; run < RUNS; run++) {
    const seed = BASE_SEED + BigInt(run);

    it(`holds all invariants over ${STEPS} random steps (seed ${seed})`, async () => {
      const r = prng(seed);
      const { vault, token, sender, recipient, other, keeper, supply } = await deployFixture();
      const signers = await ethers.getSigners();
      const senders = [sender, signers[5], signers[6]];
      const holders = [recipient, other, keeper, signers[7]];
      const vaultAddr = await vault.getAddress();
      for (const s of senders.slice(1)) {
        await token.connect(sender).transfer(s.address, supply / 4n);
        await token.connect(s).approve(vaultAddr, ethers.MaxUint256);
      }
      const everyone = [...new Set([...senders, ...holders].map((s) => s.address))];
      const totalHeld = async () => {
        let sum = await token.balanceOf(vaultAddr);
        for (const a of everyone) sum += await token.balanceOf(a);
        return sum;
      };
      const initialHeld = await totalHeld();

      const log: string[] = [];
      const tryTx = async (label: string, fn: () => Promise<unknown>) => {
        try {
          await fn();
          log.push(`ok   ${label}`);
        } catch (e) {
          // Reverts are expected (e.g. cancel after settle). They must not break invariants.
          log.push(`rev  ${label}: ${(e as Error).message.split("\n")[0].slice(0, 80)}`);
        }
      };

      const bySigner = (addr: string) => [...senders, ...holders].find((x) => x.address === addr)!;
      // Three times in four act as the party who is allowed to; otherwise a random
      // actor, so authorization failures stay part of the walk.
      const holderOf = async (id: bigint) => {
        const owner = await vault.ownerOf(id).catch(() => undefined);
        return owner && r.int(4) !== 0 ? bySigner(owner) : holders[r.int(holders.length)];
      };
      const senderOf = async (id: bigint) => {
        const st = await vault.getStream(id).catch(() => undefined);
        return st && r.int(4) !== 0 ? bySigner(st.sender) : senders[r.int(senders.length)];
      };

      for (let step = 0; step < STEPS; step++) {
        const count = Number(await vault.nextStreamId()) - 1;
        const id = BigInt(1 + r.int(Math.max(count, 1)));
        const action = count === 0 ? 0 : r.int(8);

        switch (action) {
          case 0: {
            const s = senders[r.int(senders.length)];
            const now = BigInt(await time.latest());
            const start = now + r.big(5n * BigInt(DAY)) - 2n * BigInt(DAY); // may start in the past
            const duration = 1n + r.big(60n * BigInt(DAY));
            const cliff = start + r.big(duration + 1n);
            const amount = 1n + r.big(50_000n * 10n ** 6n);
            const to = holders[r.int(holders.length)].address;
            await tryTx(`create by ${s.address.slice(0, 6)} amount=${amount}`, () =>
              vault.connect(s).create({
                recipient: to,
                token: token.target,
                amount,
                startTime: start,
                cliffTime: cliff,
                endTime: start + duration,
                cancelable: r.int(4) !== 0,
              }),
            );
            break;
          }
          case 1: {
            const caller = await holderOf(id);
            const amount = 1n + r.big(5_000n * 10n ** 6n);
            await tryTx(`withdraw #${id} ${amount}`, () => vault.connect(caller).withdraw(id, caller.address, amount));
            break;
          }
          case 2: {
            const caller = holders[r.int(holders.length)];
            await tryTx(`withdrawMax #${id}`, async () => vault.connect(caller).withdrawMax(id, await vault.ownerOf(id)));
            break;
          }
          case 3: {
            const s = await senderOf(id);
            await tryTx(`cancel #${id}`, () => vault.connect(s).cancel(id));
            break;
          }
          case 4: {
            const to = holders[r.int(holders.length)];
            await tryTx(`transfer #${id}`, async () => {
              const owner = await vault.ownerOf(id);
              const signer = holders.find((h) => h.address === owner)!;
              return vault.connect(signer).transferFrom(owner, to.address, id);
            });
            break;
          }
          case 5: {
            const s = await senderOf(id);
            await tryTx(`renounce #${id}`, () => vault.connect(s).renounceCancelability(id));
            break;
          }
          case 6: {
            // A random actor sweeps everything a random holder owns, to that holder.
            const h = holders[r.int(holders.length)];
            const caller = [...senders, ...holders][r.int(senders.length + holders.length)];
            await tryTx(`withdrawMultiple for ${h.address.slice(0, 6)}`, async () => {
              const owned: bigint[] = [];
              for (let i = 1n; i <= BigInt(count); i++) {
                const o = await vault.ownerOf(i).catch(() => ethers.ZeroAddress);
                if (o === h.address) owned.push(i);
              }
              return vault.connect(caller).withdrawMultiple(owned, h.address);
            });
            break;
          }
          default: {
            const dt = 1 + r.int(10 * DAY);
            await time.increase(dt);
            log.push(`time +${dt}s`);
          }
        }

        // ---- invariants ----
        const n = Number(await vault.nextStreamId()) - 1;
        const now = BigInt(await time.latest());
        let owed = 0n;
        for (let i = 1n; i <= BigInt(n); i++) {
          const st = await vault.getStream(i);
          const streamed = await vault.streamedAmountOf(i);
          owed += st.deposited - st.withdrawn;
          const ctx = `seed=${seed} step=${step} stream=${i}\n${log.slice(-8).join("\n")}`;
          expect(st.withdrawn <= streamed, `I2 withdrawn<=streamed ${ctx}`).to.equal(true);
          expect(streamed <= st.deposited, `I2 streamed<=deposited ${ctx}`).to.equal(true);
          const ref = st.canceled ? st.deposited : expectedStreamed(st.deposited, st.startTime, st.cliffTime, st.endTime, now);
          expect(streamed, `I3 reference ${ctx}`).to.equal(ref);
        }
        expect(await token.balanceOf(vaultAddr), `I1 solvency seed=${seed} step=${step}`).to.equal(owed);
        expect(await totalHeld(), `I4 conservation seed=${seed} step=${step}`).to.equal(initialHeld);
      }

      // Guard against a vacuous walk where everything reverts.
      const succeeded = log.filter((l) => l.startsWith("ok")).length;
      expect(succeeded, log.join("\n")).to.be.greaterThan(STEPS / 4);
      if (process.env.FUZZ_VERBOSE) console.log(log.join("\n"));
    });
  }
});
