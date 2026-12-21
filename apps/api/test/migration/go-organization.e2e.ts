import { createHash, randomUUID } from 'node:crypto';
import { and, eq, like, sql } from 'drizzle-orm';
import { expect } from 'vitest';
import {
  auditEvents,
  deviceCapabilities,
  devices,
  lessonDevices,
  lessons,
  roomMemberships,
  rooms,
  sites,
} from '../../src/db/schema.ts';
import type { TestApp } from '../support/app.ts';
import { makeDeviceKey } from '../support/device.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { binary, profileMigration } from './go-message-fixture.ts';
import { parity } from './parity.ts';

const run = profileMigration.skipIf(!binary);
const tooLarge = 'a'.repeat(65_537);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
type Case = Parameters<typeof parity>[1][number];
type Endpoint = Pick<TestApp, 'request'>;

const get = (name: string, path: string, cookie: string | undefined, expectStatus: number, headers?: Case['headers']) =>
  ({ name, method: 'GET', path, cookie, expectStatus, headers }) satisfies Case;
const send = (
  name: string,
  method: string,
  path: string,
  cookie: string | undefined,
  body: unknown,
  expectStatus: number,
  origin?: string | null,
) => ({ name, method, path, cookie, body, expectStatus, origin }) satisfies Case;

