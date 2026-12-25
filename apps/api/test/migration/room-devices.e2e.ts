import { createHash, randomUUID } from 'node:crypto';
import type { CapabilityReport, Device } from '@netschool/contracts';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { deviceCapabilities, devices, meshBindings, sites } from '../../src/db/schema.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { makeDeviceKey } from '../support/device.ts';
import { loginAs } from '../support/login.ts';
import { FakeMesh } from '../support/mesh.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { binary, profileMigration } from './go-message-fixture.ts';
import { parity } from './parity.ts';
import { probe } from './probe.ts';

const fixedNow = Date.parse('2026-12-21T08:00:00.456Z');
const enrolledAt = '2026-12-01T09:00:00.123Z';
const denied = { http: 403, code: 'scope_denied', message: 'Not allowed' } as const;
const noSession = { http: 401, code: 'unauthenticated', message: 'Authentication required' } as const;
const mustChange = { http: 403, code: 'password_change_required', message: 'Password change required' } as const;
const list = (...devices: Device[]) => ({ http: 200 as const, body: { devices } });
type Scenario = {
  name: string;
  room: string;
  cookie?: string;
  expected: ReturnType<typeof list> | typeof denied | typeof noSession | typeof mustChange;
};

let app: TestApp;
let cases: Scenario[];
let mesh: FakeMesh;

function bare(siteId: string, roomId: string, hostname: string, id: string = randomUUID()): Device {
  return {
    id,
    siteId,
    roomId,
    hostname,
    enrolledAt,
    companion: { presence: 'never', lastHeartbeatAt: null },
    agent: 'unbound',
    capabilities: null,
    helperVersion: null,
    locked: false,
  };
}

beforeAll(async () => {
  mesh = new FakeMesh();
  app = await startTestApp({ now: () => fixedNow, deviceManagement: mesh.factory });
  cases = await seed(app, fixedNow, mesh);
});

// mesh null: hub MeshCentral’siz ishlaydi, bog‘langan qurilma agenti `unknown`. Real soat bilan ishlaganda
// (`now` = ishga tushgan vaqt) heartbeat yangi/eski oynasidan uzoqda tanlanadi: online 5 s, stale 30 s oldin.
async function seed(app: TestApp, now: number, mesh: FakeMesh | null): Promise<Scenario[]> {
  const db = app.db.db;
  const { orgId, siteId, otherSiteId } = await seedOrg(db);
  const foreign = await seedOrg(db, 'Boshqa maktab');
  const room = await seedRoom(db, orgId, siteId, '101');
  const empty = await seedRoom(db, orgId, siteId, '102');
  const other = await seedRoom(db, orgId, siteId, '103');
  const far = await seedRoom(db, orgId, otherSiteId, '101');
  const abroad = await seedRoom(db, foreign.orgId, foreign.siteId, '101');
  const role = { role: 'teacher' as const, siteId };
  await seedUser(db, orgId, 'roster-teacher', [role], { roomIds: [room, empty] });
  await seedUser(db, orgId, 'roster-admin', [{ role: 'school_admin', siteId: null }]);
  await seedUser(db, orgId, 'roster-reset', [role], { roomIds: [room], mustChangePassword: true });

  const teacher = await loginAs(app, 'roster-teacher');
  const admin = await loginAs(app, 'roster-admin');
  const reset = await loginAs(app, 'roster-reset');
  const revoked = await loginAs(app, 'roster-teacher');
  expect((await app.request('POST', '/api/v1/auth/logout', { cookie: revoked })).status).toBe(204);

  const report: CapabilityReport = {
    protocolVersion: 1,
    os: 'windows',
    architecture: 'x64',
    desktopSession: 'windows',
    capabilities: {
      'classroom.message': { state: 'available', provider: 'companion' },
      'classroom.overlay': { state: 'available', enforcement: 'soft' },
      'remote.desktop': { state: 'requires_permission', reason: 'permission_required' },
    },
  };
  const hostname = 'A-01\tLab';
  // Bir xil hostname uchun ID ikkinchi tartib kaliti; katta ID avval kiritiladi.
  const stale = bare(siteId, room, hostname, '10000000-0000-4000-8000-000000000001');
  stale.agent = mesh ? 'offline' : 'unknown';
  stale.companion = { presence: 'stale', lastHeartbeatAt: new Date(now - 30_000).toISOString() };
  const online = bare(siteId, room, hostname, '10000000-0000-4000-8000-000000000002');
  online.agent = mesh ? 'online' : 'unknown';
  online.companion = { presence: 'online', lastHeartbeatAt: new Date(now - (mesh ? 29_999 : 5_000)).toISOString() };
  online.helperVersion = '1.2.3';
  online.ip = '180.181.0.43';
  // Hub yangi Windows helper hisobotidan overlay darajasi va sas_block holatini hisoblaydi.
  online.capabilities = {
    ...report,
    capabilities: {
      ...report.capabilities,
      'classroom.overlay': { state: 'available', enforcement: 'hard' },
      'classroom.sas_block': { state: 'available' },
    },
  };
  const unbound = bare(siteId, room, 'Z-01');
  const otherDevice = bare(siteId, other, hostname);
  const unknown = bare(otherSiteId, far, hostname);
  unknown.agent = 'unknown';
  const retired = bare(siteId, room, 'A-00');
  const foreignDevice = bare(foreign.siteId, abroad, hostname);

  await db.insert(devices).values(
    [unbound, online, stale, retired, otherDevice, unknown, foreignDevice].map((d) => {
      const publicKey = Buffer.from(makeDeviceKey().publicKey, 'base64url');
      return {
        id: d.id,
        organizationId: d === foreignDevice ? foreign.orgId : orgId,
        siteId: d.siteId,
        roomId: d.roomId,
        hostname: d.hostname,
        enrolledAt: new Date(enrolledAt),
        lastHeartbeatAt: d.companion.lastHeartbeatAt ? new Date(d.companion.lastHeartbeatAt) : null,
        retiredAt: d === retired ? new Date(now) : null,
        publicKey,
        keyFingerprint: createHash('sha256').update(publicKey).digest('hex'),
      };
    }),
  );
  await db
    .insert(deviceCapabilities)
    .values({ deviceId: online.id, organizationId: orgId, reportedAt: new Date(now), report });
  await db
    .update(devices)
    .set({
      helperStatusAt: new Date(now),
      helperStatus: {
        version: '1.2.3',
        ip: '180.181.0.43',
        hook: 'off',
        policy: 'off',
        processGuard: 'off',
        cad: 'off',
        companion: 'running',
        meshAgent: 'running',
      },
    })
    .where(eq(devices.id, online.id));

  await db.update(sites).set({ meshDomainId: 'lab-a' }).where(eq(sites.id, siteId));
  await db.update(sites).set({ meshDomainId: 'lab-b' }).where(eq(sites.id, otherSiteId));
  for (const device of [online, stale, unknown]) {
    const domain = device.siteId === siteId ? 'lab-a' : 'lab-b';
    mesh?.nodes.set(device.id, { domain, name: hostname, online: device === online });
    await db.insert(meshBindings).values({
      deviceId: device.id,
      organizationId: orgId,
      siteId: device.siteId,
      meshInstanceId: 'local',
      meshDomainId: domain,
      meshNodeId: device.id,
    });
  }
  mesh?.failingDomains.add('lab-b');

  return [
    { name: 'assigned room in hostname and ID order', room, cookie: teacher, expected: list(stale, online, unbound) },
    { name: 'assigned empty room', room: empty, cookie: teacher, expected: list() },
    { name: 'unassigned room at same site', room: other, cookie: teacher, expected: denied },
    { name: 'admin reads unassigned room', room: other, cookie: admin, expected: list(otherDevice) },
    { name: 'same room name outside site', room: far, cookie: teacher, expected: denied },
    { name: 'bound agent with unavailable upstream', room: far, cookie: admin, expected: list(unknown) },
    { name: 'foreign organization', room: abroad, cookie: admin, expected: denied },
    { name: 'nonexistent room', room: randomUUID(), cookie: admin, expected: denied },
    { name: 'anonymous', room, expected: noSession },
    { name: 'revoked', room, cookie: revoked, expected: noSession },
    { name: 'password change required', room, cookie: reset, expected: mustChange },
  ];
}

