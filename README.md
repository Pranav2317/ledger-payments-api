# Ledger Payments API

A payments backend in TypeScript where correctness comes first. It has a payment-intent state machine, idempotent POSTs, a double-entry ledger, and signed webhooks sent from a transactional outbox. Every guarantee is covered by tests, and the core money rules are checked with property-based tests.

**Why:** a payments API is only useful if it is reliable. A retried request must never charge twice, every amount of money must be accounted for, and a deploy must never change how an existing payment is handled. This project builds each of those guarantees on a small scale and tests that they hold.

- Node 24 · Fastify 5 · SQLite through the built-in `node:sqlite` module, with real `BEGIN IMMEDIATE` transactions · zod · Vitest · fast-check
- No external services and no API keys. Card processing uses a deterministic mock.

## Quick start

```bash
npm install
npm run demo        # self-contained walkthrough over real HTTP (in-memory DB)
npm run dev         # API on :4000 + webhook dispatcher + local signature-verifying receiver on :4100
npm test            # 79 tests
npm run build       # tsc -> dist/
```

`npm run demo` takes you through these steps:

1. Register a webhook endpoint.
2. Create a payment and retry the same request. The retry returns the stored response.
3. Reuse that key with a different body. The API returns a 409.
4. Send two identical confirms at the same moment. The processor is charged once.
5. Try to cancel a succeeded payment. This is an illegal transition and is rejected.
6. Make a partial refund, attempt an over-refund, then refund the remainder.
7. Decline a card and read the result under two API versions.
8. Take a EUR payment with the fee flag on, and page through payments with a cursor.
9. Deliver webhooks while the receiver is down for 2 attempts. The deliveries retry with backoff, then succeed.
10. Send a forged webhook and a replayed one. The receiver rejects both.
11. Print the ledger balances and the invariant report.

Other commands:

| Command | What it does |
|---|---|
| `npm run migrate` / `npm run migrate:status` | apply / list schema migrations |
| `npm run flags -- ledger_fees 10` | roll the `ledger_fees` flag out to 10% of new payments (`0` = kill switch) |
| `npm run check:invariants` | run every ledger invariant against `DATABASE_PATH`. Exits non-zero on violation, so it can gate a deploy |
| `WEBHOOK_SECRET=whsec_... npm run receiver` | standalone webhook receiver |
| `npm start` | run the compiled server (`npm run build` first) |

Configuration is read from env vars or a `.env` file. See [.env.example](.env.example).

## Architecture

```mermaid
flowchart LR
  C[Client] -->|POST + Idempotency-Key<br/>Ledger-Version| H

  subgraph API[Fastify process]
    H[hooks: request id, version,<br/>idempotency claim/replay] --> R[routes + zod validation]
    R --> S[PaymentService]
    S --> SM[state machine<br/>pure transition table]
    S --> P[(processor<br/>mock)]
    D[WebhookDispatcher<br/>lease, backoff, dead-letter]
  end

  subgraph DB[SQLite - one transaction per state change]
    PI[payment_intents / refunds]
    L[journal_entries + journal_lines<br/>append-only]
    E[events + webhook_deliveries<br/>outbox]
    K[idempotency_keys]
  end

  S -- "tx: status change + ledger entry + events" --> PI & L & E
  H --> K
  D -- claim due rows --> E
  D -- "HMAC-SHA256 t=..,v1=.." --> W[Webhook receiver<br/>verify, window, dedupe]
```

**Confirming a payment** runs as two short transactions around the call to the processor:

```
tx1: requires_payment_method -> processing      (+ payment_intent.processing event)   COMMIT
     await processor.authorize(...)              (no DB lock held during network I/O)
tx2: processing -> succeeded | failed            (+ balanced journal entry, + event)   COMMIT
```

If the processor call throws (timeout, connection reset), the outcome is **unknown**. The payment stays `processing` until the processor reports a result (`/v1/test_helpers/.../settle` simulates that callback). The system never guesses.

### Layout

