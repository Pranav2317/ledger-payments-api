## What and why

## Risk and rollout
- [ ] Schema change is additive (expand) or the contract step is a separate, later PR
- [ ] Response shape changes go behind a new `Ledger-Version`, with a downgrade transform
- [ ] Behaviour changes are behind a flag that is decided once per object and stored
- [ ] Money paths post balanced entries via `postEntry` inside the same transaction
- [ ] New events are emitted with `emitEvent` inside the same transaction

## How it was verified
- [ ] `npm test` (state machine, idempotency, ledger properties, webhooks)
- [ ] `npm run check:invariants` against a copy of production data
