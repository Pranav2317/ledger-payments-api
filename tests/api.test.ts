import { describe, expect, it } from 'vitest';
import { all } from '../src/db/connection.js';
import { bucket, setRollout } from '../src/flags.js';
import { renderForVersion } from '../src/api-versions.js';
import { testApp } from './helpers.js';

describe('error objects and request ids', () => {
  it('every error has the same shape and carries the request id from the response header', async () => {
    const { app, post, get } = testApp();
    const responses = [
      await post('/v1/payment_intents', { amount: -5, currency: 'usd' }),
      await post('/v1/payment_intents', { amount: 100, currency: 'xyz' }),
      await post('/v1/payment_intents', { amount: 100, currency: 'usd', surprise: true }),
      await get('/v1/payment_intents/pi_missing'),
      await get('/v1/nope'),
      await get('/v1/payment_intents', { 'ledger-version': '1999-01-01' }),
      await app.inject({ method: 'POST', url: '/v1/payment_intents', headers: { 'content-type': 'application/json', 'idempotency-key': 'bad-json' }, payload: '{nope' }),
    ];
    const codes = responses.map((r) => [r.statusCode, r.json().error.code]);
    expect(codes).toEqual([
      [400, 'amount_invalid'],
      [400, 'currency_unsupported'],
      [400, 'parameter_unknown'],
      [404, 'resource_missing'],
      [404, 'route_not_found'],
      [400, 'api_version_invalid'],
      [400, 'body_invalid'],
    ]);
    for (const r of responses) {
      const { error } = r.json();
      expect(Object.keys(error).filter((k) => k !== 'param').sort()).toEqual(['code', 'message', 'request_id', 'type']);
      expect(error.request_id).toMatch(/^req_/);
      expect(r.headers['request-id']).toBe(error.request_id);
    }
  });

  it('rejects non-integer and overflowing amounts (minor units only)', async () => {
    const { post } = testApp();
    for (const amount of [10.5, 0, 1_000_000_001, '100']) {
      const r = await post('/v1/payment_intents', { amount, currency: 'usd' });
      expect(r.statusCode).toBe(400);
    }
  });
});

describe('cursor pagination', () => {
  it('walks every item exactly once, newest first, even while new items are inserted', async () => {
    const { post, get } = testApp();
    const created: string[] = [];
    for (let i = 0; i < 23; i++) created.push((await post('/v1/payment_intents', { amount: 100 + i, currency: 'usd' })).json().id);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await get(`/v1/payment_intents?limit=5${cursor ? `&starting_after=${cursor}` : ''}`);
      const page = res.json();
      seen.push(...page.data.map((p: { id: string }) => p.id));
      cursor = page.next_cursor;
      pages++;
      if (pages === 2) await post('/v1/payment_intents', { amount: 999, currency: 'usd' }); // must not shift later pages
    } while (cursor);
    expect(pages).toBe(5);
    expect(seen).toEqual([...created].reverse());
  });

  it('rejects a forged cursor and an out-of-range limit', async () => {
    const { get } = testApp();
    expect((await get('/v1/payment_intents?starting_after=abc')).json().error.code).toBe('cursor_invalid');
    expect((await get('/v1/payment_intents?limit=1000')).statusCode).toBe(400);
  });

  it('filters by status', async () => {
    const { post, get } = testApp();
    const a = (await post('/v1/payment_intents', { amount: 100, currency: 'usd' })).json();
    await post('/v1/payment_intents', { amount: 100, currency: 'usd' });
    await post(`/v1/payment_intents/${a.id}/cancel`);
    const page = (await get('/v1/payment_intents?status=canceled')).json();
    expect(page.data.map((p: { id: string }) => p.id)).toEqual([a.id]);
  });
});

describe('API versioning', () => {
  it('serves the pinned default version and lets callers opt into newer shapes per request', async () => {
    const { post, get } = testApp({ defaultApiVersion: '2026-06-01' });
    const pi = (await post('/v1/payment_intents', { amount: 500, currency: 'usd' })).json();
    await post(`/v1/payment_intents/${pi.id}/confirm`, { payment_method: 'pm_card_insufficient_funds' });

    const legacy = await get(`/v1/payment_intents/${pi.id}`);
    expect(legacy.headers['ledger-version']).toBe('2026-06-01');
    expect(legacy.json()).toMatchObject({ status: 'failed', failure_code: 'insufficient_funds' });
    expect(legacy.json()).not.toHaveProperty('last_payment_error');

    const latest = await get(`/v1/payment_intents/${pi.id}`, { 'ledger-version': '2026-11-01' });
    expect(latest.json().last_payment_error).toEqual({ code: 'insufficient_funds', message: 'Your card has insufficient funds.' });
    expect(latest.json()).not.toHaveProperty('failure_code');

    // Lists are rendered item by item.
    const list = (await get('/v1/payment_intents')).json();
    expect(list.data[0]).toHaveProperty('failure_code', 'insufficient_funds');
  });

  it('renders webhook payloads in the endpoint\'s pinned version', () => {
    const resource = { id: 'pi_1', object: 'payment_intent', last_payment_error: { code: 'card_declined', message: 'x' } };
    const event = { id: 'evt_1', object: 'event', data: { object: resource } };
    expect(renderForVersion(event, '2026-06-01')).toMatchObject({ data: { object: { failure_code: 'card_declined' } } });
    expect(renderForVersion(event, '2026-11-01')).toEqual(event);
    expect(renderForVersion({ error: { code: 'x' } }, '2026-06-01')).toEqual({ error: { code: 'x' } });
  });
});

