import { invalidRequest } from './errors.js';

/**
 * Date-based API versions. Handlers always produce the LATEST shape; older
 * versions are served by running "downgrade" transforms newest-first. A
 * breaking change therefore costs one entry in CHANGES and never forks the
 * business logic, and existing integrations keep the shape they were built
 * against until they opt in by sending a newer `Ledger-Version`.
 */
export const API_VERSIONS = ['2026-06-01', '2026-11-01'] as const;
export type ApiVersion = (typeof API_VERSIONS)[number];
export const LATEST_VERSION: ApiVersion = '2026-11-01';

type Json = Record<string, unknown>;

interface VersionChange {
  version: ApiVersion;
  description: string;
  downgrade: Partial<Record<string, (resource: Json) => Json>>;
}

const CHANGES: VersionChange[] = [
  {
    version: '2026-11-01',
    description:
      'PaymentIntent: flat `failure_code` string replaced by structured `last_payment_error: { code, message }`.',
    downgrade: {
      payment_intent: ({ last_payment_error, ...rest }) => ({
        ...rest,
        failure_code: (last_payment_error as { code?: string } | null)?.code ?? null,
      }),
    },
  },
];

export function isApiVersion(v: string): v is ApiVersion {
  return (API_VERSIONS as readonly string[]).includes(v);
}

export function parseApiVersion(header: string | undefined, fallback: ApiVersion): ApiVersion {
  if (header === undefined || header === '') return fallback;
  if (!isApiVersion(header)) {
    throw invalidRequest('api_version_invalid', `Unknown API version '${header}'. Known versions: ${API_VERSIONS.join(', ')}`, 'Ledger-Version');
  }
  return header;
}

/** Render a latest-shape resource (or list / event wrapping resources) for `version`. */
export function renderForVersion(value: unknown, version: ApiVersion): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const obj = value as Json;
  if (obj.object === 'list' && Array.isArray(obj.data)) {
    return { ...obj, data: obj.data.map((d) => renderForVersion(d, version)) };
  }
  if (obj.object === 'event') {
    const data = obj.data as { object: unknown };
    return { ...obj, data: { ...data, object: renderForVersion(data.object, version) } };
  }
  let out = obj;
  for (const change of [...CHANGES].reverse()) {
    if (change.version <= version) break; // ISO dates compare lexicographically
    const fn = typeof out.object === 'string' ? change.downgrade[out.object] : undefined;
    if (fn) out = fn(out);
  }
  return out;
}

export function versionChangelog(): { version: ApiVersion; description: string }[] {
  return CHANGES.map(({ version, description }) => ({ version, description }));
}
