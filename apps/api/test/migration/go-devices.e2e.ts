import { randomUUID } from 'node:crypto';
import { and, eq, gt, inArray, or, sql } from 'drizzle-orm';
import { expect } from 'vitest';
import {
  accountActions,
  accountActionTargets,
  appBlockSuspensionDevices,
  appBlockSuspensions,
  auditEvents,
  chromeosEnrollmentTokens,
  commandTargets,
  deviceCapabilities,
  devices,
  enrollments,
  events,
  helpRequests,
  lessonDevices,
  lessonRecordingGrants,
  lessons,
  outbox,
  policyAssignments,
  policyVersions,
  remoteSessions,
  sites,
  softwareActions,
  softwareActionTargets,
  softwarePackages,
  users,
} from '../../src/db/schema.ts';
import type { TestApp } from '../support/app.ts';
import { type DeviceKey, deviceRequest, makeDeviceKey, seedDevice, signingInput } from '../support/device.ts';
import { idem } from '../support/lesson.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { binary, migration } from './go-message-fixture.ts';
import { parity } from './parity.ts';

const run = migration.skipIf(!binary);
type Case = Parameters<typeof parity>[1][number];
type Endpoint = Pick<TestApp, 'request' | 'origin'>;
// biome-ignore lint/suspicious/noExplicitAny: test javoblarini erkin o'qish uchun
type Reply = { status: number; headers: Headers; bytes: Buffer; json: any };

const UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const TIME_RE = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g;
const TOKEN_RE = /ns[ek]_[A-Za-z0-9_-]{43}/g;
const FINGERPRINT_RE = /\b[0-9a-f]{64}\b/g;

const WINDOWS = {
  protocolVersion: 1,
  os: 'windows',
  architecture: 'x64',
  desktopSession: 'windows',
  capabilities: { 'classroom.message': { state: 'available' }, 'classroom.overlay': { state: 'available' } },
};
const CHROMEOS = { ...WINDOWS, os: 'chromeos', desktopSession: null, capabilities: {} };
const HELPER = {
  version: '2.0.0',
  hook: 'active',
  policy: 'off',
  processGuard: 'off',
  cad: 'off',
  companion: 'running',
  meshAgent: 'running',
};

const claimBody = (token: string, key: DeviceKey, extra: Record<string, unknown> = {}, helper?: DeviceKey) => ({
  token,
  publicKey: key.publicKey,
  proof: key.sign(`NSCLAIM1\n${token}\n${key.publicKey}`),
  hostname: 'pc-claim',
  capabilities: WINDOWS,
  ...(helper
    ? { helperPublicKey: helper.publicKey, helperProof: helper.sign(`NSCLAIM1\n${token}\n${helper.publicKey}`) }
    : {}),
  ...extra,
});

async function school(app: TestApp) {
  const db = app.db.db;
  const a = await seedOrg(db, 'A');
  const b = await seedOrg(db, 'B');
  const room = await seedRoom(db, a.orgId, a.siteId, '101');
  const other = await seedRoom(db, a.orgId, a.siteId, '102');
  const far = await seedRoom(db, a.orgId, a.otherSiteId, '201');
  const abroad = await seedRoom(db, b.orgId, b.siteId, '101');
  await seedUser(db, a.orgId, 'admin', [{ role: 'school_admin', siteId: null }]);
  await seedUser(db, a.orgId, 'siteadmin', [{ role: 'school_admin', siteId: a.otherSiteId }]);
  await seedUser(db, a.orgId, 'teacher', [{ role: 'teacher', siteId: a.siteId }], { roomIds: [room] });
  await seedUser(db, a.orgId, 'reset', [{ role: 'school_admin', siteId: null }], { mustChangePassword: true });
  await seedUser(db, b.orgId, 'foreign', [{ role: 'school_admin', siteId: null }]);
  const cookies = {
    admin: await loginAs(app, 'admin'),
    siteadmin: await loginAs(app, 'siteadmin'),
    teacher: await loginAs(app, 'teacher'),
    reset: await loginAs(app, 'reset'),
    foreign: await loginAs(app, 'foreign'),
  };
  return { ...a, foreignOrg: b.orgId, foreignSite: b.siteId, room, other, far, abroad, cookies };
}

const send = (
  name: string,
  method: string,
  path: string,
  cookie: string | undefined,
  body: unknown,
  expectStatus: number,
  origin?: string | null,
) => ({ name, method, path, cookie, body, expectStatus, origin }) satisfies Case;

