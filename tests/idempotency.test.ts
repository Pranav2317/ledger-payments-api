import { describe, expect, it } from 'vitest';
import { all } from '../src/db/connection.js';
import { canonicalJson, IdempotencyStore, requestHash } from '../src/idempotency/idempotency.js';
import { MockProcessor } from '../src/payments/processor.js';
import { fakeClock, freshDb, testApp } from './helpers.js';

const body = { amount: 2500, currency: 'usd', description: 'order 1' };

describe('idempotency keys over HTTP', () => {
  it('rejects POSTs without an Idempotency-Key', async () => {
    const { app } = testApp();
    const res = await app.inject({ method: 'POST', url: '/v1/payment_intents', payload: body });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('idempotency_key_missing');
  });

  it('replays the exact stored response for a retried request', async () => {
    const { post, db } = testApp();
    const first = await post('/v1/payment_intents', body, { 'idempotency-key': 'k1' });
    const second = await post('/v1/payment_intents', body, { 'idempotency-key': 'k1' });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(second.body).toBe(first.body);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(all(db, 'SELECT id FROM payment_intents')).toHaveLength(1);
  });

  it('treats key order in the JSON body as the same request', async () => {
    const { post } = testApp();
    await post('/v1/payment_intents', { amount: 100, currency: 'usd' }, { 'idempotency-key': 'k' });
    const again = await post('/v1/payment_intents', { currency: 'usd', amount: 100 }, { 'idempotency-key': 'k' });
    expect(again.headers['idempotent-replayed']).toBe('true');
  });

  it('returns 409 when a key is reused with a different body or a different endpoint', async () => {
    const { post } = testApp();
    const created = await post('/v1/payment_intents', body, { 'idempotency-key': 'k1' });
    const diffBody = await post('/v1/payment_intents', { ...body, amount: 9999 }, { 'idempotency-key': 'k1' });
    expect(diffBody.statusCode).toBe(409);
    expect(diffBody.json().error).toMatchObject({ type: 'idempotency_error', code: 'idempotency_key_reused' });
    const diffPath = await post(`/v1/payment_intents/${created.json().id}/cancel`, {}, { 'idempotency-key': 'k1' });
    expect(diffPath.statusCode).toBe(409);
  });

  it('replays business errors too, so a retry cannot change the answer', async () => {
    const { post } = testApp();
    const pi = (await post('/v1/payment_intents', body)).json();
    await post(`/v1/payment_intents/${pi.id}/cancel`);
    const first = await post(`/v1/payment_intents/${pi.id}/cancel`, {}, { 'idempotency-key': 'c2' });
    const retry = await post(`/v1/payment_intents/${pi.id}/cancel`, {}, { 'idempotency-key': 'c2' });
    expect(first.statusCode).toBe(409);
    expect(retry.body).toBe(first.body);
    expect(retry.headers['idempotent-replayed']).toBe('true');
  });

  it('concurrent duplicate confirms: the processor is charged once; the duplicate gets 409 in_progress', async () => {
    const processor = new MockProcessor(50);
    const { post } = testApp({ processor });
    const pi = (await post('/v1/payment_intents', body)).json();
    const headers = { 'idempotency-key': 'confirm-1' };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => post(`/v1/payment_intents/${pi.id}/confirm`, { payment_method: 'pm_card_visa' }, headers)),
    );
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 409, 409, 409, 409]);
    for (const r of results.filter((r) => r.statusCode === 409)) {
      expect(r.json().error.code).toBe('idempotency_request_in_progress');
    }
    expect(processor.calls).toBe(1);
    // Once finished, the same key replays the success.
    const replay = await post(`/v1/payment_intents/${pi.id}/confirm`, { payment_method: 'pm_card_visa' }, headers);
    expect(replay.statusCode).toBe(200);
    expect(replay.json().status).toBe('succeeded');
    expect(replay.headers['idempotent-replayed']).toBe('true');
  });

  it('concurrent duplicate creates produce exactly one PaymentIntent', async () => {
    const { post, db } = testApp();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => post('/v1/payment_intents', body, { 'idempotency-key': 'same' })),
    );
    expect(all(db, 'SELECT id FROM payment_intents')).toHaveLength(1);
    const ids = new Set(results.filter((r) => r.statusCode === 201).map((r) => r.json().id));
    expect(ids.size).toBe(1);
    for (const r of results) expect([201, 409]).toContain(r.statusCode);
  });

  it('two concurrent confirms with DIFFERENT keys: the state machine lets only one through', async () => {
    const processor = new MockProcessor(30);
    const { post } = testApp({ processor });
    const pi = (await post('/v1/payment_intents', body)).json();
    const [a, b] = await Promise.all([
      post(`/v1/payment_intents/${pi.id}/confirm`, { payment_method: 'pm_card_visa' }),
      post(`/v1/payment_intents/${pi.id}/confirm`, { payment_method: 'pm_card_visa' }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect([a, b].find((r) => r.statusCode === 409)!.json().error.code).toBe('payment_intent_unexpected_state');
    expect(processor.calls).toBe(1);
  });
});

describe('IdempotencyStore', () => {
  it('releases a key after a 5xx so the retry can run', () => {
    const store = new IdempotencyStore(freshDb());
    expect(store.begin('k', 'POST', '/x', 'h').kind).toBe('proceed');
    store.release('k');
    expect(store.begin('k', 'POST', '/x', 'h').kind).toBe('proceed');
  });

  it('lets a retry take over a stale in-progress lock (crashed worker) but not a fresh one', () => {
    const clock = fakeClock();
    const store = new IdempotencyStore(freshDb(), clock, 1000);
    store.begin('k', 'POST', '/x', 'h');
    expect(() => store.begin('k', 'POST', '/x', 'h')).toThrow(/still being processed/);
    clock.advance(1001);
    expect(store.begin('k', 'POST', '/x', 'h').kind).toBe('proceed');
  });

  it('stores and replays completed responses, and purges old ones', () => {
    const clock = fakeClock();
    const store = new IdempotencyStore(freshDb(), clock);
    store.begin('k', 'POST', '/x', 'h');
    store.complete('k', 201, '{"ok":true}');
    expect(store.begin('k', 'POST', '/x', 'h')).toEqual({ kind: 'replay', status: 201, body: '{"ok":true}' });
    clock.advance(25 * 3600_000);
    expect(store.purgeOlderThan(24 * 3600_000)).toBe(1);
  });

  it('hashes canonically: key order does not matter, values and paths do', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[1,{"y":2,"z":1}]},"b":1}');
    expect(requestHash('POST', '/a', { x: 1, y: 2 })).toBe(requestHash('post', '/a', { y: 2, x: 1 }));
    expect(requestHash('POST', '/a', { x: 1 })).not.toBe(requestHash('POST', '/a', { x: 2 }));
    expect(requestHash('POST', '/a', { x: 1 })).not.toBe(requestHash('POST', '/b', { x: 1 }));
  });
});
