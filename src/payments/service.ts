import { all, one, run, tx, type Db, type Param } from '../db/connection.js';
import { newId } from '../domain/ids.js';
import { assertAmount, feeFor, parseCurrency } from '../domain/money.js';
import { assertRefundable, transition, type PaymentEvent, type PaymentStatus } from '../domain/state-machine.js';
import { ApiError, invalidRequest, notFound } from '../errors.js';
import { isEnabledFor } from '../flags.js';
import { decodeCursor, toPage } from '../http/pagination.js';
import { postEntry } from '../ledger/ledger.js';
import { emitEvent, type EventType } from '../webhooks/outbox.js';
import type { PaymentProcessor } from './processor.js';
import { paymentIntentResource, refundResource, type PaymentIntentRow, type RefundRow } from './resources.js';

export interface PaymentServiceDeps {
  db: Db;
  processor: PaymentProcessor;
  clock: () => number;
  /** Fee charged to payments bucketed into the `ledger_fees` flag. */
  feeBps: number;
}

export interface CreatePaymentIntentInput {
  amount: number;
  currency: string;
  description?: string | undefined;
}

export interface CreateRefundInput {
  payment_intent: string;
  amount?: number | undefined;
  reason?: string | undefined;
}

const STATUS_EVENTS: Partial<Record<PaymentStatus, EventType>> = {
  processing: 'payment_intent.processing',
  succeeded: 'payment_intent.succeeded',
  failed: 'payment_intent.payment_failed',
  canceled: 'payment_intent.canceled',
};

export class PaymentService {
  constructor(private readonly deps: PaymentServiceDeps) {}

  private get db() {
    return this.deps.db;
  }

  getPaymentIntent(id: string): PaymentIntentRow {
    const row = one<PaymentIntentRow>(this.db, 'SELECT * FROM payment_intents WHERE id = ?', id);
    if (!row) throw notFound('payment_intent', id);
    return row;
  }

  listPaymentIntents(opts: { limit: number; startingAfter?: string | undefined; status?: PaymentStatus | undefined }) {
    const where: string[] = [];
    const params: Param[] = [];
    if (opts.startingAfter) {
      where.push('seq < ?');
      params.push(decodeCursor(opts.startingAfter));
    }
    if (opts.status) {
      where.push('status = ?');
      params.push(opts.status);
    }
    const rows = all<PaymentIntentRow>(this.db,
      `SELECT * FROM payment_intents ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY seq DESC LIMIT ?`,
      ...params, opts.limit + 1);
    return toPage(rows, opts.limit, paymentIntentResource);
  }

  createPaymentIntent(input: CreatePaymentIntentInput): PaymentIntentRow {
    assertAmount(input.amount);
    const currency = parseCurrency(input.currency);
    const now = this.deps.clock();
    const id = newId('pi');
    return tx(this.db, () => {
      // The fee decision is made once and stored, so a later flag change
      // never alters how an existing payment is accounted for.
      const feeBps = isEnabledFor(this.db, 'ledger_fees', id) ? this.deps.feeBps : 0;
      run(this.db,
        `INSERT INTO payment_intents (id, amount, currency, status, description, fee_bps, created_at, updated_at)
         VALUES (?, ?, ?, 'requires_payment_method', ?, ?, ?, ?)`,
        id, input.amount, currency, input.description ?? null, feeBps, now, now);
      const row = this.getPaymentIntent(id);
      emitEvent(this.db, 'payment_intent.created', paymentIntentResource(row), now);
      return row;
    });
  }

  /** Apply a state-machine event with an optimistic version check. Must run inside tx(). */
  private applyTransition(
    pi: PaymentIntentRow,
    event: PaymentEvent,
    patch: { payment_method?: string; failure_code?: string; failure_message?: string; fee_amount?: number } = {},
  ): PaymentIntentRow {
    const to = transition(pi.status, event);
    const now = this.deps.clock();
    const res = run(this.db,
      `UPDATE payment_intents
          SET status = ?, payment_method = COALESCE(?, payment_method), failure_code = COALESCE(?, failure_code),
              failure_message = COALESCE(?, failure_message), fee_amount = COALESCE(?, fee_amount),
              version = version + 1, updated_at = ?
        WHERE id = ? AND version = ?`,
      to, patch.payment_method ?? null, patch.failure_code ?? null, patch.failure_message ?? null,
      patch.fee_amount ?? null, now, pi.id, pi.version);
    if (res.changes !== 1) {
      throw new ApiError(409, 'invalid_state_error', 'concurrent_modification', 'The PaymentIntent was modified concurrently; retry the request');
    }
    const updated = this.getPaymentIntent(pi.id);
    const eventType = STATUS_EVENTS[to];
    if (eventType) emitEvent(this.db, eventType, paymentIntentResource(updated), now);
    return updated;
  }