// Panel yo'llari: rad etish, tekshiruv, no-store va o'qishlar ikkala serverda bayt-ma-bayt (ETag bilan) bir xil.
run('Go and Nest answer enrollment and device admin requests with identical bytes', async ({ hub }) => {
  const { nest } = hub;
  const db = nest.db.db;
  const s = await school(nest);
  const k = s.cookies;
  const stranger = randomUUID();
  const created = await nest.request('POST', '/api/v1/enrollments', {
    cookie: k.admin,
    body: { siteId: s.siteId, roomId: s.room },
  });
  expect(created.status).toBe(201);
  const pendingId: string = created.json.id;
  const revoked = await nest.request('POST', '/api/v1/enrollments', { cookie: k.admin, body: { siteId: s.siteId } });
  expect((await nest.request('DELETE', `/api/v1/enrollments/${revoked.json.id}`, { cookie: k.admin })).status).toBe(
    204,
  );
  const expired = await nest.request('POST', '/api/v1/enrollments', { cookie: k.admin, body: { siteId: s.siteId } });
  await db
    .update(enrollments)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(eq(enrollments.id, expired.json.id));
  const token = await nest.request('POST', '/api/v1/enrollments/chromeos', {
    cookie: k.admin,
    body: { siteId: s.siteId, expiresInDays: 30, maxDevices: 5 },
  });
  expect(token.status).toBe(201);
  const windowsToken = await nest.request('POST', '/api/v1/enrollments/chromeos', {
    cookie: k.admin,
    body: { siteId: s.siteId, roomId: s.room, expiresInDays: 1, platform: 'windows' },
  });
  expect(windowsToken.status).toBe(201);
  expect(
    (
      await nest.request('POST', `/api/v1/enrollments/chromeos/${windowsToken.json.id}/revoke`, {
        cookie: k.admin,
        body: {},
      })
    ).status,
  ).toBe(204);
  const key = makeDeviceKey();
  const device = await seedDevice(db, s.orgId, s.siteId, key.publicKey, { roomId: s.room, hostname: 'A-01 <&>' });
  const unassigned = await seedDevice(db, s.orgId, s.siteId, makeDeviceKey().publicKey, { hostname: 'B-01' });
  const retired = await seedDevice(db, s.orgId, s.siteId, makeDeviceKey().publicKey, { hostname: 'A-00' });
  await db.update(devices).set({ retiredAt: new Date() }).where(eq(devices.id, retired));
  const foreignDevice = await seedDevice(db, s.foreignOrg, s.foreignSite, makeDeviceKey().publicKey);
  await db.insert(deviceCapabilities).values({
    deviceId: device,
    organizationId: s.orgId,
    report: WINDOWS,
    reportedAt: new Date(),
  });
  const site = (siteId: string, tail = '') => `/api/v1/sites/${siteId}/enrollments${tail}`;
  const tooLarge = 'a'.repeat(65_537);
  const cases: Case[] = [
    // POST /enrollments — sessiya, Origin, parol, tana va ruxsat tartibi
    send('create: anonymous', 'POST', '/api/v1/enrollments', undefined, { siteId: s.siteId }, 401),
    send('create: no origin', 'POST', '/api/v1/enrollments', k.admin, { siteId: s.siteId }, 403, null),
    send('create: password change', 'POST', '/api/v1/enrollments', k.reset, { siteId: s.siteId }, 403),
    send('create: no body', 'POST', '/api/v1/enrollments', k.admin, undefined, 400),
    send('create: malformed json', 'POST', '/api/v1/enrollments', k.admin, '{"siteId":', 400),
    send('create: too large', 'POST', '/api/v1/enrollments', k.admin, tooLarge, 413),
    send('create: bad site id', 'POST', '/api/v1/enrollments', k.admin, { siteId: 'nope' }, 400),
    send('create: extra key', 'POST', '/api/v1/enrollments', k.admin, { siteId: s.siteId, count: 2 }, 400),
    send('create: ttl 4', 'POST', '/api/v1/enrollments', k.admin, { siteId: s.siteId, expiresInMinutes: 4 }, 400),
    send('create: ttl 5.5', 'POST', '/api/v1/enrollments', k.admin, { siteId: s.siteId, expiresInMinutes: 5.5 }, 400),
    send('create: ttl text', 'POST', '/api/v1/enrollments', k.admin, { siteId: s.siteId, expiresInMinutes: '5' }, 400),
    send('create: ttl 1441', 'POST', '/api/v1/enrollments', k.admin, { siteId: s.siteId, expiresInMinutes: 1441 }, 400),
    send('create: room null', 'POST', '/api/v1/enrollments', k.admin, { siteId: s.siteId, roomId: null }, 400),
    send('create: unknown site', 'POST', '/api/v1/enrollments', k.admin, { siteId: stranger }, 403),
    send('create: foreign site', 'POST', '/api/v1/enrollments', k.admin, { siteId: s.foreignSite }, 403),
    send(
      'create: room of another site',
      'POST',
      '/api/v1/enrollments',
      k.admin,
      { siteId: s.siteId, roomId: s.far },
      403,
    ),
    send('create: teacher', 'POST', '/api/v1/enrollments', k.teacher, { siteId: s.siteId }, 403),
    send('create: admin of another site', 'POST', '/api/v1/enrollments', k.siteadmin, { siteId: s.siteId }, 403),
    // POST /enrollments/batch
    send('batch: no count', 'POST', '/api/v1/enrollments/batch', k.admin, { siteId: s.siteId }, 400),
    send('batch: count 0', 'POST', '/api/v1/enrollments/batch', k.admin, { siteId: s.siteId, count: 0 }, 400),
    send('batch: count 61', 'POST', '/api/v1/enrollments/batch', k.admin, { siteId: s.siteId, count: 61 }, 400),
    send('batch: teacher', 'POST', '/api/v1/enrollments/batch', k.teacher, { siteId: s.siteId, count: 1 }, 403),
    // POST /enrollments/chromeos
    send('chromeos: no days', 'POST', '/api/v1/enrollments/chromeos', k.admin, { siteId: s.siteId }, 400),
    send(
      'chromeos: days 366',
      'POST',
      '/api/v1/enrollments/chromeos',
      k.admin,
      { siteId: s.siteId, expiresInDays: 366 },
      400,
    ),
    send(
      'chromeos: max 0',
      'POST',
      '/api/v1/enrollments/chromeos',
      k.admin,
      { siteId: s.siteId, expiresInDays: 1, maxDevices: 0 },
      400,
    ),
    send(
      'chromeos: platform linux',
      'POST',
      '/api/v1/enrollments/chromeos',
      k.admin,
      { siteId: s.siteId, expiresInDays: 1, platform: 'linux' },
      400,
    ),
    send(
      'chromeos: unknown room',
      'POST',
      '/api/v1/enrollments/chromeos',
      k.admin,
      { siteId: s.siteId, roomId: stranger, expiresInDays: 1 },
      403,
    ),
    // Bekor qilish
    send('revoke token: unknown', 'POST', `/api/v1/enrollments/chromeos/${stranger}/revoke`, k.admin, {}, 403),
    send('revoke token: malformed', 'POST', '/api/v1/enrollments/chromeos/nope/revoke', k.admin, {}, 403),
    send('revoke token: teacher', 'POST', `/api/v1/enrollments/chromeos/${token.json.id}/revoke`, k.teacher, {}, 403),
    send(
      'revoke token: twice',
      'POST',
      `/api/v1/enrollments/chromeos/${windowsToken.json.id}/revoke`,
      k.admin,
      {},
      409,
    ),
    send('revoke: unknown', 'DELETE', `/api/v1/enrollments/${stranger}`, k.admin, undefined, 403),
    send('revoke: malformed', 'DELETE', '/api/v1/enrollments/batch', k.admin, undefined, 403),
    send('revoke: foreign admin', 'DELETE', `/api/v1/enrollments/${pendingId}`, k.foreign, undefined, 403),
    send('revoke: already revoked', 'DELETE', `/api/v1/enrollments/${revoked.json.id}`, k.admin, undefined, 409),
    send('revoke: expired', 'DELETE', `/api/v1/enrollments/${expired.json.id}`, k.admin, undefined, 409),
    // O'qishlar
    send('list: admin', 'GET', site(s.siteId), k.admin, undefined, 200),
    send('list: empty site', 'GET', site(s.otherSiteId), k.admin, undefined, 200),
    send('list: teacher', 'GET', site(s.siteId), k.teacher, undefined, 403),
    send('list: unknown', 'GET', site(stranger), k.admin, undefined, 403),
    send('list: malformed', 'GET', site('nope'), k.admin, undefined, 403),
    send('list chromeos: admin', 'GET', site(s.siteId, '/chromeos'), k.admin, undefined, 200),
    send('list chromeos: other site admin', 'GET', site(s.siteId, '/chromeos'), k.siteadmin, undefined, 403),
    send('list chromeos: foreign', 'GET', site(s.siteId, '/chromeos'), k.foreign, undefined, 403),
    send('site devices: admin', 'GET', `/api/v1/sites/${s.siteId}/devices`, k.admin, undefined, 200),
    send('site devices: teacher', 'GET', `/api/v1/sites/${s.siteId}/devices`, k.teacher, undefined, 403),
    send('site devices: empty', 'GET', `/api/v1/sites/${s.otherSiteId}/devices`, k.admin, undefined, 200),
    send('site devices: other site admin', 'GET', `/api/v1/sites/${s.siteId}/devices`, k.siteadmin, undefined, 403),
    send('site devices: foreign', 'GET', `/api/v1/sites/${s.siteId}/devices`, k.foreign, undefined, 403),
    send('site devices: unknown', 'GET', `/api/v1/sites/${stranger}/devices`, k.admin, undefined, 403),
    send('site devices: anonymous', 'GET', `/api/v1/sites/${s.siteId}/devices`, undefined, undefined, 401),
    // PUT /devices/:id/room va DELETE /devices/:id
    send('room: no body', 'PUT', `/api/v1/devices/${device}/room`, k.admin, undefined, 400),
    send('room: missing key', 'PUT', `/api/v1/devices/${device}/room`, k.admin, {}, 400),
    send('room: bad id', 'PUT', `/api/v1/devices/${device}/room`, k.admin, { roomId: 'nope' }, 400),
    send('room: extra key', 'PUT', `/api/v1/devices/${device}/room`, k.admin, { roomId: null, x: 1 }, 400),
    send('room: unknown device', 'PUT', `/api/v1/devices/${stranger}/room`, k.admin, { roomId: null }, 403),
    send('room: retired device', 'PUT', `/api/v1/devices/${retired}/room`, k.admin, { roomId: null }, 403),
    send('room: foreign device', 'PUT', `/api/v1/devices/${foreignDevice}/room`, k.admin, { roomId: null }, 403),
    send('room: room of another site', 'PUT', `/api/v1/devices/${device}/room`, k.admin, { roomId: s.far }, 403),
    send('room: unknown room', 'PUT', `/api/v1/devices/${device}/room`, k.admin, { roomId: stranger }, 403),
    send('room: teacher', 'PUT', `/api/v1/devices/${device}/room`, k.teacher, { roomId: s.other }, 403),
    send('room: other site admin', 'PUT', `/api/v1/devices/${unassigned}/room`, k.siteadmin, { roomId: null }, 403),
    send('retire: unknown', 'DELETE', `/api/v1/devices/${stranger}`, k.admin, undefined, 403),
    send('retire: malformed', 'DELETE', '/api/v1/devices/nope', k.admin, undefined, 403),
    send('retire: retired', 'DELETE', `/api/v1/devices/${retired}`, k.admin, undefined, 403),
    send('retire: teacher', 'DELETE', `/api/v1/devices/${device}`, k.teacher, undefined, 403),
  ];
  await parity(hub, cases);
  // Rad etishlar ikkala serverda bir xil audit qatorini yozadi.
  const denied = await db
    .select()
    .from(auditEvents)
    .where(and(eq(auditEvents.correlationId, 'parity-check'), eq(auditEvents.result, 'denied')));
  const shot = denied
    .map((r) => JSON.stringify([r.action, r.organizationId, r.siteId, r.actorUserId, r.targetType, r.targetId]))
    .sort();
  for (let i = 0; i < shot.length; i += 2) expect(shot[i + 1], shot[i]).toBe(shot[i]);
  expect(shot.length % 2).toBe(0);
});

