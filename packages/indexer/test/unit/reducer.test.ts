import { test } from "node:test";
import assert from "node:assert/strict";
import { ZeroAddress } from "ethers";
import { applyEvent, fold, type StreamEvent } from "../../src/reducer.js";

const A = "0x00000000000000000000000000000000000000aa";
const B = "0x00000000000000000000000000000000000000bb";
const C = "0x00000000000000000000000000000000000000cc";
const T = "0x00000000000000000000000000000000000000dd";

let li = 0;
const ev = (kind: StreamEvent["kind"], args: StreamEvent["args"], block = 1): StreamEvent => ({
  kind,
  args,
  streamId: 7n,
  blockNumber: block,
  logIndex: li++,
  txHash: "0xtx",
});

const created = ev("StreamCreated", {
  streamId: 7n, sender: A, recipient: B, token: T, amount: 1000n, startTime: 10n, cliffTime: 10n, endTime: 110n, cancelable: true,
});

test("mint Transfer before StreamCreated is a no-op, then the stream exists", () => {
  const mint = ev("Transfer", { from: ZeroAddress, to: B, tokenId: 7n });
  const s = fold([mint, created])!;
  assert.equal(s.recipient, B);
  assert.equal(s.deposited, 1000n);
  assert.equal(s.withdrawn, 0n);
});

test("withdrawals accumulate and NFT transfers change the recipient", () => {
  const s = fold([
    created,
    ev("Withdrawn", { streamId: 7n, to: B, amount: 100n }, 2),
    ev("Transfer", { from: B, to: C, tokenId: 7n }, 3),
    ev("Withdrawn", { streamId: 7n, to: C, amount: 50n }, 4),
  ])!;
  assert.equal(s.withdrawn, 150n);
  assert.equal(s.recipient, C);
  assert.equal(s.updatedBlock, 4);
});

test("cancel reduces deposited by the refund, like the contract does", () => {
  const s = fold([created, ev("Canceled", { streamId: 7n, senderRefund: 700n, recipientAmount: 300n }, 5)])!;
  assert.equal(s.deposited, 300n);
  assert.equal(s.canceled, true);
  assert.equal(s.cancelable, false);
});

test("renounce and burn", () => {
  const s = fold([
    created,
    ev("CancelabilityRenounced", { streamId: 7n }, 2),
    ev("Transfer", { from: B, to: ZeroAddress, tokenId: 7n }, 3),
  ])!;
  assert.equal(s.cancelable, false);
  assert.equal(s.burned, true);
});

test("accepts args as they come back from Postgres JSON (strings)", () => {
  const fromDb = { ...created, args: { ...created.args, amount: "1000", startTime: "10", cliffTime: "10", endTime: "110" } };
  assert.equal(fold([fromDb])!.deposited, 1000n);
});

test("events for an unknown stream are a bug, not silently ignored", () => {
  assert.throws(() => applyEvent(undefined, ev("Withdrawn", { streamId: 7n, to: B, amount: 1n })), /unknown stream/);
});
