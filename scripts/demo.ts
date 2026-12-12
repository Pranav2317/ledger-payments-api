/**
 * npm run demo — a self-contained walkthrough over real HTTP against an
 * in-memory database: idempotent create, concurrent duplicate confirm,
 * illegal transition, partial + full refunds, API versions, signed webhooks
 * with retries, and the ledger invariant check.
 */
import { buildApp } from '../src/app.js';
import { all, openDatabase } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { formatMoney, type Currency } from '../src/domain/money.js';
import { setRollout } from '../src/flags.js';
import { MockProcessor } from '../src/payments/processor.js';
import { WebhookDispatcher } from '../src/webhooks/dispatcher.js';
import { signatureHeader } from '../src/webhooks/signing.js';
import { WebhookReceiver } from '../src/webhooks/receiver.js';

const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const ok = (s: string) => console.log(`  \x1b[32m✓\x1b[0m ${s}`);
const step = (n: number, s: string) => console.log(`\n${bold(`${n}. ${s}`)}`);

const db = openDatabase(':memory:');
migrate(db);
const { app } = buildApp({ db, processor: new MockProcessor(300), logLevel: false, defaultApiVersion: '2026-11-01' });
const base = await app.listen({ port: 0, host: '127.0.0.1' });

const receiverLog: string[] = [];
const receiver = new WebhookReceiver({ log: (l) => receiverLog.push(l) });
const receiverUrl = await receiver.listen(0);

interface Res {
  status: number;
  headers: Headers;
  body: any;
}
async function call(method: string, path: string, opts: { key?: string; body?: unknown; version?: string } = {}): Promise<Res> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.key) headers['idempotency-key'] = opts.key;
  if (opts.version) headers['ledger-version'] = opts.version;
  const res = await fetch(base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  return { status: res.status, headers: res.headers, body: await res.json() };
}
const err = (r: Res) => `${r.status} ${r.body.error.code}: ${dim(r.body.error.message)}`;
const money = (amount: number, currency: string) => formatMoney(amount, currency as Currency);

console.log(bold('\nLedger Payments API — demo') + dim(`  (api ${base}, receiver ${receiverUrl})`));

step(1, 'Register a webhook endpoint (pinned to API version 2026-11-01)');
const ep = await call('POST', '/v1/webhook_endpoints', { key: 'demo-ep', body: { url: receiverUrl } });
receiver.setSecrets([ep.body.secret]);
ok(`${ep.body.id} -> ${ep.body.url}  secret ${ep.body.secret.slice(0, 12)}…`);

step(2, 'Create a PaymentIntent with an Idempotency-Key, then retry it');
const create = await call('POST', '/v1/payment_intents', { key: 'order-1001', body: { amount: 2500, currency: 'usd', description: 'Order #1001' } });
const pi = create.body;
ok(`${create.status} created ${pi.id}  ${money(pi.amount, pi.currency)}  status=${pi.status}`);
const retry = await call('POST', '/v1/payment_intents', { key: 'order-1001', body: { amount: 2500, currency: 'usd', description: 'Order #1001' } });
ok(`${retry.status} retry returned the same object (${retry.body.id === pi.id ? 'same id' : 'DIFFERENT id!'}), Idempotent-Replayed: ${retry.headers.get('idempotent-replayed')}`);
const misuse = await call('POST', '/v1/payment_intents', { key: 'order-1001', body: { amount: 9900, currency: 'usd' } });
ok(`same key, different body -> ${err(misuse)}`);

step(3, 'Fire two identical confirms concurrently (processor takes 300ms)');
const [a, b] = await Promise.all([
  call('POST', `/v1/payment_intents/${pi.id}/confirm`, { key: 'confirm-1001', body: { payment_method: 'pm_card_visa' } }),
  call('POST', `/v1/payment_intents/${pi.id}/confirm`, { key: 'confirm-1001', body: { payment_method: 'pm_card_visa' } }),
]);
for (const r of [a, b]) ok(r.status === 200 ? `200 status=${r.body.status}` : `duplicate -> ${err(r)}`);
const later = await call('POST', `/v1/payment_intents/${pi.id}/confirm`, { key: 'confirm-1001', body: { payment_method: 'pm_card_visa' } });
ok(`retry after completion -> ${later.status} status=${later.body.status} (replayed: ${later.headers.get('idempotent-replayed')})`);

step(4, 'Illegal transition: cancel a succeeded payment');
const cancel = await call('POST', `/v1/payment_intents/${pi.id}/cancel`, { key: 'cancel-1001', body: {} });
ok(err(cancel));

step(5, 'Partial refund, then refund the remainder, then try once more');
const r1 = await call('POST', '/v1/refunds', { key: 'refund-1', body: { payment_intent: pi.id, amount: 1000, reason: 'requested_by_customer' } });
ok(`${r1.status} ${r1.body.id} refunded ${money(r1.body.amount, r1.body.currency)}`);
const tooMuch = await call('POST', '/v1/refunds', { key: 'refund-2a', body: { payment_intent: pi.id, amount: 5000 } });
ok(`over-refund -> ${err(tooMuch)}`);
const r2 = await call('POST', '/v1/refunds', { key: 'refund-2', body: { payment_intent: pi.id } });
ok(`${r2.status} ${r2.body.id} refunded the remaining ${money(r2.body.amount, r2.body.currency)}`);
const r3 = await call('POST', '/v1/refunds', { key: 'refund-3', body: { payment_intent: pi.id, amount: 1 } });
ok(`third refund -> ${err(r3)}`);

