import { all, one, run, type Db } from '../db/connection.js';
import { newId } from '../domain/ids.js';
import { isCurrency, type Currency } from '../domain/money.js';

export type Direction = 'debit' | 'credit';

/**
 * Chart of accounts. Each account exists once per currency.
 *  - processor_receivable (asset):     money the card processor owes the platform
 *  - merchant_balance     (liability): money the platform owes the merchant
 *  - fee_revenue          (revenue):   platform fees earned
 */
export const ACCOUNTS = {
  processor_receivable: 'debit',
  merchant_balance: 'credit',
  fee_revenue: 'credit',
} as const satisfies Record<string, Direction>;
export type AccountCode = keyof typeof ACCOUNTS;

export interface LineInput {
  account: AccountCode;
  currency: Currency;
  direction: Direction;
  amount: number;
}

export interface EntryInput {
  description: string;
  refType: string;
  refId: string;
  lines: LineInput[];
}

export class LedgerError extends Error {
  override name = 'LedgerError';
}

/**
 * Pure validation of a journal entry. An entry must balance *per currency*:
 * 100 USD of debits cannot be offset by 100 EUR of credits.
 */
export function validateEntry(lines: readonly LineInput[]): void {
  if (lines.length < 2) throw new LedgerError('an entry needs at least two lines');
  const net = new Map<Currency, number>();
  for (const l of lines) {
    if (!Object.hasOwn(ACCOUNTS, l.account)) throw new LedgerError(`unknown account '${l.account}'`);
    if (!isCurrency(l.currency)) throw new LedgerError(`unknown currency '${l.currency}'`);
    if (l.direction !== 'debit' && l.direction !== 'credit') throw new LedgerError(`bad direction '${l.direction}'`);
    if (!Number.isSafeInteger(l.amount) || l.amount <= 0) {
      throw new LedgerError(`line amount must be a positive integer (got ${l.amount})`);
    }
    net.set(l.currency, (net.get(l.currency) ?? 0) + (l.direction === 'debit' ? l.amount : -l.amount));
  }
  for (const [currency, n] of net) {
    if (n !== 0) throw new LedgerError(`entry does not balance in ${currency}: debits - credits = ${n}`);
  }
}

function accountId(db: Db, code: AccountCode, currency: Currency): number {
  const row = one<{ id: number }>(db, 'SELECT id FROM ledger_accounts WHERE code = ? AND currency = ?', code, currency);
  if (row) return row.id;
  return run(db, 'INSERT INTO ledger_accounts (code, currency, normal_balance) VALUES (?, ?, ?)', code, currency, ACCOUNTS[code])
    .lastInsertRowid;
}

/** Append a balanced entry. Must run inside the caller's transaction so it commits atomically with the business change. */
export function postEntry(db: Db, entry: EntryInput, now: number): string {
  if (!db.isTransaction) throw new LedgerError('postEntry must be called inside a transaction');
  validateEntry(entry.lines);
  const id = newId('je');
  run(db, 'INSERT INTO journal_entries (id, description, ref_type, ref_id, created_at) VALUES (?, ?, ?, ?, ?)',
    id, entry.description, entry.refType, entry.refId, now);
  const insert = db.prepare('INSERT INTO journal_lines (entry_id, account_id, direction, amount, currency) VALUES (?, ?, ?, ?, ?)');
  for (const l of entry.lines) insert.run(id, accountId(db, l.account, l.currency), l.direction, l.amount, l.currency);
  return id;
}

export interface AccountBalance {
  account: AccountCode;
  currency: Currency;
  debits: number;
  credits: number;
  /** Balance in the account's normal direction (debits-credits for assets, credits-debits otherwise). */
  balance: number;
}

export function balances(db: Db): AccountBalance[] {
  const rows = all<{ code: AccountCode; currency: Currency; normal_balance: Direction; debits: number; credits: number }>(
    db,
    `SELECT a.code, a.currency, a.normal_balance,
            COALESCE(SUM(CASE WHEN l.direction = 'debit'  THEN l.amount END), 0) AS debits,
            COALESCE(SUM(CASE WHEN l.direction = 'credit' THEN l.amount END), 0) AS credits
       FROM ledger_accounts a LEFT JOIN journal_lines l ON l.account_id = a.id
      GROUP BY a.id ORDER BY a.currency, a.code`,
  );
  return rows.map((r) => ({
    account: r.code,
    currency: r.currency,
    debits: r.debits,
    credits: r.credits,
    balance: r.normal_balance === 'debit' ? r.debits - r.credits : r.credits - r.debits,
  }));
}

export function balanceOf(db: Db, account: AccountCode, currency: Currency): number {
  return balances(db).find((b) => b.account === account && b.currency === currency)?.balance ?? 0;
}
