import { randomUUID } from 'node:crypto';
import { eq, gt, inArray, eq as same, sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import {
  auditEvents,
  commands,
  commandTargets,
  controlLeases,
  devices,
  events,
  helpRequests,
  lessonDevices,
  lessons,
  outbox,
  powerActions,
  remoteSessions,
  roomMemberships,
} from '../../src/db/schema.ts';
import type { TestApp } from '../support/app.ts';
import { setCapabilities, setHeartbeat } from '../support/caps.ts';
import { type DeviceKey, deviceRequest, makeDeviceKey, seedDevice } from '../support/device.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { type LiveKitCall, lessonsMigration } from './go-lessons.fixture.ts';
import { binary, profileMigration } from './go-message-fixture.ts';
import { parity } from './parity.ts';

const run = lessonsMigration.skipIf(!binary);
const tooLarge = 'a'.repeat(65_537);
const key = () => `k-${randomUUID()}`;
type Case = Parameters<typeof parity>[1][number];

const get = (name: string, path: string, cookie: string | undefined, expectStatus: number, headers?: Case['headers']) =>
  ({ name, method: 'GET', path, cookie, expectStatus, headers }) satisfies Case;
const send = (
  name: string,
  method: string,
  path: string,
  cookie: string | undefined,
  body: unknown,
  expectStatus: number,
  headers?: Case['headers'],
  origin?: string | null,
) => ({ name, method, path, cookie, body, expectStatus, headers, origin }) satisfies Case;

// Sinf: ikki xona (o‘qituvchi va hamkasb birinchisida), admin, talaba va begona tashkilot.
async function classroom(app: TestApp) {
  const db = app.db.db;
  const a = await seedOrg(db, 'A');
  const b = await seedOrg(db, 'B');
  const r1 = await seedRoom(db, a.orgId, a.siteId, '101');
  const r2 = await seedRoom(db, a.orgId, a.siteId, '102');
  const r3 = await seedRoom(db, a.orgId, a.siteId, '103');
  const foreignRoom = await seedRoom(db, b.orgId, b.siteId, '201');
  const teacher = [{ role: 'teacher' as const, siteId: a.siteId }];
  const teacherId = await seedUser(db, a.orgId, 'teacher', teacher, { roomIds: [r1, r3] });
  await seedUser(db, a.orgId, 'peer', teacher, { roomIds: [r1] });
  await seedUser(db, a.orgId, 'other', teacher, { roomIds: [r2] });
  await seedUser(db, a.orgId, 'admin', [{ role: 'school_admin', siteId: null }]);
  await seedUser(db, a.orgId, 'student', [{ role: 'student', siteId: a.siteId }]);
  await seedUser(db, a.orgId, 'reset', teacher, { roomIds: [r1], mustChangePassword: true });
  await seedUser(db, b.orgId, 'foreign', [{ role: 'school_admin', siteId: null }]);
  const cookies = {
    teacher: await loginAs(app, 'teacher'),
    peer: await loginAs(app, 'peer'),
    other: await loginAs(app, 'other'),
    admin: await loginAs(app, 'admin'),
    student: await loginAs(app, 'student'),
    reset: await loginAs(app, 'reset'),
    foreign: await loginAs(app, 'foreign'),
    revoked: await loginAs(app, 'teacher'),
  };
  expect((await app.request('POST', '/api/v1/auth/logout', { cookie: cookies.revoked })).status).toBe(204);
  return { ...a, orgB: b, r1, r2, r3, foreignRoom, teacherId, cookies };
}

// Dars boshlash/tugatish va siyosatdagi hamma holat ikkala serverda bir xil bazada: xato bilan tugaydigan mutatsiyalar va
// o‘qishlar bayt-ma-bayt solishtiriladi; saqlangan javob (replay) ham.
run('Go and Nest answer lesson reads, validation and denials with identical bytes', async ({ hub, livekit }) => {
  const { nest } = hub;
  const db = nest.db.db;
  const c = await classroom(nest);
  const { cookies: k } = c;
  const stranger = randomUUID();
  const dev = await seedDevice(db, c.orgId, c.siteId, makeDeviceKey().publicKey, { roomId: c.r1 });

  // Boshlang‘ich holat NestJS orqali: r1 da faol dars, r3 da tugagan dars.
  const startKey = key();
  const started = await nest.request('POST', `/api/v1/rooms/${c.r1}/lessons`, {
    cookie: k.teacher,
    headers: { 'idempotency-key': startKey },
    body: { title: 'Fizika <&>', durationMinutes: 45 },
  });
  expect(started.status).toBe(201);
  const lesson: string = started.json.id;
  const old = await nest.request('POST', `/api/v1/rooms/${c.r3}/lessons`, {
    cookie: k.teacher,
    headers: { 'idempotency-key': key() },
    body: {},
  });
  const oldKey = key();
  const finished = await nest.request('POST', `/api/v1/lessons/${old.json.id}/end`, {
    cookie: k.teacher,
    headers: { 'idempotency-key': oldKey },
    body: {},
  });
  expect(finished.status).toBe(200);
  const ended: string = old.json.id;
  const doc = {
    schemaVersion: 1,
    web: { mode: 'allowlist', patterns: ['Docs.Example.com', 'b.com/Path', 'docs.example.com'] },
  };
  const put = await nest.request('PUT', `/api/v1/lessons/${lesson}/policy`, {
    cookie: k.teacher,
    headers: { 'if-match': '0' },
    body: doc,
  });
  expect(put.status).toBe(201);

  const lessonPath = (id: string) => `/api/v1/lessons/${id}`;
  const roomPath = (id: string) => `/api/v1/rooms/${id}`;
  const idem = (value = key()) => ({ 'idempotency-key': value });
  const cases: Case[] = [
    // GET /rooms/:roomId/lessons/active
    get('active: owner', `${roomPath(c.r1)}/lessons/active`, k.teacher, 200),
    get('active: peer', `${roomPath(c.r1)}/lessons/active`, k.peer, 200),
    get('active: admin', `${roomPath(c.r1)}/lessons/active`, k.admin, 200),
    get('active: no lesson', `${roomPath(c.r2)}/lessons/active`, k.admin, 200),
    get('active: ended lesson room', `${roomPath(c.r3)}/lessons/active`, k.teacher, 200),
    get('active: conditional', `${roomPath(c.r1)}/lessons/active`, k.teacher, 304, { 'if-none-match': '*' }),
    get('active: other teacher', `${roomPath(c.r1)}/lessons/active`, k.other, 403),
    get('active: student', `${roomPath(c.r1)}/lessons/active`, k.student, 403),
    get('active: foreign admin', `${roomPath(c.r1)}/lessons/active`, k.foreign, 403),
    get('active: foreign room', `${roomPath(c.foreignRoom)}/lessons/active`, k.admin, 403),
    get('active: unknown room', `${roomPath(stranger)}/lessons/active`, k.admin, 403),
    get('active: malformed room', `${roomPath('nope')}/lessons/active`, k.admin, 403),
    get('active: upper-case id', `${roomPath(c.r1.toUpperCase())}/lessons/active`, k.teacher, 200),
    get('active: no cookie', `${roomPath(c.r1)}/lessons/active`, undefined, 401),
    get('active: revoked', `${roomPath(c.r1)}/lessons/active`, k.revoked, 401),
    get('active: password change', `${roomPath(c.r1)}/lessons/active`, k.reset, 403),
    // GET /lessons/:lessonId
    get('lesson: owner', lessonPath(lesson), k.teacher, 200),
    get('lesson: peer', lessonPath(lesson), k.peer, 200),
    get('lesson: ended', lessonPath(ended), k.teacher, 200),
    get('lesson: other teacher', lessonPath(lesson), k.other, 403),
    get('lesson: foreign', lessonPath(lesson), k.foreign, 403),
    get('lesson: unknown', lessonPath(stranger), k.admin, 403),
    get('lesson: malformed', lessonPath('nope'), k.admin, 403),
    get('lesson: no cookie', lessonPath(lesson), undefined, 401),
    // GET /rooms/:roomId/restart
    get('restart: none', `${roomPath(c.r1)}/restart`, k.teacher, 200),
    get('restart: other teacher', `${roomPath(c.r1)}/restart`, k.other, 403),
    get('restart: unknown room', `${roomPath(stranger)}/restart`, k.admin, 403),
    get('restart: no cookie', `${roomPath(c.r1)}/restart`, undefined, 401),
    // GET /lessons/:lessonId/policy
    get('policy: owner', `${lessonPath(lesson)}/policy`, k.teacher, 200),
    get('policy: peer', `${lessonPath(lesson)}/policy`, k.peer, 200),
    get('policy: lesson without policy', `${lessonPath(ended)}/policy`, k.teacher, 200),
    get('policy: other teacher', `${lessonPath(lesson)}/policy`, k.other, 403),
    get('policy: unknown', `${lessonPath(stranger)}/policy`, k.admin, 403),
    get('policy: malformed', `${lessonPath('x')}/policy`, k.admin, 403),
    get('policy: no cookie', `${lessonPath(lesson)}/policy`, undefined, 401),
    // POST /rooms/:roomId/lessons
    send('start: no key', 'POST', `${roomPath(c.r2)}/lessons`, k.admin, {}, 400),
    send('start: bad key', 'POST', `${roomPath(c.r2)}/lessons`, k.admin, {}, 400, idem('short')),
    send('start: key beats body', 'POST', `${roomPath(c.r2)}/lessons`, k.admin, { extra: 1 }, 400),
    send('start: no body', 'POST', `${roomPath(c.r2)}/lessons`, k.admin, undefined, 400, idem()),
    send('start: array body', 'POST', `${roomPath(c.r2)}/lessons`, k.admin, '[]', 400, idem()),
    send('start: malformed JSON', 'POST', `${roomPath(c.r2)}/lessons`, k.admin, '{', 400, idem()),
    send('start: oversized', 'POST', `${roomPath(c.r2)}/lessons`, k.admin, tooLarge, 413, idem()),
    send('start: extra key', 'POST', `${roomPath(c.r2)}/lessons`, k.admin, { extra: 1 }, 400, idem()),
    send('start: blank title', 'POST', `${roomPath(c.r2)}/lessons`, k.admin, { title: '   ' }, 400, idem()),
    send(
      'start: 101 characters',
      'POST',
      `${roomPath(c.r2)}/lessons`,
      k.admin,
      { title: 'x'.repeat(101) },
      400,
      idem(),
    ),
    send('start: 101 astral', 'POST', `${roomPath(c.r2)}/lessons`, k.admin, { title: '😀'.repeat(101) }, 400, idem()),
    send(
      'start: 51 astral (UTF-16 length 102)',
      'POST',
      `${roomPath(c.r2)}/lessons`,
      k.student,
      { title: '😀'.repeat(51) },
      403,
      idem(),
    ),
    send(
      'start: 50 astral (UTF-16 length 100)',
      'POST',
      `${roomPath(c.r2)}/lessons`,
      k.student,
      { title: '😀'.repeat(50) },
      403,
      idem(),
    ),
    send('start: number title', 'POST', `${roomPath(c.r2)}/lessons`, k.admin, { title: 1 }, 400, idem()),
    send('start: null title', 'POST', `${roomPath(c.r2)}/lessons`, k.admin, { title: null }, 400, idem()),
    send('start: duration 4', 'POST', `${roomPath(c.r2)}/lessons`, k.admin, { durationMinutes: 4 }, 400, idem()),
    send('start: duration 481', 'POST', `${roomPath(c.r2)}/lessons`, k.admin, { durationMinutes: 481 }, 400, idem()),
    send('start: duration 1.5', 'POST', `${roomPath(c.r2)}/lessons`, k.admin, '{"durationMinutes":10.5}', 400, idem()),
    send(
      'start: duration string',
      'POST',
      `${roomPath(c.r2)}/lessons`,
      k.admin,
      { durationMinutes: '45' },
      400,
      idem(),
    ),
    send('start: duration null', 'POST', `${roomPath(c.r2)}/lessons`, k.admin, { durationMinutes: null }, 400, idem()),
    send(
      'start: recording string',
      'POST',
      `${roomPath(c.r2)}/lessons`,
      k.admin,
      { recordingAuthorized: 'yes' },
      400,
      idem(),
    ),
    send('start: validation beats scope', 'POST', `${roomPath(c.r2)}/lessons`, k.student, { extra: 1 }, 400, idem()),
    send('start: other teacher room', 'POST', `${roomPath(c.r2)}/lessons`, k.teacher, {}, 403, idem()),
    send('start: student', 'POST', `${roomPath(c.r1)}/lessons`, k.student, {}, 403, idem()),
    send('start: unknown room', 'POST', `${roomPath(stranger)}/lessons`, k.admin, {}, 403, idem()),
    send('start: malformed room', 'POST', `${roomPath('nope')}/lessons`, k.admin, {}, 403, idem()),
    send('start: foreign room', 'POST', `${roomPath(c.foreignRoom)}/lessons`, k.admin, {}, 403, idem()),
    send('start: room busy', 'POST', `${roomPath(c.r1)}/lessons`, k.teacher, { title: 'Yana' }, 409, idem()),
    send(
      'start: key reused with another body',
      'POST',
      `${roomPath(c.r1)}/lessons`,
      k.teacher,
      { title: 'Boshqa' },
      409,
      idem(startKey),
    ),
    send(
      'start: key of another actor',
      'POST',
      `${roomPath(c.r1)}/lessons`,
      k.admin,
      { title: 'Fizika <&>', durationMinutes: 45 },
      409,
      idem(startKey),
    ),
    send('start: no Origin', 'POST', `${roomPath(c.r2)}/lessons`, k.admin, {}, 403, idem(), null),
    send(
      'start: foreign Origin',
      'POST',
      `${roomPath(c.r2)}/lessons`,
      k.admin,
      {},
      403,
      idem(),
      'https://evil.example',
    ),
    send('start: no cookie', 'POST', `${roomPath(c.r2)}/lessons`, undefined, {}, 401, idem()),
    send('start: password change', 'POST', `${roomPath(c.r1)}/lessons`, k.reset, {}, 403, idem()),
    // Saqlangan javob: Nest ham, Go ham jsonb tartibida qaytaradi.
    send(
      'start: replay',
      'POST',
      `${roomPath(c.r1)}/lessons`,
      k.teacher,
      { title: 'Fizika <&>', durationMinutes: 45 },
      201,
      idem(startKey),
    ),
    send(
      'start: replay after trim',
      'POST',
      `${roomPath(c.r1)}/lessons`,
      k.teacher,
      { title: '  Fizika <&>\n', durationMinutes: 45 },
      201,
      idem(startKey),
    ),
    // POST /lessons/:lessonId/end
    send('end: body beats key', 'POST', `${lessonPath(lesson)}/end`, k.teacher, { extra: 1 }, 400),
    send('end: no key', 'POST', `${lessonPath(lesson)}/end`, k.teacher, {}, 400),
    send('end: no body no key', 'POST', `${lessonPath(lesson)}/end`, k.teacher, undefined, 400),
    send('end: restart string', 'POST', `${lessonPath(lesson)}/end`, k.teacher, { restart: 'yes' }, 400, idem()),
    send('end: restart null', 'POST', `${lessonPath(lesson)}/end`, k.teacher, { restart: null }, 400, idem()),
    send('end: array body', 'POST', `${lessonPath(lesson)}/end`, k.teacher, '[]', 400, idem()),
    send('end: peer', 'POST', `${lessonPath(lesson)}/end`, k.peer, {}, 403, idem()),
    send('end: other teacher', 'POST', `${lessonPath(lesson)}/end`, k.other, undefined, 403, idem()),
    send('end: foreign', 'POST', `${lessonPath(lesson)}/end`, k.foreign, {}, 403, idem()),
    send('end: unknown', 'POST', `${lessonPath(stranger)}/end`, k.admin, {}, 403, idem()),
    send('end: malformed', 'POST', `${lessonPath('nope')}/end`, k.admin, {}, 403, idem()),
    send('end: already ended', 'POST', `${lessonPath(ended)}/end`, k.teacher, {}, 409, idem()),
    send('end: no Origin', 'POST', `${lessonPath(lesson)}/end`, k.teacher, {}, 403, idem(), null),
    send('end: no cookie', 'POST', `${lessonPath(lesson)}/end`, undefined, {}, 401, idem()),
    send('end: replay', 'POST', `${lessonPath(ended)}/end`, k.teacher, {}, 200, idem(oldKey)),
    send(
      'end: replay with another body',
      'POST',
      `${lessonPath(ended)}/end`,
      k.teacher,
      { restart: true },
      409,
      idem(oldKey),
    ),
    // PUT /lessons/:lessonId/policy
    send('policy put: no If-Match', 'PUT', `${lessonPath(lesson)}/policy`, k.teacher, doc, 400),
    ...['', 'x', '-1', '1.5', '1234567890', '0x1', ' '].map((value) =>
      send(
        `policy put: If-Match ${JSON.stringify(value)}`,
        'PUT',
        `${lessonPath(lesson)}/policy`,
        k.teacher,
        doc,
        400,
        { 'if-match': value },
      ),
    ),
    send('policy put: spaced If-Match is trimmed', 'PUT', `${lessonPath(lesson)}/policy`, k.teacher, doc, 200, {
      'if-match': ' 1 ',
    }),
    send('policy put: stale If-Match', 'PUT', `${lessonPath(lesson)}/policy`, k.teacher, doc, 409, { 'if-match': '0' }),
    send('policy put: validation beats scope', 'PUT', `${lessonPath(stranger)}/policy`, k.student, { x: 1 }, 400, {
      'if-match': '0',
    }),
    send('policy put: no body', 'PUT', `${lessonPath(lesson)}/policy`, k.teacher, undefined, 400, { 'if-match': '1' }),
    send('policy put: extra key', 'PUT', `${lessonPath(lesson)}/policy`, k.teacher, { ...doc, extra: 1 }, 400, {
      'if-match': '1',
    }),
    send(
      'policy put: version 2',
      'PUT',
      `${lessonPath(lesson)}/policy`,
      k.teacher,
      { schemaVersion: 2, web: doc.web },
      400,
      { 'if-match': '1' },
    ),
    send(
      'policy put: bad mode',
      'PUT',
      `${lessonPath(lesson)}/policy`,
      k.teacher,
      { schemaVersion: 1, web: { mode: 'x', patterns: [] } },
      400,
      { 'if-match': '1' },
    ),
    send(
      'policy put: bad pattern',
      'PUT',
      `${lessonPath(lesson)}/policy`,
      k.teacher,
      { schemaVersion: 1, web: { mode: 'off', patterns: ['javascript:1'] } },
      400,
      { 'if-match': '1' },
    ),
    send(
      'policy put: 501 patterns',
      'PUT',
      `${lessonPath(lesson)}/policy`,
      k.teacher,
      { schemaVersion: 1, web: { mode: 'off', patterns: Array.from({ length: 501 }, (_, i) => `h${i}.com`) } },
      400,
      { 'if-match': '1' },
    ),
    send('policy put: peer', 'PUT', `${lessonPath(lesson)}/policy`, k.peer, doc, 403, { 'if-match': '1' }),
    send('policy put: other teacher', 'PUT', `${lessonPath(lesson)}/policy`, k.other, doc, 403, { 'if-match': '1' }),
    send('policy put: student', 'PUT', `${lessonPath(lesson)}/policy`, k.student, doc, 403, { 'if-match': '1' }),
    send('policy put: unknown', 'PUT', `${lessonPath(stranger)}/policy`, k.admin, doc, 403, { 'if-match': '0' }),
    send('policy put: ended lesson', 'PUT', `${lessonPath(ended)}/policy`, k.teacher, doc, 409, { 'if-match': '0' }),
    send(
      'policy put: no Origin',
      'PUT',
      `${lessonPath(lesson)}/policy`,
      k.teacher,
      doc,
      403,
      { 'if-match': '1' },
      null,
    ),
    send('policy put: no cookie', 'PUT', `${lessonPath(lesson)}/policy`, undefined, doc, 401, { 'if-match': '1' }),
    // POST va DELETE /lessons/:lessonId/restart
    send('restart now: no key', 'POST', `${lessonPath(lesson)}/restart`, k.teacher, {}, 400),
    send('restart now: nothing pending', 'POST', `${lessonPath(lesson)}/restart`, k.teacher, {}, 409, idem()),
    send('restart now: peer', 'POST', `${lessonPath(lesson)}/restart`, k.peer, {}, 403, idem()),
    send('restart now: unknown', 'POST', `${lessonPath(stranger)}/restart`, k.admin, {}, 403, idem()),
    send('restart cancel: nothing pending', 'DELETE', `${lessonPath(lesson)}/restart`, k.teacher, undefined, 409),
    send('restart cancel: peer', 'DELETE', `${lessonPath(lesson)}/restart`, k.peer, undefined, 403),
    send('restart cancel: malformed', 'DELETE', `${lessonPath('nope')}/restart`, k.admin, undefined, 403),
    send(
      'restart cancel: no Origin',
      'DELETE',
      `${lessonPath(lesson)}/restart`,
      k.teacher,
      undefined,
      403,
      undefined,
      null,
    ),
    // POST va DELETE /lessons/:lessonId/show
    send('show: peer', 'POST', `${lessonPath(lesson)}/show`, k.peer, {}, 403),
    send('show: other teacher', 'POST', `${lessonPath(lesson)}/show`, k.other, {}, 403),
    send('show: unknown', 'POST', `${lessonPath(stranger)}/show`, k.admin, {}, 403),
    send('show: malformed', 'POST', `${lessonPath('nope')}/show`, k.admin, {}, 403),
    send('show: extra key', 'POST', `${lessonPath(lesson)}/show`, k.teacher, { x: 1 }, 400),
    send('show: bad device id', 'POST', `${lessonPath(lesson)}/show`, k.teacher, { deviceId: 'nope' }, 400),
    send('show: null device id', 'POST', `${lessonPath(lesson)}/show`, k.teacher, { deviceId: null }, 400),
    send('show: array body', 'POST', `${lessonPath(lesson)}/show`, k.teacher, '[]', 400),
    send('show: validation beats scope', 'POST', `${lessonPath(stranger)}/show`, k.student, { x: 1 }, 400),
    send('show: device not in lesson', 'POST', `${lessonPath(lesson)}/show`, k.teacher, { deviceId: stranger }, 409),
    send('show: device offline', 'POST', `${lessonPath(lesson)}/show`, k.teacher, { deviceId: dev }, 503),
    send('show: ended lesson', 'POST', `${lessonPath(ended)}/show`, k.teacher, {}, 409),
    send('show: no Origin', 'POST', `${lessonPath(lesson)}/show`, k.teacher, {}, 403, undefined, null),
    send('show: no cookie', 'POST', `${lessonPath(lesson)}/show`, undefined, {}, 401),
    send('show: password change', 'POST', `${lessonPath(lesson)}/show`, k.reset, {}, 403),
    ...(['renew', ''] as const).flatMap((suffix) => {
      const path = `${lessonPath(lesson)}/show${suffix ? `/${suffix}` : ''}`;
      const method = suffix ? 'POST' : 'DELETE';
      const body = suffix ? {} : undefined;
      return [
        send(`show ${method}: no showId`, method, path, k.teacher, body, 400),
        send(`show ${method}: bad showId`, method, `${path}?showId=nope`, k.teacher, body, 400),
        send(`show ${method}: extra param`, method, `${path}?showId=${stranger}&x=1`, k.teacher, body, 400),
        send(
          `show ${method}: repeated param`,
          method,
          `${path}?showId=${stranger}&showId=${stranger}`,
          k.teacher,
          body,
          400,
        ),
        send(`show ${method}: validation beats scope`, method, `${path}?x=1`, k.student, body, 400),
        send(`show ${method}: peer`, method, `${path}?showId=${stranger}`, k.peer, body, 403),
        send(
          `show ${method}: unknown lesson`,
          method,
          `${lessonPath(stranger)}/show${suffix ? `/${suffix}` : ''}?showId=${stranger}`,
          k.admin,
          body,
          403,
        ),
        send(`show ${method}: no cookie`, method, `${path}?showId=${stranger}`, undefined, body, 401),
      ];
    }),
    send(
      'show renew: nothing shown',
      'POST',
      `${lessonPath(lesson)}/show/renew?showId=${stranger}`,
      k.teacher,
      {},
      409,
    ),
    send(
      'show stop: nothing shown',
      'DELETE',
      `${lessonPath(lesson)}/show?showId=${stranger}`,
      k.teacher,
      undefined,
      204,
    ),
    // GET /device/show: imzosiz so‘rov
    get('device show: no signature', '/api/v1/device/show', undefined, 401),
    get('device show: cookie is not a signature', '/api/v1/device/show', k.teacher, 401),
  ];
  await parity(hub, cases);

  // Rad etishlar ikkala serverda ham `denied` audit yozdi; mutatsiyalar hech narsa o‘zgartirmadi.
  expect(await db.select().from(lessons).where(eq(lessons.id, lesson))).toMatchObject([
    { status: 'active', showId: null },
  ]);
  expect(livekit.calls).toEqual([]);
  expect(await db.select().from(outbox).where(eq(outbox.topic, 'media.close'))).toEqual([]);
});

// biome-ignore lint/suspicious/noExplicitAny: test javoblarini erkin o'qish uchun
type Reply = { status: number; headers: Headers; bytes: Buffer; json: any };
type Step = { name: string; status: number; cacheControl: string | null; body: string };

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const TIME_RE = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g;
const JWT_RE = /eyJ[\w-]+\.[\w-]+\.[\w-]+/g;

// Ikkala scenariy bir xil tartibda yuradi: noma’lum UUID birinchi uchragan tartibida raqamlanadi.
class Names {
  readonly #map = new Map<string, string>();
  readonly #counter = new Map<string, number>();
  set(id: string, name: string) {
    this.#map.set(id, name);
  }
  // `kind` bo‘yicha raqamlangan nom: SHOW1, SHOW2...
  register(id: string, kind: string) {
    const n = (this.#counter.get(kind) ?? 0) + 1;
    this.#counter.set(kind, n);
    this.#map.set(id, `${kind}${n}`);
  }
  text(value: unknown): string {
    let out = typeof value === 'string' ? value : JSON.stringify(value);
    out = out.replace(JWT_RE, (token) => {
      const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString());
      return JSON.stringify({ ...claims, nbf: undefined, exp: undefined, ttl: claims.exp - claims.nbf });
    });
    return (
      out
        .replace(UUID_RE, (id) => this.#map.get(id) ?? `ID:${id.slice(0, 0)}?`)
        .replace(TIME_RE, 'TS')
        .replace(/scenario-(nest|go)/g, 'CORRELATION')
        .replace(/wss:\/\/localhost:\d+/g, 'WSS-ORIGIN')
        // Qurilma id'lari tasodifiy, shuning uchun nomlarning tartibi ikki yurishda farq qiladi; tartibning o'zi `record` da tekshiriladi.
        .replace(
          /"deviceIds":\[([^\]]*)\]/g,
          (_, items: string) => `"deviceIds":[${items.split(',').sort().join(',')}]`,
        )
    );
  }
}

async function snapshot(
  db: TestApp['db']['db'],
  names: Names,
  roomId: string,
  correlationId: string,
  outboxFrom: number,
) {
  const drop = <T extends Record<string, unknown>>(rows: T[], ...keys: string[]) =>
    rows.map((row) => names.text(Object.fromEntries(Object.entries(row).filter(([k]) => !keys.includes(k))))).sort();
  const lessonRows = await db.select().from(lessons).where(same(lessons.roomId, roomId));
  const lessonIds = lessonRows.map((l) => l.id);
  const commandRows = lessonIds.length
    ? await db.select().from(commands).where(inArray(commands.lessonId, lessonIds))
    : [];
  return {
    lessons: drop(lessonRows, 'startedAt', 'scheduledEndAt', 'endedAt', 'showSeenAt'),
    members: drop(
      await db.select().from(lessonDevices).where(inArray(lessonDevices.lessonId, lessonIds)),
      'joinedAt',
      'releasedAt',
    ),
    released: (await db.select().from(lessonDevices).where(inArray(lessonDevices.lessonId, lessonIds)))
      .map((m) => m.releasedAt !== null)
      .sort(),
    events: drop(await db.select().from(events).where(same(events.roomId, roomId)), 'seq', 'at'),
    outbox: drop(
      await db.select().from(outbox).where(gt(outbox.id, outboxFrom)),
      'id',
      'createdAt',
      'nextAttemptAt',
    ).filter((row) => !row.includes('ID:')),
    audit: drop(
      await db.select().from(auditEvents).where(same(auditEvents.correlationId, correlationId)),
      'id',
      'at',
      'correlationId',
    ),
    commands: drop(commandRows, 'id', 'seq', 'issuedAt', 'expiresAt'),
    targets: drop(
      commandRows.length
        ? await db
            .select()
            .from(commandTargets)
            .where(
              inArray(
                commandTargets.commandId,
                commandRows.map((c) => c.id),
              ),
            )
        : [],
      'commandId',
      'updatedAt',
      'finishedAt',
      'sentAt',
    ),
    power: drop(
      await db.select().from(powerActions).where(inArray(powerActions.lessonId, lessonIds)),
      'id',
      'runAt',
      'createdAt',
      'completedAt',
    ),
    help: drop(
      await db.select().from(helpRequests).where(same(helpRequests.roomId, roomId)),
      'id',
      'raisedAt',
      'clearedAt',
    ),
    sessions: drop(
      await db.select().from(remoteSessions).where(same(remoteSessions.roomId, roomId)),
      'id',
      'openedAt',
      'expiresAt',
      'closedAt',
    ),
    leases: await db
      .select()
      .from(controlLeases)
      .where(
        inArray(
          controlLeases.deviceId,
          (await db.select().from(devices).where(same(devices.roomId, roomId))).map((d) => d.id),
        ),
      ),
  };
}

// Bir xil ssenariy NestJS yoki Go orqali: javoblar (maydon tartibi bilan) va bazadagi oqibatlar normallashtirilib solishtiriladi.
async function scenario(
  who: 'nest' | 'go',
  hub: { nest: TestApp; go: Pick<TestApp, 'request' | 'origin'> },
  c: Awaited<ReturnType<typeof classroom>>,
  livekit: { calls: LiveKitCall[] },
) {
  const endpoint = hub[who];
  const db = hub.nest.db.db;
  const names = new Names();
  const correlationId = `scenario-${who}`;
  const steps: Step[] = [];
  const room = await seedRoom(db, c.orgId, c.siteId, `ssenariy-${who}`);
  for (const user of ['teacher', 'peer'] as const) {
    const [row] = await db
      .execute(sql`select id from users where username = ${user}`)
      .then((r) => (r as unknown as { rows: { id: string }[] }).rows);
    await db
      .insert(roomMemberships)
      .values({ organizationId: c.orgId, roomId: room, userId: (row as { id: string }).id });
  }
  const [teacher, peer] = await Promise.all(
    ['teacher', 'peer'].map(
      async (u) =>
        ((await db.execute(sql`select id from users where username = ${u}`)) as unknown as { rows: { id: string }[] })
          .rows[0]?.id as string,
    ),
  );
  const keys: Record<string, DeviceKey> = {};
  const deviceIds: Record<string, string> = {};
  for (const label of ['D1', 'D2', 'D3']) {
    keys[label] = makeDeviceKey();
    deviceIds[label] = await seedDevice(db, c.orgId, c.siteId, keys[label].publicKey, {
      roomId: room,
      hostname: label,
    });
    names.set(deviceIds[label], label);
  }
  await db
    .update(devices)
    .set({ retiredAt: new Date() })
    .where(same(devices.id, deviceIds.D3 as string));
  await db
    .update(devices)
    .set({ lastHeartbeatAt: new Date() })
    .where(same(devices.id, deviceIds.D1 as string));
  names.set(room, 'ROOM');
  names.set(c.orgId, 'ORG');
  names.set(c.siteId, 'SITE');
  names.set(teacher as string, 'TEACHER');
  names.set(peer as string, 'PEER');
  const [mark] = await db.select({ id: outbox.id }).from(outbox).orderBy(sql`id desc`).limit(1);
  const outboxFrom = mark?.id ?? 0;
  livekit.calls.length = 0;

  const record = (name: string, res: Reply): Reply => {
    for (const [, url] of res.bytes.toString('utf8').matchAll(/"url":"([^"]*)"/g)) {
      expect(url, `${name}: url serverning o'z manzili`).toBe(endpoint.origin.replace('https:', 'wss:'));
    }
    for (const [, list] of res.bytes.toString('utf8').matchAll(/"deviceIds":\[([^\]]*)\]/g)) {
      const ids = (list ?? '').split(',');
      expect(ids, `${name}: deviceIds tartiblangan`).toEqual([...ids].sort());
    }
    steps.push({
      name,
      status: res.status,
      cacheControl: res.headers.get('cache-control'),
      body: names.text(res.bytes.toString('utf8')),
    });
    return res as Reply;
  };
  const call = async (
    name: string,
    method: string,
    path: string,
    cookie: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    record(
      name,
      await endpoint.request(method, path, {
        cookie,
        body,
        headers: { 'x-correlation-id': correlationId, ...headers },
      }),
    );
  let ts = Date.now();
  const asDevice = async (name: string, label: string, path: string) => {
    ts = Math.max(ts + 1, Date.now());
    return record(
      name,
      await deviceRequest(endpoint, keys[label] as DeviceKey, deviceIds[label] as string, 'GET', path, undefined, ts),
    );
  };
  const idem = (k: string) => ({ 'idempotency-key': `${k}-${who}-0000` });
  const t = c.cookies.teacher;

  // 1. Dars: boshlash, takror, o‘qish.
  const start = { title: 'Fizika <&>', durationMinutes: 45, recordingAuthorized: true };
  const first = await call('start', 'POST', `/api/v1/rooms/${room}/lessons`, t, start, idem('start'));
  const lesson: string = first.json.id;
  names.set(lesson, 'LESSON');
  await call('start replay', 'POST', `/api/v1/rooms/${room}/lessons`, t, start, idem('start'));
  await call('start busy', 'POST', `/api/v1/rooms/${room}/lessons`, t, {}, idem('start2'));
  await call('active', 'GET', `/api/v1/rooms/${room}/lessons/active`, c.cookies.peer);
  await call('get', 'GET', `/api/v1/lessons/${lesson}`, t);
  expect(Date.parse(first.json.scheduledEndAt) - Date.parse(first.json.startedAt)).toBe(45 * 60_000);

  // 2. Dars siyosati.
  const policy = `/api/v1/lessons/${lesson}/policy`;
  const doc = {
    schemaVersion: 1,
    web: { mode: 'allowlist', patterns: ['Docs.Example.com', 'b.com/Path', 'docs.example.com'] },
  };
  const v1 = await call('policy v1', 'PUT', policy, t, doc, { 'if-match': '0' });
  names.register(v1.json.id, 'VERSION');
  await call('policy same', 'PUT', policy, t, doc, { 'if-match': '1' });
  await call('policy stale', 'PUT', policy, t, doc, { 'if-match': '0' });
  const v2 = await call(
    'policy v2',
    'PUT',
    policy,
    c.cookies.admin,
    { schemaVersion: 1, web: { mode: 'blocklist', patterns: ['game.com'] } },
    { 'if-match': '1' },
  );
  names.register(v2.json.id, 'VERSION');
  await call('policy get', 'GET', policy, c.cookies.peer);

  // 3. O‘qituvchi ekrani.
  const show = `/api/v1/lessons/${lesson}/show`;
  const s1 = await call('show 1', 'POST', show, t, {});
  names.register(s1.json.showId, 'SHOW');
  const watch = await asDevice('device watch', 'D1', '/api/v1/device/show');
  expect(watch.status).toBe(200);
  await asDevice('device watch pinned', 'D1', `/api/v1/device/show?showId=${s1.json.showId}`);
  await asDevice('device watch bad id', 'D1', '/api/v1/device/show?showId=zzz');
  await asDevice(
    'device watch repeated id',
    'D1',
    `/api/v1/device/show?showId=${s1.json.showId}&showId=${s1.json.showId}`,
  );
  await asDevice('device watch other show', 'D1', `/api/v1/device/show?showId=${lesson}`);
  await asDevice('device without lesson membership', 'D3', '/api/v1/device/show');
  await call('renew 1', 'POST', `${show}/renew?showId=${s1.json.showId}`, t, {});
  const s2 = await call('show 2', 'POST', show, t, {});
  names.register(s2.json.showId, 'SHOW');
  await call('renew replaced', 'POST', `${show}/renew?showId=${s1.json.showId}`, t, {});
  await call('stop replaced', 'DELETE', `${show}?showId=${s1.json.showId}`, t);
  await call('peer cannot stop', 'DELETE', `${show}?showId=${s2.json.showId}`, c.cookies.peer);
  // Taqdim etuvchi o‘quvchi: o‘qituvchi faqat ko‘radi, kompyuter uzatadi.
  const s3 = await call('present D2 offline', 'POST', show, t, { deviceId: deviceIds.D2 });
  expect(s3.status).toBe(503);
  const s4 = await call('present D1', 'POST', show, t, { deviceId: deviceIds.D1 });
  names.register(s4.json.showId, 'SHOW');
  await asDevice('presenter token', 'D1', '/api/v1/device/show');
  await asDevice('presenter pinned is closed', 'D1', `/api/v1/device/show?showId=${s4.json.showId}`);
  await call('stop presentation', 'DELETE', `${show}?showId=${s4.json.showId}`, t);
  await asDevice('nothing shown', 'D1', '/api/v1/device/show');
  const s5 = await call('show 5', 'POST', show, t, {});
  names.register(s5.json.showId, 'SHOW');

  // 4. Dars tugashi: ochiq buyruq, yordam so‘rovi, masofaviy sessiya va lease bilan.
  const at = new Date();
  const [command] = await db
    .insert(commands)
    .values({
      organizationId: c.orgId,
      siteId: c.siteId,
      lessonId: lesson,
      issuedBy: teacher as string,
      type: 'overlay.lock',
      payload: {},
      issuedAt: at,
      expiresAt: new Date(at.getTime() + 60_000),
    })
    .returning();
  await db.insert(commandTargets).values([
    {
      commandId: command?.id as string,
      deviceId: deviceIds.D1 as string,
      organizationId: c.orgId,
      status: 'pending',
      updatedAt: at,
    },
    {
      commandId: command?.id as string,
      deviceId: deviceIds.D2 as string,
      organizationId: c.orgId,
      status: 'acknowledged',
      updatedAt: at,
    },
  ]);
  await db.insert(helpRequests).values({
    organizationId: c.orgId,
    siteId: c.siteId,
    roomId: room,
    lessonId: lesson,
    deviceId: deviceIds.D1 as string,
    raisedAt: at,
  });
  const [session] = await db
    .insert(remoteSessions)
    .values({
      organizationId: c.orgId,
      siteId: c.siteId,
      roomId: room,
      lessonId: lesson,
      deviceId: deviceIds.D2 as string,
      actorUserId: teacher as string,
      mode: 'control',
      status: 'active',
      openedAt: at,
      expiresAt: new Date(at.getTime() + 3_600_000),
    })
    .returning();
  await db.insert(controlLeases).values({
    deviceId: deviceIds.D2 as string,
    organizationId: c.orgId,
    sessionId: session?.id as string,
    fencing: 1,
    acquiredAt: at,
    expiresAt: new Date(at.getTime() + 3_600_000),
  });
  names.register(session?.id as string, 'SESSION');
  names.register(command?.id as string, 'COMMAND');
  const endPath = `/api/v1/lessons/${lesson}/end`;
  await call('end by peer', 'POST', endPath, c.cookies.peer, {}, idem('end'));
  const ended = await call('end', 'POST', endPath, t, { restart: true }, idem('end'));
  await call('end replay', 'POST', endPath, t, { restart: true }, idem('end'));
  await call('end again', 'POST', endPath, t, {}, idem('end2'));
  await call('start while ended show', 'POST', show, t, {});
  await call('policy after end', 'PUT', policy, t, doc, { 'if-match': '2' });
  await call('policy get after end', 'GET', policy, t);

  // 5. Qayta yuklash: kutish, hozir, bekor qilish.
  const restart = await call('room restart', 'GET', `/api/v1/rooms/${room}/restart`, t);
  expect(Date.parse(restart.json.restart.runAt) - Date.parse(ended.json.endedAt)).toBeGreaterThanOrEqual(60_000);
  await call('room restart as peer', 'GET', `/api/v1/rooms/${room}/restart`, c.cookies.peer);
  await call('restart now (already soon)', 'POST', `/api/v1/lessons/${lesson}/restart`, t, {}, idem('now1'));
  await call('restart now as peer', 'POST', `/api/v1/lessons/${lesson}/restart`, c.cookies.peer, {}, idem('now2'));
  await db
    .update(powerActions)
    .set({ runAt: new Date(Date.now() + 600_000) })
    .where(same(powerActions.lessonId, lesson));
  const now2 = await call('restart now (moved)', 'POST', `/api/v1/lessons/${lesson}/restart`, t, {}, idem('now3'));
  expect(Date.parse(now2.json.restart.runAt) - Date.now()).toBeLessThan(61_000);
  await call('restart now replay', 'POST', `/api/v1/lessons/${lesson}/restart`, t, {}, idem('now3'));
  await call('restart cancel', 'DELETE', `/api/v1/lessons/${lesson}/restart`, t);
  await call('restart cancel again', 'DELETE', `/api/v1/lessons/${lesson}/restart`, t);
  await call('room restart after cancel', 'GET', `/api/v1/rooms/${room}/restart`, t);

  // 6. Yangi dars (admin tugatadi, qayta yuklashsiz) va kechikkan end.
  const second = await call('start 2', 'POST', `/api/v1/rooms/${room}/lessons`, t, {}, idem('start3'));
  names.set(second.json.id, 'LESSON2');
  await call(
    'end 2 by admin',
    'POST',
    `/api/v1/lessons/${second.json.id}/end`,
    c.cookies.admin,
    undefined,
    idem('end3'),
  );
  await call('active after all', 'GET', `/api/v1/rooms/${room}/lessons/active`, t);

  return {
    steps,
    calls: livekit.calls.map((call) => {
      expect(Math.abs(call.claims.nbf + 10 - Date.now() / 1000)).toBeLessThan(60);
      return names.text({
        ...call,
        claims: { ...call.claims, nbf: undefined, exp: undefined, ttl: call.claims.exp - call.claims.nbf },
      });
    }),
    shot: await snapshot(db, names, room, correlationId, outboxFrom),
    names,
    room,
  };
}