```
src/
  app.ts                 Fastify wiring: request ids, versioning, idempotency hooks, error handler
  domain/                state-machine.ts (transition table), money.ts (minor units, fees), ids.ts
  payments/              service.ts (all money-moving operations), processor.ts (mock), resources.ts
  ledger/                ledger.ts (validate + post balanced entries), invariants.ts (checks)
  idempotency/           idempotency.ts (claim / replay / release keys)
  webhooks/              signing.ts, outbox.ts, dispatcher.ts, receiver.ts
  db/                    connection.ts (tx helper), migrations.ts, migrate.ts (checksummed runner)
  api-versions.ts        date-based versions + downgrade transforms
  flags.ts               percentage rollout with deterministic bucketing
  routes/                thin HTTP handlers
scripts/                 demo, migrate, flags, check-invariants
tests/                   one file per guarantee (see below)
openapi.yaml             API contract (a test fails if a route is missing from it)
```

## Features

### Payment-intent state machine
`src/domain/state-machine.ts` is a pure transition table. Anything not listed in it is rejected with `409 payment_intent_unexpected_state`.

```
requires_payment_method --confirm--> processing --processor_succeeded--> succeeded
requires_payment_method --cancel---> canceled      processing --processor_failed--> failed
```

Refunds do not change the status. They are allowed only from `succeeded` and are tracked through `amount_refunded`. The database backs this up: a `CHECK (amount_refunded <= amount)` constraint, and an optimistic `version` column on every update.

### Idempotency keys (every POST)
- The key is claimed atomically under SQLite's write lock before the handler runs.
- The request hash is SHA-256 of the method, the path and the **canonical** JSON body, so the order of keys in the body does not matter.
- Same key with the same request: the API replays the stored status and the stored bytes, with `Idempotent-Replayed: true`.
- Same key with a different method, path or body: `409 idempotency_key_reused`.
- Same key while the first request is still running: `409 idempotency_request_in_progress`. The tests fire 5 concurrent confirms and 20 concurrent creates and check that the processor is called **once** and exactly one row is created.
- 4xx answers are stored and replayed, so a retry cannot change the answer. A 5xx releases the key so the client can retry.
- If a process crashes mid-request, its lock expires after a TTL and the next retry takes over.

### Double-entry ledger
- Amounts are integers in minor units, with a per-currency exponent (JPY 0, KWD 3).
- Accounts are `processor_receivable` (asset), `merchant_balance` (liability) and `fee_revenue`, one of each per currency.
- An entry must balance **per currency**. 100 USD of debits cannot be offset by 100 EUR of credits, because there is no implicit FX.
- `postEntry` refuses to run outside a transaction. This means a ledger write always commits or rolls back together with the state change it records.
- SQLite triggers make the journal **append-only**: `UPDATE` and `DELETE` abort. Corrections are made with new reversing entries.
- `GET /v1/ledger/invariants` and `npm run check:invariants` run six checks:
  - the trial balance holds per currency
  - every entry balances
  - no line posts into an account of a different currency
  - refund totals match each payment
  - every succeeded payment has exactly one capture entry
  - ledger balances match figures re-derived independently from the payments and refunds tables

### Signed webhooks from an outbox
- Events and per-endpoint delivery rows are written **in the same transaction** as the state change. A delivery therefore cannot exist for a change that rolled back, and a committed change cannot be left without one.
- Signature header: `Ledger-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "t.body")>`.
  - The MAC covers the timestamp, so an attacker cannot re-date a captured request.
  - Receivers enforce a ±300 s window.
  - Several `v1=` values are allowed, so secrets can be rotated without downtime.
  - Comparison is constant-time.