// Qurilma va helper imzolagan yo'llar: javob holati, baytlar (correlationId va vaqtlar normallashtirilgan) va ETag bir xil.
run('Go and Nest answer the signed device channel alike', async ({ hub }) => {
  const db = hub.nest.db.db;
  const s = await school(hub.nest);
  const key = makeDeviceKey();
  const helper = makeDeviceKey();
  const id = await seedDevice(db, s.orgId, s.siteId, key.publicKey, { roomId: s.room, helperKey: helper });
  const bare = makeDeviceKey();
  const bareId = await seedDevice(db, s.orgId, s.siteId, bare.publicKey, { roomId: s.other });
  let ts = Date.now();
  const stamp = () => {
    ts = Math.max(ts + 1, Date.now());
    return ts;
  };
  const view = (r: Reply) => {
    const text = r.bytes
      .toString()
      .replace(/"correlationId":"[^"]*"/, '"correlationId":"x"')
      .replace(TIME_RE, 'TS');
    // Xato konvertidagi correlationId har so‘rovda tasodifiy: ETag faqat vaqtsiz muvaffaqiyatli javobda solishtiriladi.
    const etag = r.status === 200 && !text.includes('TS') ? r.headers.get('etag') : null;
    return [r.status, text, etag, r.headers.get('content-type'), r.headers.get('cache-control')];
  };
  type Call = [string, 'companion' | 'helper' | 'bare' | 'raw', string, string, unknown?];
  const check = async (calls: Call[]) => {
    for (const [name, signer, method, path, body] of calls) {
      const call = (endpoint: Endpoint) => {
        if (signer === 'raw') return endpoint.request(method, path, { origin: null, body });
        const [k, device] = signer === 'bare' ? [bare, bareId] : [signer === 'helper' ? helper : key, id];
        return deviceRequest(
          endpoint,
          k,
          device,
          method,
          path,
          body,
          stamp(),
          signer === 'helper' ? 'helper' : undefined,
        );
      };
      const fromNest = (await call(hub.nest)) as Reply;
      const fromGo = (await call(hub.go)) as Reply;
      expect(view(fromGo), name).toEqual(view(fromNest));
    }
  };
  await check([
    ['heartbeat: unsigned', 'raw', 'POST', '/api/v1/device/heartbeat', {}],
    ['heartbeat: helper signature', 'helper', 'POST', '/api/v1/device/heartbeat', {}],
    ['heartbeat: no body', 'companion', 'POST', '/api/v1/device/heartbeat'],
    ['heartbeat: extra key', 'companion', 'POST', '/api/v1/device/heartbeat', { x: 1 }],
    ['heartbeat: array', 'companion', 'POST', '/api/v1/device/heartbeat', []],
    ['heartbeat: no lesson', 'companion', 'POST', '/api/v1/device/heartbeat', {}],
    [
      'heartbeat: recorder outside lesson',
      'companion',
      'POST',
      '/api/v1/device/heartbeat?recording=visible-lesson',
      {},
    ],
    ['capabilities: no body', 'companion', 'PUT', '/api/v1/device/capabilities'],
    ['capabilities: helper signature', 'helper', 'PUT', '/api/v1/device/capabilities', WINDOWS],
    [
      'capabilities: bad version',
      'companion',
      'PUT',
      '/api/v1/device/capabilities',
      { ...WINDOWS, protocolVersion: 2 },
    ],
    [
      'capabilities: bad key',
      'companion',
      'PUT',
      '/api/v1/device/capabilities',
      { ...WINDOWS, capabilities: { Bad: { state: 'available' } } },
    ],
    [
      'capabilities: extra entry key',
      'companion',
      'PUT',
      '/api/v1/device/capabilities',
      { ...WINDOWS, capabilities: { 'a.b': { state: 'available', x: 1 } } },
    ],
    [
      'capabilities: no session key',
      'companion',
      'PUT',
      '/api/v1/device/capabilities',
      { ...WINDOWS, desktopSession: undefined },
    ],
    [
      'capabilities: 65 entries',
      'companion',
      'PUT',
      '/api/v1/device/capabilities',
      {
        ...WINDOWS,
        capabilities: Object.fromEntries(
          Array.from({ length: 65 }, (_, i) => [
            `x.c${String.fromCharCode(97 + (i % 26))}${'z'.repeat(i)}`,
            { state: 'available' },
          ]),
        ),
      },
    ],
    ['capabilities: accepted', 'companion', 'PUT', '/api/v1/device/capabilities', { ...WINDOWS, extra: true }],
    ['helper status: companion signature', 'companion', 'PUT', '/api/v1/device/helper/status', HELPER],
    ['helper status: device without helper key', 'bare', 'PUT', '/api/v1/device/helper/status', HELPER],
    ['helper status: missing field', 'helper', 'PUT', '/api/v1/device/helper/status', { ...HELPER, hook: undefined }],
    [
      'helper status: long version',
      'helper',
      'PUT',
      '/api/v1/device/helper/status',
      { ...HELPER, version: 'v'.repeat(65) },
    ],
    ['helper status: accepted', 'helper', 'PUT', '/api/v1/device/helper/status', HELPER],
    ['lock-state: companion signature', 'companion', 'GET', '/api/v1/device/helper/lock-state'],
    ['lock-state: no lesson', 'helper', 'GET', '/api/v1/device/helper/lock-state'],
  ]);

  // Helper holati zod chiqishi sifatida saqlanadi: noma'lum kalitlar va yaroqsiz features/inventory tashlanadi.
  const statuses = [
    { ...HELPER, extra: 1, features: ['software', 'x'.repeat(33)] },
    {
      ...HELPER,
      features: ['software'],
      inventory: {
        admins: [{ sid: 'S-1-5-21-1', name: 'Admin', kind: 'local', enabled: true, builtin: true, extra: 1 }],
        consoleUser: { sid: 'S-1-5-21-2', name: 'O‘quvchi 😀', admin: false, extra: 2 },
        domainJoined: false,
        edition: 'Education',
        build: 2.2e4,
        demoted: ['student'],
        extra: 3,
      },
    },
    { ...HELPER, inventory: { admins: [], consoleUser: null, domainJoined: true, edition: 'Pro', build: -1 } },
  ];
  for (const [i, status] of statuses.entries()) {
    const stored: unknown[] = [];
    for (const endpoint of [hub.nest, hub.go]) {
      expect(
        (await deviceRequest(endpoint, helper, id, 'PUT', '/api/v1/device/helper/status', status, stamp(), 'helper'))
          .status,
      ).toBe(204);
      const [row] = (
        (await db.execute(sql`select helper_status::text as s from devices where id = ${id}`)) as unknown as {
          rows: { s: string }[];
        }
      ).rows;
      stored.push(row?.s);
    }
    expect(stored[1], `holat ${i}`).toBe(stored[0]);
  }

  // Darsda: overlay lease, miniatura yo'riqnomasi, ochiq yordam so'rovi va siyosat ishorasi.
  const lesson = await hub.nest.request('POST', `/api/v1/rooms/${s.room}/lessons`, {
    cookie: s.cookies.teacher,
    body: {},
    headers: idem(),
  });
  expect(lesson.status).toBe(201);
  const lessonId: string = lesson.json.id;
  expect(
    (
      await hub.nest.request('POST', `/api/v1/lessons/${lessonId}/commands`, {
        cookie: s.cookies.teacher,
        body: { type: 'overlay.lock', payload: {} },
        headers: idem(),
      })
    ).status,
  ).toBe(202);
  await db.insert(helpRequests).values({
    organizationId: s.orgId,
    siteId: s.siteId,
    roomId: s.room,
    lessonId,
    deviceId: id,
    raisedAt: new Date('2026-12-21T08:00:00.123Z'),
  });
  await check([
    ['heartbeat: in lesson', 'companion', 'POST', '/api/v1/device/heartbeat', {}],
    [
      'heartbeat: recorder without authorization',
      'companion',
      'POST',
      '/api/v1/device/heartbeat?recording=visible-lesson',
      {},
    ],
    ['lock-state: locked', 'helper', 'GET', '/api/v1/device/helper/lock-state'],
    ['heartbeat: device in another room', 'bare', 'POST', '/api/v1/device/heartbeat', {}],
  ]);
});

