import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import {
  auditEvents,
  devices,
  events,
  idempotencyKeys,
  lessonDevices,
  lessonRecordings,
  lessons,
  powerActions,
} from '../../src/db/schema.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { makeDeviceKey, seedDevice } from '../support/device.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { binary, profileMigration } from './go-message-fixture.ts';
import { type ProbeRequest, probe } from './probe.ts';

const startedAt = new Date('2026-12-01T09:15:00.123Z');
const endedAt = new Date(startedAt.getTime() + 80_000);
let now = startedAt.getTime();
let app: TestApp;
type Reader = 'nest' | 'dotnet' | 'go';
type Endpoint = Pick<TestApp, 'request'>;

beforeAll(async () => {
  app = await startTestApp({ now: () => now });
});
afterAll(async () => {
  await app?.close();
});

async function roundtripOn(http: Endpoint, reader: Reader, correlationId: string, requests: ProbeRequest[]) {
  if (reader !== 'nest') {
    const rows = await probe(app, reader, correlationId, requests);
    if (reader === 'dotnet') {
      // DateTimeOffset bir xil UTC vaqtini +00:00 bilan yozishi mumkin.
      for (const { body } of rows) {
        const lesson = body.lesson ?? body;
        for (const key of ['startedAt', 'scheduledEndAt', 'endedAt']) {
          if (typeof lesson[key] === 'string') lesson[key] = new Date(lesson[key]).toISOString();
        }
      }
    }
    return rows;
  }
  const rows = [];
  for (const { path, cookie, lifecycle } of requests) {
    const headers: Record<string, string> = { 'x-correlation-id': correlationId };
    if (lifecycle) headers['idempotency-key'] = lifecycle.requestId;
    const body =
      lifecycle?.action === 'start' ? { title: lifecycle.title, durationMinutes: lifecycle.durationMinutes } : {};
    const res = await http.request(lifecycle ? 'POST' : 'GET', path, {
      headers,
      cookie,
      body: lifecycle ? body : undefined,
    });
    expect(res.headers.get('x-correlation-id')).toBe(correlationId);
    expect(res.headers.get('content-type')).toMatch(/^application\/json\b/);
    rows.push({ http: res.status, body: res.json });
  }
  return rows;
}

