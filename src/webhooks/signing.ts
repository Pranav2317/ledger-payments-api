import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Header format:  Ledger-Signature: t=<unix seconds>,v1=<hex hmac>[,v1=<hex hmac>...]
 * Signed payload: `${t}.${rawBody}` with HMAC-SHA256 and the endpoint secret.
 *
 * Binding the timestamp into the MAC means an attacker cannot replay an old
 * body with a fresh timestamp; the tolerance window bounds how long a captured
 * request stays usable. Multiple v1 values allow zero-downtime secret rotation.
 */
export const SIGNATURE_HEADER = 'ledger-signature';
export const DEFAULT_TOLERANCE_SECONDS = 300;

export function computeSignature(payload: string, secret: string, timestamp: number): string {
  return createHmac('sha256', secret).update(`${timestamp}.${payload}`, 'utf8').digest('hex');
}

export function signatureHeader(payload: string, secrets: string | string[], timestamp: number): string {
  const list = Array.isArray(secrets) ? secrets : [secrets];
  return [`t=${timestamp}`, ...list.map((s) => `v1=${computeSignature(payload, s, timestamp)}`)].join(',');
}

export type VerifyFailure = 'malformed_header' | 'timestamp_outside_tolerance' | 'no_matching_signature';

export class SignatureVerificationError extends Error {
  constructor(readonly reason: VerifyFailure, message: string) {
    super(message);
    this.name = 'SignatureVerificationError';
  }
}

export interface VerifyOptions {
  toleranceSeconds?: number;
  /** Current time in unix seconds (injectable for tests). */
  now?: number;
}

function parseHeader(header: string): { timestamp: number; signatures: string[] } {
  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === 't' && /^\d+$/.test(value)) timestamp = Number(value);
    else if (key === 'v1' && /^[0-9a-f]{64}$/.test(value)) signatures.push(value);
  }
  if (timestamp === undefined || signatures.length === 0) {
    throw new SignatureVerificationError('malformed_header', 'signature header must contain t=<ts> and at least one v1=<sig>');
  }
  return { timestamp, signatures };
}

/** Verify a webhook. Throws SignatureVerificationError; returns the signed timestamp on success. */
export function verifySignature(
  payload: string,
  header: string | undefined,
  secrets: string | string[],
  opts: VerifyOptions = {},
): number {
  if (!header) throw new SignatureVerificationError('malformed_header', 'missing signature header');
  const { timestamp, signatures } = parseHeader(header);
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const tolerance = opts.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (Math.abs(now - timestamp) > tolerance) {
    throw new SignatureVerificationError('timestamp_outside_tolerance', `timestamp ${timestamp} is outside the ${tolerance}s tolerance`);
  }
  const candidates = (Array.isArray(secrets) ? secrets : [secrets]).map((s) =>
    Buffer.from(computeSignature(payload, s, timestamp), 'hex'),
  );
  for (const sig of signatures) {
    const given = Buffer.from(sig, 'hex');
    if (candidates.some((c) => c.length === given.length && timingSafeEqual(c, given))) return timestamp;
  }
  throw new SignatureVerificationError('no_matching_signature', 'no signature matches the payload');
}
