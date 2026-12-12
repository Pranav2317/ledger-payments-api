import { buildApp, type AppOptions } from '../src/app.js';
import { openDatabase, type Db } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { MockProcessor } from '../src/payments/processor.js';
import { PaymentService } from '../src/payments/service.js';

export function freshDb(): Db {
  const db = openDatabase(':memory:');
  migrate(db);
  return db;
}

export function fakeClock(start = 1_767_225_600_000) {
  let now = start;
  const clock = () => now;
  clock.advance = (ms: number) => {
    now += ms;
  };
  clock.set = (ms: number) => {
    now = ms;
  };
  return clock;
}

export function testApp(opts: Partial<AppOptions> = {}) {
  const db = opts.db ?? freshDb();
  const { app, ctx } = buildApp({ logLevel: false, ...opts, db });
  let n = 0;
  const post = (url: string, body: unknown = {}, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url, payload: body as object, headers: { 'idempotency-key': `auto-${++n}`, ...headers } });
  const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers });
  return { app, ctx, db, post, get };
}

export function service(db: Db, opts: { feeBps?: number; delayMs?: number } = {}) {
  return new PaymentService({ db, processor: new MockProcessor(opts.delayMs ?? 0), clock: Date.now, feeBps: opts.feeBps ?? 290 });
}
