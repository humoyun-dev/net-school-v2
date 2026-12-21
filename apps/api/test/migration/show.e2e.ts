import { createServer, type Server } from 'node:http';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { lessons } from '../../src/db/schema.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { startLesson } from '../support/lesson.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { lessonsMigration } from './go-lessons.fixture.ts';
import { binary } from './go-message-fixture.ts';
import { probe } from './probe.ts';

let app: TestApp;
let roomService: Server;

beforeAll(async () => {
  // LiveKit xona boshqaruviga alohida javob beramiz. Bu sinov video yubormaydi.
  roomService = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise<void>((resolve) => roomService.listen(0, '127.0.0.1', resolve));
  const { port } = roomService.address() as { port: number };
  const now = Date.now();
  app = await startTestApp({
    now: () => now,
    media: { url: `http://127.0.0.1:${port}`, apiKey: 'test', apiSecret: 's'.repeat(40) },
  });
});

afterAll(async () => {
  await app?.close();
  if (roomService?.listening) await new Promise<void>((resolve) => roomService.close(() => resolve()));
});

test('a native teacher can only renew and close their own current show', async () => {
  const db = app.db.db;
  const { orgId, siteId } = await seedOrg(db);
  const roomId = await seedRoom(db, orgId, siteId, '101');
  for (const name of ['teacher1', 'teacher2']) {
    await seedUser(db, orgId, name, [{ role: 'teacher', siteId }], { roomIds: [roomId] });
  }
  const cookie = await loginAs(app, 'teacher1');
  const other = await loginAs(app, 'teacher2');
  const started = await startLesson(app, cookie, roomId);
  expect(started.status).toBe(201);
  const lessonId = started.json.id;
  const path = `/api/v1/lessons/${lessonId}/show`;
  const grants = await probe(app, 'dotnet', 'migration-teacher-show', [
    { path: '/api/v1/media', cookie },
    { path, cookie: other, show: 'start' },
    { path, cookie, show: 'start' },
    { path, cookie, show: 'start' },
  ]);
  expect(grants.map((row) => row.http)).toEqual([200, 403, 200, 200]);
  expect(grants[0]?.body).toEqual({ enabled: true });
  const old = grants[2]?.body.showId;
  const current = grants[3]?.body.showId;
  expect(old).not.toBe(current);
  expect(grants[3]?.body.role).toBe('publish');
  const applied = await probe(app, 'dotnet', 'migration-teacher-lease', [
    { path: `${path}/renew?showId=${old}`, cookie, show: 'renew' },
    { path: `${path}?showId=${old}`, cookie, show: 'stop' },
    { path: `${path}/renew?showId=${current}`, cookie, show: 'renew' },
    { path: `${path}?showId=${current}`, cookie: other, show: 'stop' },
  ]);
  expect(applied.map((row) => row.http)).toEqual([409, 204, 204, 403]);
  const currentShow = () => db.select({ id: lessons.showId }).from(lessons).where(eq(lessons.id, lessonId));
  expect(await currentShow()).toEqual([{ id: current }]);
  const ended = await probe(app, 'dotnet', 'migration-teacher-stop', [
    { path: `${path}?showId=${current}`, cookie, show: 'stop' },
    { path: `${path}/renew?showId=${current}`, cookie, show: 'renew' },
  ]);
  expect(ended.map((row) => row.http)).toEqual([204, 409]);
  expect(await currentShow()).toEqual([{ id: null }]);
});

// Go hub o'zi javob beradi; `/media` hali NestJS'da (fallback), ko'rsatuv yo'llari Go'da.
lessonsMigration.extend({ fallback: true }).skipIf(!binary)(
  'the Go hub binds teacher show leases to the hub and lesson',
  async ({ hub }) => {
    const { go, nest } = hub;
    const db = nest.db.db;
    const { orgId, siteId } = await seedOrg(db);
    const roomId = await seedRoom(db, orgId, siteId, '101');
    for (const name of ['teacher1', 'teacher2']) {
      await seedUser(db, orgId, name, [{ role: 'teacher', siteId }], { roomIds: [roomId] });
    }
    const cookie = await loginAs(nest, 'teacher1');
    const other = await loginAs(nest, 'teacher2');
    const started = await go.request('POST', `/api/v1/rooms/${roomId}/lessons`, {
      cookie,
      body: {},
      headers: { 'idempotency-key': 'show-lease-0001' },
    });
    expect(started.status).toBe(201);
    const lessonId: string = started.json.id;
    const path = `/api/v1/lessons/${lessonId}/show`;
    const media = await go.request('GET', '/api/v1/media', { cookie });
    expect([media.status, media.json]).toEqual([200, { enabled: true }]);
    const grants = [
      await go.request('POST', path, { cookie: other, body: {} }),
      await go.request('POST', path, { cookie, body: {} }),
      await go.request('POST', path, { cookie, body: {} }),
    ];
    expect(grants.map((row) => row.status)).toEqual([403, 200, 200]);
    const old = grants[1]?.json.showId;
    const current = grants[2]?.json.showId;
    expect(old).not.toBe(current);
    expect(grants[2]?.json.role).toBe('publish');
    const renew = (id: string, as = cookie) => go.request('POST', `${path}/renew?showId=${id}`, { cookie: as });
    const stop = (id: string, as = cookie) => go.request('DELETE', `${path}?showId=${id}`, { cookie: as });
    const applied = [await renew(old), await stop(old), await renew(current), await stop(current, other)];
    expect(applied.map((row) => row.status)).toEqual([409, 204, 204, 403]);
    const currentShow = () => db.select({ id: lessons.showId }).from(lessons).where(eq(lessons.id, lessonId));
    expect(await currentShow()).toEqual([{ id: current }]);
    const ended = [await stop(current), await renew(current)];
    expect(ended.map((row) => row.status)).toEqual([204, 409]);
    expect(await currentShow()).toEqual([{ id: null }]);
  },
);
