import { randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import pg from 'pg';
import { connectPg, type Db, type DbDriver } from '../../src/db/client.ts';
import { migrateDb } from '../../src/db/migrate.ts';
import * as schema from '../../src/db/schema.ts';

export interface TestDb {
  db: Db;
  driver: DbDriver;
  // Faqat shu sinov uchun yaratilgan PG bazasi.
  databaseUrl?: string;
  reset(): Promise<void>;
  close(): Promise<void>;
}

export const TABLES =
  'thumbnail_watches, device_recordings, lesson_recording_grants, lesson_recordings, lesson_files, app_block_suspension_devices, app_block_suspensions, software_action_targets, software_actions, software_packages, account_action_targets, account_actions, policy_receipts, policy_assignments, policy_versions, power_action_targets, power_actions, power_schedules, idempotency_keys, outbox, events, command_receipts, command_targets, commands, control_leases, remote_sessions, help_requests, lesson_devices, lessons, ' +
  'central_link, campus_action_receipts, campus_actions, campus_audit_events, campus_sites, campus_pairings, campus_hubs, device_apps, device_capabilities, mesh_bindings, ns_message_sessions, devices, enrollments, chromeos_enrollment_tokens, audit_events, auth_sessions, room_memberships, role_assignments, rooms, users, sites, organizations';

// TEST_DATABASE_URL bo'lsa (CI) real PostgreSQL'da yangi database, aks holda in-process PGlite.
export async function createTestDb(): Promise<TestDb> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    const client = new PGlite();
    const db = drizzlePglite(client, { schema }) as unknown as Db;
    await migrateDb(db, 'pglite');
    return {
      db,
      driver: 'pglite',
      reset: async () => {
        await db.execute(sql.raw(`truncate ${TABLES} cascade`));
      },
      close: () => client.close(),
    };
  }

  const name = `ns_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const target = new URL(url);
  target.pathname = `/${name}`;
  // Idle taymersiz: pool'ning setTimeout'lari soxta taymerli testlarda (vi.useFakeTimers) begona taymer bo'lib qolmasin.
  const conn = connectPg(target.toString(), { idleTimeoutMillis: 0 });
  await migrateDb(conn.db, 'pg');
  return {
    db: conn.db,
    driver: 'pg',
    databaseUrl: target.toString(),
    reset: async () => {
      await conn.db.execute(sql.raw(`truncate ${TABLES} cascade`));
    },
    close: async () => {
      await conn.close();
      const drop = new pg.Client({ connectionString: url });
      await drop.connect();
      await drop.query(`drop database if exists ${name}`);
      await drop.end();
    },
  };
}
