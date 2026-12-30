import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanText, formatAmount } from "../../src/tokens.js";

test("formats amounts with the token's decimals", () => {
  assert.equal(formatAmount(12_500_000n, 6), "12.5");
  assert.equal(formatAmount(8_000_000_000n, 6), "8000");
  assert.equal(formatAmount(1n, 18), "0.000000000000000001");
  assert.equal(formatAmount(0n, 0), "0");
});

test("returns null when decimals are unknown instead of guessing 18", () => {
  assert.equal(formatAmount(1_000n, null), null);
});

test("cleans strings that come from arbitrary token contracts", () => {
  assert.equal(cleanText("USDC\u0000\u0000\u0000"), "USDC");
  assert.equal(cleanText("  Wrapped Ether \n"), "Wrapped Ether");
  assert.equal(cleanText("\u0000\u0001"), null);
  assert.equal(cleanText("x".repeat(100))!.length, 64);
});
