# StreamVault

[![CI](https://github.com/BilalWarraich/streamvault/actions/workflows/ci.yml/badge.svg)](https://github.com/BilalWarraich/streamvault/actions/workflows/ci.yml)

**Token payment streams as transferable NFTs, plus a reorg-safe TypeScript indexer and REST API.**

A sender locks ERC-20 tokens in a stream that unlocks linearly over time, with an optional cliff. The stream is an ERC-721 token, so whoever holds the NFT is the recipient: the right to future salary, vesting or a grant can be transferred, sold or used as collateral. An off-chain indexer follows the contract's events into PostgreSQL, survives chain reorganisations, and serves the current state over HTTP.

Everything runs on a local Hardhat chain with test accounts. There is no testnet or mainnet config and no private key in this repository.

```
cp .env.example .env             # set a local Postgres password
docker compose up --build        # chain + deploy + seed + postgres + indexer
curl localhost:3000/streams      # four demo streams, already indexed
```

---

## Contents

- [What it does](#what-it-does)
- [Architecture](#architecture)
- [Smart contract](#smart-contract)
- [Indexer](#indexer)
- [API](#api)
- [Testing](#testing)
- [Running it](#running-it)
- [Design decisions](#design-decisions)
- [Honest limits](#honest-limits)
- [Repository layout](#repository-layout)

## What it does

| Use case | How |
|---|---|
| Payroll | `createBatch` opens one stream per employee in a single transaction. Pay accrues every second. |
| Vesting | A 4-year stream with a 1-year cliff, made irrevocable with `renounceCancelability`. |
| Freelance retainers | A cancelable stream: if the work stops, the sender cancels and gets back only what has not streamed yet. |
| Selling future income | Transfer the stream NFT. The new holder collects everything from then on. |

## Architecture

```mermaid
flowchart LR
  subgraph Chain["EVM chain (Hardhat, chainId 31337)"]
    V[StreamVault<br/>ERC-721 + escrow]
    T[ERC-20 token]
    V <-->|safeTransfer / safeTransferFrom| T
  end

  subgraph Indexer["Indexer service (Node 22, TypeScript)"]
    P[Poller<br/>getLogs in batches]
    R[Reorg detector<br/>block-hash ancestry]
    F[Fold<br/>pure reducer]
    A[REST API<br/>Fastify]
  end

  subgraph DB["PostgreSQL"]
    E[(events<br/>append-only log)]
    B[(blocks<br/>hashes)]
    S[(streams<br/>read model)]
  end

  V -- "StreamCreated / Withdrawn /<br/>Canceled / Transfer" --> P
  P --> R
  R -- "rollback + refold" --> E
  P -- "one DB transaction per batch" --> E & B
  E --> F --> S
  A --> S
  A -- "latest block timestamp" --> Chain
  Client((client)) --> A
```

Writes go to the chain. Reads go to the API. The event log in Postgres is the source of truth for the off-chain side; the `streams` table is a projection that can be thrown away and rebuilt from it.

## Smart contract

[`packages/contracts/contracts/StreamVault.sol`](packages/contracts/contracts/StreamVault.sol), Solidity 0.8.24, OpenZeppelin 5.

```
streamed(t) = 0                                        if t < cliff
            = deposited                                if t >= end or canceled
            = deposited * (t - start) / (end - start)  otherwise
withdrawable(t) = streamed(t) - withdrawn
```

| Function | Who | What |
|---|---|---|
| `create(params)` | anyone with tokens | Locks tokens, mints the stream NFT to the recipient. |
| `createBatch(params[])` | anyone | Many streams, all or nothing. |
| `createWithPermit(params, sig)` | anyone | EIP-2612: no separate `approve` transaction. |
| `withdraw(id, to, amount)` | NFT holder or approved operator; anyone if `to` is the holder | Pays out streamed tokens. |
| `withdrawMax(id, to)` | same | Pays out everything available. |
| `withdrawMultiple(ids, to)` | same, checked per stream | Sweeps everything available from many streams in one transaction; streams with nothing available are skipped. |
| `cancel(id)` | sender, if cancelable | Refunds the unstreamed part; the streamed part stays with the recipient. |
| `renounceCancelability(id)` | sender | One-way: the stream can never be canceled. |
| `burn(id)` | holder | Burns the NFT once the stream is fully paid out. History stays readable. |
| `tokenURI(id)` | view | On-chain metadata: JSON with an SVG card showing progress, status and amounts, so wallets can display a stream with no server. |

Storage is packed into three slots per stream. Gas from the test suite (optimizer on, 10,000 runs):

| Call | Average gas |
|---|---|
| `create` | ~185k (first stream for an address costs more) |
| `createBatch` of 3 | ~427k (~142k each) |
| `withdraw` | ~76k |
| `withdrawMultiple` of 3 / 10 | ~95k / ~232k (vs ~172k / ~574k as separate `withdrawMax` calls) |
| `cancel` | ~64k |
| `renounceCancelability` | ~30k |

Security properties and the threat model are in [docs/SECURITY.md](docs/SECURITY.md); design trade-offs are in [docs/DESIGN.md](docs/DESIGN.md).

## Indexer

[`packages/indexer`](packages/indexer), TypeScript, ethers v6, `pg`, Fastify.

Each loop iteration (`Indexer.syncOnce`) does exactly one of two things:

1. **Detect a reorg.** Compare the hash we stored for our last indexed block with the chain's hash at that height. If they differ, walk back through stored hashes until one matches. That block is the common ancestor. In one transaction: delete events and blocks above it, then re-fold every stream those events touched.
2. **Index the next batch.** `getLogs` for up to `BATCH_SIZE` blocks, stopping `CONFIRMATIONS` blocks behind the head. Then fetch headers for the first block, every block with logs, and the last block, and check that each log's `blockHash` matches its header and that the first block's `parentHash` is our stored tip. If anything moved, throw the batch away and retry. Otherwise commit blocks, events, re-folded streams and the new cursor in a single transaction.

Because every step commits atomically and event inserts are idempotent (`PRIMARY KEY (block_number, log_index)`), the process can be killed at any moment and restarted without losing or duplicating anything.

The read model is a **pure fold** over each stream's events ([`reducer.ts`](packages/indexer/src/reducer.ts)). There is one code path for "new events arrived" and "a reorg removed events": re-fold the affected streams. That is what makes rollback simple and testable.

Amounts are computed at request time with an exact TypeScript mirror of the contract's integer math ([`math.ts`](packages/indexer/src/math.ts)), against the chain's latest block timestamp rather than the wall clock.

Configuration (environment variables):

| Variable | Default | Meaning |
|---|---|---|
| `RPC_URL` | `http://127.0.0.1:8545` | JSON-RPC endpoint |
| `DATABASE_URL` or `PGHOST`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` | | Postgres connection. There is no default with a password in it, so no credential lives in the code. |
| `DEPLOYMENT_FILE` | | JSON written by the deploy script; provides address and start block |
| `VAULT_ADDRESS`, `START_BLOCK` | | Instead of `DEPLOYMENT_FILE` |
| `CONFIRMATIONS` | `2` | Blocks to stay behind the head |
| `BATCH_SIZE` | `2000` | Max blocks per `getLogs` |
| `REORG_WINDOW` | `128` | How many event-less block hashes to keep for ancestor search |
| `POLL_INTERVAL_MS` | `1000` | Sleep when caught up |
| `PORT` | `3000` | API port |

## API

All amounts are decimal strings in the token's smallest unit (they can exceed 2^53). Each stream also carries the token's `tokenSymbol` and `tokenDecimals`, read from the token once and cached, and a `formatted` copy of the amounts scaled by those decimals. Tokens without standard metadata get `null` rather than a guessed 18 decimals. `?at=<unix seconds>` pins the time used for `streamed` and `withdrawable`.

The full reference is generated from the route schemas: open **`localhost:3000/docs`** for an interactive page, fetch `/openapi.json`, or read [docs/openapi.json](docs/openapi.json). The same schemas serialize every response, so the documentation can't drift from what the API returns, and a test fails if the committed spec is stale.

| Endpoint | Returns |
|---|---|
| `GET /health` | indexed block, chain head, lag; 503 if the chain or DB is unreachable |
| `GET /metrics` | Prometheus text: indexed block, head, events, batches, reorgs |
| `GET /streams?sender=&recipient=&token=&limit=&after=` | keyset-paginated list |
| `GET /streams/:id` | one stream with `streamed`, `withdrawable`, `status`, token metadata |
| `GET /streams/:id/events` | its event history |
| `GET /accounts/:address/incoming` | per-token totals of everything an address receives |
| `GET /events/live` | Server-Sent Events: every committed event, plus `reorg` notices |
| `GET /streams/:id/live` | the same, for one stream only |

```jsonc
// GET /streams/2
{
  "id": "2",
  "sender": "0x7099…79c8",
  "recipient": "0x90f7…b906",
  "tokenSymbol": "mUSDC",
  "tokenDecimals": 6,
  "deposited": "1516676697",   // frozen at the streamed amount when canceled
  "withdrawn": "0",
  "streamed": "1516676697",
  "withdrawable": "1516676697",
  "formatted": { "deposited": "1516.676697", "withdrawn": "0", "streamed": "1516.676697", "withdrawable": "1516.676697" },
  "status": "canceled",
  "createdBlock": 5,
  "updatedBlock": 9
}
```

### Live updates

The live endpoints are [Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html), so a browser needs nothing but `new EventSource(url)`. The indexer publishes only after a batch has committed to Postgres, so a client never hears about an event that a crash could still lose.

```
$ curl -N localhost:3000/streams/1/live
event: hello
data: {"indexedBlock":10}

id: 12:3
event: event
data: {"kind":"Withdrawn","streamId":"1","blockNumber":12,"logIndex":3,"txHash":"0x…","args":{"streamId":"1","to":"0x3c44…93bc","amount":"6173"}}

event: reorg
data: {"ancestor":11,"depth":2,"streams":["1"]}
```

A `reorg` frame means events after `ancestor` were rolled back and the listed streams were rebuilt: re-fetch them with `GET /streams/:id`. A comment line every 15 seconds keeps proxies from closing idle connections.

## Testing

```
npm test                          # everything (needs Postgres for the indexer suite)
npm test -w packages/contracts    # contracts only, no services needed
```

**Contracts (Hardhat, 46 tests, 100% line coverage of the protocol contracts)**

- Unit tests for every function and every custom error, including schedule edge cases (cliff at start, cliff at end, zero duration).
- The unlock curve is checked against a reference formula at 40 seeded random timestamps with an awkward amount, so rounding errors surface.
- **Stateful invariant fuzzing**: a seeded random walk of creates, withdrawals, batch withdrawals, cancels, NFT transfers, renounces and time jumps across several senders and holders. After every step it checks solvency (vault balance equals the sum of `deposited - withdrawn`), `withdrawn <= streamed <= deposited`, agreement with the reference formula, and conservation of total tokens. Failures print the seed and the last actions so they reproduce. `FUZZ_RUNS`, `FUZZ_STEPS` and `FUZZ_SEED` widen the search; CI runs 8 × 80 steps.
- Metadata tests decode `tokenURI` at every stage of a stream's life, including a stream canceled before it started (nothing left to divide by), a token whose symbol tries to inject JSON and `<script>` into the SVG, and a legacy token with a `bytes32` symbol.
- Attack tests: a malicious token that re-enters `withdraw` and `cancel` from inside a transfer (blocked by the guard), a fee-on-transfer token (rejected), a front-run permit (still succeeds), direct token donations (ignored by accounting).

**Indexer (node:test, 42 tests)**

- Unit: the reducer, the math mirror (including values near `uint128` max), and a check that the indexer's event signatures still match the compiled contract ABI.
- Integration against a real Hardhat node and a real Postgres (a fresh database per suite):
  - the read model equals `getStream` and `ownerOf` on-chain after a full lifecycle,
  - the TypeScript math equals the contract's view functions at 25 random block timestamps,
  - **a real reorg**: index a fork, `evm_revert` to a snapshot, build a different, longer fork, and check that orphaned events are gone and every remaining row exists on the canonical chain,
  - confirmations delay indexing as configured; restarts do not duplicate events; a database bound to another contract is refused,
  - API filtering, pagination, validation and the Prometheus endpoint,
  - token metadata for a standard 6-decimals token and for a legacy token with a `bytes32` symbol and no `decimals()`,
  - every JSON response validated with Ajv against the schema its OpenAPI entry documents, and the committed `docs/openapi.json` compared with a freshly generated one,
  - the live feeds over real HTTP: ordering, per-stream filtering, reorg notices from a real fork, and that disconnected clients are unsubscribed.

**Static analysis**: Slither runs in CI and fails on any finding at low severity or above. The few detectors that are excluded, and why, are listed in [docs/SECURITY.md](docs/SECURITY.md#static-analysis).

**Secrets**: gitleaks scans the tree in CI. No credentials are committed: the compose file reads the database password from an untracked `.env`, and CI generates a random one per run.

**End to end**: CI builds the Docker images, runs `docker compose up`, and checks through the API that the seeded streams were indexed correctly.

## Running it

### With Docker

```
cp .env.example .env    # then set POSTGRES_PASSWORD to anything
docker compose up --build
```

| Service | Port |
|---|---|
| Hardhat node | 8545 |
| Postgres | 5432 |
| API | 3000 |

The deployer seeds four streams: a payroll batch of three (one withdrawn from, one canceled, one transferred to another holder) and a 4-year vesting grant with a 1-year cliff.

### Without Docker

Needs Node 22 and a local Postgres. Point the indexer at it with `DATABASE_URL` or the standard `PG*` variables.

```
npm ci
npm run build -w packages/contracts

# terminal 1
npm run node -w packages/contracts

# terminal 2
npm run deploy:local -w packages/contracts
npm run seed:local -w packages/contracts
export PGHOST=127.0.0.1 PGUSER=postgres PGDATABASE=streamvault PGPASSWORD=...   # your local Postgres
DEPLOYMENT_FILE=packages/contracts/deployments/localhost.json CONFIRMATIONS=0 npm run dev -w packages/indexer
```

## Design decisions

**Streams are NFTs.** Recipient rights become a standard, composable asset. Wallets display it, marketplaces can trade it, lending protocols can take it as collateral. The cost is the mint on create: two extra storage writes (owner and balance).

**`_mint`, not `_safeMint`.** `_safeMint` calls `onERC721Received` on contract recipients, which hands control to arbitrary code in the middle of `create` and lets a recipient refuse a stream. Payroll should not fail because one recipient is a contract that does not implement the hook.

**Anyone can withdraw *to the holder*.** Keepers, the sender or a relayer can push funds to the recipient without being trusted. Only the holder or an approved operator can choose a different destination.

**Fee-on-transfer tokens are rejected, not supported.** Measuring the balance delta and recording what actually arrived would work for deposits, but such tokens also take fees on the way out, so the last withdrawals would fail. Refusing them at the door keeps the solvency invariant simple and provable.

**`createWithPermit` swallows permit failures.** Permit signatures are visible in the mempool, so an attacker can submit them first. A naive implementation would then revert and block the user. Wrapping the permit in `try/catch` and letting `transferFrom` be the real check removes that griefing vector.

**No admin, no pause, no upgrades.** Nobody can freeze or seize funds. The trade-off is that a bug cannot be patched in place; the mitigation is a small surface, tests, invariants and static analysis.

**Event log as source of truth off-chain.** Storing raw events and folding them into a projection makes reorg handling a delete followed by a re-fold, with one code path. Updating rows in place would need an undo log for every change.

**Confirmations *and* reorg detection.** Confirmations make reorgs rare at the indexed height; hash checks make them safe when they happen anyway. Either alone is not enough.

**Chain time, not wall-clock time.** The API asks the chain for the latest block timestamp, which is exactly what the contract would use. On a local chain with time travel the two can differ by months.

**solc-js pinned in npm.** The compiler comes from `package-lock.json` instead of a download at build time, so builds are reproducible and work in offline Docker builds. Compilation is a little slower.

## Honest limits

- **Not audited.** Do not use it with real funds.
- **Linear curve only.** No exponential, stepped or custom unlock curves.
- **One contract, one chain per database.** The indexer refuses a database that tracks another deployment. Multi-chain would mean partitioning every table by chain id.
- **Polling, not subscriptions.** The indexer polls the chain with `getLogs`, which is simple and robust; WebSocket subscriptions would cut latency at the cost of reconnect and gap-filling logic.
- **Live feeds don't replay.** Each frame has an id, but the server ignores `Last-Event-ID`, so a client that reconnects re-syncs through the normal GET endpoints. The feed lives in one process; several API replicas would need a shared bus such as Postgres `LISTEN/NOTIFY` or Redis.
- **Reorg window.** Event-less block hashes older than `REORG_WINDOW` are pruned. A reorg deeper than that falls back to re-indexing from the deploy block: correct, but slow on a long chain.
- **Refold cost.** Each touched stream is re-folded from all its events. Streams have few events so this is cheap here; a high-churn contract would want incremental updates plus snapshots.
- **Token metadata is read once.** Symbol, name and decimals are cached the first time a token appears. A token that changes its metadata later (rare, but possible with upgradeable tokens) keeps the old values.
- **Metadata shows raw amounts.** The SVG card prints integer token units, not decimals-adjusted values, to keep rendering cheap and free of extra external calls.

## Repository layout

```
packages/
  contracts/
    contracts/StreamVault.sol       the protocol
    contracts/StreamSVG.sol         on-chain NFT metadata (JSON + SVG)
    contracts/mocks/                permit token, fee token, re-entrant attacker, legacy token
    test/StreamVault.test.ts        unit and attack tests
    test/invariants.test.ts         seeded stateful fuzzing
    scripts/deploy.ts, seed.ts      local-only deploy (refuses any chainId but 31337)
    slither.config.json
  indexer/
    src/indexer.ts                  batching, reorg detection, atomic commits
    src/reducer.ts                  pure fold: events to stream state
    src/math.ts                     contract math mirrored in TypeScript
    src/db.ts                       migrations, event log, projection
    src/api.ts                      Fastify routes
    src/tokens.ts                   ERC-20 metadata reads and amount formatting
    src/live.ts                     in-process bus and SSE framing for live updates
    src/schemas.ts                  response schemas (serialization + OpenAPI)
    scripts/export-openapi.ts       writes docs/openapi.json
    migrations/001_init.sql, 002_tokens.sql
    test/unit/, test/integration/
docker-compose.yml
docker/contracts.Dockerfile
docs/SECURITY.md
docs/DESIGN.md
docs/openapi.json
.github/workflows/ci.yml
```

## License

MIT