afterAll(async () => {
  await app?.close();
});

test.each(['https', 'dotnet', 'go'] as const)('%s reads the v1 room device roster', async (reader) => {
  const correlationId = `a04-roster-${reader}`;
  const requests = cases.map(({ room, cookie }) => ({ path: `/api/v1/rooms/${room}/devices`, cookie }));
  const rows =
    reader === 'https'
      ? await Promise.all(
          requests.map(async ({ path, cookie }) => {
            const res = await app.request('GET', path, { cookie, headers: { 'x-correlation-id': correlationId } });
            expect(res.headers.get('x-correlation-id')).toBe(correlationId);
            expect(res.headers.get('content-type')).toMatch(/^application\/json\b/);
            return { http: res.status, body: res.json };
          }),
        )
      : await probe(app, reader, correlationId, requests);
  for (const [i, { name, expected: sent }] of cases.entries()) {
    // .NET ilovasi `locked` va `ip`ni o'qimaydi: u qayta yozgan ro'yxatda bu maydonlar yo'q.
    const expected =
      reader === 'dotnet' && sent.http === 200
        ? list(...sent.body.devices.map(({ locked: _, ip: _ip, ...d }) => d))
        : sent;
    expect(rows[i], name).toStrictEqual(
      expected.http === 200
        ? expected
        : {
            http: expected.http,
            body: { error: { code: expected.code, message: expected.message, correlationId } },
          },
    );
  }
});

// Go roster’dagi MeshAgent online/offline holati haqiqiy MeshCentral bilan tests/contracts/go-meshcentral.contract.ts da
// ('mesh nodes, binding and the roster agent state come from MeshCentral through the Go adapter').

// Bu yerda Go hub MeshCentral’siz ishlaydi: bog‘langan qurilma `unknown`. Javob kutilganga va NestJS baytlariga (ETag bilan) teng.
profileMigration.skipIf(!binary)(
  'the Go hub serves the room device roster with the same bytes as Nest',
  async ({ hub }) => {
    const goCases = await seed(hub.nest, Date.now(), null);
    const path = (room: string) => `/api/v1/rooms/${room}/devices`;
    for (const { name, room, cookie, expected } of goCases) {
      const res = await hub.go.request('GET', path(room), { cookie, headers: { 'x-correlation-id': 'c03-roster-go' } });
      expect({ http: res.status, body: res.json }, name).toStrictEqual(
        expected.http === 200
          ? expected
          : {
              http: expected.http,
              body: { error: { code: expected.code, message: expected.message, correlationId: 'c03-roster-go' } },
            },
      );
    }
    await parity(
      hub,
      goCases.map(({ name, room, cookie, expected }) => ({
        name,
        method: 'GET',
        path: path(room),
        cookie,
        expectStatus: expected.http,
      })),
    );
  },
);