// Bir xil ssenariy NestJS yoki Go orqali: javoblar (normallashtirilgan) va bazadagi oqibatlar solishtiriladi.
class Names {
  readonly #map = new Map<string, string>();
  set(id: string, name: string) {
    this.#map.set(id.toLowerCase(), name);
  }
  register(id: string, kind: string) {
    const key = id.toLowerCase();
    if (!this.#map.has(key))
      this.#map.set(key, `${kind}${[...this.#map.values()].filter((v) => v.startsWith(kind)).length + 1}`);
  }
  text(value: unknown): string {
    const out = typeof value === 'string' ? value : JSON.stringify(value);
    return (
      out
        .replace(UUID_RE, (id) => this.#map.get(id.toLowerCase()) ?? 'ID?')
        .replace(TIME_RE, 'TS')
        .replace(TOKEN_RE, (t) => `${t.slice(0, 4)}TOKEN`)
        .replace(FINGERPRINT_RE, 'FP')
        .replace(/scenario-(nest|go)/g, 'CORRELATION')
        .replace(/"sequence":"\d+"/g, '"sequence":"SEQ"')
        .replace(/"overlaySeq":\d+/g, '"overlaySeq":"SEQ"')
        // Qurilma id'lari tasodifiy: UUID tartibidagi ro'yxat nom bo'yicha saralanadi.
        .replace(
          /"deviceIds":\[([^\]]*)\]/g,
          (_, items: string) => `"deviceIds":[${items.split(',').sort().join(',')}]`,
        )
        .replace(
          /"targets":\[(\{[^\]]*\})\]/g,
          (_, items: string) =>
            `"targets":[${items
              .split('},{')
              .map((x) => x.replace(/^\{|\}$/g, ''))
              .sort()
              .map((x) => `{${x}}`)
              .join(',')}]`,
        )
    );
  }
}

