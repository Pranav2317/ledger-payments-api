import { invalidRequest } from '../errors.js';

/**
 * Supported currencies and their minor-unit exponent. All amounts in the
 * system are integers in minor units (cents, paise, fils...). There is no FX:
 * a currency is a property of every amount, and amounts in different
 * currencies are never added together.
 */
export const CURRENCIES = { usd: 2, eur: 2, gbp: 2, inr: 2, jpy: 0, kwd: 3 } as const;
export type Currency = keyof typeof CURRENCIES;

/** Upper bound per payment; keeps every sum comfortably inside Number.MAX_SAFE_INTEGER. */
export const MAX_AMOUNT = 1_000_000_000;

export function isCurrency(v: string): v is Currency {
  return Object.hasOwn(CURRENCIES, v);
}

export function parseCurrency(v: string, param = 'currency'): Currency {
  const c = v.toLowerCase();
  if (!isCurrency(c)) {
    throw invalidRequest('currency_unsupported', `Unsupported currency '${v}'. Supported: ${Object.keys(CURRENCIES).join(', ')}`, param);
  }
  return c;
}

export function assertAmount(amount: number, param = 'amount'): void {
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > MAX_AMOUNT) {
    throw invalidRequest('amount_invalid', `Amount must be an integer number of minor units between 1 and ${MAX_AMOUNT}`, param);
  }
}

/** Fee in minor units for `amount` at `bps` basis points, rounded half-up using integer math only. */
export function feeFor(amount: number, bps: number): number {
  return Math.floor((amount * bps + 5000) / 10000);
}

export function formatMoney(amount: number, currency: Currency): string {
  const exp = CURRENCIES[currency];
  const sign = amount < 0 ? '-' : '';
  const abs = Math.abs(amount);
  if (exp === 0) return `${sign}${abs} ${currency.toUpperCase()}`;
  const s = abs.toString().padStart(exp + 1, '0');
  return `${sign}${s.slice(0, -exp)}.${s.slice(-exp)} ${currency.toUpperCase()}`;
}
