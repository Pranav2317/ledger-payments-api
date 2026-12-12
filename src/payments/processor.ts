import type { Currency } from '../domain/money.js';

export type ProcessorResult =
  | { outcome: 'succeeded' }
  | { outcome: 'failed'; code: string; message: string }
  /** The processor accepted the request but will report the outcome later. */
  | { outcome: 'pending' };

export interface AuthorizeRequest {
  paymentIntentId: string;
  amount: number;
  currency: Currency;
  paymentMethod: string;
}

/**
 * Boundary to the card network / acquirer. If `authorize` throws (timeout,
 * connection reset) the outcome is UNKNOWN: the payment stays `processing`
 * and is resolved later, never guessed.
 */
export interface PaymentProcessor {
  authorize(req: AuthorizeRequest): Promise<ProcessorResult>;
}

/** Deterministic test payment methods, so demos and tests need no external service. */
export const TEST_PAYMENT_METHODS: Record<string, ProcessorResult | 'throw'> = {
  pm_card_visa: { outcome: 'succeeded' },
  pm_card_mastercard: { outcome: 'succeeded' },
  pm_card_declined: { outcome: 'failed', code: 'card_declined', message: 'Your card was declined.' },
  pm_card_insufficient_funds: { outcome: 'failed', code: 'insufficient_funds', message: 'Your card has insufficient funds.' },
  pm_card_async: { outcome: 'pending' },
  pm_card_processor_timeout: 'throw',
};

export class MockProcessor implements PaymentProcessor {
  calls = 0;
  constructor(private readonly delayMs = 0) {}

  async authorize(req: AuthorizeRequest): Promise<ProcessorResult> {
    this.calls++;
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    const result = TEST_PAYMENT_METHODS[req.paymentMethod];
    if (result === undefined) return { outcome: 'failed', code: 'payment_method_unknown', message: 'Unknown payment method.' };
    if (result === 'throw') throw new Error('processor timeout');
    return result;
  }
}
