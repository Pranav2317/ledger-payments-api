import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  PAYMENT_EVENTS, PAYMENT_STATUSES, assertRefundable, canTransition, isTerminal, transition,
  type PaymentEvent, type PaymentStatus,
} from '../src/domain/state-machine.js';
import { ApiError } from '../src/errors.js';

const LEGAL: Record<string, PaymentStatus> = {
  'requires_payment_method:confirm': 'processing',
  'requires_payment_method:cancel': 'canceled',
  'processing:processor_succeeded': 'succeeded',
  'processing:processor_failed': 'failed',
};

describe('payment state machine', () => {
  // Exhaustive: 5 statuses x 4 events = 20 cases, each either the one legal target or a 409.
  for (const from of PAYMENT_STATUSES) {
    for (const event of PAYMENT_EVENTS) {
      const expected = LEGAL[`${from}:${event}`];
      it(`${from} --${event}--> ${expected ?? 'REJECTED'}`, () => {
        expect(canTransition(from, event)).toBe(expected !== undefined);
        if (expected) {
          expect(transition(from, event)).toBe(expected);
        } else {
          const err = (() => {
            try {
              transition(from, event);
            } catch (e) {
              return e;
            }
          })();
          expect(err).toBeInstanceOf(ApiError);
          expect((err as ApiError).status).toBe(409);
          expect((err as ApiError).code).toBe('payment_intent_unexpected_state');
        }
      });
    }
  }

  it('terminal states are exactly succeeded, failed and canceled', () => {
    expect(PAYMENT_STATUSES.filter(isTerminal)).toEqual(['succeeded', 'failed', 'canceled']);
  });

  it('only succeeded payments are refundable', () => {
    for (const s of PAYMENT_STATUSES) {
      if (s === 'succeeded') expect(() => assertRefundable(s)).not.toThrow();
      else expect(() => assertRefundable(s)).toThrow(ApiError);
    }
  });

  it('property: any event sequence applied while ignoring rejections only walks legal paths and never leaves a terminal state', () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...PAYMENT_EVENTS), { maxLength: 30 }), (events: PaymentEvent[]) => {
        let state: PaymentStatus = 'requires_payment_method';
        const visited: PaymentStatus[] = [state];
        for (const e of events) {
          const wasTerminal = isTerminal(state);
          if (canTransition(state, e)) state = transition(state, e);
          if (wasTerminal) expect(state).toBe(visited.at(-1));
          visited.push(state);
        }
        // At most 3 distinct states on any path: start, processing/canceled, outcome.
        expect(new Set(visited).size).toBeLessThanOrEqual(3);
        if (state === 'succeeded' || state === 'failed') expect(visited).toContain('processing');
      }),
    );
  });
});
