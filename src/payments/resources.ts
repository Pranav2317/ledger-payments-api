import type { Currency } from '../domain/money.js';
import type { PaymentStatus } from '../domain/state-machine.js';

export interface PaymentIntentRow {
  seq: number;
  id: string;
  amount: number;
  currency: Currency;
  status: PaymentStatus;
  payment_method: string | null;
  amount_refunded: number;
  failure_code: string | null;
  failure_message: string | null;
  description: string | null;
  fee_bps: number;
  fee_amount: number;
  version: number;
  created_at: number;
  updated_at: number;
}

export interface RefundRow {
  seq: number;
  id: string;
  payment_intent_id: string;
  amount: number;
  currency: Currency;
  reason: string | null;
  status: 'succeeded';
  created_at: number;
}

/** Latest-version API shape. Older versions are derived in api-versions.ts. */
export function paymentIntentResource(p: PaymentIntentRow) {
  return {
    id: p.id,
    object: 'payment_intent',
    amount: p.amount,
    currency: p.currency,
    status: p.status,
    payment_method: p.payment_method,
    amount_received: p.status === 'succeeded' ? p.amount : 0,
    amount_refunded: p.amount_refunded,
    application_fee_amount: p.fee_amount,
    last_payment_error: p.failure_code ? { code: p.failure_code, message: p.failure_message } : null,
    description: p.description,
    created: Math.floor(p.created_at / 1000),
  };
}

export function refundResource(r: RefundRow) {
  return {
    id: r.id,
    object: 'refund',
    amount: r.amount,
    currency: r.currency,
    payment_intent: r.payment_intent_id,
    reason: r.reason,
    status: r.status,
    created: Math.floor(r.created_at / 1000),
  };
}