async function scenario(
  who: 'nest' | 'go',
  hub: { nest: TestApp; go: Endpoint },
  s: Awaited<ReturnType<typeof school>>,
) {
  const endpoint = hub[who];
  const db = hub.nest.db.db;
  const names = new Names();
  const correlationId = `scenario-${who}`;
  const steps: { name: string; status: number; cacheControl: string | null; body: string }[] = [];
  const [site] = await db
    .insert(sites)
    .values({ organizationId: s.orgId, name: `ssenariy-${who}` })
    .returning();
  if (!site) throw new Error('site');
  const roomA = await seedRoom(db, s.orgId, site.id, 'A');
  const roomB = await seedRoom(db, s.orgId, site.id, 'B');
  const [teacher] = await db.select({ id: users.id }).from(users).where(eq(users.username, 'teacher'));
  await db.execute(
    sql`insert into room_memberships (organization_id, room_id, user_id) values (${s.orgId}, ${roomA}, ${teacher?.id})`,
  );
  await db.execute(
    sql`insert into role_assignments (organization_id, user_id, role, site_id) values (${s.orgId}, ${teacher?.id}, 'teacher', ${site.id})`,
  );
  const [admin] = await db.select({ id: users.id }).from(users).where(eq(users.username, 'admin'));
  names.set(admin?.id as string, 'ADMIN');
  names.set(teacher?.id as string, 'TEACHER');
  names.set(site.id, 'SITE');
  names.set(s.orgId, 'ORG');
  names.set(roomA, 'ROOM_A');
  names.set(roomB, 'ROOM_B');
  const [mark] = await db.select({ id: outbox.id }).from(outbox).orderBy(sql`id desc`).limit(1);

  const record = (name: string, res: Reply, kind = 'ID') => {
    const text = res.bytes.toString('utf8');
    for (const id of text.match(UUID_RE) ?? []) names.register(id, kind);
    steps.push({ name, status: res.status, cacheControl: res.headers.get('cache-control'), body: names.text(text) });
    return res;
  };
  // Bir xil created_at li qatorlar (batch) tartibi aniqlanmagan: ro'yxat elementlari nom bo'yicha saralanadi.
  const sortLast = (key: string) => {
    const step = steps.at(-1);
    if (!step) return;
    const body = JSON.parse(step.body);
    body[key] = body[key].map((x: unknown) => JSON.stringify(x)).sort();
    step.body = JSON.stringify(body);
  };
  const call = async (name: string, method: string, path: string, cookie: string, body?: unknown, kind?: string) =>
    record(
      name,
      (await endpoint.request(method, path, {
        cookie,
        body,
        headers: {
          'x-correlation-id': correlationId,
          ...(path.endsWith('/lessons') || path.endsWith('/commands') ? idem() : {}),
        },
      })) as Reply,
      kind,
    );
  const claim = async (name: string, body: unknown) =>
    record(
      name,
      (await endpoint.request('POST', '/api/v1/enrollments/claim', {
        origin: null,
        body,
        headers: { 'x-correlation-id': correlationId },
      })) as Reply,
      'DEVICE',
    );
  let ts = Date.now();
  const signed = async (
    name: string,
    k: DeviceKey,
    device: string,
    method: string,
    path: string,
    body?: unknown,
    signer?: string,
  ) => {
    ts = Math.max(ts + 1, Date.now());
    const res = await endpoint.request(method, path, {
      body,
      origin: null,
      headers: {
        'x-correlation-id': correlationId,
        'x-ns-device-id': device,
        'x-ns-timestamp': String(ts),
        'x-ns-signature': k.sign(signingInput(method, path, ts, body === undefined ? '' : JSON.stringify(body))),
        ...(signer ? { 'x-ns-signer': signer } : {}),
      },
    });
    return record(name, res as Reply);
  };
  const k = s.cookies;
  const one = await call(
    'create',
    'POST',
    '/api/v1/enrollments',
    k.admin,
    { siteId: site.id, roomId: roomA },
    'ENROLLMENT',
  );
  const batch = await call(
    'batch',
    'POST',
    '/api/v1/enrollments/batch',
    k.admin,
    { siteId: site.id, count: 2, expiresInMinutes: 30 },
    'ENROLLMENT',
  );
  const chromeos = await call(
    'chromeos token',
    'POST',
    '/api/v1/enrollments/chromeos',
    k.admin,
    { siteId: site.id, expiresInDays: 7, maxDevices: 1 },
    'TOKEN',
  );
  const windows = await call(
    'windows token',
    'POST',
    '/api/v1/enrollments/chromeos',
    k.admin,
    { siteId: site.id, roomId: roomA, expiresInDays: 1, platform: 'windows' },
    'TOKEN',
  );
  const d1 = makeDeviceKey();
  const h1 = makeDeviceKey();
  const c1 = await claim('claim one-time with helper', claimBody(one.json.token, d1, { hostname: 'A-01' }, h1));
  await claim('claim spent token', claimBody(one.json.token, makeDeviceKey()));
  await claim('claim with a bad proof', {
    ...claimBody(batch.json.enrollments[0].token, makeDeviceKey()),
    proof: 'AAAA',
  });
  await claim('claim with the companion key as helper', claimBody(batch.json.enrollments[0].token, d1, {}, d1));
  await claim('claim a known key', claimBody(batch.json.enrollments[0].token, d1));
  const d2 = makeDeviceKey();
  const c2 = await claim(
    'claim windows room token',
    claimBody(windows.json.token, d2, { hostname: 'A-02', platform: 'windows', machineId: 'GUID-1' }, makeDeviceKey()),
  );
  await claim(
    'claim windows machine again',
    claimBody(windows.json.token, makeDeviceKey(), { platform: 'windows', machineId: 'GUID-1' }),
  );
  await claim(
    'claim windows token as chromeos',
    claimBody(windows.json.token, makeDeviceKey(), { platform: 'chromeos', machineId: 'X', capabilities: CHROMEOS }),
  );
  const d3 = makeDeviceKey();
  await claim(
    'claim chromeos',
    claimBody(chromeos.json.token, d3, {
      hostname: 'CB-1',
      platform: 'chromeos',
      machineId: 'CB-1',
      capabilities: CHROMEOS,
    }),
  );
  await claim(
    'claim chromeos over the limit',
    claimBody(chromeos.json.token, makeDeviceKey(), {
      platform: 'chromeos',
      machineId: 'CB-2',
      capabilities: CHROMEOS,
    }),
  );
  await claim(
    'claim chromeos rekey',
    claimBody(chromeos.json.token, makeDeviceKey(), {
      hostname: 'CB-1b',
      platform: 'chromeos',
      machineId: 'CB-1',
      capabilities: CHROMEOS,
    }),
  );
  await call('list', 'GET', `/api/v1/sites/${site.id}/enrollments`, k.admin);
  sortLast('enrollments');
  await call('list tokens', 'GET', `/api/v1/sites/${site.id}/enrollments/chromeos`, k.admin);
  sortLast('tokens');
  await call('revoke batch[1]', 'DELETE', `/api/v1/enrollments/${batch.json.enrollments[1].id}`, k.admin);
  await call('revoke batch[1] again', 'DELETE', `/api/v1/enrollments/${batch.json.enrollments[1].id}`, k.admin);
  await call('revoke claimed', 'DELETE', `/api/v1/enrollments/${one.json.id}`, k.admin);
  await call('revoke chromeos token', 'POST', `/api/v1/enrollments/chromeos/${chromeos.json.id}/revoke`, k.admin, {});
  await claim(
    'claim revoked chromeos token',
    claimBody(chromeos.json.token, makeDeviceKey(), {
      platform: 'chromeos',
      machineId: 'CB-3',
      capabilities: CHROMEOS,
    }),
  );
  const D1 = c1.json.deviceId as string;
  const D2 = c2.json.deviceId as string;
  names.set(D1, 'D1');
  names.set(D2, 'D2');
  await signed('D1 heartbeat', d1, D1, 'POST', '/api/v1/device/heartbeat', {});
  await signed('D1 capabilities changed', d1, D1, 'PUT', '/api/v1/device/capabilities', {
    ...WINDOWS,
    architecture: 'arm64',
    capabilities: { ...WINDOWS.capabilities, 'remote.desktop': { state: 'requires_permission', reason: 'x' } },
  });
  await signed('D1 capabilities same', d1, D1, 'PUT', '/api/v1/device/capabilities', {
    ...WINDOWS,
    architecture: 'arm64',
    capabilities: { 'remote.desktop': { reason: 'x', state: 'requires_permission' }, ...WINDOWS.capabilities },
  });
  await signed(
    'D1 helper status',
    h1,
    D1,
    'PUT',
    '/api/v1/device/helper/status',
    { ...HELPER, features: [1] },
    'helper',
  );
  await signed('D1 lock-state', h1, D1, 'GET', '/api/v1/device/helper/lock-state', undefined, 'helper');
  await call('site devices', 'GET', `/api/v1/sites/${site.id}/devices`, k.admin);
  const lesson = await call('start lesson', 'POST', `/api/v1/rooms/${roomA}/lessons`, k.teacher, {}, 'LESSON');
  const lessonId: string = lesson.json.id;
  await call(
    'lock',
    'POST',
    `/api/v1/lessons/${lessonId}/commands`,
    k.teacher,
    { type: 'overlay.lock', payload: {} },
    'COMMAND',
  );
  await call(
    'message',
    'POST',
    `/api/v1/lessons/${lessonId}/commands`,
    k.teacher,
    { type: 'message.show', payload: { text: 'Salom' } },
    'COMMAND',
  );
  const [help] = await db
    .insert(helpRequests)
    .values({ organizationId: s.orgId, siteId: site.id, roomId: roomA, lessonId, deviceId: D1, raisedAt: new Date() })
    .returning();
  names.set(help?.id as string, 'HELP');
  const [session] = await db
    .insert(remoteSessions)
    .values({
      organizationId: s.orgId,
      siteId: site.id,
      roomId: roomA,
      lessonId,
      deviceId: D1,
      actorUserId: teacher?.id as string,
      mode: 'view',
      status: 'active',
      openedAt: new Date(),
      expiresAt: new Date(Date.now() + 600_000),
    })
    .returning();
  names.set(session?.id as string, 'SESSION');
  await signed('D1 heartbeat in lesson', d1, D1, 'POST', '/api/v1/device/heartbeat', {});
  await call('move D1', 'PUT', `/api/v1/devices/${D1}/room`, k.admin, { roomId: roomB });
  await call('move D1 to the same room', 'PUT', `/api/v1/devices/${D1}/room`, k.admin, { roomId: roomB });
  await signed('D1 heartbeat after move', d1, D1, 'POST', '/api/v1/device/heartbeat', {});
  await call('unassign D1', 'PUT', `/api/v1/devices/${D1}/room`, k.admin, { roomId: null });
  await call('retire D2', 'DELETE', `/api/v1/devices/${D2}`, k.admin);
  await call('retire D2 again', 'DELETE', `/api/v1/devices/${D2}`, k.admin);
  await signed('D2 heartbeat after retire', d2, D2, 'POST', '/api/v1/device/heartbeat', {});
  await call('site devices after', 'GET', `/api/v1/sites/${site.id}/devices`, k.admin);

  const drop = <T extends Record<string, unknown>>(rows: T[], ...keys: string[]) =>
    rows
      .map((row) => names.text(Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key)))))
      .sort();
  const deviceRows = await db.select().from(devices).where(eq(devices.siteId, site.id));
  const deviceIds = deviceRows.map((d) => d.id);
  return {
    steps,
    shot: {
      enrollments: drop(await db.select().from(enrollments).where(eq(enrollments.siteId, site.id)), 'tokenHash'),
      tokens: drop(
        await db.select().from(chromeosEnrollmentTokens).where(eq(chromeosEnrollmentTokens.siteId, site.id)),
        'tokenHash',
      ),
      devices: drop(deviceRows, 'publicKey', 'helperPublicKey', 'lastSignedTs', 'helperLastSignedTs'),
      helperKeys: deviceRows.map((d) => d.helperPublicKey !== null).sort(),
      capabilities: drop(
        await db.select().from(deviceCapabilities).where(inArray(deviceCapabilities.deviceId, deviceIds)),
      ),
      members: drop(await db.select().from(lessonDevices).where(eq(lessonDevices.lessonId, lessonId))),
      targets: drop(await db.select().from(commandTargets).where(inArray(commandTargets.deviceId, deviceIds))),
      help: drop(await db.select().from(helpRequests).where(eq(helpRequests.lessonId, lessonId))),
      sessions: drop(await db.select().from(remoteSessions).where(eq(remoteSessions.lessonId, lessonId))),
      events: drop(
        await db
          .select()
          .from(events)
          .where(or(eq(events.roomId, roomA), eq(events.roomId, roomB))),
        'seq',
      ),
      outbox: drop(
        await db
          .select()
          .from(outbox)
          .where(gt(outbox.id, mark?.id ?? 0)),
        'id',
      ).filter((r) => !r.includes('ID?')),
      audit: drop(await db.select().from(auditEvents).where(eq(auditEvents.correlationId, correlationId)), 'id'),
    },
  };
}

