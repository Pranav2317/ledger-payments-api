import { createHash } from 'node:crypto';
import { one, run, type Db } from './db/connection.js';
import { invalidRequest } from './errors.js';

export const FLAGS = ['ledger_fees'] as const;
export type FlagKey = (typeof FLAGS)[number];

/** Deterministic 0..99 bucket, so a subject always gets the same answer at a given rollout percent. */
export function bucket(flag: string, subjectId: string): number {
  return createHash('sha256').update(`${flag}:${subjectId}`).digest().readUInt32BE(0) % 100;
}

export function getRollout(db: Db, flag: FlagKey): number {
  return one<{ rollout_percent: number }>(db, 'SELECT rollout_percent FROM feature_flags WHERE key = ?', flag)?.rollout_percent ?? 0;
}

export function setRollout(db: Db, flag: string, percent: number, now = Date.now()): void {
  if (!(FLAGS as readonly string[]).includes(flag)) throw invalidRequest('flag_unknown', `Unknown flag '${flag}'`);
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
    throw invalidRequest('flag_percent_invalid', 'rollout percent must be an integer 0-100');
  }
  run(db, `INSERT INTO feature_flags (key, rollout_percent, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET rollout_percent = excluded.rollout_percent, updated_at = excluded.updated_at`,
    flag, percent, now);
}

export function isEnabledFor(db: Db, flag: FlagKey, subjectId: string): boolean {
  return bucket(flag, subjectId) < getRollout(db, flag);
}
