import { createHash } from 'node:crypto';
import { all, one, tx, type Db } from './connection.js';
import { migrations as defaultMigrations, type Migration } from './migrations.js';

export interface MigrationStatus {
  id: number;
  name: string;
  applied: boolean;
  appliedAt: number | null;
}

export class MigrationError extends Error {}

export function checksum(m: Migration): string {
  return createHash('sha256').update(m.sql).digest('hex');
}

function ensureTable(db: Db): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    checksum   TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  )`);
}

interface AppliedRow {
  id: number;
  name: string;
  checksum: string;
  applied_at: number;
}

/** Throws if history in the DB diverges from the code (edited, missing or unknown migrations). */
function verifyHistory(applied: AppliedRow[], list: Migration[]): void {
  const byId = new Map(list.map((m) => [m.id, m]));
  for (const row of applied) {
    const m = byId.get(row.id);
    if (!m) {
      throw new MigrationError(
        `database has migration ${row.id} (${row.name}) that this build does not know about; refusing to run older code against a newer schema`,
      );
    }
    if (checksum(m) !== row.checksum) {
      throw new MigrationError(`migration ${row.id} (${row.name}) was edited after being applied (checksum mismatch)`);
    }
  }
}

/** Apply all pending migrations in order, each in its own transaction. Returns the ids applied. */
export function migrate(db: Db, list: Migration[] = defaultMigrations, now = Date.now()): number[] {
  const sorted = [...list].sort((a, b) => a.id - b.id);
  sorted.forEach((m, i) => {
    if (i > 0 && sorted[i - 1]!.id === m.id) throw new MigrationError(`duplicate migration id ${m.id}`);
  });
  ensureTable(db);
  verifyHistory(all<AppliedRow>(db, 'SELECT * FROM schema_migrations'), sorted);

  const appliedNow: number[] = [];
  for (const m of sorted) {
    tx(db, () => {
      // Re-check inside the write lock so two runners can't both apply it.
      if (one(db, 'SELECT id FROM schema_migrations WHERE id = ?', m.id)) return;
      try {
        db.exec(m.sql);
      } catch (err) {
        throw new MigrationError(`migration ${m.id} (${m.name}) failed: ${(err as Error).message}`);
      }
      db.prepare('INSERT INTO schema_migrations (id, name, checksum, applied_at) VALUES (?, ?, ?, ?)').run(
        m.id,
        m.name,
        checksum(m),
        now,
      );
      appliedNow.push(m.id);
    });
  }
  return appliedNow;
}

export function migrationStatus(db: Db, list: Migration[] = defaultMigrations): MigrationStatus[] {
  ensureTable(db);
  const applied = new Map(all<AppliedRow>(db, 'SELECT * FROM schema_migrations').map((r) => [r.id, r]));
  return [...list]
    .sort((a, b) => a.id - b.id)
    .map((m) => ({ id: m.id, name: m.name, applied: applied.has(m.id), appliedAt: applied.get(m.id)?.applied_at ?? null }));
}
