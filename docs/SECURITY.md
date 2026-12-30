# Security notes

StreamVault has not been audited. This document is the threat model I worked from and how each risk is handled.

## Assets and actors

- **Escrowed tokens.** Everything the contract holds belongs to some stream.
- **Sender.** Funds a stream. May cancel it (if cancelable) and get back the unstreamed part.
- **Holder.** Owns the stream NFT. Collects streamed tokens.
- **Anyone else.** May call `withdraw` *to the holder*. Nothing else.
- **There is no admin.** No owner, pause, upgrade or rescue function exists.

## Invariants

Checked after every step of the seeded random walk in `test/invariants.test.ts`:

| # | Invariant |
|---|---|
| I1 | `token.balanceOf(vault) == Σ (deposited − withdrawn)` over all streams of that token (solvency) |
| I2 | `withdrawn ≤ streamed ≤ deposited` for every stream |
| I3 | `streamedAmountOf` equals the reference formula at the current block timestamp |
| I4 | The total supply held by all actors plus the vault never changes |

## Threats and mitigations

| Threat | Mitigation | Test |
|---|---|---|
| Re-entrancy through a malicious token's transfer hook | `nonReentrant` on every state-changing entry point, plus checks-effects-interactions (state is written before any token call) | `blocks a token that re-enters withdraw()` / `cancel()` |
| Re-entrancy or griefing through `onERC721Received` | Streams are minted with `_mint`, so no recipient code runs during `create` | design |
| Fee-on-transfer or deflationary tokens leaving streams under-collateralised | Balance delta is measured; anything other than the exact amount reverts with `FeeOnTransferToken` | `refuses fee-on-transfer tokens` |
| Tokens that do not return `bool` | `SafeERC20` | OpenZeppelin |
| Permit front-running DoS | `permit` inside `try/catch`; `transferFrom` is the real authorization check | `still succeeds when an attacker front-runs` |
| Third party redirecting a payout | `withdraw` to any address other than the holder requires holder or ERC-721 approval | `lets anyone push funds to the holder, but nowhere else` |
| Old holder collecting after selling the NFT | Authorization reads the current owner on every call | `follows the NFT` |
| Sender clawing back already-streamed funds | `cancel` refunds only `deposited − streamed` and freezes the rest for the holder | `refunds the unstreamed part` |
| Donations or dust breaking accounting | Accounting never reads the contract's own balance | `is not affected by tokens sent directly` |
| Overflow in `deposited × elapsed` | `uint128 × uint40` fits in `uint256`; Solidity 0.8 checks the rest | fuzz + `math.test.ts` near `uint128` max |
| Rounding paying out more than was deposited | Integer division rounds down, so the vault can never owe more than it holds; the remainder streams at `endTime` | I1, I3 |

## Known, accepted risks

- **Block timestamps.** Validators can nudge `block.timestamp` by a few seconds. For streams lasting days or months this moves a negligible amount, and only between sender and recipient of the same stream.
- **Rebasing tokens.** A token whose balances shrink over time (negative rebase) would break solvency after deposit. Positive rebases leave unclaimed surplus in the vault. Neither is supported; use wrapped, non-rebasing versions.
- **Blocklisting tokens (USDC, USDT).** If the token issuer blocklists the holder, withdrawals to that address revert. The holder can still withdraw to another address or transfer the NFT.
- **No emergency stop.** Deliberate: no key can freeze user funds. A critical bug cannot be patched in place.

## Static analysis

Slither 0.11 runs in CI with `packages/contracts/slither.config.json` and fails on any finding of low severity or above. These detectors are excluded after review:

| Detector | Why it fires | Why it is accepted |
|---|---|---|
| `timestamp` | The unlock curve compares against `block.timestamp` | It is a time-based protocol; see "Block timestamps" above |
| `incorrect-equality` | `streamed == deposited` in `cancel`, `amount == 0` in `withdraw` | Both compare internal accounting, not balances an attacker can push to a value |
| `calls-loop` | `createBatch` calls the token inside a loop | The caller supplies the batch and pays for it; any revert rolls back the whole batch, which is intended |
| `low-level-calls` | `_symbolOf` reads the token's `symbol()` with `staticcall` | A view-only call with a gas cap whose result is validated and sanitised; a typed call would revert on tokens with a `bytes32` or missing symbol and break `tokenURI` |
| `costly-loop` | `nextStreamId++` inside the `createBatch` loop | One storage write per stream is inherent to minting one id per stream |

With those excluded, Slither reports 0 findings.

## Indexer

- **Reorgs.** Handled by block-hash ancestry checks and atomic rollback; tested with a real `evm_revert` fork.
- **RPC returning data from two forks in one batch.** Every log's `blockHash` is checked against a header fetched after `getLogs`; the batch is discarded on any mismatch.
- **Database pointed at the wrong deployment.** `indexer_state` stores chain id and contract; the indexer refuses to start on a mismatch.
- **API input.** All parameters are validated by JSON schema (addresses, unsigned integers, limits); queries are parameterised.
- **Credentials.** None are committed. The indexer takes its connection from `DATABASE_URL` or the standard `PG*` variables, Docker Compose reads the password from an untracked `.env`, and CI uses a throwaway trust-auth container or a password generated per run. gitleaks checks the tree on every push. The only key-like values the project ever touches are Hardhat's built-in development accounts, which live inside Hardhat itself and hold nothing.
- **The indexer is not a source of truth.** Anything that moves money should read the contract. The API is for display and analytics.