run(
  'Go and Nest leave the same responses and database effects through enrollment, claim, move and retire',
  async ({ hub }) => {
    const s = await school(hub.nest);
    const nest = await scenario('nest', hub, s);
    const go = await scenario('go', hub, s);
    // Ssenariy haqiqatan har yo'ldan o'tadi: ikkala server bir xil yiqilsa ham sinov yolg'ondan o'tmasin.
    expect(nest.steps.map((x) => x.status)).toEqual([
      201, 201, 201, 201, 201, 401, 401, 400, 409, 201, 409, 401, 201, 409, 201, 200, 200, 204, 409, 409, 204, 401, 200,
      204, 204, 204, 200, 200, 201, 202, 202, 200, 200, 200, 200, 200, 204, 403, 401, 200,
    ]);
    expect(go.steps.map((x) => x.name)).toEqual(nest.steps.map((x) => x.name));
    for (const [i, step] of nest.steps.entries()) expect(go.steps[i], step.name).toEqual(step);
    for (const key of Object.keys(nest.shot) as (keyof typeof nest.shot)[])
      expect(go.shot[key], key).toEqual(nest.shot[key]);
  },
);

// CLAIM_THROTTLE: bitta IP daqiqasiga 30 ta claim; 31-chisi 429 (tekshiruvdan o'tgan so'rovlar sanaladi).
run('Go throttles claims per client IP like Nest', async ({ hub }) => {
  for (const endpoint of [hub.nest, hub.go]) {
    const statuses: number[] = [];
    // Tekshiruvdan o'tmagan so'rov hisoblanmaydi.
    for (let i = 0; i < 5; i++) {
      statuses.push((await endpoint.request('POST', '/api/v1/enrollments/claim', { origin: null, body: {} })).status);
    }
    for (let i = 0; i < 31; i++) {
      const key = makeDeviceKey();
      const token = `nse_${'A'.repeat(43)}`;
      statuses.push(
        (await endpoint.request('POST', '/api/v1/enrollments/claim', { origin: null, body: claimBody(token, key) }))
          .status,
      );
    }
    expect(statuses).toEqual([...Array(5).fill(400), ...Array(30).fill(401), 429]);
  }
});

// Ko'rinadigan yozuvchi heartbeat'i ruxsat (lesson_recording_grants) yozadi: tutash ruxsat uzaytiriladi, bo'shliqdan keyin
// yangisi ochiladi, soat orqaga ketsa kutiladi. Nest va Go bir xil qatorlarga navbat bilan ishlaydi.
migration.extend({ recordings: true }).skipIf(!binary)(
  'Go and Nest grant and extend recording leases from the heartbeat alike',
  async ({ hub }) => {
    const db = hub.nest.db.db;
    const s = await school(hub.nest);
    const key = makeDeviceKey();
    const id = await seedDevice(db, s.orgId, s.siteId, key.publicKey, { roomId: s.room });
    let ts = Date.now();
    const beat = async (endpoint: Endpoint, visible = true) => {
      ts = Math.max(ts + 1, Date.now());
      const path = visible ? '/api/v1/device/heartbeat?recording=visible-lesson' : '/api/v1/device/heartbeat';
      const res = await deviceRequest(endpoint, key, id, 'POST', path, {}, ts);
      expect(res.status).toBe(200);
      return res.json.lesson?.recordingLease;
    };
    const grants = async () =>
      (await db.select().from(lessonRecordingGrants).where(eq(lessonRecordingGrants.deviceId, id))).map((g) => ({
        startsAt: g.startsAt.getTime(),
        expiresAt: g.expiresAt.getTime(),
      }));
    // Ruxsatsiz darsda lease yo'q.
    const plain = await hub.nest.request('POST', `/api/v1/rooms/${s.room}/lessons`, {
      cookie: s.cookies.teacher,
      body: {},
      headers: idem(),
    });
    expect([await beat(hub.nest), await beat(hub.go)]).toEqual([undefined, undefined]);
    await hub.nest.request('POST', `/api/v1/lessons/${plain.json.id}/end`, {
      cookie: s.cookies.teacher,
      body: {},
      headers: idem(),
    });
    const lesson = await hub.nest.request('POST', `/api/v1/rooms/${s.room}/lessons`, {
      cookie: s.cookies.teacher,
      body: { recordingAuthorized: true },
      headers: idem(),
    });
    expect(lesson.status).toBe(201);
    const shape = { segmentSeconds: 10, fps: 2, maxWidth: 1920, bitrateKbps: 600 };
    for (const endpoint of [hub.nest, hub.go]) {
      expect(await beat(endpoint, false), endpoint.origin).toBeUndefined();
      const lease = await beat(endpoint);
      expect(Object.keys(lease)).toEqual([...Object.keys(shape), 'leaseMs', 'expiresAt']);
      expect(lease).toMatchObject({ ...shape, leaseMs: 20_000 });
    }
    // Nest ochgan ruxsatni Go uzaytirdi: bitta qator.
    let rows = await grants();
    expect(rows).toHaveLength(1);
    // Bo'shliq: oxirgi ruxsat tugagan — har server yangi qator ochadi.
    for (const endpoint of [hub.go, hub.nest]) {
      await db
        .update(lessonRecordingGrants)
        .set({ expiresAt: new Date(Date.now() - 5000) })
        .where(eq(lessonRecordingGrants.deviceId, id));
      expect(await beat(endpoint)).toMatchObject({ leaseMs: 20_000 });
    }
    rows = await grants();
    expect(rows).toHaveLength(3);
    // Soat orqaga ketgan (oxirgi ruxsat kelajakda boshlanadi): ikkala server lease bermaydi va yozmaydi.
    const [last] = await db
      .select()
      .from(lessonRecordingGrants)
      .where(eq(lessonRecordingGrants.deviceId, id))
      .orderBy(sql`starts_at desc`)
      .limit(1);
    await db
      .update(lessonRecordingGrants)
      .set({ startsAt: new Date(Date.now() + 60_000), expiresAt: new Date(Date.now() + 80_000) })
      .where(and(eq(lessonRecordingGrants.deviceId, id), eq(lessonRecordingGrants.startsAt, last?.startsAt as Date)));
    expect([await beat(hub.nest), await beat(hub.go)]).toEqual([undefined, undefined]);
    expect(await grants()).toHaveLength(3);
    // Dars rejadagi tugash vaqtiga yaqin: lease shu vaqtgacha qisqaradi.
    await db.delete(lessonRecordingGrants).where(eq(lessonRecordingGrants.deviceId, id));
    for (const endpoint of [hub.nest, hub.go]) {
      await db
        .update(lessons)
        .set({ scheduledEndAt: new Date(Date.now() + 5000) })
        .where(eq(lessons.id, lesson.json.id));
      const lease = await beat(endpoint);
      expect(lease.leaseMs, endpoint.origin).toBeGreaterThan(3000);
      expect(lease.leaseMs, endpoint.origin).toBeLessThanOrEqual(5000);
      expect(Date.parse(lease.expiresAt)).toBe(
        (await db.select().from(lessons).where(eq(lessons.id, lesson.json.id)))[0]?.scheduledEndAt.getTime(),
      );
    }
  },
);