describe('feature flag: ledger_fees', () => {
  it('buckets deterministically and rolls out by percentage', () => {
    expect(bucket('ledger_fees', 'pi_abc')).toBe(bucket('ledger_fees', 'pi_abc'));
    const ids = Array.from({ length: 2000 }, (_, i) => `pi_${i}`);
    const inBucket = ids.filter((id) => bucket('ledger_fees', id) < 25).length / ids.length;
    expect(inBucket).toBeGreaterThan(0.2);
    expect(inBucket).toBeLessThan(0.3);
  });

  it('decides the fee at creation, so flipping the flag never changes an in-flight payment', async () => {
    const { post, db } = testApp({ feeBps: 290 });
    setRollout(db, 'ledger_fees', 100);
    const withFee = (await post('/v1/payment_intents', { amount: 10_000, currency: 'inr' })).json();
    setRollout(db, 'ledger_fees', 0); // kill switch
    const noFee = (await post('/v1/payment_intents', { amount: 10_000, currency: 'inr' })).json();
    const a = (await post(`/v1/payment_intents/${withFee.id}/confirm`, { payment_method: 'pm_card_visa' })).json();
    const b = (await post(`/v1/payment_intents/${noFee.id}/confirm`, { payment_method: 'pm_card_visa' })).json();
    expect(a.application_fee_amount).toBe(290);
    expect(b.application_fee_amount).toBe(0);
    const invariants = (await testAppGet(db)).json();
    expect(invariants.ok).toBe(true);
  });
});

async function testAppGet(db: ReturnType<typeof testApp>['db']) {
  return testApp({ db }).get('/v1/ledger/invariants');
}

describe('processor outcomes', () => {
  it('a processor timeout leaves the payment processing (never guessed); the async callback settles it', async () => {
    const { post, get, db } = testApp();
    const pi = (await post('/v1/payment_intents', { amount: 700, currency: 'kwd' })).json();
    const confirmed = await post(`/v1/payment_intents/${pi.id}/confirm`, { payment_method: 'pm_card_processor_timeout' });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json().status).toBe('processing');
    expect(all(db, 'SELECT * FROM journal_lines')).toHaveLength(0);

    const cancel = await post(`/v1/payment_intents/${pi.id}/cancel`);
    expect(cancel.json().error.code).toBe('payment_intent_unexpected_state');

    const settled = await post(`/v1/test_helpers/payment_intents/${pi.id}/settle`, { outcome: 'succeeded' });
    expect(settled.json()).toMatchObject({ status: 'succeeded', amount_received: 700 });
    expect((await get('/v1/ledger/invariants')).statusCode).toBe(200);
  });

  it('refunds: partial, remainder, over-refund and refund-of-unpaid are handled', async () => {
    const { post, get } = testApp();
    const pi = (await post('/v1/payment_intents', { amount: 1000, currency: 'usd' })).json();
    expect((await post('/v1/refunds', { payment_intent: pi.id })).json().error.code).toBe('payment_intent_unexpected_state');
    await post(`/v1/payment_intents/${pi.id}/confirm`, { payment_method: 'pm_card_visa' });
    expect((await post('/v1/refunds', { payment_intent: pi.id, amount: 400 })).statusCode).toBe(201);
    expect((await post('/v1/refunds', { payment_intent: pi.id, amount: 601 })).json().error.code).toBe('refund_amount_too_large');
    const rest = (await post('/v1/refunds', { payment_intent: pi.id })).json();
    expect(rest.amount).toBe(600);
    expect((await post('/v1/refunds', { payment_intent: pi.id })).json().error.code).toBe('charge_already_refunded');
    const after = (await get(`/v1/payment_intents/${pi.id}`)).json();
    expect(after).toMatchObject({ status: 'succeeded', amount_refunded: 1000 });
    const refunds = (await get(`/v1/refunds?payment_intent=${pi.id}`)).json();
    expect(refunds.data.map((r: { amount: number }) => r.amount)).toEqual([600, 400]);
  });
});
