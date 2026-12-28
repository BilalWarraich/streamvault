import { test } from "node:test";
import assert from "node:assert/strict";
import { statusOf, streamedAmount, withdrawableAmount, type Schedule } from "../../src/math.js";

const s = (o: Partial<Schedule> = {}): Schedule => ({
  deposited: 1_000_000n,
  withdrawn: 0n,
  startTime: 1_000n,
  cliffTime: 1_250n,
  endTime: 2_000n,
  canceled: false,
  ...o,
});

test("nothing streams before the cliff", () => {
  assert.equal(streamedAmount(s(), 0n), 0n);
  assert.equal(streamedAmount(s(), 1_249n), 0n);
});

test("at the cliff the amount since start unlocks at once", () => {
  assert.equal(streamedAmount(s(), 1_250n), 250_000n);
});

test("linear between cliff and end, rounding down", () => {
  assert.equal(streamedAmount(s(), 1_500n), 500_000n);
  assert.equal(streamedAmount(s({ deposited: 10n }), 1_333n), 3n); // 3.33 -> 3
});

test("everything after the end, and never more", () => {
  assert.equal(streamedAmount(s(), 2_000n), 1_000_000n);
  assert.equal(streamedAmount(s(), 10n ** 12n), 1_000_000n);
});

test("a canceled stream is frozen at its (already reduced) deposit", () => {
  assert.equal(streamedAmount(s({ canceled: true, deposited: 300n }), 1_100n), 300n);
});

test("withdrawable subtracts what was taken", () => {
  assert.equal(withdrawableAmount(s({ withdrawn: 100_000n }), 1_500n), 400_000n);
});

test("works for amounts near uint128 max without overflow", () => {
  const max = 2n ** 128n - 1n;
  const v = streamedAmount(s({ deposited: max, startTime: 0n, cliffTime: 0n, endTime: 2n ** 40n - 1n }), 2n ** 39n);
  assert.ok(v > 0n && v < max);
});

test("status reflects the lifecycle", () => {
  assert.equal(statusOf(s(), 500n), "pending");
  assert.equal(statusOf(s(), 1_500n), "streaming");
  assert.equal(statusOf(s(), 2_500n), "settled");
  assert.equal(statusOf(s({ canceled: true, deposited: 10n }), 1_500n), "canceled");
  assert.equal(statusOf(s({ withdrawn: 1_000_000n }), 2_500n), "depleted");
});
