/**
 * Ordered, append-only list of schema migrations.
 *
 * Rules (enforced by the runner + tests):
 *  - Never edit a migration that has shipped: its checksum is stored and the
 *    runner refuses to start if it changes.
 *  - Prefer additive "expand" migrations (new nullable/defaulted columns, new
 *    tables). Destructive "contract" steps ship only after no running code
 *    reads the old shape.
 */
export interface Migration {
  id: number;
  name: string;
  sql: string;
}

export const migrations: Migration[] = [
  {
    id: 1,
    name: 'initial_schema',
    sql: `
CREATE TABLE ledger_accounts (
  id             INTEGER PRIMARY KEY,
  code           TEXT NOT NULL,
  currency       TEXT NOT NULL,
  normal_balance TEXT NOT NULL CHECK (normal_balance IN ('debit', 'credit')),
  UNIQUE (code, currency)
);

CREATE TABLE journal_entries (
  id          TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  ref_type    TEXT NOT NULL,
  ref_id      TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE journal_lines (
  id         INTEGER PRIMARY KEY,
  entry_id   TEXT NOT NULL REFERENCES journal_entries(id),
  account_id INTEGER NOT NULL REFERENCES ledger_accounts(id),
  direction  TEXT NOT NULL CHECK (direction IN ('debit', 'credit')),
  amount     INTEGER NOT NULL CHECK (amount > 0),
  currency   TEXT NOT NULL
);
CREATE INDEX journal_lines_entry ON journal_lines(entry_id);
CREATE INDEX journal_lines_account ON journal_lines(account_id);

-- The ledger is append-only: corrections are new reversing entries.
CREATE TRIGGER journal_entries_no_update BEFORE UPDATE ON journal_entries
BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
CREATE TRIGGER journal_entries_no_delete BEFORE DELETE ON journal_entries
BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
CREATE TRIGGER journal_lines_no_update BEFORE UPDATE ON journal_lines
BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;
CREATE TRIGGER journal_lines_no_delete BEFORE DELETE ON journal_lines
BEGIN SELECT RAISE(ABORT, 'journal is append-only'); END;

CREATE TABLE payment_intents (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  id              TEXT NOT NULL UNIQUE,
  amount          INTEGER NOT NULL CHECK (amount > 0),
  currency        TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN
                    ('requires_payment_method', 'processing', 'succeeded', 'failed', 'canceled')),
  payment_method  TEXT,
  amount_refunded INTEGER NOT NULL DEFAULT 0
                    CHECK (amount_refunded >= 0 AND amount_refunded <= amount),
  failure_code    TEXT,
  description     TEXT,
  version         INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE refunds (
  seq               INTEGER PRIMARY KEY AUTOINCREMENT,
  id                TEXT NOT NULL UNIQUE,
  payment_intent_id TEXT NOT NULL REFERENCES payment_intents(id),
  amount            INTEGER NOT NULL CHECK (amount > 0),
  currency          TEXT NOT NULL,
  reason            TEXT,
  status            TEXT NOT NULL CHECK (status IN ('succeeded')),
  created_at        INTEGER NOT NULL
);
CREATE INDEX refunds_payment_intent ON refunds(payment_intent_id);

CREATE TABLE idempotency_keys (
  key             TEXT PRIMARY KEY,
  request_method  TEXT NOT NULL,
  request_path    TEXT NOT NULL,
  request_hash    TEXT NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('in_progress', 'completed')),
  response_status INTEGER,
  response_body   TEXT,
  locked_until    INTEGER,
  created_at      INTEGER NOT NULL
);

CREATE TABLE events (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  id         TEXT NOT NULL UNIQUE,
  type       TEXT NOT NULL,
  data       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE webhook_endpoints (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  id          TEXT NOT NULL UNIQUE,
  url         TEXT NOT NULL,
  secret      TEXT NOT NULL,
  api_version TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

-- Transactional outbox: rows are written in the same transaction as the
-- state change that caused them, and a dispatcher delivers them later.
CREATE TABLE webhook_deliveries (
  seq                  INTEGER PRIMARY KEY AUTOINCREMENT,
  id                   TEXT NOT NULL UNIQUE,
  event_id             TEXT NOT NULL REFERENCES events(id),
  endpoint_id          TEXT NOT NULL REFERENCES webhook_endpoints(id),
  payload              TEXT NOT NULL,
  status               TEXT NOT NULL CHECK (status IN ('pending', 'in_flight', 'delivered', 'dead')),
  attempts             INTEGER NOT NULL DEFAULT 0,
  next_attempt_at      INTEGER NOT NULL,
  lease_expires_at     INTEGER,
  last_error           TEXT,
  last_response_status INTEGER,
  delivered_at         INTEGER,
  created_at           INTEGER NOT NULL
);
CREATE INDEX webhook_deliveries_due ON webhook_deliveries(status, next_attempt_at);
`,
  },
  {
    // Expand step for API version 2026-11-01 (structured last_payment_error).
    // Nullable, so code that does not know about it keeps working.
    id: 2,
    name: 'add_payment_intent_failure_message',
    sql: `ALTER TABLE payment_intents ADD COLUMN failure_message TEXT;`,
  },
  {
    // Feature flags + the per-payment fee decision. The decision is stored on
    // the payment at creation so flipping the flag never changes how an
    // in-flight payment is accounted for.
    id: 3,
    name: 'feature_flags_and_fees',
    sql: `
CREATE TABLE feature_flags (
  key             TEXT PRIMARY KEY,
  rollout_percent INTEGER NOT NULL CHECK (rollout_percent BETWEEN 0 AND 100),
  updated_at      INTEGER NOT NULL
);
INSERT INTO feature_flags (key, rollout_percent, updated_at) VALUES ('ledger_fees', 0, 0);
ALTER TABLE payment_intents ADD COLUMN fee_bps INTEGER NOT NULL DEFAULT 0 CHECK (fee_bps BETWEEN 0 AND 10000);
ALTER TABLE payment_intents ADD COLUMN fee_amount INTEGER NOT NULL DEFAULT 0 CHECK (fee_amount >= 0);
`,
  },
];
