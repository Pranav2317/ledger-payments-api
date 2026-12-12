import { all, type Db } from '../db/connection.js';
import { balances } from './ledger.js';

export interface InvariantCheck {
  name: string;
  ok: boolean;
  description: string;
  violations: unknown[];
}

export interface InvariantReport {
  ok: boolean;
  checks: InvariantCheck[];
  balances: ReturnType<typeof balances>;
}

function check(name: string, description: string, violations: unknown[]): InvariantCheck {
  return { name, description, ok: violations.length === 0, violations: violations.slice(0, 20) };
}

/**
 * Verifies the ledger is internally consistent and agrees with the payments
 * tables. Read-only; safe to run against production at any time (and the
 * README's rollout checklist runs it after every deploy).
 */
export function checkInvariants(db: Db): InvariantReport {
  const checks: InvariantCheck[] = [];

  checks.push(check('trial_balance', 'Per currency, total debits equal total credits',
    all(db, `SELECT currency,
                    SUM(CASE WHEN direction = 'debit' THEN amount ELSE 0 END) AS debits,
                    SUM(CASE WHEN direction = 'credit' THEN amount ELSE 0 END) AS credits
               FROM journal_lines GROUP BY currency HAVING debits <> credits`)));

  checks.push(check('entries_balanced', 'Every journal entry balances in every currency it touches',
    all(db, `SELECT entry_id, currency,
                    SUM(CASE WHEN direction = 'debit' THEN amount ELSE -amount END) AS net
               FROM journal_lines GROUP BY entry_id, currency HAVING net <> 0`)));

  checks.push(check('line_currency_matches_account', 'No line posts one currency into another currency\'s account',
    all(db, `SELECT l.id, l.currency, a.currency AS account_currency
               FROM journal_lines l JOIN ledger_accounts a ON a.id = l.account_id
              WHERE l.currency <> a.currency`)));

  checks.push(check('refund_totals_match', 'Each PaymentIntent.amount_refunded equals the sum of its refunds',
    all(db, `SELECT p.id, p.amount_refunded, COALESCE(SUM(r.amount), 0) AS refunds
               FROM payment_intents p LEFT JOIN refunds r ON r.payment_intent_id = p.id
              GROUP BY p.id HAVING p.amount_refunded <> refunds`)));

  checks.push(check('one_capture_entry_per_success', 'Every succeeded payment has exactly one capture entry; no other payment has one',
    all(db, `SELECT p.id, p.status, COUNT(e.id) AS entries
               FROM payment_intents p
               LEFT JOIN journal_entries e ON e.ref_type = 'payment_intent' AND e.ref_id = p.id
              GROUP BY p.id
             HAVING (p.status = 'succeeded' AND entries <> 1) OR (p.status <> 'succeeded' AND entries <> 0)`)));

  // Expected balances derived independently from the payments tables.
  const expected = all<{ currency: string; receivable: number; merchant: number; fees: number }>(
    db,
    `SELECT currency,
            SUM(amount) - SUM(amount_refunded)              AS receivable,
            SUM(amount - fee_amount) - SUM(amount_refunded) AS merchant,
            SUM(fee_amount)                                  AS fees
       FROM payment_intents WHERE status = 'succeeded' GROUP BY currency`,
  );
  const actual = balances(db);
  const get = (account: string, currency: string) =>
    actual.find((b) => b.account === account && b.currency === currency)?.balance ?? 0;
  const currencies = new Set([...expected.map((e) => e.currency), ...actual.map((a) => a.currency)]);
  const mismatches: unknown[] = [];
  for (const c of currencies) {
    const e = expected.find((x) => x.currency === c) ?? { receivable: 0, merchant: 0, fees: 0 };
    const pairs: [string, number, number][] = [
      ['processor_receivable', e.receivable, get('processor_receivable', c)],
      ['merchant_balance', e.merchant, get('merchant_balance', c)],
      ['fee_revenue', e.fees, get('fee_revenue', c)],
    ];
    for (const [account, want, got] of pairs) {
      if (want !== got) mismatches.push({ currency: c, account, expected: want, ledger: got });
    }
  }
  checks.push(check('balances_reconcile', 'Ledger balances equal what the payments and refunds tables imply', mismatches));

  return { ok: checks.every((c) => c.ok), checks, balances: actual };
}
