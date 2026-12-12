import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { all, run, tx } from '../src/db/connection.js';
import { CURRENCIES, feeFor, formatMoney, MAX_AMOUNT, type Currency } from '../src/domain/money.js';
import { ApiError } from '../src/errors.js';
import { setRollout } from '../src/flags.js';
import { checkInvariants } from '../src/ledger/invariants.js';
import { ACCOUNTS, balanceOf, LedgerError, postEntry, validateEntry, type AccountCode, type LineInput } from '../src/ledger/ledger.js';
import { freshDb, service } from './helpers.js';

const currencies = Object.keys(CURRENCIES) as Currency[];
const accounts = Object.keys(ACCOUNTS) as AccountCode[];

describe('journal entry validation', () => {
  const usd = (account: AccountCode, direction: 'debit' | 'credit', amount: number): LineInput => ({ account, currency: 'usd', direction, amount });

  it('accepts a balanced entry and rejects unbalanced / degenerate ones', () => {
    expect(() => validateEntry([usd('processor_receivable', 'debit', 100), usd('merchant_balance', 'credit', 100)])).not.toThrow();
    expect(() => validateEntry([usd('processor_receivable', 'debit', 100), usd('merchant_balance', 'credit', 99)])).toThrow(LedgerError);
    expect(() => validateEntry([usd('processor_receivable', 'debit', 100)])).toThrow(/two lines/);
    expect(() => validateEntry([usd('processor_receivable', 'debit', 0), usd('merchant_balance', 'credit', 0)])).toThrow(/positive integer/);
    expect(() => validateEntry([usd('processor_receivable', 'debit', 1.5), usd('merchant_balance', 'credit', 1.5)])).toThrow(/positive integer/);
  });

  it('never balances across currencies (no implicit FX)', () => {
    expect(() =>
      validateEntry([
        { account: 'processor_receivable', currency: 'usd', direction: 'debit', amount: 100 },
        { account: 'merchant_balance', currency: 'eur', direction: 'credit', amount: 100 },
      ]),
    ).toThrow(/does not balance in usd/);
  });

  it('property: validateEntry accepts an entry iff debits == credits in every currency', () => {
    const line = fc.record({
      account: fc.constantFrom(...accounts),
      currency: fc.constantFrom(...currencies),
      direction: fc.constantFrom('debit' as const, 'credit' as const),
      amount: fc.integer({ min: 1, max: MAX_AMOUNT }),
    });
    fc.assert(
      fc.property(fc.array(line, { minLength: 2, maxLength: 8 }), (lines) => {
        const net = new Map<string, number>();
        for (const l of lines) net.set(l.currency, (net.get(l.currency) ?? 0) + (l.direction === 'debit' ? l.amount : -l.amount));
        const balanced = [...net.values()].every((n) => n === 0);
        if (balanced) expect(() => validateEntry(lines)).not.toThrow();
        else expect(() => validateEntry(lines)).toThrow(LedgerError);
      }),
    );
  });

  it('property: an entry built by splitting a debit into random credits always validates', () => {
    fc.assert(
      fc.property(fc.constantFrom(...currencies), fc.array(fc.integer({ min: 1, max: 1_000_000 }), { minLength: 1, maxLength: 6 }), (currency, parts) => {
        const total = parts.reduce((a, b) => a + b, 0);
        validateEntry([
          { account: 'processor_receivable', currency, direction: 'debit', amount: total },
          ...parts.map((amount) => ({ account: 'merchant_balance' as const, currency, direction: 'credit' as const, amount })),
        ]);
      }),
    );
  });
});

