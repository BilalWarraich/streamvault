# Design notes

Why StreamVault is built the way it is, the trade-offs I made, and what I would change at scale.

## Overview

Paying people on-chain is lump-sum by default. Streaming removes trust in both directions: the recipient does not wait for payday, and the sender can stop paying the moment the work stops. StreamVault locks tokens and unlocks them every second, and makes each stream an NFT so the right to future payments can be transferred.

The off-chain half is an indexer that follows the contract into Postgres and stays correct through chain reorganisations.

## How the pieces fit

1. **Contract.** Three storage slots per stream. Linear unlock with a cliff. Cancel refunds only what has not streamed. The recipient is whoever holds the NFT.
2. **Security.** Re-entrancy guard plus checks-effects-interactions, fee-on-transfer rejection, permit front-running handled with try/catch, no admin keys.
3. **Testing.** Unit and attack tests, plus a seeded random walk that checks solvency after every action and prints the seed so any failure reproduces exactly.
4. **Indexer.** The event log is the source of truth and the read model is a pure fold over it, so a reorg is "delete and re-fold". One database transaction per batch, so crashes are safe.
5. **Ops.** One `docker compose up` runs the chain, deploys, seeds and indexes. CI runs tests, coverage, gas, Slither, a secret scan and an end-to-end compose check.

## Key decisions

| Topic | Decision | Where |
|---|---|---|
| Storage packing | `address + uint40 + uint40` fit in one slot, `uint40 + 2 bools + address` in another, two `uint128` in the third. Three slots per stream instead of nine. | `StreamVault.sol`, `struct Stream` |
| Overflow | `deposited` is `uint128` and elapsed time is at most `2^40`, so the product fits in `uint256` without `mulDiv`. | `_streamedAmount` |
| Rounding | Integer division rounds down, so the vault can never owe more than it holds. The last wei arrives at `endTime`. | I1 in `invariants.test.ts` |
| `_mint` vs `_safeMint` | `_safeMint` runs recipient code in the middle of `create`. That is a re-entrancy hook and lets one recipient block a whole payroll batch. | `_create` |
| Permit griefing | A permit signature is public in the mempool; if someone submits it first, a plain `permit()` call reverts. The permit is wrapped in try/catch and `transferFrom` decides. | `createWithPermit` and its test |
| Batch withdraw | `withdrawMultiple` reuses `withdraw`'s per-stream authorization and payout path, and skips empty streams instead of reverting so a keeper can sweep a list blindly. One revert on authorization still rolls back the whole batch. Three streams cost about 95k gas instead of 172k as separate calls. | `withdrawMultiple`, `_checkWithdrawAuth`, `_payOut` |
| Who can withdraw | Anyone to the holder (keepers, relayers); only the holder or an operator to any other address. | `withdraw` |
| Invariant testing | A stateful fuzzer inside Hardhat: PRNG-driven actions (drawn from the high bits of a 64-bit LCG, because its low bits repeat every few calls), invariants after every step, reverts allowed but never allowed to break invariants, and a check that the walk is not vacuous. | `invariants.test.ts` |
| Reorg handling | Store block hashes; on mismatch walk back to the common ancestor, delete above it, re-fold touched streams, all in one transaction. | `Indexer.detectReorg`, `db.rollbackTo` |
| Races inside a batch | Headers are fetched *after* `getLogs`, each log's `blockHash` must match, and the first block's `parentHash` must be the stored tip. Otherwise the batch is discarded and retried. | `Indexer.syncOnce` |
| Exactly-once effects | Idempotent inserts on `(block_number, log_index)` with the cursor in the same transaction. Killing the process at any point is safe. | `db.insertEvents`, `withTx` |
| Event sourcing | One code path for new events and for rollback: re-fold. The projection is disposable. | `reducer.ts` |
| Contract/TS parity | The TypeScript math is tested against the contract's own view functions at random block timestamps, not against a second copy of the formula. | `indexer.test.ts` |
| Live updates | Server-Sent Events, not WebSockets: one-way, plain HTTP, auto-reconnect in every browser. The indexer emits on an in-process bus only after its transaction commits, and reorgs are announced so clients know to re-fetch. | `live.ts`, `openStream` in `api.ts` |
| API contract | Response schemas are declared once per route and used for both serialization and the OpenAPI spec, so docs cannot drift. Tests validate real responses against the spec with Ajv and fail if the committed `docs/openapi.json` is stale. | `schemas.ts`, `openapi.test.ts` |
| Chain time | The API uses the latest block timestamp, not `Date.now()`. | `api.ts`, `chainNow` |
| On-chain metadata | `tokenURI` builds JSON and SVG in a library with no storage. The token's `symbol()` is read with a gas-capped `staticcall`, the ABI layout is checked, and only letters and digits survive, so a hostile or legacy token can neither break the JSON nor make `tokenURI` revert. | `StreamSVG.sol`, `_symbolOf` |

## Trade-offs and open questions

**Why an indexer instead of reading the contract from the frontend?**
Reading one stream from the contract is fine. Asking it for "all streams where I am the recipient, sorted, paginated, with totals per token" means iterating every id. That is what the indexer is for. Anything that moves money still reads the contract.

**What happens on a reorg deeper than the window?**
The ancestor search runs out of stored hashes and falls back to the deploy block, re-indexing from scratch: slow, but correct. On Ethereum after the merge, reorgs past finality (about two epochs) should not happen, so `REORG_WINDOW` can be sized to finality.

**Why not The Graph or Ponder?**
In production they would be the right call. Building the indexer by hand made the moving parts explicit: cursors, confirmations, reorg rollback and idempotency.

**Supporting fee-on-transfer tokens.**
It would mean recording the received amount instead of the requested one, and accepting that withdrawals also lose a fee, so streams would be denominated in what the recipient receives. Rejecting them keeps solvency provable.

**Upgrades.**
The contract is deliberately not upgradeable. A new version would be a new contract; users migrate by canceling and re-creating. That avoids an admin key that could seize funds.

**Gas work not done yet.**
`unchecked` blocks where bounds are proven, `ReentrancyGuardTransient` (EIP-1153) once Cancun is everywhere, and skipping the balance-before/after check for an allowlist of known-good tokens.

**Scaling to millions of events.**
Incremental reducers with periodic snapshots instead of full re-folds, `COPY` for bulk inserts, partitioning `events` by block range, and parallel `getLogs` with ordered commits.

**What an audit would likely raise.**
Block timestamp dependence (accepted, see SECURITY.md), the lack of an emergency stop (deliberate), and that `createBatch` can be made large enough to hit the block gas limit (the caller controls the size).
