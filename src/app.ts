import Fastify, { LogController, type FastifyError, type FastifyInstance } from 'fastify';
import { API_VERSIONS, parseApiVersion, renderForVersion, versionChangelog, type ApiVersion } from './api-versions.js';
import type { Db } from './db/connection.js';
import { newId } from './domain/ids.js';
import { ApiError } from './errors.js';
import { IdempotencyStore, requestHash, validateKey } from './idempotency/idempotency.js';
import { PaymentService } from './payments/service.js';
import { MockProcessor, type PaymentProcessor } from './payments/processor.js';
import { ledgerRoutes } from './routes/ledger.js';
import { paymentIntentRoutes } from './routes/payment-intents.js';
import { refundRoutes } from './routes/refunds.js';
import { webhookRoutes } from './routes/webhooks.js';

declare module 'fastify' {
  interface FastifyRequest {
    apiVersion: ApiVersion;
    idempotencyKey?: string;
    idempotentReplay?: boolean;
  }
}

export interface AppOptions {
  db: Db;
  processor?: PaymentProcessor;
  clock?: () => number;
  defaultApiVersion?: ApiVersion;
  feeBps?: number;
  /** pino log level, or false to disable logging (tests). */
  logLevel?: string | false;
  idempotencyLockTtlMs?: number;
}

export interface AppContext {
  db: Db;
  clock: () => number;
  payments: PaymentService;
  idempotency: IdempotencyStore;
}

export function buildApp(opts: AppOptions): { app: FastifyInstance; ctx: AppContext } {
  const clock = opts.clock ?? Date.now;
  const defaultVersion = opts.defaultApiVersion ?? '2026-06-01';
  const ctx: AppContext = {
    db: opts.db,
    clock,
    payments: new PaymentService({ db: opts.db, processor: opts.processor ?? new MockProcessor(), clock, feeBps: opts.feeBps ?? 290 }),
    idempotency: new IdempotencyStore(opts.db, clock, opts.idempotencyLockTtlMs),
  };

  const app = Fastify({
    logger: opts.logLevel === false ? false : { level: opts.logLevel ?? 'info' },
    genReqId: () => newId('req'),
    requestIdHeader: false, // never trust a client-supplied id for our logs
    logController: new LogController({ requestIdLogLabel: 'request_id' }),
    bodyLimit: 64 * 1024,
  });

  app.decorateRequest('apiVersion', defaultVersion);

  app.addHook('onRequest', async (req, reply) => {
    reply.header('request-id', req.id);
    const header = req.headers['ledger-version'];
    req.apiVersion = parseApiVersion(Array.isArray(header) ? header[0] : header, defaultVersion);
    reply.header('ledger-version', req.apiVersion);
  });

  // Idempotency for every POST. Runs after body parsing so the body can be hashed.
  app.addHook('preHandler', async (req, reply) => {
    if (req.method !== 'POST' || req.routeOptions.url === undefined) return; // unknown routes 404 first
    const header = req.headers['idempotency-key'];
    const key = validateKey(Array.isArray(header) ? header[0] : header);
    const path = req.url.split('?')[0]!;
    const result = ctx.idempotency.begin(key, req.method, path, requestHash(req.method, path, req.body));
    if (result.kind === 'replay') {
      req.idempotentReplay = true;
      req.log.info({ idempotency_key: key }, 'idempotent replay');
      reply.code(result.status).header('content-type', 'application/json; charset=utf-8').header('idempotent-replayed', 'true');
      return reply.send(result.body);
    }
    req.idempotencyKey = key;
  });

  // Render every resource for the caller's pinned API version.
  app.addHook('preSerialization', async (req, _reply, payload) => renderForVersion(payload, req.apiVersion));

  app.addHook('onSend', async (req, reply, payload) => {
    if (req.idempotencyKey && !req.idempotentReplay) {
      // 5xx means "we don't know if it worked": free the key so a retry can run.
      // Everything else (including 4xx) is a final answer and is replayed.
      if (reply.statusCode >= 500) ctx.idempotency.release(req.idempotencyKey);
      else ctx.idempotency.complete(req.idempotencyKey, reply.statusCode, String(payload));
    }
    return payload;
  });

  app.setErrorHandler((err: FastifyError | ApiError, req, reply) => {
    let apiErr: ApiError;
    if (err instanceof ApiError) {
      apiErr = err;
    } else if (err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' || err.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' || err.statusCode === 400) {
      apiErr = new ApiError(400, 'invalid_request_error', 'body_invalid', `Request body could not be parsed: ${err.message}`);
    } else if (err.statusCode === 413) {
      apiErr = new ApiError(413, 'invalid_request_error', 'body_too_large', 'Request body is too large');
    } else {
      req.log.error({ err }, 'unhandled error');
      apiErr = new ApiError(500, 'api_error', 'internal_error', 'An unexpected error occurred. It is safe to retry with the same Idempotency-Key.');
    }
    if (apiErr.status >= 500) req.log.error({ code: apiErr.code }, apiErr.message);
    else req.log.info({ code: apiErr.code, type: apiErr.type }, apiErr.message);
    reply.code(apiErr.status).send(apiErr.toJSON(req.id));
  });

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send(new ApiError(404, 'not_found_error', 'route_not_found', `No route ${req.method} ${req.url.split('?')[0]}`).toJSON(req.id));
  });

  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/v1/versions', async () => ({ versions: API_VERSIONS, default: defaultVersion, changelog: versionChangelog() }));

  paymentIntentRoutes(app, ctx);
  refundRoutes(app, ctx);
  webhookRoutes(app, ctx);
  ledgerRoutes(app, ctx);

  return { app, ctx };
}
