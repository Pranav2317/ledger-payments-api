import { createHash } from 'node:crypto';
import { one, run, tx, type Db } from '../db/connection.js';
import { ApiError, invalidRequest } from '../errors.js';

export type BeginResult = { kind: 'proceed' } | { kind: 'replay'; status: number; body: string };

interface KeyRow {
  key: string;
  request_hash: string;
  state: 'in_progress' | 'completed';
  response_status: number | null;
  response_body: string | null;
  locked_until: number | null;
}

/** Stable JSON: object keys sorted recursively, so `{a,b}` and `{b,a}` hash the same. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function requestHash(method: string, path: string, body: unknown): string {
  return createHash('sha256').update(`${method.toUpperCase()} ${path}\n${canonicalJson(body ?? {})}`).digest('hex');
}

export function validateKey(key: string | undefined): string {
  if (key === undefined || key === '') {
    throw invalidRequest('idempotency_key_missing', 'POST requests require an Idempotency-Key header', 'Idempotency-Key');
  }
  if (key.length > 255 || !/^[\x21-\x7e]+$/.test(key)) {
    throw invalidRequest('idempotency_key_invalid', 'Idempotency-Key must be 1-255 printable ASCII characters', 'Idempotency-Key');
  }
  return key;
}

/**
 * Idempotency-key store.
 *
 * begin():   atomically claims the key (INSERT under the write lock). Only one
 *            request can hold a key; a concurrent duplicate gets 409 instead of
 *            executing twice. A completed key replays the stored response.
 * complete(): stores the response so retries get byte-identical results.
 * release(): frees the key after a 5xx so the client can safely retry.
 *
 * If a process dies mid-request the key stays locked until `lockTtlMs`
 * elapses, then the next retry may take it over.
 */
export class IdempotencyStore {
  constructor(
    private readonly db: Db,
    private readonly clock: () => number = Date.now,
    private readonly lockTtlMs = 60_000,
  ) {}

  begin(key: string, method: string, path: string, hash: string): BeginResult {
    return tx(this.db, () => {
      const now = this.clock();
      const row = one<KeyRow>(this.db, 'SELECT * FROM idempotency_keys WHERE key = ?', key);
      if (!row) {
        run(this.db,
          `INSERT INTO idempotency_keys (key, request_method, request_path, request_hash, state, locked_until, created_at)
           VALUES (?, ?, ?, ?, 'in_progress', ?, ?)`,
          key, method, path, hash, now + this.lockTtlMs, now);
        return { kind: 'proceed' };
      }
      if (row.request_hash !== hash) {
        throw new ApiError(409, 'idempotency_error', 'idempotency_key_reused',
          'This Idempotency-Key was already used with a different request (method, path or body). Use a new key for a new request.',
          'Idempotency-Key');
      }
      if (row.state === 'completed') {
        return { kind: 'replay', status: row.response_status!, body: row.response_body! };
      }
      if ((row.locked_until ?? 0) > now) {
        throw new ApiError(409, 'idempotency_error', 'idempotency_request_in_progress',
          'A request with this Idempotency-Key is still being processed. Retry after it completes.',
          'Idempotency-Key');
      }
      // Stale lock from a crashed attempt: take it over.
      run(this.db, 'UPDATE idempotency_keys SET locked_until = ? WHERE key = ?', now + this.lockTtlMs, key);
      return { kind: 'proceed' };
    });
  }

  complete(key: string, status: number, body: string): void {
    run(this.db,
      `UPDATE idempotency_keys SET state = 'completed', response_status = ?, response_body = ?, locked_until = NULL
        WHERE key = ? AND state = 'in_progress'`,
      status, body, key);
  }

  release(key: string): void {
    run(this.db, `DELETE FROM idempotency_keys WHERE key = ? AND state = 'in_progress'`, key);
  }

  /** Drop completed keys older than `maxAgeMs` (keys are a retry window, not an audit log). */
  purgeOlderThan(maxAgeMs: number): number {
    return run(this.db, `DELETE FROM idempotency_keys WHERE state = 'completed' AND created_at < ?`, this.clock() - maxAgeMs).changes;
  }
}
