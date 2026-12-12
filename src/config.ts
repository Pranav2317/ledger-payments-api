import { existsSync } from 'node:fs';
import { isApiVersion, type ApiVersion } from './api-versions.js';
import type { RetryPolicy } from './webhooks/dispatcher.js';

export interface Config {
  port: number;
  databasePath: string;
  defaultApiVersion: ApiVersion;
  logLevel: string;
  feeBps: number;
  webhookPolicy: RetryPolicy;
  webhookPollIntervalMs: number;
  receiverPort: number;
}

function int(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (env === process.env && existsSync('.env')) process.loadEnvFile('.env');
  const defaultApiVersion = env.DEFAULT_API_VERSION ?? '2026-06-01';
  if (!isApiVersion(defaultApiVersion)) throw new Error(`DEFAULT_API_VERSION '${defaultApiVersion}' is not a known version`);
  return {
    port: int(env, 'PORT', 4000),
    databasePath: env.DATABASE_PATH ?? './data/ledger.db',
    defaultApiVersion,
    logLevel: env.LOG_LEVEL ?? 'info',
    feeBps: int(env, 'FEE_BPS', 290),
    webhookPolicy: {
      maxAttempts: int(env, 'WEBHOOK_MAX_ATTEMPTS', 8),
      baseDelayMs: int(env, 'WEBHOOK_BASE_DELAY_MS', 1000),
      maxDelayMs: int(env, 'WEBHOOK_MAX_DELAY_MS', 3_600_000),
      jitter: 0.1,
    },
    webhookPollIntervalMs: int(env, 'WEBHOOK_POLL_INTERVAL_MS', 500),
    receiverPort: int(env, 'RECEIVER_PORT', 4100),
  };
}