- The dispatcher claims due rows with a **lease**. Two workers never send the same row at the same time, and a crashed worker's rows are picked up again once the lease expires.
- Failed deliveries back off as `base * 2^(n-1)` with ±10% jitter, capped. After `maxAttempts` the delivery moves to `dead`. `POST /v1/webhook_deliveries/:id/retry` re-drives it.
- Payload bytes are rendered once, in the endpoint's pinned API version, so every retry sends identical bytes.
- Delivery is at-least-once. The sample receiver (`src/webhooks/receiver.ts`) shows the consumer side:
  1. verify the **raw** body
  2. check the timestamp window
  3. deduplicate on event id
  4. return a 2xx response

### API surface
- Errors share one shape, `{ error: { type, code, message, param?, request_id } }`. Unknown body parameters are rejected rather than ignored.
- Every response carries a `Request-Id` header. Logs are structured JSON from pino and carry the same `request_id`, and the server never trusts a request id supplied by the client.
- Lists use cursor pagination with an opaque `next_cursor`. A test checks that inserting rows while a client pages does not skip or duplicate items.
- The full contract is in [openapi.yaml](openapi.yaml).

## Safe production changes: the rollout story

This project ships one example change: a structured `last_payment_error`, plus a platform fee behind a flag. That change uses each of the mechanisms below.

**1. Schema: expand, then contract.**
- Migrations are an ordered, append-only list (`src/db/migrations.ts`). Each one runs in its own transaction, and its SHA-256 checksum is stored.
- The runner refuses to start in three cases: an applied migration was **edited**, the database has a migration this build does not know about (old code against a newer schema), or the migration ids contain duplicates.
- A migration that fails rolls back completely. A test checks that no half-created table is left behind.
- Migrations 002 and 003 only *add* nullable or defaulted columns, so the previous release keeps working against the new schema. A "contract" step, such as dropping a column, would ship as a separate later release, after no running code reads the old column.

**2. API: date-based versions with downgrade transforms.**
- Handlers always build the latest shape. `src/api-versions.ts` holds a list of changes, and each change knows how to *downgrade* a resource to the previous version.
- Version `2026-11-01` replaced `failure_code: "card_declined"` with `last_payment_error: { code, message }`. Clients on `2026-06-01` (the server default) see no change until they send `Ledger-Version: 2026-11-01`.
- Webhook endpoints are pinned to the version they were created with.
- An unknown version is rejected rather than guessed.

**3. Behaviour: a percentage flag, decided once per object.**
- `ledger_fees` buckets each payment deterministically, using `sha256(flag:id) % 100`.
- The decision (`fee_bps`) is **stored on the payment when it is created**. Flipping the flag, or hitting the kill switch (`npm run flags -- ledger_fees 0`), only affects new payments. A payment that is already in flight is accounted for the way it started. A test covers this.

**4. Verify after each step.** The invariant check returns a non-zero exit code or HTTP 500 on any violation. It is read-only, so it can run after every deploy and on a schedule.

A suggested sequence for a change like this:

| Step | Action | Rollback |
|---|---|---|
| 1 | Deploy migration 002/003 (additive only). Run `check:invariants`. | Old code still runs on the new schema |
| 2 | Deploy code that writes the new columns and supports the new version. Default version unchanged. | Redeploy the previous build |
| 3 | Ramp the flag through 1% → 10% → 50% → 100%, watching error rates, dead-letter count and invariants | `flags -- ledger_fees 0` (new payments only, existing ones unaffected) |
| 4 | Announce `2026-11-01`. Clients opt in per request or per endpoint | Clients keep sending the old version |
| 5 | Much later, a contract migration removes anything unused | n/a |

[.github/pull_request_template.md](.github/pull_request_template.md) turns this into a review checklist. [.github/workflows/ci.yml](.github/workflows/ci.yml) runs the type check, the tests and the demo on every pull request.

## Tests

79 tests in 7 files. The whole suite took about 5 s locally (Vitest reported 5.29 s on the last run).