run('Go and Nest leave the same responses and database effects through a full lesson', async ({ hub, livekit }) => {
  const c = await classroom(hub.nest);
  const nest = await scenario('nest', hub, c, livekit);
  const go = await scenario('go', hub, c, livekit);
  expect(go.steps.map((s) => s.name)).toEqual(nest.steps.map((s) => s.name));
  for (const [i, step] of nest.steps.entries()) expect(go.steps[i], step.name).toEqual(step);
  expect(go.calls).toEqual(nest.calls);
  expect(go.shot).toEqual(nest.shot);
  // O‘zimiz ham kutganimizni tekshiramiz (ikkala server bir xil xato qilmasin).
  const statuses = nest.steps.map((s) => `${s.name}:${s.status}`);
  expect(statuses).toContain('start:201');
  expect(statuses).toContain('start busy:409');
  expect(statuses).toContain('end by peer:403');
  expect(statuses).toContain('end:200');
  expect(statuses).toContain('end again:409');
  expect(statuses).toContain('show 1:200');
  expect(statuses).toContain('renew replaced:409');
  expect(statuses).toContain('present D2 offline:503');
  expect(statuses).toContain('restart cancel again:409');
  expect(nest.shot.power).toHaveLength(1);
  // Snapshot bo'sh bo'lib qolmasin (ikkala tomon bo'sh bo'lsa ham tenglik o'tib ketardi).
  expect(nest.shot.events.length).toBeGreaterThanOrEqual(6);
  expect(nest.shot.audit.length).toBeGreaterThanOrEqual(15);
  expect(nest.shot.outbox.length).toBeGreaterThanOrEqual(8);
  expect(nest.shot.targets.filter((t) => t.includes('cancelled')).length).toBeGreaterThanOrEqual(4);
  expect(nest.shot.leases).toEqual([]);
  expect(nest.calls).toHaveLength(4); // show 1, 2, 4, 5: CreateRoom
  // Barcha yozuvlar o‘z xonasida: ikkinchi xona ssenariysi birinchisini buzmagan.
  expect(go.room).not.toBe(nest.room);
});

