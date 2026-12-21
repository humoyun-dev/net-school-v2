import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { auditEvents, organizations, sites } from '../../src/db/schema.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { binary, profileMigration } from './go-message-fixture.ts';
import { probe } from './probe.ts';

const directory = '/api/v1/sites';
const roomsPath = (siteId: string) => `${directory}/${siteId}/rooms`;
type Site = { id: string; name: string; meshDomainId: string | null };
type Room = { id: string; siteId: string; name: string };
const siteList = (...sites: Site[]) => ({ http: 200 as const, body: { sites } });
const roomList = (...rooms: Room[]) => ({ http: 200 as const, body: { rooms } });
const noSession = { http: 401, code: 'unauthenticated', message: 'Authentication required' } as const;
const noScope = { http: 403, code: 'scope_denied', message: 'Not allowed' } as const;
const resetRequired = { http: 403, code: 'password_change_required', message: 'Password change required' } as const;
type Expected =
  | ReturnType<typeof siteList | typeof roomList>
  | typeof noSession
  | typeof noScope
  | typeof resetRequired;
type Denial = { organizationId: string; actorUserId: string; siteId: string | null; targetId: string };
type ReadCase = { name: string; path: string; cookie?: string; expected: Expected; denial?: Denial };

let app: TestApp;
let cases: ReadCase[];

beforeAll(async () => {
  app = await startTestApp();
  cases = await seed(app);
});

async function seed(app: TestApp): Promise<ReadCase[]> {
  const db = app.db.db;
  const orgId = randomUUID();
  await db.insert(organizations).values({ id: orgId, name: 'Sinov maktabi' });
  const a: Site = { id: randomUUID(), name: 'A bino', meshDomainId: null };
  const b: Site = { id: randomUUID(), name: 'B bino\nSharq\tI', meshDomainId: '' };
  const c: Site = { id: randomUUID(), name: 'C bino', meshDomainId: 'bino-c' };
  // 9e9137c: ikkala GET ham nom bo‘yicha o‘sish tartibida. Kiritish tartibi teskari.
  await db.insert(sites).values([c, b, a].map((s) => ({ organizationId: orgId, ...s })));
  async function room(siteId: string, name: string): Promise<Room> {
    return { id: await seedRoom(db, orgId, siteId, name), siteId, name };
  }
  const shared = '101\nLaboratoriya\tA';
  const a202 = await room(a.id, '202');
  const a101 = await room(a.id, shared);
  const b303 = await room(b.id, '303');
  const b101 = await room(b.id, shared);
  const foreign = await seedOrg(db, 'Boshqa maktab');
  const missing = randomUUID();

  const teacherRole = (siteId: string) => ({ role: 'teacher' as const, siteId });
  const staffRole = (siteId: string) => ({ role: 'it_support' as const, siteId });
  const adminId = await seedUser(db, orgId, 'directory-admin', [{ role: 'school_admin', siteId: null }]);
  const teacherId = await seedUser(db, orgId, 'directory-teacher', [teacherRole(a.id), teacherRole(b.id)], {
    roomIds: [a101.id, b101.id],
  });
  await seedUser(db, orgId, 'directory-mixed', [teacherRole(a.id), staffRole(a.id), staffRole(b.id)], {
    roomIds: [a101.id],
  });
  await seedUser(db, orgId, 'directory-unassigned', [teacherRole(a.id)]);
  const studentId = await seedUser(db, orgId, 'directory-student', [{ role: 'student', siteId: a.id }]);
  await seedUser(db, orgId, 'directory-reset', [teacherRole(a.id)], { mustChangePassword: true, roomIds: [a101.id] });

  const admin = await loginAs(app, 'directory-admin');
  const teacher = await loginAs(app, 'directory-teacher');
  const mixed = await loginAs(app, 'directory-mixed');
  const unassigned = await loginAs(app, 'directory-unassigned');
  const student = await loginAs(app, 'directory-student');
  const reset = await loginAs(app, 'directory-reset');
  const revoked = await loginAs(app, 'directory-teacher');
  expect((await app.request('POST', '/api/v1/auth/logout', { cookie: revoked })).status).toBe(204);

  const denial = (actorUserId: string, siteId: string | null, targetId: string): Denial => ({
    organizationId: orgId,
    actorUserId,
    siteId,
    targetId,
  });
  const cases: ReadCase[] = [
    { name: 'admin sites', path: directory, cookie: admin, expected: siteList(a, b, c) },
    { name: 'teacher sites', path: directory, cookie: teacher, expected: siteList(a, b) },
    { name: 'teacher assigned in A', path: roomsPath(a.id), cookie: teacher, expected: roomList(a101) },
    { name: 'teacher assigned in B', path: roomsPath(b.id), cookie: teacher, expected: roomList(b101) },
    { name: 'mixed role sites', path: directory, cookie: mixed, expected: siteList(a, b) },
    { name: 'staff and teacher in A', path: roomsPath(a.id), cookie: mixed, expected: roomList(a101, a202) },
    { name: 'staff only in B', path: roomsPath(b.id), cookie: mixed, expected: roomList(b101, b303) },
    { name: 'teacher without membership', path: directory, cookie: unassigned, expected: siteList(a) },
    { name: 'no assigned rooms', path: roomsPath(a.id), cookie: unassigned, expected: roomList() },
    { name: 'empty site', path: roomsPath(c.id), cookie: admin, expected: roomList() },
    { name: 'no visible sites', path: directory, cookie: student, expected: siteList() },
    {
      name: 'student room scope',
      path: roomsPath(a.id),
      cookie: student,
      expected: noScope,
      denial: denial(studentId, a.id, a.id),
    },
    {
      name: 'teacher outside site',
      path: roomsPath(c.id),
      cookie: teacher,
      expected: noScope,
      denial: denial(teacherId, c.id, c.id),
    },
    {
      name: 'foreign site',
      path: roomsPath(foreign.siteId),
      cookie: admin,
      expected: noScope,
      denial: denial(adminId, null, foreign.siteId),
    },
    {
      name: 'unknown site',
      path: roomsPath(missing),
      cookie: admin,
      expected: noScope,
      denial: denial(adminId, null, missing),
    },
  ];
  for (const path of [directory, roomsPath(a.id)]) {
    cases.push(
      { name: `anonymous ${path}`, path, expected: noSession },
      { name: `revoked ${path}`, path, cookie: revoked, expected: noSession },
      { name: `password change ${path}`, path, cookie: reset, expected: resetRequired },
    );
  }
  return cases;
}