// `http` — so'rovlar yuboriladigan server; `app` — bazani tayyorlaydigan va kirish sessiyalarini beradigan NestJS.
// frozen=false (Go hub o'z soati bilan yuradi): vaqtlar qatordan olinadi va hozirga yaqinligi tekshiriladi.
async function lifecycle(app: TestApp, http: Endpoint, reader: Reader, frozen: boolean) {
  const roundtrip = (r: Reader, correlationId: string, requests: ProbeRequest[]) =>
    roundtripOn(http, r, correlationId, requests);
  await app.db.reset();
  now = startedAt.getTime();
  const db = app.db.db;
  const { orgId, siteId } = await seedOrg(db);
  const roomId = await seedRoom(db, orgId, siteId, '101');
  const emptyRoom = await seedRoom(db, orgId, siteId, '102');
  const unassigned = await seedRoom(db, orgId, siteId, '103');
  const outside = await seedOrg(db, 'Boshqa maktab');
  const theirRoom = await seedRoom(db, outside.orgId, outside.siteId, '201');
  const teachers = [{ role: 'teacher' as const, siteId }];
  const teacherUserId = await seedUser(db, orgId, 'owner', teachers, { roomIds: [roomId, emptyRoom] });
  const peerId = await seedUser(db, orgId, 'peer', teachers, { roomIds: [roomId] });
  const foreignId = await seedUser(db, outside.orgId, 'foreign', [{ role: 'teacher', siteId: outside.siteId }], {
    roomIds: [theirRoom],
  });
  const owner = await loginAs(app, 'owner');
  const peer = await loginAs(app, 'peer');
  const foreign = await loginAs(app, 'foreign');
  const revoked = await loginAs(app, 'owner');
  expect((await app.request('POST', '/api/v1/auth/logout', { cookie: revoked })).status).toBe(204);

  const device = (room: string) => seedDevice(db, orgId, siteId, makeDeviceKey().publicKey, { roomId: room });
  const deviceIds = [await device(roomId), await device(roomId)].sort();
  const retired = await device(roomId);
  await db.update(devices).set({ retiredAt: startedAt }).where(eq(devices.id, retired));
  await device(unassigned);

  const start = (
    room: string,
    cookie: string,
    requestId: string,
    fields: { title?: string; durationMinutes?: number } = {},
  ): ProbeRequest => ({
    path: `/api/v1/rooms/${room}/lessons`,
    cookie,
    lifecycle: { action: 'start', requestId, ...fields },
  });
  const end = (id: string, cookie: string, requestId: string): ProbeRequest => ({
    path: `/api/v1/lessons/${id}/end`,
    cookie,
    lifecycle: { action: 'end', requestId },
  });
  const snapshot = { path: `/api/v1/rooms/${roomId}/lessons/active`, cookie: owner };
  const startKey = randomUUID();
  const endKey = randomUUID();
  const opts = { title: 'Informatika', durationMinutes: 45 };
  const ordinary = start(roomId, owner, startKey, opts);
  const defaultStart = start(emptyRoom, owner, randomUUID());
  const correlationId = `a04-lifecycle-${reader}`;
  const failure = (http: number, code: string, message: string) => ({
    http,
    body: { error: { code, message, correlationId } },
  });
  const denied = failure(403, 'scope_denied', 'Not allowed');
  const unauthorized = failure(401, 'unauthenticated', 'Authentication required');
  const conflict = (message: string) => failure(409, 'conflict', message);
  const empty = { http: 200, body: { lesson: null } };
  const opened = await roundtrip(reader, correlationId, [
    snapshot,
    start(unassigned, owner, randomUUID()),
    start(roomId, foreign, startKey, opts),
    start(roomId, revoked, startKey, opts),
    ordinary,
    ordinary,
    start(roomId, owner, startKey, { ...opts, title: 'Boshqa' }),
    start(roomId, owner, randomUUID(), opts),
  ]);
  // Avval oddiy HTTPS orqali {} yuboramiz. Keyingi to'plamda mijoz shu kalitni ishlatadi.
  const defaultCreated = await roundtrip('nest', correlationId, [defaultStart]);

  const stored = await db.select().from(lessons);
  expect(stored).toHaveLength(2);
  function expectedLesson(room: string, title: string | null, duration: number, members: string[]) {
    const row = stored.find((r) => r.roomId === room);
    if (!row) throw new Error('Xonada dars qatori yo‘q');
    const began = frozen ? startedAt : row.startedAt;
    if (!frozen) expect(Math.abs(began.getTime() - Date.now())).toBeLessThan(120_000);
    const scheduledEndAt = new Date(began.getTime() + duration * 60_000);
    expect(row).toMatchObject({
      roomId: room,
      organizationId: orgId,
      siteId,
      teacherUserId,
      startedAt: began,
      scheduledEndAt,
      title,
      status: 'active',
      endedBy: null,
      endedAt: null,
    });
    // dbb4a09 da ustun hali yo‘q. Ustunli sxemalarda oddiy so‘rov yozuvga ruxsat bermaydi.
    if ('recordingAuthorized' in row) expect(row.recordingAuthorized).toBe(false);
    return {
      id: row.id,
      siteId,
      roomId: room,
      teacherUserId,
      title,
      status: 'active',
      startedAt: began.toISOString(),
      scheduledEndAt: scheduledEndAt.toISOString(),
      endedAt: null,
      endReason: null,
      deviceIds: members,
    };
  }
  const active = expectedLesson(roomId, opts.title, opts.durationMinutes, deviceIds);
  const defaults = expectedLesson(emptyRoom, null, 90, []);
  expect(defaultCreated).toStrictEqual([{ http: 201, body: defaults }]);
  expect(opened).toStrictEqual([
    empty,
    denied,
    denied,
    unauthorized,
    { http: 201, body: active },
    { http: 201, body: active },
    conflict('Idempotency-Key was used with a different request'),
    conflict('Room already has an active lesson'),
  ]);
  const members = () =>
    db
      .select({
        lessonId: lessonDevices.lessonId,
        deviceId: lessonDevices.deviceId,
        joinedAt: lessonDevices.joinedAt,
        releasedAt: lessonDevices.releasedAt,
      })
      .from(lessonDevices)
      .orderBy(lessonDevices.deviceId);
  const expectedMembers = (releasedAt: Date | null) =>
    deviceIds.map((deviceId) => ({ lessonId: active.id, deviceId, joinedAt: new Date(active.startedAt), releasedAt }));
  expect(await members()).toStrictEqual(expectedMembers(null));

  now = endedAt.getTime();
  await device(roomId);
  const ordinaryEnd = end(active.id, owner, endKey);
  const completed = await roundtrip(reader, correlationId, [
    defaultStart,
    end(active.id, peer, endKey),
    end(active.id, foreign, endKey),
    end(active.id, revoked, endKey),
    snapshot,
    ordinaryEnd,
    ordinaryEnd,
    end(active.id, owner, randomUUID()),
    snapshot,
    end(defaults.id, owner, randomUUID()),
  ]);
  // Muzlatilgan soatda tugash vaqti ma'lum; Go hub'da qatorning o'zidan olinadi.
  const endedRows = await db.select().from(lessons);
  const endedAtOf = (lesson: { id: string }): Date =>
    frozen ? endedAt : (endedRows.find((r) => r.id === lesson.id)?.endedAt as Date);
  const finish = (lesson: typeof active) => ({
    ...lesson,
    status: 'ended',
    endReason: 'teacher',
    endedAt: endedAtOf(lesson).toISOString(),
  });
  const ended = { http: 200, body: finish(active) };
  expect(completed).toStrictEqual([
    { http: 201, body: defaults },
    denied,
    denied,
    unauthorized,
    { http: 200, body: { lesson: active } },
    ended,
    ended,
    conflict('Lesson has already ended'),
    empty,
    { http: 200, body: finish(defaults) },
  ]);
  // Teskari yo'nalish: mijozning start va end so'rovlarini oddiy HTTPS orqali takrorlaymiz.
  expect(await roundtrip('nest', correlationId, [ordinary, ordinaryEnd])).toStrictEqual([
    { http: 201, body: active },
    ended,
  ]);
  expect(await members()).toStrictEqual(expectedMembers(endedAtOf(active)));
  const final = await db.select().from(lessons);
  expect(final).toHaveLength(2);
  for (const row of final)
    expect(row).toMatchObject({
      status: 'ended',
      endedBy: teacherUserId,
      endReason: 'teacher',
      endedAt: endedAtOf(row),
    });

  const log = await db.select().from(events).orderBy(events.seq);
  expect(
    log.map(({ organizationId, siteId: site, roomId: room, lessonId, type, data, at }) => [
      organizationId,
      site,
      room,
      lessonId,
      type,
      data,
      at,
    ]),
  ).toStrictEqual([
    ...[active, defaults].map((l) => [
      orgId,
      siteId,
      l.roomId,
      l.id,
      'lesson.started',
      { teacherUserId, deviceIds: l.deviceIds },
      new Date(l.startedAt),
    ]),
    ...[active, defaults].map((l) => [
      orgId,
      siteId,
      l.roomId,
      l.id,
      'lesson.ended',
      { reason: 'teacher', cancelledTargets: 0 },
      endedAtOf(l),
    ]),
  ]);
  const audit = await db.select().from(auditEvents).where(eq(auditEvents.correlationId, correlationId));
  expect(audit.map((a) => [a.action, a.result, a.actorUserId, a.organizationId, a.siteId, a.targetId]).sort()).toEqual(
    [
      ['lesson.start', 'denied', teacherUserId, orgId, siteId, unassigned],
      ['lesson.start', 'denied', foreignId, outside.orgId, null, roomId],
      ['lesson.end', 'denied', peerId, orgId, siteId, active.id],
      ['lesson.end', 'denied', foreignId, outside.orgId, null, active.id],
      ...[active, defaults].flatMap((l) =>
        ['lesson.start', 'lesson.end'].map((action) => [action, 'succeeded', teacherUserId, orgId, siteId, l.id]),
      ),
    ].sort(),
  );
  expect(await db.select().from(idempotencyKeys)).toHaveLength(4);
  expect(await db.select().from(powerActions)).toEqual([]);
  expect(await db.select().from(lessonRecordings)).toEqual([]);
}

test.each(['nest', 'go', 'dotnet'] as const)(
  '%s preserves the HTTPS lesson lifecycle and committed effects',
  (reader) => lifecycle(app, app, reader, true),
);

// Go hub o'zi javob beradi (NestJS'ga uzatmasdan): xuddi shu ssenariy, shu tekshiruvlar.
profileMigration.skipIf(!binary)('go hub preserves the HTTPS lesson lifecycle and committed effects', ({ hub }) =>
  lifecycle(hub.nest, hub.go, 'nest', false),
);