// C03 qabul sharti. Buyruq yo'llari hali NestJS'da (Task 8): Go darslarga o'zi javob beradi, buyruqlarni NestJS'ga uzatadi.
const withFallback = lessonsMigration.extend({ fallback: true }).skipIf(!binary);

withFallback(
  'a command of an old lesson does not reach the next lesson and a stale Idempotency-Key conflicts',
  async ({ hub }) => {
    const { go, nest } = hub;
    const db = nest.db.db;
    const { orgId, siteId } = await seedOrg(db);
    const roomId = await seedRoom(db, orgId, siteId, '101');
    await seedUser(db, orgId, 'teacher', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
    const teacher = await loginAs(nest, 'teacher');
    const caps = { 'classroom.message': { state: 'available' }, 'classroom.overlay': { state: 'available' } };
    const pc = async () => {
      const deviceKey = makeDeviceKey();
      const id = await seedDevice(db, orgId, siteId, deviceKey.publicKey, { roomId });
      await setCapabilities(db, orgId, id, caps);
      await setHeartbeat(db, id, Date.now());
      return { id, key: deviceKey };
    };
    const [d1, d2] = [await pc(), await pc()];
    let ts = Date.now();
    const pull = (d: { id: string; key: DeviceKey }) => {
      ts = Math.max(ts + 1, Date.now());
      return deviceRequest(go, d.key, d.id, 'GET', '/api/v1/device/commands?wait=0', undefined, ts);
    };
    // Go'ning o'z yo'llari Go'ning PUBLIC_ORIGIN'ini, NestJS'ga uzatilganlari NestJS'nikini kutadi (testda ikki port; haqiqiy hub'da bitta).
    const post = (path: string, body: unknown, k: string) =>
      go.request('POST', path, {
        cookie: teacher,
        body,
        headers: { 'idempotency-key': k },
        origin: path.endsWith('/commands') ? nest.origin : undefined,
      });

    const a = await post(`/api/v1/rooms/${roomId}/lessons`, {}, key());
    expect(a.status).toBe(201);
    const sendKey = key();
    const target = { type: 'message.show', payload: { text: 'Salom' }, targetDeviceIds: [d1.id] };
    const issued = await post(`/api/v1/lessons/${a.json.id}/commands`, target, sendKey);
    expect(issued.status).toBe(202);
    // Nishonlar o'zgargach eski kalit boshqa so'rov hisoblanadi.
    expect(
      (await post(`/api/v1/lessons/${a.json.id}/commands`, { ...target, targetDeviceIds: [d2.id] }, sendKey)).status,
    ).toBe(409);
    expect((await post(`/api/v1/lessons/${a.json.id}/commands`, target, sendKey)).json.id).toBe(issued.json.id);
    expect((await pull(d1)).json.commands.map((c: { commandId: string }) => c.commandId)).toEqual([issued.json.id]);

    expect((await post(`/api/v1/lessons/${a.json.id}/end`, {}, key())).status).toBe(200);
    const b = await post(`/api/v1/rooms/${roomId}/lessons`, {}, key());
    expect(b.status).toBe(201);
    expect(b.json.id).not.toBe(a.json.id);
    // Eski dars buyrug'i yangi darsga o'tmaydi: yetkazilmaydi, nishoni bekor qilingan.
    expect((await pull(d1)).json.commands).toEqual([]);
    expect((await pull(d2)).json.commands).toEqual([]);
    const [row] = await db.select().from(commandTargets).where(eq(commandTargets.commandId, issued.json.id));
    expect(row?.status).toBe('cancelled');
    // Tugagan dars: eski kalit saqlangan javobni beradi; yangi kalit bilan nishon endi darsda emas (403), nishonsiz buyruq esa 409.
    expect((await post(`/api/v1/lessons/${a.json.id}/commands`, target, sendKey)).json.id).toBe(issued.json.id);
    expect((await post(`/api/v1/lessons/${a.json.id}/commands`, target, key())).status).toBe(403);
    const open = { type: 'message.show', payload: { text: 'Salom' } };
    expect((await post(`/api/v1/lessons/${a.json.id}/commands`, open, key())).status).toBe(409);
    // Yangi darsda tanlov qayta tekshiriladi: darsdan chiqqan kompyuter nishon bo'la olmaydi.
    await db.update(devices).set({ roomId: null }).where(eq(devices.id, d2.id));
    await db.update(lessonDevices).set({ releasedAt: new Date() }).where(eq(lessonDevices.deviceId, d2.id));
    expect(
      (await post(`/api/v1/lessons/${b.json.id}/commands`, { ...target, targetDeviceIds: [d2.id] }, key())).status,
    ).toBe(403);
  },
);

test.todo('Task 8: POST /lessons/:lessonId/commands and GET /device/commands answered by the Go hub itself');

// Media server javob bermasa ko'rsatuv boshlanmaydi: 503 va hech narsa yozilmaydi (ikkala server ham LiveKit'ga murojaat qiladi).
run(
  'Go and Nest answer a failing media server with the same 503 and leave no show behind',
  async ({ hub, livekit }) => {
    const c = await classroom(hub.nest);
    const started = await hub.nest.request('POST', `/api/v1/rooms/${c.r1}/lessons`, {
      cookie: c.cookies.teacher,
      headers: { 'idempotency-key': key() },
      body: {},
    });
    expect(started.status).toBe(201);
    livekit.fail = true;
    await parity(hub, [
      send('show: media server down', 'POST', `/api/v1/lessons/${started.json.id}/show`, c.cookies.teacher, {}, 503),
    ]);
    expect(livekit.calls.map((call) => call.path)).toEqual([
      '/twirp/livekit.RoomService/CreateRoom',
      '/twirp/livekit.RoomService/CreateRoom',
    ]);
    expect(await hub.nest.db.db.select({ id: lessons.showId }).from(lessons)).toEqual([{ id: null }]);
  },
);

// Ekran uzatish va yozuv sozlanmagan hub: ikkala server bir xil 409 beradi.
profileMigration.skipIf(!binary)(
  'Go and Nest answer an unconfigured media server and disabled recording alike',
  async ({ hub }) => {
    const c = await classroom(hub.nest);
    const k = c.cookies;
    const started = await hub.nest.request('POST', `/api/v1/rooms/${c.r1}/lessons`, {
      cookie: k.teacher,
      headers: { 'idempotency-key': key() },
      body: {},
    });
    expect(started.status).toBe(201);
    const lesson: string = started.json.id;
    await parity(hub, [
      send('recording disabled', 'POST', `/api/v1/rooms/${c.r2}/lessons`, k.admin, { recordingAuthorized: true }, 409, {
        'idempotency-key': key(),
      }),
      send('show without media', 'POST', `/api/v1/lessons/${lesson}/show`, k.teacher, {}, 409),
      send(
        'show without media: presenter',
        'POST',
        `/api/v1/lessons/${lesson}/show`,
        k.teacher,
        { deviceId: randomUUID() },
        409,
      ),
    ]);
    // Imzolangan qurilma so'rovi har serverga alohida vaqt belgisi bilan boradi (qayta yuborishdan himoya bazada umumiy).
    const key1 = makeDeviceKey();
    const device = await seedDevice(hub.nest.db.db, c.orgId, c.siteId, key1.publicKey, { roomId: c.r1 });
    let ts = Date.now();
    const watch = async (endpoint: Pick<TestApp, 'request'>) =>
      deviceRequest(endpoint, key1, device, 'GET', '/api/v1/device/show', undefined, ++ts);
    const [fromNest, fromGo] = [await watch(hub.nest), await watch(hub.go)];
    expect([fromGo.status, fromGo.bytes.toString(), fromGo.headers.get('cache-control')]).toEqual([
      fromNest.status,
      fromNest.bytes
        .toString()
        .replace(/"correlationId":"[^"]*"/, '"correlationId":"x"')
        .replace(/"x"/, `"${fromGo.json.error.correlationId}"`),
      fromNest.headers.get('cache-control'),
    ]);
    expect(fromNest.status).toBe(409);
    expect(fromNest.json.error.code).toBe('capability_unavailable');
  },
);

// shortcut: quyidagilar hali ko'chirilmagan quyi tizimga tayanadi; har biri o'z vazifasida to'ldiriladi.
test.todo(
  'Task 10: the Go outbox worker runs media.close (LiveKit DeleteRoom) and the notify.* rows written by lessons and show',
);
test.todo(
  'Task 10: unrenewed shows expire (expireShows) and the maintenance worker ends an overdue lesson through EndLesson',
);
test.todo('Task 15: ending a lesson drops the gateway sockets of its remote sessions (Outbox.sessionsClosed)');
test.todo('Task 14: policy.lesson_changed carries centralActor when a campus action changes the policy');
