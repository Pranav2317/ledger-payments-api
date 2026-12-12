import { all, one, run, tx, type Db } from '../db/connection.js';
import { signatureHeader } from './signing.js';
import type { DeliveryRow, EndpointRow } from './outbox.js';

export interface RetryPolicy {
  /** Total attempts before a delivery is dead-lettered. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** +/- fraction of the delay to randomise, to avoid synchronized retry storms. 0 disables. */
  jitter: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = { maxAttempts: 8, baseDelayMs: 1000, maxDelayMs: 3_600_000, jitter: 0.1 };

/** Delay before the next attempt after `failedAttempts` failures (1-based): base * 2^(n-1), capped, with jitter. */
export function retryDelayMs(failedAttempts: number, policy: RetryPolicy, random: () => number = Math.random): number {
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (failedAttempts - 1));
  const jittered = exp + exp * policy.jitter * (random() * 2 - 1);
  return Math.max(0, Math.min(policy.maxDelayMs, Math.round(jittered)));
}

export interface OutgoingWebhook {
  url: string;
  headers: Record<string, string>;
  body: string;
}
export type Sender = (req: OutgoingWebhook) => Promise<{ status: number }>;

export const fetchSender =
  (timeoutMs = 10_000): Sender =>
  async ({ url, headers, body }) => {
    const res = await fetch(url, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel();
    return { status: res.status };
  };

export interface DispatcherOptions {
  policy?: RetryPolicy;
  send?: Sender;
  clock?: () => number;
  random?: () => number;
  /** How long a claimed delivery is reserved before another worker may reclaim it. */
  leaseMs?: number;
  batchSize?: number;
  log?: (msg: string, fields: Record<string, unknown>) => void;
}

export interface DispatchResult {
  delivered: number;
  retrying: number;
  dead: number;
}

/**
 * Delivers outbox rows at-least-once. Receivers must dedupe on event id.
 * Claiming uses a lease so a crashed worker's deliveries are picked up again
 * after `leaseMs`, and two workers never send the same row concurrently.
 */
export class WebhookDispatcher {
  private readonly policy: RetryPolicy;
  private readonly send: Sender;
  private readonly clock: () => number;
  private readonly random: () => number;
  private readonly leaseMs: number;
  private readonly batchSize: number;
  private readonly log: NonNullable<DispatcherOptions['log']>;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<unknown> | undefined;

  constructor(private readonly db: Db, opts: DispatcherOptions = {}) {
    this.policy = opts.policy ?? DEFAULT_RETRY_POLICY;
    this.send = opts.send ?? fetchSender();
    this.clock = opts.clock ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.leaseMs = opts.leaseMs ?? 30_000;
    this.batchSize = opts.batchSize ?? 50;
    this.log = opts.log ?? (() => {});
  }

  private claim(now: number): DeliveryRow[] {
    return tx(this.db, () => {
      const due = all<DeliveryRow>(this.db,
        `SELECT * FROM webhook_deliveries
          WHERE (status = 'pending' AND next_attempt_at <= ?)
             OR (status = 'in_flight' AND lease_expires_at <= ?)
          ORDER BY next_attempt_at, seq LIMIT ?`, now, now, this.batchSize);
      for (const d of due) {
        run(this.db, `UPDATE webhook_deliveries SET status = 'in_flight', lease_expires_at = ? WHERE id = ?`, now + this.leaseMs, d.id);
      }
      return due;
    });
  }

  private async attempt(d: DeliveryRow): Promise<'delivered' | 'retrying' | 'dead'> {
    const ep = one<EndpointRow>(this.db, 'SELECT * FROM webhook_endpoints WHERE id = ?', d.endpoint_id);
    if (!ep) throw new Error(`endpoint ${d.endpoint_id} missing`);
    let status: number | null = null;
    let error: string | null = null;
    try {
      const ts = Math.floor(this.clock() / 1000);
      const res = await this.send({
        url: ep.url,
        body: d.payload,
        headers: {
          'content-type': 'application/json',
          'user-agent': 'ledger-webhooks/1',
          'ledger-signature': signatureHeader(d.payload, ep.secret, ts),
          'ledger-event-id': d.event_id,
          'ledger-delivery-id': d.id,
        },
      });
      status = res.status;
      if (status < 200 || status >= 300) error = `receiver responded ${status}`;
    } catch (err) {
      error = (err as Error).message || String(err);
    }

    const now = this.clock();
    const attempts = d.attempts + 1;
    if (error === null) {
      run(this.db, `UPDATE webhook_deliveries SET status = 'delivered', attempts = ?, delivered_at = ?, last_response_status = ?,
                    last_error = NULL, lease_expires_at = NULL WHERE id = ?`, attempts, now, status, d.id);
      this.log('webhook delivered', { delivery_id: d.id, event_id: d.event_id, attempts });
      return 'delivered';
    }
    if (attempts >= this.policy.maxAttempts) {
      run(this.db, `UPDATE webhook_deliveries SET status = 'dead', attempts = ?, last_response_status = ?, last_error = ?,
                    lease_expires_at = NULL WHERE id = ?`, attempts, status, error, d.id);
      this.log('webhook dead-lettered', { delivery_id: d.id, event_id: d.event_id, attempts, error });
      return 'dead';
    }
    const delay = retryDelayMs(attempts, this.policy, this.random);
    run(this.db, `UPDATE webhook_deliveries SET status = 'pending', attempts = ?, next_attempt_at = ?, last_response_status = ?,
                  last_error = ?, lease_expires_at = NULL WHERE id = ?`, attempts, now + delay, status, error, d.id);
    this.log('webhook attempt failed; will retry', { delivery_id: d.id, attempts, retry_in_ms: delay, error });
    return 'retrying';
  }

  async dispatchDue(): Promise<DispatchResult> {
    const claimed = this.claim(this.clock());
    const outcomes = await Promise.all(claimed.map((d) => this.attempt(d)));
    return {
      delivered: outcomes.filter((o) => o === 'delivered').length,
      retrying: outcomes.filter((o) => o === 'retrying').length,
      dead: outcomes.filter((o) => o === 'dead').length,
    };
  }

  start(intervalMs: number): void {
    const tick = () => {
      this.running = this.dispatchDue()
        .catch((err) => this.log('dispatcher tick failed', { error: String(err) }))
        .finally(() => {
          if (this.timer !== undefined) this.timer = setTimeout(tick, intervalMs);
        });
    };
    this.timer = setTimeout(tick, intervalMs);
  }

  async stop(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.running;
  }
}