// Hamma holat ikkala serverda bir xil bazada: xato bilan tugaydigan mutatsiyalar va o‘qishlar bayt-ma-bayt solishtiriladi.
run('Go and Nest answer sites, rooms, teachers and the audit log with identical bytes', async ({ hub }) => {
  const { nest, go } = hub;
  const db = nest.db.db;
  const a = await seedOrg(db, 'A');
  const b = await seedOrg(db, 'B');
  const roomA1 = await seedRoom(db, a.orgId, a.siteId, 'b-xona <&>');
  const roomA2 = await seedRoom(db, a.orgId, a.siteId, 'a-xona\tI');
  const roomB1 = await seedRoom(db, a.orgId, a.otherSiteId, 'Boshqa bino xonasi');
  const roomForeign = await seedRoom(db, b.orgId, b.siteId, '1');
  const adminId = await seedUser(db, a.orgId, 'a-admin', [{ role: 'school_admin', siteId: null }]);
  const teacherId = await seedUser(db, a.orgId, 'a-teacher', [{ role: 'teacher', siteId: a.siteId }], {
    roomIds: [roomA1],
  });
  const otherTeacherId = await seedUser(db, a.orgId, 'a-teacher2', [{ role: 'teacher', siteId: a.siteId }]);
  const studentId = await seedUser(db, a.orgId, 'a-student', [{ role: 'student', siteId: a.siteId }]);
  await seedUser(db, a.orgId, 'a-site-admin', [{ role: 'school_admin', siteId: a.siteId }]);
  await seedUser(db, a.orgId, 'a-it', [{ role: 'it_support', siteId: a.siteId }]);
  await seedUser(db, a.orgId, 'a-reset', [{ role: 'teacher', siteId: a.siteId }], { mustChangePassword: true });
  await seedUser(db, b.orgId, 'b-admin', [{ role: 'school_admin', siteId: null }]);
  await db.update(sites).set({ meshDomainId: '' }).where(eq(sites.id, a.otherSiteId));
  // Xona o‘qituvchilari ko‘rsatish nomi bo‘yicha tartiblanadi.
  await db.insert(roomMemberships).values({ organizationId: a.orgId, roomId: roomA1, userId: otherTeacherId });
  const admin = await loginAs(nest, 'a-admin');
  const teacher = await loginAs(nest, 'a-teacher');
  const siteAdmin = await loginAs(nest, 'a-site-admin');
  const it = await loginAs(nest, 'a-it');
  const student = await loginAs(nest, 'a-student');
  const reset = await loginAs(nest, 'a-reset');
  const foreign = await loginAs(nest, 'b-admin');
  const revoked = await loginAs(nest, 'a-teacher');
  expect((await nest.request('POST', '/api/v1/auth/logout', { cookie: revoked })).status).toBe(204);

  // Mikrosekundlari farqli qatorlar (cursor millisekundda to‘xtab qolmasligi kerak) va turli amallar.
  const seeded = [
    ['room.update', a.siteId, adminId, '10:00:00.000100'],
    ['remote_session.start', a.siteId, adminId, '10:00:00.000200'],
    ['room.create', a.otherSiteId, teacherId, '10:00:00.000300'],
    ['power.request', a.siteId, null, '10:00:00.000400'],
    ['remote_session.end', null, adminId, '10:00:00.000500'],
  ] as const;
  for (const [i, [action, siteId, actorUserId, at]] of seeded.entries()) {
    await db.execute(
      sql`insert into audit_events (organization_id, site_id, actor_user_id, action, target_type, target_id, result, correlation_id, at, details)
        values (${a.orgId}, ${siteId}, ${actorUserId}, ${action}, 'room', ${`t-${i}`}, 'succeeded', ${`seed-${i}`}, ${`2026-10-02 ${at}+00`}::timestamptz,
        ${JSON.stringify({ b: { y: 1, x: [1, 2.5, 1e21] }, a: '<&> é', 10: 1, 2: 'k', userId: actorUserId })}::jsonb)`,
    );
  }
  const firstPage = await nest.request('GET', '/api/v1/audit-events?limit=2&action=remote_session.*,power.request', {
    cookie: admin,
  });
  const cursor: string = firstPage.json.nextCursor;
  expect(cursor).toBeTruthy();
  const stranger = randomUUID();
  const roomPath = (id: string) => `/api/v1/rooms/${id}`;
  const sitePath = (id: string) => `/api/v1/sites/${id}`;
  const dup = { name: 'A bino 2' };
  await db.insert(sites).values({ organizationId: a.orgId, name: dup.name });

  await parity({ nest, go }, [
    // GET /sites
    get('sites: org admin', '/api/v1/sites', admin, 200),
    get('sites: site admin', '/api/v1/sites', siteAdmin, 200),
    get('sites: teacher', '/api/v1/sites', teacher, 200),
    get('sites: it support', '/api/v1/sites', it, 200),
    get('sites: student sees none', '/api/v1/sites', student, 200),
    get('sites: foreign org', '/api/v1/sites', foreign, 200),
    get('sites: no cookie', '/api/v1/sites', undefined, 401),
    get('sites: revoked session', '/api/v1/sites', revoked, 401),
    get('sites: password change required', '/api/v1/sites', reset, 403),
    get('sites: conditional request', '/api/v1/sites', admin, 304, { 'if-none-match': '*' }),
    get('sites: trailing slash', '/api/v1/sites/', admin, 200),
    // GET /sites/:siteId/rooms
    get('rooms: admin, name order', `${sitePath(a.siteId)}/rooms`, admin, 200),
    get('rooms: upper-case id', `${sitePath(a.siteId.toUpperCase())}/rooms`, admin, 200),
    get('rooms: teacher sees assigned', `${sitePath(a.siteId)}/rooms`, teacher, 200),
    get('rooms: it support', `${sitePath(a.siteId)}/rooms`, it, 200),
    get('rooms: student denied', `${sitePath(a.siteId)}/rooms`, student, 403),
    get('rooms: teacher outside site', `${sitePath(a.otherSiteId)}/rooms`, teacher, 403),
    get('rooms: unknown site', `${sitePath(stranger)}/rooms`, admin, 403),
    get('rooms: foreign site', `${sitePath(b.siteId)}/rooms`, admin, 403),
    get('rooms: malformed id', `${sitePath('nope')}/rooms`, admin, 403),
    get('rooms: no cookie', `${sitePath(a.siteId)}/rooms`, undefined, 401),
    get('rooms: password change required', `${sitePath(a.siteId)}/rooms`, reset, 403),
    // POST /sites
    send('create site: no body', 'POST', '/api/v1/sites', admin, undefined, 400),
    send('create site: empty object', 'POST', '/api/v1/sites', admin, {}, 400),
    send('create site: empty name', 'POST', '/api/v1/sites', admin, { name: '' }, 400),
    send('create site: blank name', 'POST', '/api/v1/sites', admin, { name: '   ﻿' }, 400),
    send('create site: 101 characters', 'POST', '/api/v1/sites', admin, { name: 'x'.repeat(101) }, 400),
    send('create site: 101 astral characters', 'POST', '/api/v1/sites', admin, { name: '😀'.repeat(101) }, 400),
    send('create site: extra key', 'POST', '/api/v1/sites', admin, { name: 'x', extra: 1 }, 400),
    send('create site: number name', 'POST', '/api/v1/sites', admin, { name: 1 }, 400),
    send('create site: null name', 'POST', '/api/v1/sites', admin, { name: null }, 400),
    send('create site: array body', 'POST', '/api/v1/sites', admin, '[]', 400),
    send('create site: malformed JSON', 'POST', '/api/v1/sites', admin, '{', 400),
    send('create site: oversized body', 'POST', '/api/v1/sites', admin, tooLarge, 413),
    send('create site: validation beats scope', 'POST', '/api/v1/sites', teacher, { name: '' }, 400),
    send('create site: no Origin', 'POST', '/api/v1/sites', admin, { name: 'x' }, 403, null),
    send('create site: foreign Origin', 'POST', '/api/v1/sites', admin, { name: 'x' }, 403, 'https://evil.example'),
    send('create site: no cookie', 'POST', '/api/v1/sites', undefined, { name: 'x' }, 401),
    send('create site: password change required', 'POST', '/api/v1/sites', reset, { name: 'x' }, 403),
    send('create site: site admin denied', 'POST', '/api/v1/sites', siteAdmin, { name: 'Yangi' }, 403),
    send('create site: teacher denied', 'POST', '/api/v1/sites', teacher, { name: 'Yangi' }, 403),
    send('create site: duplicate name', 'POST', '/api/v1/sites', admin, dup, 409),
    send('create site: duplicate after trim', 'POST', '/api/v1/sites', admin, { name: `  ${dup.name}\n` }, 409),
    // PATCH /sites/:siteId
    send('rename site: empty name', 'PATCH', sitePath(a.siteId), admin, { name: '' }, 400),
    send('rename site: validation beats lookup', 'PATCH', sitePath('nope'), admin, { extra: 1 }, 400),
    send('rename site: unknown id', 'PATCH', sitePath(stranger), admin, { name: 'x' }, 403),
    send('rename site: malformed id', 'PATCH', sitePath('nope'), admin, { name: 'x' }, 403),
    send('rename site: foreign site', 'PATCH', sitePath(b.siteId), admin, { name: 'x' }, 403),
    send('rename site: site admin denied', 'PATCH', sitePath(a.siteId), siteAdmin, { name: 'x' }, 403),
    send('rename site: duplicate name', 'PATCH', sitePath(a.siteId), admin, dup, 409),
    send('rename site: no cookie', 'PATCH', sitePath(a.siteId), undefined, { name: 'x' }, 401),
    send('rename site: no Origin', 'PATCH', sitePath(a.siteId), admin, { name: 'x' }, 403, null),
    // POST /sites/:siteId/rooms
    send('create room: empty name', 'POST', `${sitePath(a.siteId)}/rooms`, admin, { name: '' }, 400),
    send('create room: extra key', 'POST', `${sitePath(a.siteId)}/rooms`, admin, { name: 'x', y: 1 }, 400),
    send('create room: duplicate name', 'POST', `${sitePath(a.siteId)}/rooms`, admin, { name: 'a-xona\tI' }, 409),
    send(
      'create room: duplicate after trim',
      'POST',
      `${sitePath(a.siteId)}/rooms`,
      admin,
      { name: ' a-xona\tI ' },
      409,
    ),
    send(
      'create room: other site as site admin',
      'POST',
      `${sitePath(a.otherSiteId)}/rooms`,
      siteAdmin,
      { name: 'x' },
      403,
    ),
    send('create room: teacher denied', 'POST', `${sitePath(a.siteId)}/rooms`, teacher, { name: 'x' }, 403),
    send('create room: unknown site', 'POST', `${sitePath(stranger)}/rooms`, admin, { name: 'x' }, 403),
    send('create room: foreign site', 'POST', `${sitePath(b.siteId)}/rooms`, admin, { name: 'x' }, 403),
    send('create room: malformed site id', 'POST', `${sitePath('nope')}/rooms`, admin, { name: 'x' }, 403),
    // PATCH /rooms/:roomId
    send('update room: empty name', 'PATCH', roomPath(roomA1), admin, { name: '' }, 400),
    send('update room: duplicate name', 'PATCH', roomPath(roomA1), admin, { name: 'a-xona\tI' }, 409),
    send('update room: unknown room', 'PATCH', roomPath(stranger), admin, { name: 'x' }, 403),
    send('update room: foreign room', 'PATCH', roomPath(roomForeign), admin, { name: 'hacked' }, 403),
    send('update room: malformed id', 'PATCH', roomPath('not-a-uuid'), admin, { name: 'x' }, 403),
    send('update room: teacher denied', 'PATCH', roomPath(roomA1), teacher, { name: 'x' }, 403),
    send('update room: it support denied', 'PATCH', roomPath(roomA1), it, { name: 'x' }, 403),
    send('update room: site admin of another site', 'PATCH', roomPath(roomB1), siteAdmin, { name: 'x' }, 403),
    // Xona o‘qituvchilari
    get('teachers: admin', `${roomPath(roomA1)}/teachers`, admin, 200),
    get('teachers: empty room', `${roomPath(roomA2)}/teachers`, siteAdmin, 200),
    get('teachers: teacher denied', `${roomPath(roomA1)}/teachers`, teacher, 403),
    get('teachers: student denied', `${roomPath(roomA1)}/teachers`, student, 403),
    get('teachers: unknown room', `${roomPath(stranger)}/teachers`, admin, 403),
    get('teachers: malformed room id', `${roomPath('x')}/teachers`, admin, 403),
    get('teachers: foreign room', `${roomPath(roomForeign)}/teachers`, admin, 403),
    send('assign: student is not a teacher', 'PUT', `${roomPath(roomA2)}/teachers/${studentId}`, admin, undefined, 409),
    send('assign: unknown user', 'PUT', `${roomPath(roomA2)}/teachers/${stranger}`, admin, undefined, 409),
    send('assign: malformed user id', 'PUT', `${roomPath(roomA2)}/teachers/nope`, admin, undefined, 409),
    send('assign: teacher of another site', 'PUT', `${roomPath(roomB1)}/teachers/${teacherId}`, admin, undefined, 409),
    send('assign: teacher caller denied', 'PUT', `${roomPath(roomA1)}/teachers/${teacherId}`, teacher, undefined, 403),
    send('assign: it support denied', 'PUT', `${roomPath(roomA1)}/teachers/${teacherId}`, it, undefined, 403),
    send('assign: unknown room', 'PUT', `${roomPath(stranger)}/teachers/${teacherId}`, admin, undefined, 403),
    send('assign: denied before user check', 'PUT', `${roomPath(roomA1)}/teachers/nope`, teacher, undefined, 403),
    send('unassign: malformed user id', 'DELETE', `${roomPath(roomA2)}/teachers/nope`, admin, undefined, 409),
    send('unassign: student caller', 'DELETE', `${roomPath(roomA1)}/teachers/${teacherId}`, student, undefined, 403),
    send('unassign: no Origin', 'DELETE', `${roomPath(roomA1)}/teachers/${teacherId}`, admin, undefined, 403, null),
    send('assign: no cookie', 'PUT', `${roomPath(roomA1)}/teachers/${teacherId}`, undefined, undefined, 401),
    // GET /rooms/:roomId/devices (bo‘sh ro‘yxat va rad etishlar; to‘liq holat room-devices.e2e.ts da)
    get('devices: empty room', `${roomPath(roomA2)}/devices`, admin, 200),
    get('devices: student denied', `${roomPath(roomA1)}/devices`, student, 403),
    get('devices: malformed id', `${roomPath('x')}/devices`, admin, 403),
    // GET /audit-events
    get('audit: default page', '/api/v1/audit-events', admin, 200),
    get('audit: site filter', `/api/v1/audit-events?siteId=${a.otherSiteId}`, admin, 200),
    get('audit: upper-case site id', `/api/v1/audit-events?siteId=${a.siteId.toUpperCase()}`, admin, 200),
    get('audit: actor filter', `/api/v1/audit-events?actorUserId=${adminId}&limit=3`, admin, 200),
    get('audit: action group', '/api/v1/audit-events?action=remote_session.*', admin, 200),
    get('audit: action list', '/api/v1/audit-events?action=room.update,power.request', admin, 200),
    get('audit: underscore is not a wildcard', '/api/v1/audit-events?action=remotexsession.*', admin, 200),
    get('audit: first page', '/api/v1/audit-events?limit=2&action=remote_session.*,power.request', admin, 200),
    get(
      'audit: next page',
      `/api/v1/audit-events?limit=2&action=remote_session.*,power.request&before=${cursor}`,
      admin,
      200,
    ),
    get('audit: limit 1', '/api/v1/audit-events?limit=1&action=room.create', admin, 200),
    get('audit: limit 200', '/api/v1/audit-events?limit=200', admin, 200),
    get('audit: limit 1e1', '/api/v1/audit-events?limit=1e1', admin, 200),
    get('audit: limit 0x2', '/api/v1/audit-events?limit=0x2', admin, 200),
    get('audit: limit padded', '/api/v1/audit-events?limit=%203%20', admin, 200),
    get('audit: limit 5.0', '/api/v1/audit-events?limit=5.0', admin, 200),
    get('audit: limit 0', '/api/v1/audit-events?limit=0', admin, 400),
    get('audit: limit 201', '/api/v1/audit-events?limit=201', admin, 400),
    get('audit: limit empty', '/api/v1/audit-events?limit=', admin, 400),
    // Express 5 `key[]` kalitini massivga aylantirmaydi: bunday kalitlar oddiy noma'lum kalit.
    get(
      'audit: bracket keys are plain unknown keys',
      '/api/v1/audit-events?limit[]=2&limit[a]=3&siteId[]=x',
      admin,
      200,
    ),
    get('audit: percent-decoded limit', '/api/v1/audit-events?limit=%31', admin, 200),
    get('audit: plus is a space', '/api/v1/audit-events?limit=2+', admin, 200),
    get('audit: malformed escape in limit', '/api/v1/audit-events?limit=%zz', admin, 400),
    get('audit: malformed escape in a filter', '/api/v1/audit-events?action=%zz', admin, 400),
    get('audit: malformed escape in a cursor', '/api/v1/audit-events?before=%zz', admin, 400),
    get('audit: malformed escape in an unknown key', '/api/v1/audit-events?%zz=1&limit=1', admin, 200),
    get('audit: valueless limit', '/api/v1/audit-events?limit', admin, 400),
    get('audit: empty pairs', '/api/v1/audit-events?&&limit=1&', admin, 200),
    get('audit: limit text', '/api/v1/audit-events?limit=abc', admin, 400),
    get('audit: limit fraction', '/api/v1/audit-events?limit=1.5', admin, 400),
    get('audit: limit negative', '/api/v1/audit-events?limit=-1', admin, 400),
    get('audit: limit repeated', '/api/v1/audit-events?limit=1&limit=2', admin, 400),
    get('audit: bad site id', '/api/v1/audit-events?siteId=nope', admin, 400),
    get('audit: bad actor id', '/api/v1/audit-events?actorUserId=nope', admin, 400),
    get('audit: bad action', '/api/v1/audit-events?action=power', admin, 400),
    get('audit: empty action', '/api/v1/audit-events?action=', admin, 400),
    get('audit: action with trailing comma', '/api/v1/audit-events?action=power.request,', admin, 400),
    get('audit: bad cursor', '/api/v1/audit-events?before=garbage', admin, 400),
    get('audit: empty cursor is no cursor', '/api/v1/audit-events?before=', admin, 200),
    get('audit: oversized cursor', `/api/v1/audit-events?before=${'a'.repeat(201)}`, admin, 400),
    get('audit: unknown query keys are ignored', '/api/v1/audit-events?foo=bar&limit=1', admin, 200),
    get('audit: validation beats scope', '/api/v1/audit-events?limit=0', teacher, 400),
    // zod 4 uzunlikni kod nuqtalarida sanaydi: 150 ta astral belgi (300 UTF-16 birligi) chegaradan o'tadi va 403 beradi.
    get(
      'audit: astral cursor under 200 code points',
      `/api/v1/audit-events?before=${encodeURIComponent('😀'.repeat(150))}`,
      teacher,
      403,
    ),
    get(
      'audit: astral cursor over 200 code points',
      `/api/v1/audit-events?before=${encodeURIComponent('😀'.repeat(201))}`,
      teacher,
      400,
    ),
    get('audit: scope beats cursor', '/api/v1/audit-events?before=garbage', teacher, 403),
    get('audit: site admin without site', '/api/v1/audit-events', siteAdmin, 403),
    get('audit: site admin own site', `/api/v1/audit-events?siteId=${a.siteId}&limit=4`, siteAdmin, 200),
    get('audit: site admin other site', `/api/v1/audit-events?siteId=${a.otherSiteId}`, siteAdmin, 403),
    get('audit: teacher denied', `/api/v1/audit-events?siteId=${a.siteId}`, teacher, 403),
    get('users: malformed escape in siteId', '/api/v1/users?siteId=%zz', admin, 403),
    get('audit: foreign org sees only its own', '/api/v1/audit-events', foreign, 200),
    get('audit: foreign site in own org scope', `/api/v1/audit-events?siteId=${b.siteId}`, admin, 200),
    get('audit: no cookie', '/api/v1/audit-events', undefined, 401),
    get('audit: password change required', '/api/v1/audit-events', reset, 403),
  ]);
});

