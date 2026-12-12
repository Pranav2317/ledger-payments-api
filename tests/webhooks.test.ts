import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { all, one, run, tx } from '../src/db/connection.js';
import { DEFAULT_RETRY_POLICY, fetchSender, retryDelayMs, WebhookDispatcher, type OutgoingWebhook, type RetryPolicy } from '../src/webhooks/dispatcher.js';
import { createEndpoint, emitEvent, redriveDelivery, type DeliveryRow } from '../src/webhooks/outbox.js';
import { WebhookReceiver } from '../src/webhooks/receiver.js';
import { computeSignature, signatureHeader, SignatureVerificationError, verifySignature } from '../src/webhooks/signing.js';
import { fakeClock, freshDb, testApp } from './helpers.js';

const SECRET = 'whsec_test_secret';
const T = 1_767_225_600; // unix seconds

function reasonOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof SignatureVerificationError) return e.reason;
    throw e;
  }
  return undefined;
}

describe('webhook signatures (HMAC-SHA256 with timestamp)', () => {
  const payload = '{"id":"evt_1","type":"payment_intent.succeeded"}';

  it('verifies a correctly signed payload', () => {
    expect(verifySignature(payload, signatureHeader(payload, SECRET, T), SECRET, { now: T })).toBe(T);
  });

  it('rejects a tampered body, a wrong secret, and a re-timestamped signature', () => {
    const header = signatureHeader(payload, SECRET, T);
    expect(reasonOf(() => verifySignature(payload.replace('evt_1', 'evt_2'), header, SECRET, { now: T }))).toBe('no_matching_signature');
    expect(reasonOf(() => verifySignature(payload, header, 'whsec_other', { now: T }))).toBe('no_matching_signature');
    // Attacker swaps in a fresh t= but keeps the old MAC: the MAC covers t, so it fails.
    const sig = computeSignature(payload, SECRET, T);
    expect(reasonOf(() => verifySignature(payload, `t=${T + 1000},v1=${sig}`, SECRET, { now: T + 1000 }))).toBe('no_matching_signature');
  });

  it('enforces the replay window in both directions', () => {
    const header = signatureHeader(payload, SECRET, T);
    expect(verifySignature(payload, header, SECRET, { now: T + 300 })).toBe(T);
    expect(reasonOf(() => verifySignature(payload, header, SECRET, { now: T + 301 }))).toBe('timestamp_outside_tolerance');
    expect(reasonOf(() => verifySignature(payload, header, SECRET, { now: T - 301 }))).toBe('timestamp_outside_tolerance');
    expect(verifySignature(payload, header, SECRET, { now: T + 3000, toleranceSeconds: 3600 })).toBe(T);
  });

  it('rejects malformed headers', () => {
    for (const h of [undefined, '', 'garbage', `t=${T}`, 'v1=abc', `t=abc,v1=${'0'.repeat(64)}`, `t=${T},v1=${'z'.repeat(64)}`]) {
      expect(reasonOf(() => verifySignature(payload, h, SECRET, { now: T }))).toBe('malformed_header');
    }
  });

  it('supports secret rotation (several signatures and/or several accepted secrets)', () => {
    const both = signatureHeader(payload, ['whsec_old', 'whsec_new'], T);
    expect(verifySignature(payload, both, 'whsec_new', { now: T })).toBe(T);
    expect(verifySignature(payload, both, 'whsec_old', { now: T })).toBe(T);
    expect(verifySignature(payload, signatureHeader(payload, 'whsec_new', T), ['whsec_old', 'whsec_new'], { now: T })).toBe(T);
  });

  it('property: any single-character change to the body breaks verification', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 200 }), fc.nat(), fc.string({ minLength: 1, maxLength: 1 }), (body, pos, ch) => {
        const i = pos % body.length;
        fc.pre(body[i] !== ch);
        const tampered = body.slice(0, i) + ch + body.slice(i + 1);
        const header = signatureHeader(body, SECRET, T);
        expect(verifySignature(body, header, SECRET, { now: T })).toBe(T);
        expect(reasonOf(() => verifySignature(tampered, header, SECRET, { now: T }))).toBe('no_matching_signature');
      }),
    );
  });
});

