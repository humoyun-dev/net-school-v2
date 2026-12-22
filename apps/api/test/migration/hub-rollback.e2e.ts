import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { makeCert } from '@netschool/test-support';
import pg from 'pg';
import { expect, test } from 'vitest';
import { connectPg } from '../../src/db/client.ts';
import { migrationsFolder } from '../../src/db/migrate.ts';
import type { TestApp } from '../support/app.ts';
import { setCapabilities } from '../support/caps.ts';
import { deviceRequest, makeDeviceKey, seedDevice } from '../support/device.ts';
import { issueCommand, startLesson } from '../support/lesson.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { createEmptyDb } from './empty-db.ts';
import { binary, startEndpoint } from './go-message-fixture.ts';

// E05: hubni N−1 ga qaytarish. Migratsiyalar faqat oldinga ketadi, shuning uchun N−1 binari N sxemasida ishlashi kerak.
// MIGRATION_GO_HUB — N; MIGRATION_GO_HUB_PREVIOUS — N−1 (`go-build.sh previous <rev>`), yonida `<binar>.drizzle`.
// Bu sinov yiqilsa: reliz eslatmasiga «N−1 ga qaytish bazani tiklashni talab qiladi» deb yoziladi.
const previous = process.env.MIGRATION_GO_HUB_PREVIOUS;

async function query(url: string, text: string, values: unknown[] = []) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query(text, values)).rows;
  } finally {
    await client.end();
  }
}
const journal = (url: string) =>
  query(url, 'select id, hash, created_at from drizzle.__drizzle_migrations order by id');

test.skipIf(!binary || !previous || !process.env.TEST_DATABASE_URL)(
  'the N-1 hub starts on the schema N migrated and completes a message cycle',
  async () => {
    if (!binary || !previous) return;
    const db = await createEmptyDb();
    const dir = await mkdtemp(join(tmpdir(), 'ns-hub-rollback-'));
    const stops: (() => Promise<void>)[] = [];
    let conn: ReturnType<typeof connectPg> | undefined;
    try {
      const tls = await makeCert('localhost');
      await writeFile(join(dir, 'cert.pem'), tls.cert, { mode: 0o600 });
      await writeFile(join(dir, 'key.pem'), tls.key, { mode: 0o600 });
      // Compose'dagi kabi: har hub image'i o'z migratsiyalari bilan migratsiya qiladi (api-migrate), NestJS yo'q.
      const hub = (executable: string, migrations: string) =>
        startEndpoint(tls.cert, stops, (port) =>
          spawn(resolve(executable), [], {
            cwd: dir,
            stdio: ['ignore', 'ignore', 'inherit'],
            env: {
              HUB_ADDR: `127.0.0.1:${port}`,
              PUBLIC_ORIGIN: `https://localhost:${port}`,
              DATABASE_URL: db.url,
              ...(process.env.PGSSLMODE ? { PGSSLMODE: process.env.PGSSLMODE } : {}),
              ...(process.env.PGSSLROOTCERT ? { PGSSLROOTCERT: process.env.PGSSLROOTCERT } : {}),
              TLS_CERT_FILE: join(dir, 'cert.pem'),
              TLS_KEY_FILE: join(dir, 'key.pem'),
              HUB_MIGRATE: '1',
              HUB_MIGRATIONS_DIR: migrations,
              HUB_WORKERS_OWNER: 'go',
              RECORDINGS_DIR: dir,
            },
          }),
        );

      await (await hub(binary, migrationsFolder())).kill();
      const older = `${previous}.drizzle`;
      const known: number[] = JSON.parse(readFileSync(join(older, 'meta', '_journal.json'), 'utf8')).entries.map(
        (entry: { when: number }) => entry.when,
      );
      let upgraded = await journal(db.url);
      // N−1 jurnali N jurnalining boshi.
      expect(upgraded.slice(0, known.length).map((row) => Number(row.created_at))).toEqual(known);
      // Reliz migratsiya qo'shmagan bo'lsa, N−1 bilmaydigan yangiroq qator sun'iy yoziladi.
      if (upgraded.length === known.length) {
        await query(db.url, "insert into drizzle.__drizzle_migrations (hash, created_at) values ('synthetic-n', $1)", [
          Math.max(...known) + 1,
        ]);
        upgraded = await journal(db.url);
      }
      expect(upgraded.length).toBeGreaterThan(known.length);

      const go = await hub(previous, older);
      expect(await journal(db.url)).toEqual(upgraded);

      conn = connectPg(db.url);
      const { orgId, siteId } = await seedOrg(conn.db);
      const room = await seedRoom(conn.db, orgId, siteId, '101');
      await seedUser(conn.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [room] });
      const key = makeDeviceKey();
      const id = await seedDevice(conn.db, orgId, siteId, key.publicKey, { roomId: room });
      await setCapabilities(conn.db, orgId, id, { 'classroom.message': { state: 'available' } });

      // Pipeline: yo'l, Origin va sessiya tartibi.
      const app = go as unknown as TestApp;
      expect((await go.request('GET', '/api/v1/no-such')).status).toBe(404);
      expect((await go.request('GET', '/api/v1/me')).status).toBe(401);
      expect((await go.request('POST', '/api/v1/auth/logout', { origin: null })).status).toBe(403);
      expect((await go.request('POST', '/api/v1/auth/login', { raw: Buffer.from('{') })).status).toBe(400);

      // Xabar sikli: hammasi N−1 orqali, yozuvlar N sxemasiga tushadi.
      const teacher = await loginAs(app, 'teacher1');
      let at = Date.now();
      const device = (method: string, path: string, body?: unknown) =>
        deviceRequest(go, key, id, method, path, body, ++at);
      expect((await device('POST', '/api/v1/device/heartbeat', {})).status).toBe(200);
      const lesson = await startLesson(app, teacher, room);
      expect(lesson.status).toBe(201);
      const sent = await issueCommand(app, teacher, lesson.json.id, {
        type: 'message.show',
        payload: { text: 'Qaytishdan keyin' },
      });
      expect(sent.status).toBe(202);
      const delivery = await device('GET', '/api/v1/device/commands?wait=0');
      expect(delivery.json.commands).toEqual([expect.objectContaining({ commandId: sent.json.id })]);
      for (const status of ['acknowledged', 'succeeded']) {
        expect((await device('POST', `/api/v1/device/commands/${sent.json.id}/receipt`, { status })).status).toBe(204);
      }
      const view = await go.request('GET', `/api/v1/commands/${sent.json.id}`, { cookie: teacher });
      expect(view.json.targets).toEqual([expect.objectContaining({ deviceId: id, status: 'succeeded' })]);
      // Ishlash davomida ham N−1 jurnalga tegmagan.
      expect(await journal(db.url)).toEqual(upgraded);
    } finally {
      for (const stop of stops) await stop();
      await conn?.close();
      await rm(dir, { recursive: true, force: true });
      await db.drop();
    }
  },
  60_000,
);