// Qurilmalar ro‘yxati: soat Go va Nest’da bir xil real vaqt; heartbeat oynadan uzoqda (5 s va 5 daqiqa), helper hisoboti yangi/eski.
run(
  'Go and Nest serve the room device roster with identical bytes across presence and lock states',
  async ({ hub }) => {
    const { nest, go } = hub;
    const db = nest.db.db;
    const { orgId, siteId } = await seedOrg(db);
    const room = await seedRoom(db, orgId, siteId, '101');
    await seedUser(db, orgId, 'r-admin', [{ role: 'school_admin', siteId: null }]);
    const admin = await loginAs(nest, 'r-admin');
    const teacherId = await seedUser(db, orgId, 'r-teacher', [{ role: 'teacher', siteId }]);
    const now = Date.now();
    const helper = (over: Record<string, string> = {}) => ({
      version: '1.2.3',
      hook: 'off',
      policy: 'off',
      processGuard: 'off',
      cad: 'off',
      companion: 'running',
      meshAgent: 'running',
      ...over,
    });
    const windows = (overlay: Record<string, string>) => ({
      protocolVersion: 1,
      os: 'windows',
      architecture: 'x64',
      desktopSession: 'windows',
      capabilities: {
        'remote.desktop': { state: 'requires_permission', reason: 'permission_required' },
        'classroom.overlay': overlay,
        'classroom.message': { state: 'available', provider: 'companion' },
      },
    });
    const [lesson] = await db
      .insert(lessons)
      .values({
        organizationId: orgId,
        siteId,
        roomId: room,
        teacherUserId: teacherId,
        startedAt: new Date(now),
        scheduledEndAt: new Date(now + 3_600_000),
      })
      .returning();
    const specs: {
      host: string;
      beat: number | null;
      report?: object;
      helper?: unknown;
      helperAge?: number;
      locked?: boolean;
      retired?: boolean;
    }[] = [
      { host: 'A-01', beat: 5_000, report: windows({ state: 'available', enforcement: 'soft' }), helper: helper() },
      { host: 'A-02', beat: 300_000, report: windows({ state: 'available', enforcement: 'hard' }) },
      { host: 'A-03', beat: null },
      {
        host: 'A-04',
        beat: 5_000,
        report: windows({ state: 'available', reason: 'x', enforcement: 'soft' }),
        helper: helper({ hook: 'failed' }),
        locked: true,
      },
      {
        host: 'A-05',
        beat: 5_000,
        report: windows({ state: 'available' }),
        helper: helper({ hook: 'active', policy: 'active', processGuard: 'active', cad: 'unavailable' }),
        locked: true,
      },
      {
        host: 'A-06',
        beat: 5_000,
        report: windows({ state: 'available', enforcement: 'hard' }),
        helper: helper(),
        helperAge: 120_000,
      },
      {
        host: 'A-07',
        beat: 5_000,
        report: { ...windows({ state: 'available', enforcement: 'hard' }), os: 'linux', desktopSession: 'x11' },
        helper: helper({ cad: 'failed', version: 'ü😀' }),
      },
      { host: 'A-08', beat: 5_000, report: windows({ state: 'unsupported' }), helper: { version: 'x', hook: 'bad' } },
      { host: 'A-09', beat: 5_000, helper: helper(), retired: true },
      {
        host: 'A-10\t<&>',
        beat: 5_000,
        report: windows({ state: 'available', enforcement: 'hard' }),
        helper: helper(),
      },
    ];
    for (const spec of specs) {
      const key = makeDeviceKey();
      const publicKey = Buffer.from(key.publicKey, 'base64url');
      const [device] = await db
        .insert(devices)
        .values({
          organizationId: orgId,
          siteId,
          roomId: room,
          hostname: spec.host,
          publicKey,
          keyFingerprint: createHash('sha256').update(publicKey).digest('hex'),
          enrolledAt: new Date('2026-12-01T09:00:00.123Z'),
          lastHeartbeatAt: spec.beat === null ? null : new Date(now - spec.beat),
          retiredAt: spec.retired ? new Date(now) : null,
          helperStatus: spec.helper ?? null,
          helperStatusAt: spec.helper ? new Date(now - (spec.helperAge ?? 0)) : null,
        })
        .returning();
      if (!device) throw new Error('device insert');
      if (spec.report)
        await db
          .insert(deviceCapabilities)
          .values({ deviceId: device.id, organizationId: orgId, reportedAt: new Date(now), report: spec.report });
      if (spec.locked && lesson)
        await db.insert(lessonDevices).values({
          lessonId: lesson.id,
          deviceId: device.id,
          organizationId: orgId,
          siteId,
          overlayLocked: true,
        });
    }
    await parity({ nest, go }, [
      get('roster: every state', `/api/v1/rooms/${room}/devices`, admin, 200),
      get('roster: conditional', `/api/v1/rooms/${room}/devices`, admin, 304, { 'if-none-match': '*' }),
    ]);
    const body = (await go.request('GET', `/api/v1/rooms/${room}/devices`, { cookie: admin })).json;
    expect(body.devices.map((d: { hostname: string }) => d.hostname)).toEqual([
      'A-01',
      'A-02',
      'A-03',
      'A-04',
      'A-05',
      'A-06',
      'A-07',
      'A-08',
      'A-10\t<&>',
    ]);
    const byHost = Object.fromEntries(body.devices.map((d: { hostname: string }) => [d.hostname, d]));
    expect(byHost['A-01'].companion.presence).toBe('online');
    expect(byHost['A-02'].companion.presence).toBe('stale');
    expect(byHost['A-03'].companion.presence).toBe('never');
    expect(byHost['A-04'].capabilities.capabilities['classroom.overlay'].reason).toBe('hook_failed');
    expect(byHost['A-05'].capabilities.capabilities['classroom.sas_block'].reason).toBe('edition');
    expect(byHost['A-06'].capabilities.capabilities['classroom.overlay'].reason).toBe('helper_missing');
    expect(byHost['A-07'].capabilities.capabilities['classroom.overlay'].reason).toBe('hard_lock_unsupported');
    expect(byHost['A-07'].helperVersion).toBe('ü😀');
    expect(byHost['A-08'].helperVersion).toBeNull();
  },
);