describe('retry schedule', () => {
  const policy: RetryPolicy = { maxAttempts: 8, baseDelayMs: 1000, maxDelayMs: 60_000, jitter: 0 };

  it('doubles from the base delay and caps at maxDelayMs', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map((n) => retryDelayMs(n, policy))).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
  });

  it('property: jitter stays within +/- the configured fraction and never exceeds the cap', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 30 }), fc.double({ min: 0, max: 0.9999, noNaN: true }), (n, r) => {
        const p = DEFAULT_RETRY_POLICY;
        const exp = Math.min(p.maxDelayMs, p.baseDelayMs * 2 ** (n - 1));
        const d = retryDelayMs(n, p, () => r);
        expect(d).toBeGreaterThanOrEqual(Math.floor(exp * (1 - p.jitter)));
        expect(d).toBeLessThanOrEqual(Math.min(p.maxDelayMs, Math.ceil(exp * (1 + p.jitter))));
      }),
    );
  });
});

function outboxFixture() {
  const db = freshDb();
  const clock = fakeClock();
  const ep = createEndpoint(db, 'http://127.0.0.1:1/hook', '2026-11-01', clock());
  const eventId = tx(db, () => emitEvent(db, 'payment_intent.succeeded', { id: 'pi_1', object: 'payment_intent', last_payment_error: null }, clock()));
  const delivery = () => one<DeliveryRow>(db, 'SELECT * FROM webhook_deliveries')!;
  return { db, clock, ep, eventId, delivery };
}

