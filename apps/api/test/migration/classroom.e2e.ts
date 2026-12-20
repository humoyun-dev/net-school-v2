import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { auditEvents } from '../../src/db/schema.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { makeDeviceKey, seedDevice } from '../support/device.ts';
import { endLesson, startLesson } from '../support/lesson.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';

const now = Date.parse('2026-12-01T09:15:00.123Z');
const actor = (id: string, username: string, mustChangePassword: boolean) => ({
  id,
  username,
  displayName: username,
  mustChangePassword,
});
const denied = (http: number, code: string, message: string) => ({
  http,
  body: { error: { code, message } },
});
const noSession = denied(401, 'unauthenticated', 'Authentication required');
const noScope = denied(403, 'scope_denied', 'Not allowed');
const empty = { http: 200, body: { lesson: null } };
let app: TestApp;

interface ReadCase {
  name: string;
  path: string;
  cookie?: string;
  expected: { http: number; body: unknown };
}
let cases: ReadCase[];
let expectedDenials: { actorUserId: string; organizationId: string; siteId: string | null; targetId: string }[];

beforeAll(async () => {
  app = await startTestApp({ now: () => now });
  const db = app.db.db;
  const { orgId, siteId } = await seedOrg(db);
  const room = await seedRoom(db, orgId, siteId, '101');
  const other = await seedRoom(db, orgId, siteId, '102');
  const outside = await seedOrg(db, 'Boshqa maktab');
  const foreign = await seedRoom(db, outside.orgId, outside.siteId, '201');
  const role = [{ role: 'teacher' as const, siteId }];
  const id = await seedUser(db, orgId, 'teacher1', role, { roomIds: [room] });
  const secondId = await seedUser(db, orgId, 'teacher2', role, { roomIds: [other] });
  const resetId = await seedUser(db, orgId, 'new-teacher', role, { mustChangePassword: true, roomIds: [room] });
  const teacher = await loginAs(app, 'teacher1');
  const second = await loginAs(app, 'teacher2');
  const reset = await loginAs(app, 'new-teacher');
  const revoked = await loginAs(app, 'teacher1');
  expect((await app.request('POST', '/api/v1/auth/logout', { cookie: revoked })).status).toBe(204);

  const deviceIds = [];
  for (const hostname of ['pc-01', 'pc-02']) {
    deviceIds.push(await seedDevice(db, orgId, siteId, makeDeviceKey().publicKey, { roomId: room, hostname }));
  }
  const started = await startLesson(app, teacher, room, { title: 'Informatika', durationMinutes: 45 });
  expect(started.status).toBe(201);
  const previous = await startLesson(app, second, other);
  expect(previous.status).toBe(201);
  expect((await endLesson(app, second, previous.json.id)).status).toBe(200);

  const lesson = {
    id: started.json.id,
    siteId,
    roomId: room,
    teacherUserId: id,
    title: 'Informatika',
    status: 'active',
    startedAt: new Date(now).toISOString(),
    scheduledEndAt: new Date(now + 45 * 60_000).toISOString(),
    endedAt: null,
    endReason: null,
    deviceIds: deviceIds.sort(),
  };
  const me = '/api/v1/me';
  const active = (roomId: string) => `/api/v1/rooms/${roomId}/lessons/active`;
  const profile = (user: ReturnType<typeof actor>) => ({
    http: 200,
    body: { user, organizationId: orgId, assignments: role, roomIds: [room] },
  });
  const missing = randomUUID();
  expectedDenials = [
    { actorUserId: secondId, organizationId: orgId, siteId, targetId: room },
    { actorUserId: id, organizationId: orgId, siteId: null, targetId: foreign },
    { actorUserId: id, organizationId: orgId, siteId: null, targetId: missing },
  ];
  cases = [
    { name: 'anonymous profile', path: me, expected: noSession },
    { name: 'revoked session', path: me, cookie: revoked, expected: noSession },
    { name: 'teacher profile', path: me, cookie: teacher, expected: profile(actor(id, 'teacher1', false)) },
    {
      name: 'password change profile',
      path: me,
      cookie: reset,
      expected: profile(actor(resetId, 'new-teacher', true)),
    },
    { name: 'anonymous lesson', path: active(room), expected: noSession },
    {
      name: 'password change required',
      path: active(room),
      cookie: reset,
      expected: denied(403, 'password_change_required', 'Password change required'),
    },
    { name: 'active lesson', path: active(room), cookie: teacher, expected: { http: 200, body: { lesson } } },
    { name: 'ended lesson', path: active(other), cookie: second, expected: empty },
    { name: 'unassigned room', path: active(room), cookie: second, expected: noScope },
    { name: 'foreign organization', path: active(foreign), cookie: teacher, expected: noScope },
    { name: 'unknown room', path: active(missing), cookie: teacher, expected: noScope },
  ];
});

afterAll(async () => {
  await app?.close();
});

test.each([
  { program: 'go', args: ['run', 'tests/migration/classroom_probe.go'] },
  { program: 'dotnet', args: ['run', '--file', 'tests/migration/ClassroomContract.cs'] },
])('$program reads the v1 classroom contract over HTTPS', async ({ program, args }) => {
  const correlationId = `migration-classroom-${program}`;
  const payload = {
    origin: app.origin,
    ca: app.ca,
    correlationId,
    requests: cases.map(({ path, cookie }) => ({ path, cookie })),
  };
  // Faqat shu sinovdagi sessiyalar. Cookie buyruq qatori, fayl va jurnallarga chiqmasin.
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(program, args, { timeout: 100_000 }, (error, out) => (error ? reject(error) : resolve(out)));
    child.stdin?.on('error', reject);
    child.stdin?.end(JSON.stringify(payload));
  });
  // SDK birinchi ishga tushganda o'z bannerini ham chiqarishi mumkin.
  const rows = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
  expect(rows).toHaveLength(cases.length);
  for (const [index, scenario] of cases.entries()) {
    const actual = rows[index];
    if (program === 'dotnet' && actual.body.lesson) {
      // DateTimeOffset UTC vaqtini +00:00 bilan yozadi. Bir xil vaqt nuqtasini solishtiramiz.
      for (const field of ['startedAt', 'scheduledEndAt']) {
        actual.body.lesson[field] = new Date(actual.body.lesson[field]).toISOString();
      }
    }
    if (scenario.expected.http >= 400) {
      expect(actual.body.error.correlationId, scenario.name).toBe(correlationId);
      delete actual.body.error.correlationId;
    }
    expect(actual, scenario.name).toEqual(scenario.expected);
  }
  const audited = await app.db.db
    .select({
      actorUserId: auditEvents.actorUserId,
      organizationId: auditEvents.organizationId,
      siteId: auditEvents.siteId,
      targetId: auditEvents.targetId,
      action: auditEvents.action,
      targetType: auditEvents.targetType,
      result: auditEvents.result,
    })
    .from(auditEvents)
    .where(eq(auditEvents.correlationId, correlationId));
  expect(audited).toHaveLength(expectedDenials.length);
  expect(audited).toEqual(
    expect.arrayContaining(
      expectedDenials.map((row) => ({
        ...row,
        action: 'lesson.read',
        targetType: 'room',
        result: 'denied',
      })),
    ),
  );
});