describe('ledger storage', () => {
  it('refuses to post outside a transaction', () => {
    const db = freshDb();
    expect(() =>
      postEntry(db, { description: 'x', refType: 't', refId: '1', lines: [
        { account: 'processor_receivable', currency: 'usd', direction: 'debit', amount: 1 },
        { account: 'merchant_balance', currency: 'usd', direction: 'credit', amount: 1 },
      ] }, 0),
    ).toThrow(/inside a transaction/);
  });

  it('is append-only at the database level', () => {
    const db = freshDb();
    tx(db, () => postEntry(db, { description: 'x', refType: 't', refId: '1', lines: [
      { account: 'processor_receivable', currency: 'usd', direction: 'debit', amount: 5 },
      { account: 'merchant_balance', currency: 'usd', direction: 'credit', amount: 5 },
    ] }, 0));
    expect(() => run(db, 'UPDATE journal_lines SET amount = 6')).toThrow(/append-only/);
    expect(() => run(db, 'DELETE FROM journal_lines')).toThrow(/append-only/);
    expect(() => run(db, 'DELETE FROM journal_entries')).toThrow(/append-only/);
  });

  it('a failed business operation leaves no partial ledger writes', () => {
    const db = freshDb();
    const svc = service(db);
    const pi = svc.createPaymentIntent({ amount: 1000, currency: 'usd' });
    expect(() => svc.createRefund({ payment_intent: pi.id, amount: 10 })).toThrow(ApiError); // not succeeded yet
    expect(all(db, 'SELECT * FROM journal_lines')).toHaveLength(0);
    expect(all(db, 'SELECT * FROM refunds')).toHaveLength(0);
  });

  it('the invariant checker detects corruption written behind the service layer', async () => {
    const db = freshDb();
    const svc = service(db);
    const pi = svc.createPaymentIntent({ amount: 1000, currency: 'usd' });
    await svc.confirmPaymentIntent(pi.id, 'pm_card_visa');
    expect(checkInvariants(db).ok).toBe(true);

    // An unbalanced line inserted directly (bypassing postEntry).
    const entry = all<{ entry_id: string; account_id: number }>(db, 'SELECT entry_id, account_id FROM journal_lines LIMIT 1')[0]!;
    run(db, `INSERT INTO journal_lines (entry_id, account_id, direction, amount, currency) VALUES (?, ?, 'debit', 7, 'usd')`, entry.entry_id, entry.account_id);
    const report = checkInvariants(db);
    expect(report.ok).toBe(false);
    const failed = report.checks.filter((c) => !c.ok).map((c) => c.name);
    expect(failed).toEqual(expect.arrayContaining(['trial_balance', 'entries_balanced', 'balances_reconcile']));
  });

  it('detects a payments table that disagrees with its refunds', async () => {
    const db = freshDb();
    const svc = service(db);
    const pi = svc.createPaymentIntent({ amount: 1000, currency: 'eur' });
    await svc.confirmPaymentIntent(pi.id, 'pm_card_visa');
    svc.createRefund({ payment_intent: pi.id, amount: 300 });
    run(db, 'UPDATE payment_intents SET amount_refunded = 200 WHERE id = ?', pi.id);
    const failed = checkInvariants(db).checks.filter((c) => !c.ok).map((c) => c.name);
    expect(failed).toEqual(expect.arrayContaining(['refund_totals_match', 'balances_reconcile']));
  });
});

describe('money', () => {
  it('rounds fees half-up with integer math', () => {
    expect(feeFor(4999, 290)).toBe(145); // 144.971
    expect(feeFor(50, 100)).toBe(1); // 0.5 -> 1
    expect(feeFor(49, 100)).toBe(0); // 0.49 -> 0
    expect(feeFor(MAX_AMOUNT, 10000)).toBe(MAX_AMOUNT);
  });

  it('formats by currency exponent', () => {
    expect(formatMoney(2500, 'usd')).toBe('25.00 USD');
    expect(formatMoney(5000, 'jpy')).toBe('5000 JPY');
    expect(formatMoney(5, 'kwd')).toBe('0.005 KWD');
    expect(formatMoney(-150, 'eur')).toBe('-1.50 EUR');
  });

  it('property: fee never exceeds the amount and the split always sums back to the amount', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: MAX_AMOUNT }), fc.integer({ min: 0, max: 10000 }), (amount, bps) => {
        const fee = feeFor(amount, bps);
        expect(Number.isSafeInteger(fee)).toBe(true);
        expect(fee).toBeGreaterThanOrEqual(0);
        expect(fee).toBeLessThanOrEqual(amount);
        expect(amount - fee + fee).toBe(amount);
      }),
    );
  });
});

/**
 * Model-based property test: random sequences of API operations across
 * currencies (including illegal ones and flag flips) are run against the real
 * service + SQLite. After every sequence:
 *   - the service accepted exactly the operations the model says are legal
 *   - every ledger invariant holds
 *   - receivable balances match an independently computed model
 */