| File | What it proves |
|---|---|
| `state-machine.test.ts` | All 20 (status × event) pairs: legal ones reach the right state and the rest return 409. Property: random event sequences never leave a terminal state |
| `idempotency.test.ts` | Missing key, byte-identical replay, key order in the body ignored, reuse with a different body or path → 409, business errors replayed. **5 concurrent duplicate confirms → 1 processor call. 20 concurrent creates → 1 row.** Two confirms with different keys → state machine allows one. Stale-lock takeover, release on 5xx, purge |
| `ledger.test.ts` | Entry validation (including no cross-currency balancing). **fast-check:** `validateEntry` accepts an entry iff it balances per currency. **Model-based property test:** 150 random sequences of create/confirm/settle/cancel/refund/flag operations across 6 currencies. After each sequence, the service accepted exactly the operations the model says are legal, every invariant holds, and receivable balances equal the model. Append-only triggers. The invariant checker *detects* corruption written behind the service layer |
| `webhooks.test.ts` | Valid, tampered, wrong-secret, re-timestamped and malformed signatures. Replay window in both directions. Secret rotation. Property: any 1-char change breaks the MAC. Exact retry schedule (1s, 2s, 4s … cap) and jitter bounds. Dispatcher → dead letter → re-drive. Leases. Outbox rollback. End to end over real HTTP to the receiver, including deduplication |
| `migrations.test.ts` | Fresh apply and no-op re-run. Upgrade from an old schema with existing rows. Edited migration, unknown migration, duplicate ids and failing migration are each refused or rolled back |
| `api.test.ts` | Uniform error shape with request id. Pagination with concurrent inserts. Version rendering for single objects, lists and webhooks. Flag bucketing and the sticky fee decision. Processor timeout leaves the payment `processing`. Refund edge cases |
| `openapi.test.ts` | Every registered route is documented in `openapi.yaml` |

As a sanity check on the tests themselves, I disabled the per-currency balance check in `validateEntry`, and separately the in-progress check in the idempotency store. The relevant tests failed in both cases (3 and 2 failures), and I then restored the code.

## Design decisions and trade-offs

- **SQLite + `node:sqlite` with synchronous transactions.**
  - Gains: real ACID transactions with zero setup, and a write lock held for microseconds.
  - Rule: a transaction must never span an `await`, and `tx()` throws if its callback returns a promise. That rule is also why confirm is split into two transactions around the processor call.
  - Cost: one writer at a time. On Postgres the same design would use `SELECT … FOR UPDATE` and `SKIP LOCKED` for the outbox.
- **The idempotency key is required on every POST**, not optional. This is stricter than many APIs, but it removes a whole class of "I retried and got charged twice" bugs.
- **4xx responses are stored and replayed, 5xx responses are not.** A deterministic rejection should stay rejected. A 5xx means "unknown", so the key is released for a retry.
- **The platform keeps its fee on refunds.** The merchant balance funds the whole refund, as card networks typically do. With this model, `merchant_balance` can go negative after a full refund of a fee-bearing payment. That is correct: the merchant then owes the platform.
- **Refunds succeed synchronously** against the mock. A real system would add a `pending` refund status and settle it asynchronously, the way confirm works.
- **One process runs both the API and the dispatcher** for simplicity. Because claiming is lease-based, extra dispatcher processes can be added without double-sending.
- **The handler builds the latest shape and older versions are produced by transforms.** Business logic never forks per version. The cost is that each breaking change needs a correct downgrade function, so each one gets a test.

## Known limitations / what's next

- **Gap between the last transaction and storing the key.** The idempotency response is stored just *after* the handler's final transaction. A crash in that window leaves the key locked until the TTL expires, and a retry then gets the state-machine error instead of the original response. The fix is to store the response inside the final business transaction.
- **No authentication or multi-tenancy.** Idempotency keys are global rather than scoped per API key, and there is a single merchant.
- **No payouts, disputes or FX conversion.** Multi-currency is supported, but amounts are never converted between currencies.
- **The idempotency key purge (`purgeOlderThan`) is not scheduled.**
- **Webhook endpoints cannot be updated or deleted through the API.**
- **Request logs come from Fastify's defaults.** A production setup would redact headers and add latency histograms.

## License

MIT