  /**
   * Confirm in two short transactions around the processor call. Holding a DB
   * transaction across network I/O would block every other writer.
   *   tx1: requires_payment_method -> processing   (commits before calling out)
   *   I/O: processor.authorize
   *   tx2: processing -> succeeded | failed (+ ledger entry, + events)
   */
  async confirmPaymentIntent(id: string, paymentMethod: string): Promise<PaymentIntentRow> {
    if (!/^pm_[A-Za-z0-9_]+$/.test(paymentMethod)) {
      throw invalidRequest('payment_method_invalid', 'payment_method must look like pm_...', 'payment_method');
    }
    const processing = tx(this.db, () =>
      this.applyTransition(this.getPaymentIntent(id), 'confirm', { payment_method: paymentMethod }),
    );
    let result;
    try {
      result = await this.deps.processor.authorize({
        paymentIntentId: id,
        amount: processing.amount,
        currency: processing.currency,
        paymentMethod,
      });
    } catch {
      // Outcome unknown: leave it `processing` for later resolution. Never guess.
      return this.getPaymentIntent(id);
    }
    if (result.outcome === 'pending') return processing;
    return this.settle(id, result.outcome === 'succeeded' ? { outcome: 'succeeded' } : result);
  }

  /** Resolve a `processing` payment (called after the processor answers, or by its async callback). */
  settle(id: string, result: { outcome: 'succeeded' } | { outcome: 'failed'; code: string; message: string }): PaymentIntentRow {
    return tx(this.db, () => {
      const pi = this.getPaymentIntent(id);
      if (result.outcome === 'failed') {
        return this.applyTransition(pi, 'processor_failed', { failure_code: result.code, failure_message: result.message });
      }
      const fee = feeFor(pi.amount, pi.fee_bps);
      const updated = this.applyTransition(pi, 'processor_succeeded', { fee_amount: fee });
      postEntry(this.db, {
        description: `capture ${pi.id}`,
        refType: 'payment_intent',
        refId: pi.id,
        lines: [
          { account: 'processor_receivable', currency: pi.currency, direction: 'debit', amount: pi.amount },
          { account: 'merchant_balance', currency: pi.currency, direction: 'credit', amount: pi.amount - fee },
          ...(fee > 0 ? [{ account: 'fee_revenue' as const, currency: pi.currency, direction: 'credit' as const, amount: fee }] : []),
        ],
      }, this.deps.clock());
      return updated;
    });
  }

  cancelPaymentIntent(id: string): PaymentIntentRow {
    return tx(this.db, () => this.applyTransition(this.getPaymentIntent(id), 'cancel'));
  }

  getRefund(id: string): RefundRow {
    const row = one<RefundRow>(this.db, 'SELECT * FROM refunds WHERE id = ?', id);
    if (!row) throw notFound('refund', id);
    return row;
  }

  listRefunds(opts: { limit: number; startingAfter?: string | undefined; paymentIntent?: string | undefined }) {
    const where: string[] = [];
    const params: Param[] = [];
    if (opts.startingAfter) {
      where.push('seq < ?');
      params.push(decodeCursor(opts.startingAfter));
    }
    if (opts.paymentIntent) {
      where.push('payment_intent_id = ?');
      params.push(opts.paymentIntent);
    }
    const rows = all<RefundRow>(this.db,
      `SELECT * FROM refunds ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY seq DESC LIMIT ?`,
      ...params, opts.limit + 1);
    return toPage(rows, opts.limit, refundResource);
  }

  /**
   * Full or partial refund. The platform keeps its fee (as card networks
   * typically do), so the merchant balance funds the whole refund.
   */
  createRefund(input: CreateRefundInput): RefundRow {
    return tx(this.db, () => {
      const pi = this.getPaymentIntent(input.payment_intent);
      assertRefundable(pi.status);
      const remaining = pi.amount - pi.amount_refunded;
      if (remaining === 0) {
        throw new ApiError(409, 'invalid_state_error', 'charge_already_refunded', 'This PaymentIntent has already been fully refunded');
      }
      const amount = input.amount ?? remaining;
      assertAmount(amount);
      if (amount > remaining) {
        throw invalidRequest('refund_amount_too_large', `Refund amount (${amount}) exceeds the refundable amount (${remaining})`, 'amount');
      }
      const now = this.deps.clock();
      const id = newId('re');
      run(this.db,
        `INSERT INTO refunds (id, payment_intent_id, amount, currency, reason, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'succeeded', ?)`,
        id, pi.id, amount, pi.currency, input.reason ?? null, now);
      const res = run(this.db,
        `UPDATE payment_intents SET amount_refunded = amount_refunded + ?, version = version + 1, updated_at = ?
          WHERE id = ? AND version = ?`, amount, now, pi.id, pi.version);
      if (res.changes !== 1) {
        throw new ApiError(409, 'invalid_state_error', 'concurrent_modification', 'The PaymentIntent was modified concurrently; retry the request');
      }
      postEntry(this.db, {
        description: `refund ${id} of ${pi.id}`,
        refType: 'refund',
        refId: id,
        lines: [
          { account: 'merchant_balance', currency: pi.currency, direction: 'debit', amount },
          { account: 'processor_receivable', currency: pi.currency, direction: 'credit', amount },
        ],
      }, now);
      const refund = this.getRefund(id);
      emitEvent(this.db, 'refund.created', refundResource(refund), now);
      return refund;
    });
  }
}