type Cmd =
  | { op: 'create'; currency: Currency; amount: number }
  | { op: 'confirm'; i: number; pm: 'pm_card_visa' | 'pm_card_declined' | 'pm_card_async' | 'pm_card_processor_timeout' }
  | { op: 'settle'; i: number; outcome: 'succeeded' | 'failed' }
  | { op: 'cancel'; i: number }
  | { op: 'refund'; i: number; amount: number | undefined }
  | { op: 'flag'; percent: number };

const cmd: fc.Arbitrary<Cmd> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ op: fc.constant('create' as const), currency: fc.constantFrom(...currencies), amount: fc.integer({ min: 1, max: 100_000 }) }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant('confirm' as const), i: fc.nat(), pm: fc.constantFrom('pm_card_visa' as const, 'pm_card_declined' as const, 'pm_card_async' as const, 'pm_card_processor_timeout' as const) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('settle' as const), i: fc.nat(), outcome: fc.constantFrom('succeeded' as const, 'failed' as const) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('cancel' as const), i: fc.nat() }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant('refund' as const), i: fc.nat(), amount: fc.option(fc.integer({ min: 1, max: 60_000 }), { nil: undefined }) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('flag' as const), percent: fc.constantFrom(0, 50, 100) }) },
);

interface ModelPi { id: string; currency: Currency; amount: number; status: string; refunded: number }

describe('ledger invariants under random operation sequences (fast-check)', () => {
  it('hold after every sequence, and the service agrees with the model on what is legal', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(cmd, { maxLength: 40 }), async (cmds) => {
        const db = freshDb();
        const svc = service(db, { feeBps: 290 });
        const pis: ModelPi[] = [];
        const pick = (i: number) => pis[i % pis.length];

        for (const c of cmds) {
          if (c.op === 'flag') {
            setRollout(db, 'ledger_fees', c.percent);
            continue;
          }
          if (c.op === 'create') {
            const row = svc.createPaymentIntent({ amount: c.amount, currency: c.currency });
            pis.push({ id: row.id, currency: c.currency, amount: c.amount, status: row.status, refunded: 0 });
            continue;
          }
          const pi = pick(c.i);
          if (!pi) continue;
          let legal: boolean;
          let attempt: () => Promise<unknown>;
          switch (c.op) {
            case 'confirm':
              legal = pi.status === 'requires_payment_method';
              attempt = async () => {
                const r = await svc.confirmPaymentIntent(pi.id, c.pm);
                pi.status = r.status;
                const expected = { pm_card_visa: 'succeeded', pm_card_declined: 'failed', pm_card_async: 'processing', pm_card_processor_timeout: 'processing' }[c.pm];
                expect(r.status).toBe(expected);
              };
              break;
            case 'settle':
              legal = pi.status === 'processing';
              attempt = async () => {
                pi.status = svc.settle(pi.id, c.outcome === 'succeeded' ? { outcome: 'succeeded' } : { outcome: 'failed', code: 'x', message: 'x' }).status;
              };
              break;
            case 'cancel':
              legal = pi.status === 'requires_payment_method';
              attempt = async () => {
                pi.status = svc.cancelPaymentIntent(pi.id).status;
              };
              break;
            case 'refund': {
              const remaining = pi.amount - pi.refunded;
              legal = pi.status === 'succeeded' && remaining > 0 && (c.amount ?? remaining) <= remaining;
              attempt = async () => {
                const r = svc.createRefund({ payment_intent: pi.id, amount: c.amount });
                pi.refunded += r.amount;
              };
              break;
            }
          }
          let threw: unknown;
          try {
            await attempt();
          } catch (e) {
            threw = e;
          }
          if (legal) expect(threw).toBeUndefined();
          else expect(threw).toBeInstanceOf(ApiError);
        }

        const report = checkInvariants(db);
        expect(report.checks.filter((c) => !c.ok)).toEqual([]);
        for (const currency of currencies) {
          const expected = pis
            .filter((p) => p.currency === currency && p.status === 'succeeded')
            .reduce((sum, p) => sum + p.amount - p.refunded, 0);
          expect(balanceOf(db, 'processor_receivable', currency)).toBe(expected);
        }
        db.close();
      }),
      { numRuns: 150 },
    );
  });
});
