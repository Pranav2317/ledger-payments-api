import { randomBytes } from 'node:crypto';
import { all, one, run, type Db } from '../db/connection.js';
import { newId } from '../domain/ids.js';
import { ApiError, invalidRequest, notFound } from '../errors.js';
import { renderForVersion, type ApiVersion } from '../api-versions.js';

export const EVENT_TYPES = [
  'payment_intent.created',
  'payment_intent.processing',
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'payment_intent.canceled',
  'refund.created',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface EndpointRow {
  id: string;
  url: string;
  secret: string;
  api_version: ApiVersion;
  created_at: number;
}

export interface DeliveryRow {
  seq: number;
  id: string;
  event_id: string;
  endpoint_id: string;
  payload: string;
  status: 'pending' | 'in_flight' | 'delivered' | 'dead';
  attempts: number;
  next_attempt_at: number;
  lease_expires_at: number | null;
  last_error: string | null;
  last_response_status: number | null;
  delivered_at: number | null;
  created_at: number;
}

/**
 * Record an event and one outbox row per endpoint. Called inside the same
 * transaction as the state change, so an event exists if and only if the
 * change committed (no "charged but never notified", no "notified but rolled back").
 * The payload is rendered once, in the endpoint's pinned API version, so every
 * retry sends byte-identical bodies.
 */
export function emitEvent(db: Db, type: EventType, resource: Record<string, unknown>, now: number): string {
  if (!db.isTransaction) throw new Error('emitEvent must be called inside a transaction');
  const id = newId('evt');
  run(db, 'INSERT INTO events (id, type, data, created_at) VALUES (?, ?, ?, ?)', id, type, JSON.stringify(resource), now);
  for (const ep of all<EndpointRow>(db, 'SELECT * FROM webhook_endpoints')) {
    const event = renderForVersion(
      { id, object: 'event', type, api_version: ep.api_version, created: Math.floor(now / 1000), data: { object: resource } },
      ep.api_version,
    );
    run(db, `INSERT INTO webhook_deliveries (id, event_id, endpoint_id, payload, status, attempts, next_attempt_at, created_at)
             VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)`,
      newId('whd'), id, ep.id, JSON.stringify(event), now, now);
  }
  return id;
}

export function createEndpoint(db: Db, url: string, apiVersion: ApiVersion, now: number): EndpointRow {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw invalidRequest('url_invalid', 'url must be an absolute http(s) URL', 'url');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalidRequest('url_invalid', 'url must be an absolute http(s) URL', 'url');
  }
  const row: EndpointRow = {
    id: newId('we'),
    url: parsed.toString(),
    secret: `whsec_${randomBytes(24).toString('base64url')}`,
    api_version: apiVersion,
    created_at: now,
  };
  run(db, 'INSERT INTO webhook_endpoints (id, url, secret, api_version, created_at) VALUES (?, ?, ?, ?, ?)',
    row.id, row.url, row.secret, row.api_version, row.created_at);
  return row;
}

export function endpointResource(ep: EndpointRow, includeSecret: boolean) {
  return {
    id: ep.id,
    object: 'webhook_endpoint',
    url: ep.url,
    api_version: ep.api_version,
    created: Math.floor(ep.created_at / 1000),
    ...(includeSecret ? { secret: ep.secret } : {}),
  };
}

export function deliveryResource(d: DeliveryRow) {
  return {
    id: d.id,
    object: 'webhook_delivery',
    event: d.event_id,
    endpoint: d.endpoint_id,
    status: d.status,
    attempts: d.attempts,
    next_attempt_at: d.status === 'pending' ? Math.floor(d.next_attempt_at / 1000) : null,
    last_response_status: d.last_response_status,
    last_error: d.last_error,
    delivered_at: d.delivered_at === null ? null : Math.floor(d.delivered_at / 1000),
    created: Math.floor(d.created_at / 1000),
  };
}

export function getDelivery(db: Db, id: string): DeliveryRow {
  const row = one<DeliveryRow>(db, 'SELECT * FROM webhook_deliveries WHERE id = ?', id);
  if (!row) throw notFound('webhook_delivery', id);
  return row;
}

/** Manually re-drive a dead-lettered delivery (after the receiver is fixed). */
export function redriveDelivery(db: Db, id: string, now: number): DeliveryRow {
  const d = getDelivery(db, id);
  if (d.status !== 'dead') {
    throw new ApiError(409, 'invalid_state_error', 'delivery_not_dead', `Only dead deliveries can be retried (status is '${d.status}')`);
  }
  run(db, `UPDATE webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = ?, lease_expires_at = NULL
           WHERE id = ? AND status = 'dead'`, now, id);
  return getDelivery(db, id);
}