describe('outbox dispatcher', () => {
  const policy: RetryPolicy = { maxAttempts: 4, baseDelayMs: 1000, maxDelayMs: 60_000, jitter: 0 };

  it('retries failures on the exponential schedule, sends identical signed bytes each time, then dead-letters', async () => {
    const { db, clock, ep, eventId, delivery } = outboxFixture();
    const sent: OutgoingWebhook[] = [];
    const dispatcher = new WebhookDispatcher(db, { policy, clock, send: async (req) => (sent.push(req), { status: 500 }) });

    const start = clock();
    const expectedNext = [1000, 2000, 4000];
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect((await dispatcher.dispatchDue()).retrying).toBe(1);
      expect(delivery()).toMatchObject({ status: 'pending', attempts: attempt, last_response_status: 500 });
      expect(delivery().next_attempt_at - clock()).toBe(expectedNext[attempt - 1]);
      // Not due yet: nothing is sent.
      clock.advance(expectedNext[attempt - 1]! - 1);
      expect(await dispatcher.dispatchDue()).toEqual({ delivered: 0, retrying: 0, dead: 0 });
      clock.advance(1);
    }
    expect((await dispatcher.dispatchDue()).dead).toBe(1);
    expect(delivery()).toMatchObject({ status: 'dead', attempts: 4 });
    expect(clock() - start).toBe(7000);

    expect(sent).toHaveLength(4);
    expect(new Set(sent.map((s) => s.body)).size).toBe(1);
    for (const s of sent) {
      expect(s.headers['ledger-event-id']).toBe(eventId);
      expect(() => verifySignature(s.body, s.headers['ledger-signature'], ep.secret, { now: Math.floor(clock() / 1000) })).not.toThrow();
    }

    // Dead letters stay put until an operator re-drives them.
    clock.advance(10 * 3600_000);
    expect(await dispatcher.dispatchDue()).toEqual({ delivered: 0, retrying: 0, dead: 0 });
    redriveDelivery(db, delivery().id, clock());
    const ok = new WebhookDispatcher(db, { policy, clock, send: async () => ({ status: 204 }) });
    expect((await ok.dispatchDue()).delivered).toBe(1);
    expect(delivery()).toMatchObject({ status: 'delivered', attempts: 1, last_error: null });
  });

  it('treats thrown network errors as failures and recovers on a later success', async () => {
    const { db, clock, delivery } = outboxFixture();
    let calls = 0;
    const dispatcher = new WebhookDispatcher(db, {
      policy, clock,
      send: async () => {
        if (++calls === 1) throw new Error('ECONNREFUSED');
        return { status: 200 };
      },
    });
    await dispatcher.dispatchDue();
    expect(delivery()).toMatchObject({ status: 'pending', attempts: 1, last_error: 'ECONNREFUSED' });
    clock.advance(1000);
    await dispatcher.dispatchDue();
    expect(delivery()).toMatchObject({ status: 'delivered', attempts: 2 });
  });

  it('leases claimed rows: a second worker cannot send them until the lease expires', async () => {
    const { db, clock, delivery } = outboxFixture();
    let release!: () => void;
    const slow = new WebhookDispatcher(db, { clock, leaseMs: 5000, send: () => new Promise((r) => (release = () => r({ status: 200 }))) });
    const other = new WebhookDispatcher(db, { clock, leaseMs: 5000, send: async () => ({ status: 200 }) });
    const inFlight = slow.dispatchDue();
    expect(delivery().status).toBe('in_flight');
    expect((await other.dispatchDue()).delivered).toBe(0);
    clock.advance(5000); // the first worker "died": lease expired
    expect((await other.dispatchDue()).delivered).toBe(1);
    release();
    await inFlight;
  });

  it('events are only emitted if the surrounding transaction commits', () => {
    const { db } = outboxFixture();
    const before = all(db, 'SELECT * FROM events').length;
    expect(() => tx(db, () => {
      emitEvent(db, 'payment_intent.created', { id: 'pi_x', object: 'payment_intent' }, 0);
      throw new Error('boom');
    })).toThrow('boom');
    expect(all(db, 'SELECT * FROM events')).toHaveLength(before);
    expect(() => emitEvent(db, 'payment_intent.created', {}, 0)).toThrow(/inside a transaction/);
  });

  it('end to end over HTTP: API -> outbox -> dispatcher -> receiver verifies, dedupes, and rejects forgeries', async () => {
    const { db, post } = testApp();
    const receiver = new WebhookReceiver();
    const url = await receiver.listen(0);
    try {
      const ep = (await post('/v1/webhook_endpoints', { url }, { 'ledger-version': '2026-11-01' })).json();
      receiver.setSecrets([ep.secret]);
      const pi = (await post('/v1/payment_intents', { amount: 1200, currency: 'gbp' })).json();
      await post(`/v1/payment_intents/${pi.id}/confirm`, { payment_method: 'pm_card_visa' });
      await post('/v1/refunds', { payment_intent: pi.id, amount: 200 });

      receiver.simulateOutage(1);
      const dispatcher = new WebhookDispatcher(db, { send: fetchSender(2000), policy: { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0, jitter: 0 } });
      await dispatcher.dispatchDue();
      await dispatcher.dispatchDue();
      expect(receiver.received.map((e) => e.type).sort()).toEqual(
        ['payment_intent.created', 'payment_intent.processing', 'payment_intent.succeeded', 'refund.created'].sort(),
      );
      expect(all(db, `SELECT * FROM webhook_deliveries WHERE status <> 'delivered'`)).toHaveLength(0);

      // Redelivery of the same event (at-least-once) is deduped by the receiver.
      run(db, `UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = 0 WHERE event_id = ?`, receiver.received[0]!.id);
      await dispatcher.dispatchDue();
      expect(receiver.duplicates).toBe(1);

      const forged = await fetch(url, { method: 'POST', body: '{}', headers: { 'ledger-signature': signatureHeader('{}', 'whsec_nope', Math.floor(Date.now() / 1000)) } });
      expect(forged.status).toBe(400);
    } finally {
      await receiver.close();
    }
  });
});