afterAll(async () => {
  await app?.close();
});

function checkResponse(row: { http: number; body: unknown } | undefined, scenario: ReadCase, correlationId: string) {
  const e = scenario.expected;
  const expected =
    e.http === 200 ? e : { http: e.http, body: { error: { code: e.code, message: e.message, correlationId } } };
  expect(row, scenario.name).toStrictEqual(expected);
}

async function checkAudit(correlationId: string, denials: Denial[], db = app.db.db) {
  const rows = await db
    .select({
      organizationId: auditEvents.organizationId,
      actorUserId: auditEvents.actorUserId,
      siteId: auditEvents.siteId,
      targetId: auditEvents.targetId,
      action: auditEvents.action,
      targetType: auditEvents.targetType,
      result: auditEvents.result,
      details: auditEvents.details,
    })
    .from(auditEvents)
    .where(eq(auditEvents.correlationId, correlationId));
  // 9e9137c: faqat Access.deny room.read yozadi. GET muvaffaqiyati va auth guard radlari yozilmaydi.
  expect(rows).toHaveLength(denials.length);
  expect(rows).toEqual(
    expect.arrayContaining(
      denials.map((d) => ({
        ...d,
        action: 'room.read',
        targetType: 'site',
        result: 'denied',
        details: {},
      })),
    ),
  );
}

test('Nest HTTPS preserves the v1 directory and its per-request audit contract', async () => {
  for (const [i, scenario] of cases.entries()) {
    const correlationId = `a04-directory-https-${i}`;
    const response = await app.request('GET', scenario.path, {
      cookie: scenario.cookie,
      headers: { 'x-correlation-id': correlationId },
    });
    expect(response.headers.get('x-correlation-id'), scenario.name).toBe(correlationId);
    expect(response.headers.get('content-type'), scenario.name).toMatch(/^application\/json\b/);
    checkResponse({ http: response.status, body: response.json }, scenario, correlationId);
    await checkAudit(correlationId, scenario.denial ? [scenario.denial] : []);
  }
});

test.each(['go', 'dotnet'] as const)('%s reads the same historical v1 directory over HTTPS', async (program) => {
  const correlationId = `a04-directory-${program}`;
  const rows = await probe(
    app,
    program,
    correlationId,
    cases.map(({ path, cookie }) => ({ path, cookie })),
  );
  for (const [i, scenario] of cases.entries()) checkResponse(rows[i], scenario, correlationId);
  await checkAudit(
    correlationId,
    cases.flatMap((scenario) => scenario.denial ?? []),
  );
});

// Go hub o‘zi javob beradi (NestJS’ga uzatmasdan): javob, correlation sarlavhasi va rad etish auditi Nest bilan bir xil.
profileMigration.skipIf(!binary)(
  'the Go hub serves the historical v1 directory with the same audit contract',
  async ({ hub }) => {
    const goCases = await seed(hub.nest);
    const correlationId = 'c03-directory-go-hub';
    for (const scenario of goCases) {
      const response = await hub.go.request('GET', scenario.path, {
        cookie: scenario.cookie,
        headers: { 'x-correlation-id': correlationId },
      });
      expect(response.headers.get('x-correlation-id'), scenario.name).toBe(correlationId);
      expect(response.headers.get('content-type'), scenario.name).toMatch(/^application\/json\b/);
      checkResponse({ http: response.status, body: response.json }, scenario, correlationId);
    }
    await checkAudit(
      correlationId,
      goCases.flatMap((scenario) => scenario.denial ?? []),
      hub.nest.db.db,
    );
  },
);