// Helper kutayotgan ishlar va siyosat versiyalari: eng eski kutilayotgan hisob amali (muddati o'tgani tashlanadi), dars a'zosiga
// yangilanish berilmaydi, eng kech tugaydigan faol istisno, tashkilot/sayt bazaviy versiyalari va dars qatlami.
run('Go and Nest read pending helper work and policy revisions alike', async ({ hub }) => {
  const db = hub.nest.db.db;
  const s = await school(hub.nest);
  const key = makeDeviceKey();
  const helper = makeDeviceKey();
  const id = await seedDevice(db, s.orgId, s.siteId, key.publicKey, { roomId: s.room, helperKey: helper });
  const [admin] = await db.select({ id: users.id }).from(users).where(eq(users.username, 'admin'));
  const by = admin?.id as string;
  const at = (ms: number) => new Date(Date.now() + ms);
  const version = async (siteId: string | null, layer: string, n: number, lessonId: string | null = null) => {
    const [v] = await db
      .insert(policyVersions)
      .values({
        organizationId: s.orgId,
        siteId,
        layer,
        lessonId,
        version: n,
        document: {},
        contentHash: `h${n}`,
        createdBy: by,
      })
      .returning();
    await db.insert(policyAssignments).values({
      organizationId: s.orgId,
      siteId,
      layer,
      lessonId,
      versionId: v?.id as string,
      version: n,
      updatedAt: new Date(),
    });
  };
  await version(null, 'baseline', 2);
  await version(s.siteId, 'baseline', 3);
  await version(s.otherSiteId, 'baseline', 9);
  const account = async (createdAt: number, expiresAt: number, status = 'pending') => {
    const [a] = await db
      .insert(accountActions)
      .values({
        organizationId: s.orgId,
        type: 'demote',
        accounts: ['student'],
        scope: {},
        siteIds: [],
        requestedBy: by,
        createdAt: at(createdAt),
        expiresAt: at(expiresAt),
      })
      .returning();
    await db.insert(accountActionTargets).values({
      actionId: a?.id as string,
      deviceId: id,
      organizationId: s.orgId,
      siteId: s.siteId,
      status,
      updatedAt: new Date(),
    });
  };
  await account(-30_000, -1000); // muddati o'tgan
  await account(-20_000, 600_000, 'done');
  await account(-10_000, 600_000);
  await account(-5000, 600_000);
  const [pkg] = await db
    .insert(softwarePackages)
    .values({
      organizationId: s.orgId,
      name: 'Dastur',
      version: '1',
      fileName: 'd.msi',
      size: 1,
      format: 'msi',
      sha256: 'a'.repeat(64),
      createdBy: by,
      createdAt: new Date(),
    })
    .returning();
  const software = async (type: string, createdAt: number) => {
    const [a] = await db
      .insert(softwareActions)
      .values({
        organizationId: s.orgId,
        packageId: pkg?.id as string,
        type,
        scope: {},
        siteIds: [],
        batchSize: 10,
        status: 'running',
        requestedBy: by,
        createdAt: at(createdAt),
        updatedAt: new Date(),
      })
      .returning();
    await db.insert(softwareActionTargets).values({
      actionId: a?.id as string,
      deviceId: id,
      organizationId: s.orgId,
      siteId: s.siteId,
      status: 'pending',
      updatedAt: new Date(),
    });
  };
  await software('update', -20_000);
  await software('install', -10_000);
  const suspension = async (endsAt: number, cancelled = false) => {
    const [x] = await db
      .insert(appBlockSuspensions)
      .values({
        organizationId: s.orgId,
        siteId: s.siteId,
        scope: {},
        createdBy: by,
        createdAt: new Date(),
        endsAt: at(endsAt),
        cancelledAt: cancelled ? new Date() : null,
      })
      .returning();
    await db
      .insert(appBlockSuspensionDevices)
      .values({ suspensionId: x?.id as string, deviceId: id, organizationId: s.orgId, siteId: s.siteId });
  };
  await suspension(-1000);
  await suspension(300_000);
  await suspension(600_000);
  await suspension(900_000, true);
  let ts = Date.now();
  const views: Record<string, unknown>[] = [];
  const both = async (name: string, signer: 'companion' | 'helper', method: string, path: string, body?: unknown) => {
    const replies: Reply[] = [];
    for (const endpoint of [hub.nest, hub.go]) {
      ts = Math.max(ts + 1, Date.now());
      const [k, who] = signer === 'helper' ? [helper, 'helper'] : [key, undefined];
      replies.push((await deviceRequest(endpoint, k, id, method, path, body, ts, who)) as Reply);
    }
    const view = (r: Reply) => [r.status, r.bytes.toString().replace(TIME_RE, 'TS')];
    expect(view(replies[1] as Reply), name).toEqual(view(replies[0] as Reply));
    views.push((replies[0] as Reply).json);
  };
  await both('lock-state without a lesson', 'helper', 'GET', '/api/v1/device/helper/lock-state');
  await both('heartbeat without a lesson', 'companion', 'POST', '/api/v1/device/heartbeat', {});
  const lesson = await hub.nest.request('POST', `/api/v1/rooms/${s.room}/lessons`, {
    cookie: s.cookies.teacher,
    body: {},
    headers: idem(),
  });
  expect(lesson.status).toBe(201);
  await both('lock-state in a lesson without a layer', 'helper', 'GET', '/api/v1/device/helper/lock-state');
  await version(s.siteId, 'lesson', 4, lesson.json.id);
  await both('lock-state in a lesson', 'helper', 'GET', '/api/v1/device/helper/lock-state');
  await both('heartbeat in a lesson', 'companion', 'POST', '/api/v1/device/heartbeat', {});
  // Haqiqatan har ish o'qildi (ikkala server bir xil null qaytarib o'tib ketmasin).
  expect(views[0]).toMatchObject({ baseline: { org: 2, site: 3 }, lesson: null });
  expect(views[0]?.accountAction).toEqual(expect.any(String));
  expect(views[0]?.appBlockSuspension).toEqual(expect.any(String));
  expect(views[3]).toMatchObject({ lesson: { lessonId: lesson.json.id, version: 4 } });
  expect(views[3]?.softwareAction).not.toBe(views[0]?.softwareAction);
  expect(views[4]).toMatchObject({ policy: { baseline: { org: 2, site: 3 }, lesson: { version: 4 } } });
});

