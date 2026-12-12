import { ApiError } from '../errors.js';

export const PAYMENT_STATUSES = ['requires_payment_method', 'processing', 'succeeded', 'failed', 'canceled'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const PAYMENT_EVENTS = ['confirm', 'processor_succeeded', 'processor_failed', 'cancel'] as const;
export type PaymentEvent = (typeof PAYMENT_EVENTS)[number];

/**
 * The complete transition table. Anything not listed is illegal.
 *
 *   requires_payment_method --confirm--------------> processing
 *   requires_payment_method --cancel---------------> canceled
 *   processing              --processor_succeeded--> succeeded
 *   processing              --processor_failed-----> failed
 *
 * succeeded, failed and canceled are terminal. Refunds do not change status;
 * they are allowed only from `succeeded` and tracked via amount_refunded.
 */
const TRANSITIONS: Record<PaymentStatus, Partial<Record<PaymentEvent, PaymentStatus>>> = {
  requires_payment_method: { confirm: 'processing', cancel: 'canceled' },
  processing: { processor_succeeded: 'succeeded', processor_failed: 'failed' },
  succeeded: {},
  failed: {},
  canceled: {},
};

export function canTransition(from: PaymentStatus, event: PaymentEvent): boolean {
  return TRANSITIONS[from][event] !== undefined;
}

export function transition(from: PaymentStatus, event: PaymentEvent): PaymentStatus {
  const to = TRANSITIONS[from][event];
  if (!to) {
    throw new ApiError(
      409,
      'invalid_state_error',
      'payment_intent_unexpected_state',
      `Cannot ${event.replace('_', ' ')} a PaymentIntent with status '${from}'`,
    );
  }
  return to;
}

export function isTerminal(status: PaymentStatus): boolean {
  return Object.keys(TRANSITIONS[status]).length === 0;
}

export function assertRefundable(status: PaymentStatus): void {
  if (status !== 'succeeded') {
    throw new ApiError(
      409,
      'invalid_state_error',
      'payment_intent_unexpected_state',
      `Only succeeded PaymentIntents can be refunded (status is '${status}')`,
    );
  }
}
