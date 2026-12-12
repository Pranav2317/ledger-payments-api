import { describe, expect, it } from 'vitest';
import { all, openDatabase } from '../src/db/connection.js';
import { migrate, MigrationError, migrationStatus } from '../src/db/migrate.js';
import { migrations } from '../src/db/migrations.js';

describe('schema migrations', () => {
  it('applies every migration once, in order, and is a no-op on re-run', () => {
    const db = openDatabase(':memory:');
    expect(migrate(db)).toEqual(migrations.map((m) => m.id));
    expect(migrate(db)).toEqual([]);
    expect(migrationStatus(db).every((m) => m.applied)).toBe(true);
  });

  it('upgrades a database that is on an older schema (expand step keeps old rows valid)', () => {
    const db = openDatabase(':memory:');
    migrate(db, migrations.slice(0, 1));
    db.exec(`INSERT INTO payment_intents (id, amount, currency, status, created_at, updated_at)
             VALUES ('pi_old', 100, 'usd', 'requires_payment_method', 0, 0)`);
    expect(migrationStatus(db).filter((m) => !m.applied).map((m) => m.id)).toEqual([2, 3]);
    expect(migrate(db)).toEqual([2, 3]);
    const row = all<{ failure_message: string | null; fee_bps: number }>(db, `SELECT failure_message, fee_bps FROM payment_intents`)[0]!;
    expect(row).toEqual({ failure_message: null, fee_bps: 0 });
  });

  it('refuses to run if an applied migration was edited', () => {
    const db = openDatabase(':memory:');
    migrate(db);
    const edited = migrations.map((m) => (m.id === 2 ? { ...m, sql: m.sql + ' -- tweak' } : m));
    expect(() => migrate(db, edited)).toThrow(MigrationError);
    expect(() => migrate(db, edited)).toThrow(/checksum mismatch/);
  });

  it('refuses to run old code against a newer schema', () => {
    const db = openDatabase(':memory:');
    migrate(db);
    expect(() => migrate(db, migrations.slice(0, 2))).toThrow(/does not know about/);
  });

  it('rolls back a failing migration completely', () => {
    const db = openDatabase(':memory:');
    const broken = [
      ...migrations,
      { id: 99, name: 'broken', sql: 'CREATE TABLE half_done (id INTEGER); SELECT * FROM no_such_table;' },
    ];
    expect(() => migrate(db, broken)).toThrow(/migration 99 \(broken\) failed/);
    expect(all(db, `SELECT name FROM sqlite_master WHERE name = 'half_done'`)).toHaveLength(0);
    expect(migrationStatus(db, broken).find((m) => m.id === 99)!.applied).toBe(false);
    expect(migrationStatus(db, broken).filter((m) => m.applied)).toHaveLength(migrations.length);
  });

  it('rejects duplicate ids', () => {
    const db = openDatabase(':memory:');
    expect(() => migrate(db, [migrations[0]!, { ...migrations[0]!, name: 'dup' }])).toThrow(/duplicate/);
  });
});
