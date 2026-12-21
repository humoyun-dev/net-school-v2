// campus-report.sql kampus hajmida chiziqli ishlaydi: 3 000 qurilma x 20 xabar = 60 000 nishon, 120 000 kvitansiya.
// Eski variant (har nishon uchun command_receipts ni ikki marta skanerlovchi LATERAL) bu hajmda daqiqalar oladi.
// Faqat real PostgreSQL (TEST_DATABASE_URL) va psql bilan.
import { execFile, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { startTestApp, type TestApp } from '../support/app.ts';
import { startLesson } from '../support/lesson.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { pgEnv } from './pg-env.ts';

const run = promisify(execFile);
const script = join(resolve(import.meta.dirname, '../../../..'), 'scripts/migration/campus-report.sql');
const devices = 3000;
const commands = 20;
const bound = 30_000;
const hasPsql = spawnSync('psql', ['--version'], { stdio: 'ignore' }).status === 0;
const enabled = Boolean(process.env.TEST_DATABASE_URL) && hasPsql;
if (!hasPsql) console.warn("campus-report-scale o'tkazib yuborildi: psql topilmadi (PostgreSQL klient kerak)");
let app: TestApp;

beforeAll(async () => {
  if (enabled) app = await startTestApp();
}, 60_000);
afterAll(async () => {
  await app?.close();
});

test.skipIf(!enabled)('the report scales linearly and is read-only', { timeout: 120_000 }, async () => {
  const db = app.db.db;
  const databaseUrl = app.db.databaseUrl;
  if (!databaseUrl) throw new Error('Ajratilgan PostgreSQL sinov bazasi kerak');
  const { orgId, siteId } = await seedOrg(db);
  const roomId = await seedRoom(db, orgId, siteId, 'Scale');
  const teacherId = await seedUser(db, orgId, 'scale-teacher', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
  const cookie = await loginAs(app, 'scale-teacher');
  const started = await startLesson(app, cookie, roomId);
  expect(started.status).toBe(201);
  const lessonId: string = started.json.id;
  await db.execute(sql`INSERT INTO devices (organization_id, site_id, room_id, hostname, public_key, key_fingerprint)
    SELECT ${orgId}::uuid, ${siteId}::uuid, ${roomId}::uuid, 'scale-' || g, decode(md5(g::text), 'hex'), md5('fp' || g)
      FROM generate_series(1, ${devices}) g`);
  await db.execute(sql`INSERT INTO lesson_devices (lesson_id, device_id, organization_id, site_id)
    SELECT ${lessonId}::uuid, id, ${orgId}::uuid, ${siteId}::uuid FROM devices`);
  await db.execute(sql`INSERT INTO commands (organization_id, site_id, lesson_id, issued_by, type, payload, issued_at, expires_at)
    SELECT ${orgId}::uuid, ${siteId}::uuid, ${lessonId}::uuid, ${teacherId}::uuid, 'message.show', '{}'::jsonb,
           now() + g * interval '1 second', now() + interval '1 hour' FROM generate_series(1, ${commands}) g`);
  // Oxirgi qurilmaga birinchi buyruq nishoni yaratilmagan: bitta `missing` qator kutiladi.
  await db.execute(sql`INSERT INTO command_targets (command_id, device_id, organization_id, status, updated_at, sent_at, acknowledged_at, finished_at)
    SELECT c.id, d.id, ${orgId}::uuid, 'succeeded', now(), c.issued_at, c.issued_at + interval '10 ms', c.issued_at + interval '20 ms'
      FROM commands c CROSS JOIN devices d
     WHERE NOT (d.hostname = ${`scale-${devices}`} AND c.issued_at = (SELECT min(issued_at) FROM commands))`);
  await db.execute(sql`INSERT INTO command_receipts (command_id, device_id, status, received_at)
    SELECT command_id, device_id, s, acknowledged_at FROM command_targets CROSS JOIN (VALUES ('acknowledged'), ('succeeded')) v(s)`);
  await db.execute(sql`ANALYZE`);

  const env = pgEnv(databaseUrl);
  const args = ['-X', '-q', '--csv', '-v', 'from=2000-01-01T00:00:00Z', '-v', 'to=2100-01-01T00:00:00Z', '-f', script];
  const began = performance.now();
  const { stdout } = await run('psql', args, { env, timeout: 2 * bound, maxBuffer: 1 << 28 });
  const elapsed = performance.now() - began;
  const lines = stdout.trimEnd().split('\n');
  const targets = devices * commands - 1;
  expect(lines.length - 2).toBe(targets + 1); // sarlavha va `total` dan tashqari: nishonlar + 1 ta missing
  expect(lines.filter((line) => line.startsWith('missing,'))).toHaveLength(1);
  expect(lines.at(-1)).toContain(`total,,,,,,,,,,,,,,,,,${targets + 1},`);
  expect(elapsed, `psql ${Math.round(elapsed)} ms`).toBeLessThan(bound);

  // Faqat o'qish: skriptdan keyingi yozuv bir sessiyada rad etiladi.
  await expect(
    run('psql', [...args, '-c', 'CREATE TEMP TABLE scale_write(a int)'], { env, maxBuffer: 1 << 28 }),
  ).rejects.toThrow(/read-only/);
});