// Bitta stsenariy bitta serverda yuradi (har serverga o‘z tashkiloti): javoblar va audit qatorlari serverlar o‘rtasida
// UUID va tag nomlarigacha bir xil bo‘lishi kerak.
async function scenario(tag: string, ep: Endpoint, other: Endpoint, nest: TestApp) {
  const db = nest.db.db;
  const org = await seedOrg(db, `Org ${tag}`);
  const adminId = await seedUser(db, org.orgId, `adm-${tag}`, [{ role: 'school_admin', siteId: null }]);
  const siteAdminId = await seedUser(db, org.orgId, `sadm-${tag}`, [{ role: 'school_admin', siteId: org.siteId }]);
  const teacherId = await seedUser(db, org.orgId, `tch-${tag}`, [{ role: 'teacher', siteId: org.siteId }]);
  const teacher2Id = await seedUser(db, org.orgId, `tch2-${tag}`, [{ role: 'teacher', siteId: org.siteId }]);
  const studentId = await seedUser(db, org.orgId, `std-${tag}`, [{ role: 'student', siteId: org.siteId }]);
  await db
    .update(sites)
    .set({ meshDomainId: `dom-${tag}` })
    .where(eq(sites.id, org.otherSiteId));
  const admin = await loginAs(nest, `adm-${tag}`);
  const siteAdmin = await loginAs(nest, `sadm-${tag}`);
  const teacher = await loginAs(nest, `tch-${tag}`);
  const known = new Map<string, string>([
    [org.orgId, '<org>'],
    [org.siteId, '<site1>'],
    [org.otherSiteId, '<site2>'],
    [adminId, '<admin>'],
    [siteAdminId, '<site-admin>'],
    [teacherId, '<teacher>'],
    [teacher2Id, '<teacher2>'],
    [studentId, '<student>'],
  ]);
  const norm = (value: unknown): string =>
    JSON.stringify(value)
      .replaceAll(tag, 'T')
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<at>')
      .replace(/"nextCursor":"[^"]+"/g, '"nextCursor":"<cursor>"')
      .replace(UUID, (id) => {
        if (!known.has(id)) known.set(id, `<id${known.size}>`);
        return known.get(id) ?? id;
      });
  const log: string[] = [];
  const call = async (
    target: Endpoint,
    step: string,
    method: string,
    path: string,
    init: { cookie?: string; body?: unknown } = {},
  ) => {
    const res = await target.request(method, path, { ...init, headers: { 'x-correlation-id': `${tag}-${step}` } });
    log.push(norm({ step, status: res.status, body: res.json, etag: res.headers.has('etag') }));
    return res;
  };

  await call(ep, 'sites-initial', 'GET', '/api/v1/sites', { cookie: admin });
  const created = await call(ep, 'site-create', 'POST', '/api/v1/sites', {
    cookie: admin,
    body: { name: `  Yangi ${tag}  ` },
  });
  expect(created.status).toBe(201);
  const siteId: string = created.json.id;
  await call(ep, 'site-create-dup', 'POST', '/api/v1/sites', { cookie: admin, body: { name: `Yangi ${tag}` } });
  await call(ep, 'site-create-denied', 'POST', '/api/v1/sites', { cookie: siteAdmin, body: { name: `Z ${tag}` } });
  await call(other, 'site-create-denied-other', 'POST', '/api/v1/sites', {
    cookie: teacher,
    body: { name: `Z ${tag}` },
  });
  await call(ep, 'site-rename', 'PATCH', `/api/v1/sites/${siteId}`, { cookie: admin, body: { name: `Qayta ${tag}` } });
  await call(ep, 'site-rename-same', 'PATCH', `/api/v1/sites/${siteId}`, {
    cookie: admin,
    body: { name: `Qayta ${tag}` },
  });
  await call(ep, 'site-rename-dup', 'PATCH', `/api/v1/sites/${siteId}`, {
    cookie: admin,
    body: { name: `Org ${tag} bino A` },
  });
  await call(ep, 'site-rename-denied', 'PATCH', `/api/v1/sites/${org.siteId}`, {
    cookie: siteAdmin,
    body: { name: 'x' },
  });
  await call(ep, 'sites-after', 'GET', '/api/v1/sites', { cookie: admin });
  await call(other, 'sites-after-other', 'GET', '/api/v1/sites', { cookie: siteAdmin });

  const roomB = await call(ep, 'room-create-b', 'POST', `/api/v1/sites/${org.siteId}/rooms`, {
    cookie: siteAdmin,
    body: { name: 'B-xona' },
  });
  expect(roomB.status).toBe(201);
  const roomA = await call(other, 'room-create-a', 'POST', `/api/v1/sites/${org.siteId}/rooms`, {
    cookie: admin,
    body: { name: 'A-xona' },
  });
  await call(ep, 'room-create-dup', 'POST', `/api/v1/sites/${org.siteId}/rooms`, {
    cookie: siteAdmin,
    body: { name: 'A-xona' },
  });
  await call(ep, 'room-create-other-site', 'POST', `/api/v1/sites/${org.otherSiteId}/rooms`, {
    cookie: siteAdmin,
    body: { name: 'x' },
  });
  await call(ep, 'rooms-list', 'GET', `/api/v1/sites/${org.siteId}/rooms`, { cookie: siteAdmin });
  await call(ep, 'rooms-list-empty-site', 'GET', `/api/v1/sites/${siteId}/rooms`, { cookie: admin });
  await call(ep, 'rooms-list-student', 'GET', `/api/v1/sites/${org.siteId}/rooms`, {
    cookie: await loginAs(nest, `std-${tag}`),
  });
  await call(ep, 'room-rename', 'PATCH', `/api/v1/rooms/${roomB.json.id}`, {
    cookie: siteAdmin,
    body: { name: 'C-xona' },
  });
  await call(ep, 'room-rename-dup', 'PATCH', `/api/v1/rooms/${roomB.json.id}`, {
    cookie: siteAdmin,
    body: { name: 'A-xona' },
  });
  await call(ep, 'room-rename-denied', 'PATCH', `/api/v1/rooms/${roomA.json.id}`, {
    cookie: teacher,
    body: { name: 'q' },
  });

  const roomId: string = roomA.json.id;
  const assign = (step: string, userId: string, cookie: string, method = 'PUT') =>
    call(ep, step, method, `/api/v1/rooms/${roomId}/teachers/${userId}`, { cookie });
  expect((await assign('assign', teacherId, siteAdmin)).status).toBe(204);
  expect((await assign('assign-again', teacherId, siteAdmin)).status).toBe(204);
  expect((await assign('assign-second', teacher2Id, admin)).status).toBe(204);
  await assign('assign-student', studentId, admin);
  await assign('assign-denied', teacher2Id, teacher);
  await call(ep, 'teachers-list', 'GET', `/api/v1/rooms/${roomId}/teachers`, { cookie: admin });
  await call(other, 'rooms-as-teacher', 'GET', `/api/v1/sites/${org.siteId}/rooms`, { cookie: teacher });
  expect((await assign('unassign', teacherId, siteAdmin, 'DELETE')).status).toBe(204);
  expect((await assign('unassign-again', teacherId, siteAdmin, 'DELETE')).status).toBe(204);
  await call(ep, 'teachers-list-after', 'GET', `/api/v1/rooms/${roomId}/teachers`, { cookie: admin });
  await call(ep, 'devices', 'GET', `/api/v1/rooms/${roomId}/devices`, { cookie: teacher });
  await call(ep, 'devices-admin', 'GET', `/api/v1/rooms/${roomId}/devices`, { cookie: admin });

  const pageQuery = 'action=site.*,room.*,room.assign_teacher&limit=4';
  const first = await call(ep, 'audit-1', 'GET', `/api/v1/audit-events?${pageQuery}`, { cookie: admin });
  const second = await call(
    other,
    'audit-2',
    'GET',
    `/api/v1/audit-events?${pageQuery}&before=${first.json.nextCursor}`,
    {
      cookie: admin,
    },
  );
  await call(ep, 'audit-3', 'GET', `/api/v1/audit-events?${pageQuery}&before=${second.json.nextCursor}`, {
    cookie: admin,
  });
  await call(ep, 'audit-site', 'GET', `/api/v1/audit-events?siteId=${org.siteId}&action=room.*&limit=50`, {
    cookie: siteAdmin,
  });

  const rows = await db
    .select()
    .from(auditEvents)
    .where(like(auditEvents.correlationId, `${tag}-%`));
  const audit = rows
    .map((r) =>
      norm({
        c: r.correlationId,
        action: r.action,
        result: r.result,
        org: r.organizationId === org.orgId ? 'org' : r.organizationId,
        site: r.siteId,
        actor: r.actorUserId,
        targetType: r.targetType,
        targetId: r.targetId,
        details: r.details,
      }),
    )
    .sort();
  const siteRows = await db.select().from(sites).where(eq(sites.organizationId, org.orgId));
  const roomRows = await db.select().from(rooms).where(eq(rooms.organizationId, org.orgId));
  const members = await db
    .select()
    .from(roomMemberships)
    .where(and(eq(roomMemberships.organizationId, org.orgId)));
  return {
    log,
    audit,
    sites: siteRows.map((s) => norm({ n: s.name, m: s.meshDomainId })).sort(),
    rooms: roomRows.map((r) => norm({ n: r.name, s: r.siteId })).sort(),
    members: members.map((m) => norm({ r: m.roomId, u: m.userId })).sort(),
  };
}

run('Go and Nest run the same site, room and teacher scenario with the same audit trail', async ({ hub }) => {
  const { nest, go } = hub;
  const viaNest = await scenario('nestrun', nest, go, nest);
  const viaGo = await scenario('gorun', go, nest, nest);
  expect(viaGo.log).toEqual(viaNest.log);
  expect(viaGo.audit).toEqual(viaNest.audit);
  expect(viaGo.sites).toEqual(viaNest.sites);
  expect(viaGo.rooms).toEqual(viaNest.rooms);
  expect(viaGo.members).toEqual(viaNest.members);
  expect(viaNest.audit.some((row) => row.includes('"room.assign_teacher"') && row.includes('"succeeded"'))).toBe(true);
  expect(viaNest.audit.some((row) => row.includes('"room.unassign_teacher"'))).toBe(true);
  expect(viaNest.audit.filter((row) => row.includes('"denied"')).length).toBeGreaterThanOrEqual(6);
});