// Claim chegaralari: onlayn qurilma kalitini almashtirish, retire qilingan kalit, chegaralar, aralash tokenlar, bir kalit ikki
// qurilmada va parallel claim'lar. Har server o'z saytida; javoblar va audit normallashtirilib solishtiriladi.
async function claimEdges(
  who: 'nest' | 'go',
  hub: { nest: TestApp; go: Endpoint },
  s: Awaited<ReturnType<typeof school>>,
) {
  const endpoint = hub[who];
  const db = hub.nest.db.db;
  const names = new Names();
  const correlationId = `scenario-${who}`;
  const [site] = await db
    .insert(sites)
    .values({ organizationId: s.orgId, name: `chegara-${who}` })
    .returning();
  if (!site) throw new Error('site');
  const room = await seedRoom(db, s.orgId, site.id, 'A');
  names.set(site.id, 'SITE');
  names.set(room, 'ROOM');
  names.set(s.orgId, 'ORG');
  const steps: string[] = [];
  const send = async (name: string, method: string, path: string, body?: unknown, cookie?: string) => {
    const res = (await endpoint.request(method, path, {
      cookie,
      body,
      origin: cookie ? undefined : null,
      headers: { 'x-correlation-id': correlationId },
    })) as Reply;
    const text = res.bytes.toString();
    for (const id of text.match(UUID_RE) ?? []) names.register(id, 'ID');
    steps.push(names.text(`${name} ${res.status} ${text}`));
    return res;
  };
  const claim = (name: string, body: unknown) => send(name, 'POST', '/api/v1/enrollments/claim', body);
  const token = async (body: object) =>
    (await send('token', 'POST', '/api/v1/enrollments/chromeos', { siteId: site.id, ...body }, s.cookies.admin)).json;
  const chromeos = (t: string, k: DeviceKey, machineId: string) =>
    claimBody(t, k, { hostname: machineId, platform: 'chromeos', machineId, capabilities: CHROMEOS });
  const windows = (t: string, k: DeviceKey, machineId: string, helper?: DeviceKey) =>
    claimBody(t, k, { hostname: machineId, platform: 'windows', machineId }, helper);

  const cb = await token({ expiresInDays: 1, maxDevices: 1 });
  const k1 = makeDeviceKey();
  const first = await claim('chromeos A', chromeos(cb.token, k1, 'CB-A'));
  const cbA = first.json.deviceId as string;
  await db.update(devices).set({ lastHeartbeatAt: new Date() }).where(eq(devices.id, cbA));
  await claim('chromeos A with another key while online', chromeos(cb.token, makeDeviceKey(), 'CB-A'));
  await claim('chromeos A with its own key while online', chromeos(cb.token, k1, 'CB-A'));
  await send('retire chromeos A', 'DELETE', `/api/v1/devices/${cbA}`, undefined, s.cookies.admin);
  await claim('retired chromeos key', chromeos(cb.token, k1, 'CB-A'));
  await claim('chromeos A with a new profile', chromeos(cb.token, makeDeviceKey(), 'CB-A'));
  await claim('chromeos B over the limit', chromeos(cb.token, makeDeviceKey(), 'CB-B'));

  const win = await token({ roomId: room, expiresInDays: 1, maxDevices: 1, platform: 'windows' });
  const h1 = makeDeviceKey();
  const pcA = (await claim('windows A', windows(win.token, makeDeviceKey(), 'GUID-A', h1))).json.deviceId as string;
  await claim('windows B over the limit', windows(win.token, makeDeviceKey(), 'GUID-B'));
  await claim('chromeos token sends the windows machineId', chromeos(cb.token, makeDeviceKey(), 'GUID-A'));
  await claim('windows token on a plain claim', claimBody(win.token, makeDeviceKey()));
  await claim('windows token with a bad helper proof', {
    ...windows(win.token, makeDeviceKey(), 'GUID-C', makeDeviceKey()),
    helperProof: 'AAAA',
  });
  await send('retire windows A', 'DELETE', `/api/v1/devices/${pcA}`, undefined, s.cookies.admin);
  const win2 = await token({ roomId: room, expiresInDays: 1, platform: 'windows' });
  await claim('a helper key of a retired device', windows(win2.token, makeDeviceKey(), 'GUID-D', h1));
  await claim('windows A again after retire', windows(win.token, makeDeviceKey(), 'GUID-A'));
  await db
    .update(chromeosEnrollmentTokens)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(eq(chromeosEnrollmentTokens.id, win2.id));
  await claim('expired windows token', windows(win2.token, makeDeviceKey(), 'GUID-E'));

  // Parallel: bitta bir martalik token — bitta qurilma; max_devices=1 tokenga ikki xil kompyuter — bittasi.
  const once = (await send('one-time token', 'POST', '/api/v1/enrollments', { siteId: site.id }, s.cookies.admin)).json;
  const raced = await Promise.all(
    [1, 2].map(() =>
      endpoint.request('POST', '/api/v1/enrollments/claim', {
        origin: null,
        body: claimBody(once.token, makeDeviceKey()),
      }),
    ),
  );
  steps.push(`parallel one-time ${raced.map((r) => r.status).sort()}`);
  const limited = await token({ roomId: room, expiresInDays: 1, maxDevices: 1, platform: 'windows' });
  const racedLimit = await Promise.all(
    ['GUID-X', 'GUID-Y'].map((m) =>
      endpoint.request('POST', '/api/v1/enrollments/claim', {
        origin: null,
        body: windows(limited.token, makeDeviceKey(), m),
      }),
    ),
  );
  steps.push(`parallel max_devices ${racedLimit.map((r) => r.status).sort()}`);

  const rows = await db.select().from(devices).where(eq(devices.siteId, site.id));
  for (const d of rows) names.register(d.id, 'ID');
  // Parallel max_devices poygasida qaysi kompyuter yutishi aniqlanmagan.
  const drop = <T extends Record<string, unknown>>(list: T[], ...keys: string[]) =>
    list
      .map((row) =>
        names
          .text(Object.fromEntries(Object.entries(row).filter(([k]) => !keys.includes(k))))
          .replace(/GUID-[XY]/g, 'GUID-RACE'),
      )
      .sort();
  return {
    steps,
    devices: drop(
      rows,
      'publicKey',
      'helperPublicKey',
      'lastSignedTs',
      'helperLastSignedTs',
      'hostname',
      'id',
      'chromeosTokenId',
    ),
    audit: drop(
      (await db.select().from(auditEvents).where(eq(auditEvents.correlationId, correlationId))).filter(
        (r) => r.action !== 'chromeos_token.create' && r.action !== 'enrollment.create',
      ),
      'id',
      'targetId',
    ),
  };
}

run('Go and Nest refuse and accept the same claim edge cases', async ({ hub }) => {
  const s = await school(hub.nest);
  const nest = await claimEdges('nest', hub, s);
  const go = await claimEdges('go', hub, s);
  expect(nest.steps.map((x) => x.split(' {')[0]?.trim())).toEqual([
    'token 201',
    'chromeos A 201',
    'chromeos A with another key while online 409',
    'chromeos A with its own key while online 201',
    'retire chromeos A 204',
    'retired chromeos key 409',
    'chromeos A with a new profile 201',
    'chromeos B over the limit 409',
    'token 201',
    'windows A 201',
    'windows B over the limit 409',
    'chromeos token sends the windows machineId 409',
    'windows token on a plain claim 401',
    'windows token with a bad helper proof 400',
    'retire windows A 204',
    'token 201',
    'a helper key of a retired device 409',
    'windows A again after retire 201',
    'expired windows token 401',
    'one-time token 201',
    'parallel one-time 201,401',
    'token 201',
    'parallel max_devices 201,409',
  ]);
  expect(go.steps).toEqual(nest.steps);
  expect(go.devices).toEqual(nest.devices);
  expect(go.audit).toEqual(nest.audit);
});

// Cheklov kaliti Nest `clientIpOf` kabi: X-Forwarded-For faqat TRUSTED_PROXY_ADDRESSES dagi soketdan (eng o'ng yozuv) ishoniladi.
// TLS ochadigan ingress orqasida aks holda hamma claim va login bitta chelakka tushardi.
run('Go keys the claim and login throttles on the forwarded client only behind a trusted proxy', async ({ hub }) => {
  const behindProxy = await hub.startGateway({ TRUSTED_PROXY_ADDRESSES: '127.0.0.1' });
  const claim = (endpoint: Endpoint, client: string) =>
    endpoint.request('POST', '/api/v1/enrollments/claim', {
      origin: null,
      body: claimBody(`nse_${'A'.repeat(43)}`, makeDeviceKey()),
      headers: { 'x-forwarded-for': `203.0.113.250, ${client}` },
    });
  const login = (endpoint: Endpoint, client: string) =>
    endpoint.request('POST', '/api/v1/auth/login', {
      body: { username: 'nobody', password: 'x' },
      headers: { 'x-forwarded-for': client },
    });
  for (const [name, send] of [
    ['claim', claim],
    ['login', login],
  ] as const) {
    const spread: number[] = [];
    const same: number[] = [];
    for (let i = 0; i < 31; i++) {
      spread.push((await send(behindProxy, `198.51.100.${i}`)).status);
      same.push((await send(behindProxy, '198.51.100.250')).status);
    }
    // Ishonchli proksi: har mijoz o'z chelagida, bitta mijoz 31-urinishda 429.
    expect(spread, name).toEqual(Array(31).fill(401));
    expect(same, name).toEqual([...Array(30).fill(401), 429]);
  }
  // Ishonchsiz soket (standart Go hub): sarlavha e'tiborsiz, hamma urinish soket manzili chelagida.
  const untrusted: number[] = [];
  for (let i = 0; i < 31; i++) untrusted.push((await claim(hub.go, `198.51.100.${i}`)).status);
  expect(untrusted).toEqual([...Array(30).fill(401), 429]);
});