step(6, 'A declined card, seen through two API versions');
const jp = await call('POST', '/v1/payment_intents', { key: 'order-2001', body: { amount: 5000, currency: 'jpy' } });
await call('POST', `/v1/payment_intents/${jp.body.id}/confirm`, { key: 'confirm-2001', body: { payment_method: 'pm_card_declined' } });
const oldShape = await call('GET', `/v1/payment_intents/${jp.body.id}`, { version: '2026-06-01' });
const newShape = await call('GET', `/v1/payment_intents/${jp.body.id}`, { version: '2026-11-01' });
ok(`2026-06-01: status=${oldShape.body.status} failure_code=${JSON.stringify(oldShape.body.failure_code)}`);
ok(`2026-11-01: status=${newShape.body.status} last_payment_error=${JSON.stringify(newShape.body.last_payment_error)}`);

step(7, 'Turn on the ledger_fees flag (100%) and take a EUR payment; then page through payments');
setRollout(db, 'ledger_fees', 100);
const eu = await call('POST', '/v1/payment_intents', { key: 'order-3001', body: { amount: 4999, currency: 'eur' } });
const euDone = await call('POST', `/v1/payment_intents/${eu.body.id}/confirm`, { key: 'confirm-3001', body: { payment_method: 'pm_card_mastercard' } });
ok(`${euDone.body.id} ${money(euDone.body.amount, 'eur')} status=${euDone.body.status}, fee ${money(euDone.body.application_fee_amount, 'eur')} (fee decision stored on the payment at creation)`);
setRollout(db, 'ledger_fees', 0);
const page1 = await call('GET', '/v1/payment_intents?limit=2');
const page2 = await call('GET', `/v1/payment_intents?limit=2&starting_after=${page1.body.next_cursor}`);
ok(`page 1: ${page1.body.data.length} items, has_more=${page1.body.has_more}; page 2: ${page2.body.data.length} item(s), has_more=${page2.body.has_more}`);

step(8, 'Deliver webhooks from the outbox; the receiver is down for the first 2 attempts');
receiver.simulateOutage(2);
const dispatcher = new WebhookDispatcher(db, {
  policy: { maxAttempts: 5, baseDelayMs: 200, maxDelayMs: 2000, jitter: 0 },
  log: (msg, f) => receiverLog.push(`[dispatcher] ${msg} ${f.attempts ? `(attempt ${f.attempts}${f.retry_in_ms ? `, retry in ${f.retry_in_ms}ms` : ''})` : ''}`),
});
const pending = () => all<{ n: number }>(db, `SELECT COUNT(*) AS n FROM webhook_deliveries WHERE status IN ('pending','in_flight')`)[0]!.n;
const started = Date.now();
while (pending() > 0 && Date.now() - started < 10_000) {
  await dispatcher.dispatchDue();
  await new Promise((r) => setTimeout(r, 50));
}
for (const line of receiverLog.filter((l) => /retry|outage/.test(l)).slice(0, 4)) console.log(`    ${dim(line)}`);
const deliveries = await call('GET', '/v1/webhook_deliveries?limit=100');
const statusCounts = deliveries.body.data.reduce((m: Record<string, number>, d: any) => ({ ...m, [d.status]: (m[d.status] ?? 0) + 1 }), {});
ok(`deliveries: ${JSON.stringify(statusCounts)}; max attempts on one delivery: ${Math.max(...deliveries.body.data.map((d: any) => d.attempts))}`);
ok(`receiver verified ${receiver.received.length} events: ${[...new Set(receiver.received.map((e) => e.type))].join(', ')}`);

const forgedBody = JSON.stringify({ id: 'evt_forged', type: 'payment_intent.succeeded', data: {} });
const ts = Math.floor(Date.now() / 1000);
const forged = await fetch(receiverUrl, { method: 'POST', body: forgedBody, headers: { 'ledger-signature': signatureHeader(forgedBody, 'whsec_wrong', ts) } });
const replayed = await fetch(receiverUrl, { method: 'POST', body: forgedBody, headers: { 'ledger-signature': signatureHeader(forgedBody, ep.body.secret, ts - 3600) } });
ok(`forged signature -> ${forged.status} (${receiver.rejected.at(-2)?.reason}); hour-old timestamp -> ${replayed.status} (${receiver.rejected.at(-1)?.reason})`);

step(9, 'Ledger balances and invariant check');
const bal = await call('GET', '/v1/ledger/balances');
for (const b of bal.body.data) ok(`${b.account.padEnd(22)} ${money(b.balance, b.currency).padStart(14)}  (dr ${b.debits}, cr ${b.credits})`);
const inv = await call('GET', '/v1/ledger/invariants');
for (const c of inv.body.checks) ok(`${c.ok ? 'PASS' : 'FAIL'} ${c.name}`);
console.log(inv.body.ok ? bold('\nAll ledger invariants hold.\n') : bold('\nINVARIANT VIOLATION\n'));

await receiver.close();
await app.close();
db.close();
process.exit(inv.body.ok ? 0 : 1);
