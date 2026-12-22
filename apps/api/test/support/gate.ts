import { sql } from 'drizzle-orm';
import pg from 'pg';
import { expect, onTestFinished } from 'vitest';
import type { TestApp } from './app.ts';

// Trigger to'sig'i: berilgan joyda `key` advisory qulfida kutadi, sinov ushlab turadi. Faqat haqiqiy PostgreSQL'da
// (PGlite bitta ulanishda tranzaksiyalarni ketma-ket bajaradi).
export async function gate(app: TestApp, table: string, when: string, key: number) {
  await app.db.db.execute(
    sql.raw(`CREATE FUNCTION gate_${key}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(${key}, 1); RETURN NULL; END $$`),
  );
  await app.db.db.execute(
    sql.raw(`CREATE TRIGGER gate_${key} ${when} ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION gate_${key}()`),
  );
  const holder = new pg.Client({ connectionString: app.db.databaseUrl });
  await holder.connect();
  await holder.query(`BEGIN; SELECT pg_advisory_xact_lock(${key}, 1)`);
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await holder.query('COMMIT');
    await holder.end();
    await app.db.db.execute(sql.raw(`DROP TRIGGER gate_${key} ON ${table}; DROP FUNCTION gate_${key}()`));
  };
  // Sinov yiqilsa ham to'siq ochiladi: keyingi beforeEach (db.reset) qulfda qolib ketmasin.
  onTestFinished(release);
  return { release };
}

// Qator yoki advisory qulfida kutayotgan backend'lar soni n ga yetguncha.
export const lockWaiters = (app: TestApp, n: number) =>
  expect
    .poll(
      async () =>
        (
          (await app.db.db.execute(
            sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
          )) as unknown as { rows: { n: number }[] }
        ).rows[0]?.n,
      { timeout: 5000, interval: 20 },
    )
    .toBe(n);
