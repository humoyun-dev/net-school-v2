import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { campusSnapshotSchema } from '@netschool/contracts';
import { makeCert } from '@netschool/test-support';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { run } from '../src/cli/run.ts';
import type { CliEnv } from '../src/cli/types.ts';
import { loadCampusConfig } from '../src/config/config.ts';
import { auditEvents, campusAuditEvents, centralLink, devices, rooms, sites } from '../src/db/schema.ts';
import { CampusLinkService } from '../src/modules/campus/campus-link.service.ts';
import { CampusSyncWorker } from '../src/modules/campus/campus-sync.worker.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { deviceRequest, helperRequest, makeDeviceKey, seedDevice } from './support/device.ts';
import { loginAs } from './support/login.ts';
import { seedOrg, seedRoom, seedUser } from './support/seed.ts';

// Ikki hub bitta soat bilan: kampus imzosidagi vaqt markazning ±30 s oynasiga tushadi.
let now = 1_800_000_000_000;
let central: TestApp;
let campus: TestApp;
let dir: string;
let keyFile: string;
let centralAdmin: string;
let centralOrg: string;
let campusOrg: string;
let campusSite: string;
let campusOtherSite: string;
const out: string[] = [];

beforeAll(async () => {
  dir = mkdtempSync(joinPath(tmpdir(), 'ns-campus-'));
  keyFile = joinPath(dir, 'campus.key');
  central = await startTestApp({ now: () => now });
  campus = await startTestApp({
    now: () => now,
    campus: { centralUrl: central.origin, centralCa: central.ca, keyFile },
  });
});
beforeEach(async () => {
  now += 61_000;
  out.length = 0;
  rmSync(keyFile, { force: true });
  await central.db.reset();
  await campus.db.reset();
  const c = await seedOrg(central.db.db, 'Universitet');
  centralOrg = c.orgId;
  await seedUser(central.db.db, c.orgId, 'org1', [{ role: 'school_admin', siteId: null }]);
  centralAdmin = await loginAs(central, 'org1');
  ({ orgId: campusOrg, siteId: campusSite, otherSiteId: campusOtherSite } = await seedOrg(campus.db.db, 'Kampus 2'));
});
afterAll(async () => {
  await campus?.close();
  await central?.close();
  rmSync(dir, { recursive: true, force: true });
});

const iso = (ms: number) => new Date(ms).toISOString();

function cliEnv(withCampus = true): CliEnv {
  return {
    db: campus.db.db,
    driver: campus.db.driver,
    stdout: { write: (s: string) => void out.push(s) },
    campus: withCampus ? { centralUrl: central.origin, centralCa: central.ca, keyFile } : null,
  };
}

async function pairingToken(): Promise<string> {
  const res = await central.request('POST', '/api/v1/campus-hubs/pairings', {
    body: { name: 'Kampus 2' },
    cookie: centralAdmin,
  });
  expect(res.status).toBe(201);
  return res.json.token;
}

async function joinCampus(): Promise<string> {
  expect(await run(['campus-join', '--token', await pairingToken()], cliEnv())).toBe(0);
  const [link] = await campus.db.db.select().from(centralLink);
  if (!link) throw new Error('not joined');
  return link.hubId;
}

const worker = (app: TestApp = campus) => app.get<CampusSyncWorker>(CampusSyncWorker);
async function tick(app: TestApp = campus) {
  now += 1000;
  return worker(app).tick(now);
}
const detail = (hubId: string) => central.request('GET', `/api/v1/campus-hubs/${hubId}`, { cookie: centralAdmin });
const health = async (app: TestApp = campus) => (await app.request('GET', '/api/v1/healthz')).json;
const centralAudit = async () =>
  (await central.db.db.select({ id: campusAuditEvents.id }).from(campusAuditEvents)).map((r) => r.id);
const link = async () => (await campus.db.db.select().from(centralLink))[0];

// Kampus audit yozuvlari: mikrosekundli `at` (JS Date millisekundgacha qisqartiradi), har 7 tasi bir xil vaqtda.
async function seedAudit(count: number, atMs: number, over: { targetId?: string } = {}): Promise<string[]> {
  const rows = Array.from({ length: count }, (_, i) => ({
    organizationId: campusOrg,
    actorUserId: null,
    action: 'power.request',
    targetType: 'device',
    targetId: over.targetId ?? randomUUID(),
    result: 'succeeded',
    correlationId: randomUUID(),
    details: { i },
    at: sql`${iso(atMs + Math.floor(i / 7))}::timestamptz + interval '123 microseconds'`,
  }));
  const ids: string[] = [];
  // Bitta INSERT'dagi parametrlar soni chegaralangan.
  for (let i = 0; i < rows.length; i += 500) {
    const inserted = await campus.db.db
      .insert(auditEvents)
      .values(rows.slice(i, i + 500))
      .returning({ id: auditEvents.id });
    ids.push(...inserted.map((r) => r.id));
  }
  return ids;
}

describe('campus link', () => {
  test('campus-join claims the hub and writes the key file with mode 0600', async () => {
    const hubId = await joinCampus();
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(keyFile, 'utf8')).toContain('PRIVATE KEY');
    expect(out.join('')).not.toContain('PRIVATE KEY');
    const list = await central.request('GET', '/api/v1/campus-hubs', { cookie: centralAdmin });
    expect(list.json.map((h: { id: string }) => h.id)).toEqual([hubId]);

    // Qayta join: kalit fayli va markaz o'zgarmaydi.
    const key = readFileSync(keyFile);
    expect(await run(['campus-join', '--token', await pairingToken()], cliEnv())).toBe(1);
    expect(readFileSync(keyFile)).toEqual(key);
    expect((await central.request('GET', '/api/v1/campus-hubs', { cookie: centralAdmin })).json).toHaveLength(1);
    expect((await link())?.hubId).toBe(hubId);
  });

  test('a sync tick pushes sites, rooms and devices to the central hub', async () => {
    const hubId = await joinCampus();
    const roomId = await seedRoom(campus.db.db, campusOrg, campusSite, '101');
    const inRoom = await seedDevice(campus.db.db, campusOrg, campusSite, makeDeviceKey().publicKey, {
      roomId,
      hostname: 'pc-01',
    });
    const loose = await seedDevice(campus.db.db, campusOrg, campusSite, makeDeviceKey().publicKey, {
      hostname: 'pc-02',
    });
    const retired = await seedDevice(campus.db.db, campusOrg, campusSite, makeDeviceKey().publicKey, {
      hostname: 'pc-03',
    });
    await campus.db.db
      .update(devices)
      .set({ retiredAt: new Date(now) })
      .where(eq(devices.id, retired));

    expect(await tick()).toBe('ok');
    const got = await detail(hubId);
    expect(got.status).toBe(200);
    expect(got.json.lastSyncAt).toBe(iso(now));
    const snap = got.json.snapshot;
    expect(snap.takenAt).toBe(iso(now));
    expect(snap.sites.map((s: { id: string }) => s.id)).toContain(campusSite);
    expect(snap.rooms).toEqual([{ id: roomId, siteId: campusSite, name: '101' }]);
    expect(snap.devices.map((d: { id: string }) => d.id).sort()).toEqual([inRoom, loose].sort());
    expect(snap.devices.find((d: { id: string }) => d.id === inRoom)).toMatchObject({
      siteId: campusSite,
      roomId,
      hostname: 'pc-01',
    });
    expect(snap.activeLessons).toBe(0);
    expect(await link()).toMatchObject({ lastSyncAt: new Date(now), lastError: null });

    // R1: oxirgi muvaffaqiyatli sinxronlash STALE_MS ichida — ok, keyin — stale.
    expect((await health()).central).toBe('ok');
    now += 180_001;
    expect((await health()).central).toBe('stale');
  });

  test('online and policy summary come from the campus state', async () => {
    const hubId = await joinCampus();
    await seedUser(campus.db.db, campusOrg, 'admin1', [{ role: 'school_admin', siteId: null }]);
    const admin = await loginAs(campus, 'admin1');
    const key = makeDeviceKey();
    const helperKey = makeDeviceKey();
    const online = await seedDevice(campus.db.db, campusOrg, campusSite, key.publicKey, {
      hostname: 'pc-01',
      helperKey,
    });
    const offline = await seedDevice(campus.db.db, campusOrg, campusSite, makeDeviceKey().publicKey, {
      hostname: 'pc-02',
    });
    const put = await campus.request('PUT', '/api/v1/policies/baseline', {
      body: { schemaVersion: 1, web: { blocked: ['a.com'] } },
      cookie: admin,
      headers: { 'if-match': '0' },
    });
    expect(put.status, JSON.stringify(put.json)).toBe(201);
    now += 1;
    const policy = await deviceRequest(campus, key, online, 'GET', '/api/v1/device/policy', undefined, now);
    const { revision, hash } = policy.json.baseline;
    now += 1;
    const receipt = await helperRequest(
      campus,
      helperKey,
      online,
      'PUT',
      '/api/v1/device/helper/policy/receipt',
      { layer: 'baseline', revision, hash, rules: { 'web.blocked': { state: 'failed', code: 'no_extension' } } },
      now,
    );
    expect(receipt.status, JSON.stringify(receipt.json)).toBe(204);
    const heartbeat = now;
    await campus.db.db
      .update(devices)
      .set({ lastHeartbeatAt: new Date(heartbeat) })
      .where(eq(devices.id, online));

    expect(await tick()).toBe('ok');
    const snapDevices = (await detail(hubId)).json.snapshot.devices;
    expect(snapDevices.find((d: { id: string }) => d.id === online)).toMatchObject({
      online: true,
      lastSeenAt: iso(heartbeat),
      policy: { applied: 0, failed: 1, unsupported: 0, pending: 0 },
    });
    expect(snapDevices.find((d: { id: string }) => d.id === offline)).toMatchObject({
      online: false,
      lastSeenAt: null,
      policy: { applied: 0, failed: 0, unsupported: 0, pending: 1 },
    });
    expect((await detail(hubId)).json).toMatchObject({ devices: { total: 2, online: 1 }, policyFailed: 1 });
  });

  test('audit reaches the central hub once and the cursor advances', async () => {
    await joinCampus();
    const ids = await seedAudit(10, now - 60_000);
    expect(await tick()).toBe('ok');
    const all = (await campus.db.db.select({ id: auditEvents.id }).from(auditEvents)).map((r) => r.id);
    expect((await centralAudit()).sort()).toEqual(all.sort());
    expect(all).toEqual(expect.arrayContaining(ids));
    const cursor = await link();
    expect(cursor?.auditCursorId).not.toBeNull();

    // Kursor siljigan: markazdagi nusxa o'chirilsa ham keyingi tick qayta yubormaydi.
    await central.db.db.delete(campusAuditEvents);
    expect(await tick()).toBe('ok');
    expect(await centralAudit()).toEqual([]);
    expect((await link())?.auditCursorId).toBe(cursor?.auditCursorId);
  });

  test('a late older row and a lost acknowledgement both converge behind the legacy cursor', async () => {
    await joinCampus();
    const first = await seedAudit(1, now - 60_000);
    expect(await tick()).toBe('ok');
    const late = await seedAudit(1, now - 80_000);
    const synced = vi
      .spyOn(campus.get<CampusLinkService>(CampusLinkService), 'synced')
      .mockRejectedValueOnce(new Error('lost acknowledgement'));
    try {
      expect(await tick()).toBe('failed');
      expect(await tick()).toBe('ok');
      const ids = (await centralAudit()).filter((id) => [...first, ...late].includes(id));
      expect(ids.sort()).toEqual([...first, ...late].sort());
    } finally {
      synced.mockRestore();
    }
  });

  test.skipIf(!process.env.TEST_DATABASE_URL)(
    'a transaction commits its older audit row after another batch was acknowledged',
    async () => {
      await joinCampus();
      const early = randomUUID();
      const later = randomUUID();
      const entry = { organizationId: campusOrg, action: 'power.request', result: 'succeeded', correlationId: early };
      await campus.db.db.transaction(async (tx) => {
        await tx.insert(auditEvents).values({ ...entry, id: early });
        await campus.db.db.insert(auditEvents).values({ ...entry, id: later });
        expect(await tick()).toBe('ok');
        const delivered = await centralAudit();
        expect(delivered).toContain(later);
        expect(delivered).not.toContain(early);
      });
      expect(await tick()).toBe('ok');
      const ids = await centralAudit();
      expect(ids).toHaveLength(3);
      expect(ids).toContain(early);
      expect(new Set(ids).size).toBe(3);
    },
  );

  test('pairing again delivers the full audit history under the new hub ID', async () => {
    const first = await joinCampus();
    const [event] = await seedAudit(1, now - 60_000);
    expect(await tick()).toBe('ok');
    expect(
      (await central.request('POST', `/api/v1/campus-hubs/${first}/revoke`, { cookie: centralAdmin })).status,
    ).toBe(200);
    await campus.db.db.delete(centralLink);
    rmSync(keyFile);
    const second = await joinCampus();
    expect(await tick()).toBe('ok');
    const hubs = await central.db.db
      .select({ hubId: campusAuditEvents.hubId })
      .from(campusAuditEvents)
      .where(eq(campusAuditEvents.id, event as string));
    expect(hubs.map((r) => r.hubId).sort()).toEqual([first, second].sort());
  });

  test('more than 500 audit rows drain over several ticks without duplicates', async () => {
    await joinCampus();
    // Join'ning o'z yozuvi (campus.service_user_created) ham bor.
    const joined = (await campus.db.db.select({ id: auditEvents.id }).from(auditEvents)).map((r) => r.id);
    expect(joined).toHaveLength(1);
    const ids = [...joined, ...(await seedAudit(1203, now - 60_000))];
    const counts: number[] = [];
    for (let i = 0; i < 4; i++) {
      expect(await tick()).toBe('ok');
      counts.push((await centralAudit()).length);
    }
    expect(counts).toEqual([500, 1000, 1204, 1204]);
    expect(new Set(await centralAudit())).toEqual(new Set(ids));
  });

  test('a full page of incompatible legacy rows stays pending without blocking newer audit', async () => {
    await joinCampus();
    // PostgreSQL bu UUID'ni saqlaydi, ammo simli shartnomada uning varianti yaroqsiz.
    await campus.db.db.insert(auditEvents).values(
      Array.from({ length: 500 }, () => ({
        organizationId: campusOrg,
        actorUserId: '11111111-1111-4111-1111-111111111111',
        action: 'auth.login',
        result: 'succeeded',
        correlationId: 'eski',
        at: new Date(now - 80_000),
      })),
    );
    const [good] = await seedAudit(1, now - 60_000);
    expect(await tick()).toBe('ok');
    expect(await centralAudit()).toContain(good);
    expect((await link())?.lastError).toContain('500 invalid audit rows pending');
    expect(
      await campus.db.db.select({ id: auditEvents.id }).from(auditEvents).where(eq(auditEvents.campusPending, true)),
    ).toHaveLength(500);
  });

  test('an audit row with a 300-character target id is truncated and does not block the cursor', async () => {
    await joinCampus();
    const [long] = await seedAudit(1, now - 60_000, { targetId: 'x'.repeat(300) });
    const [next] = await seedAudit(1, now - 50_000);
    expect(await tick()).toBe('ok');
    const rows = await central.db.db
      .select({ id: campusAuditEvents.id, targetId: campusAuditEvents.targetId })
      .from(campusAuditEvents)
      .where(inArray(campusAuditEvents.id, [long as string, next as string]));
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === long)?.targetId).toBe('x'.repeat(200));
  });

  test('a wrong central CA fails the sync and health shows stale', async () => {
    const hubId = await joinCampus();
    await seedAudit(2, now - 60_000);
    const wrong = await startTestApp({
      now: () => now,
      db: campus.db,
      campus: { centralUrl: central.origin, centralCa: (await makeCert('localhost')).cert, keyFile },
    });
    try {
      expect(await tick(wrong)).toBe('failed');
      expect(await health(wrong)).toEqual({ status: 'ok', db: 'ok', mesh: 'disabled', central: 'stale' });
      expect((await detail(hubId)).json).toMatchObject({ lastSyncAt: null, snapshot: null });
      expect(await centralAudit()).toEqual([]);
      expect(await link()).toMatchObject({ lastSyncAt: null, auditCursorId: null });
      expect((await link())?.lastError).toMatch(/certificate/i);
    } finally {
      await wrong.close();
    }
  });

  test('the central error code reaches last_error and campus-join output', async () => {
    const token = await pairingToken();
    expect(await run(['campus-join', '--token', token], cliEnv())).toBe(0);
    // Kampus binosi markazning o'z binosi bilan bir xil ID'da.
    await central.db.db.insert(sites).values({ id: campusSite, organizationId: centralOrg, name: 'Markaz binosi' });
    expect(await tick()).toBe('failed');
    expect((await link())?.lastError).toBe('central hub answered 409 conflict/site_conflict');

    // Ishlatilgan token.
    await campus.db.db.delete(centralLink);
    rmSync(keyFile);
    out.length = 0;
    expect(await run(['campus-join', '--token', token], cliEnv())).toBe(2);
    expect(out.join('')).toBe('central hub answered 401 unauthenticated\n');
  });

  test('the sync is signed with the clock read just before sending', async () => {
    const hubId = await joinCampus();
    now += 1000;
    // Snapshot tick boshidagi vaqt bilan; 40 s o'tib ketgan bo'lsa ham imzo yangi vaqt bilan oynaga tushadi.
    expect(await worker().tick(now - 40_000)).toBe('ok');
    expect((await detail(hubId)).json.lastSyncAt).toBe(iso(now));
  });

  test('a standalone hub reports central disabled and never syncs', async () => {
    const standalone = await startTestApp({ now: () => now, db: campus.db });
    try {
      expect(await tick(standalone)).toBe('disabled');
      expect(await health(standalone)).toEqual({ status: 'ok', db: 'ok', mesh: 'disabled', central: 'disabled' });
      // Sozlamasiz CLI ham markazga chiqmaydi.
      expect(await run(['campus-join', '--token', await pairingToken()], cliEnv(false))).toBe(1);
      expect(() => statSync(keyFile)).toThrow();
      expect(await link()).toBeUndefined();
      expect((await central.request('GET', '/api/v1/campus-hubs', { cookie: centralAdmin })).json).toEqual([]);
    } finally {
      await standalone.close();
    }
  });

  test('the snapshot never contains thumbnails or session data', async () => {
    const hubId = await joinCampus();
    await seedDevice(campus.db.db, campusOrg, campusSite, makeDeviceKey().publicKey);
    expect(await tick()).toBe('ok');
    const snap = (await detail(hubId)).json.snapshot;
    const top = ['activeLessons', 'devices', 'hubVersion', 'rooms', 'sites', 'takenAt'];
    const device = ['helperVersion', 'hostname', 'id', 'lastSeenAt', 'online', 'os', 'policy', 'roomId', 'siteId'];
    expect(Object.keys(campusSnapshotSchema.shape).sort()).toEqual(top);
    expect(Object.keys(campusSnapshotSchema.shape.devices.element.shape).sort()).toEqual(device);
    expect(Object.keys(snap).sort()).toEqual(top);
    for (const d of snap.devices) expect(Object.keys(d).sort()).toEqual(device);
    expect(JSON.stringify(snap)).not.toMatch(/thumbnail|session|token|password|key/i);
  });

  test('a site name of 300 characters still syncs', async () => {
    const hubId = await joinCampus();
    await campus.db.db
      .update(sites)
      .set({ name: 'x'.repeat(300) })
      .where(eq(sites.id, campusSite));
    expect(await tick()).toBe('ok');
    const snap = (await detail(hubId)).json.snapshot;
    expect(snap.sites.find((s: { id: string }) => s.id === campusSite)?.name).toBe('x'.repeat(200));
    expect((await link())?.lastError).toBeNull();
  });

  test('101 sites and 2001 rooms still sync, truncated and noted', async () => {
    const hubId = await joinCampus();
    // seedOrg'ning ikki binosi bilan 101 ta; nom tartibida oxirgisi ('Kampus 2 bino B') tashlanadi.
    await campus.db.db.insert(sites).values(
      Array.from({ length: 99 }, (_, i) => ({
        organizationId: campusOrg,
        name: `Bino ${String(i).padStart(3, '0')}`,
      })),
    );
    const roomIds = (
      await campus.db.db
        .insert(rooms)
        .values(
          Array.from({ length: 2001 }, (_, i) => ({
            organizationId: campusOrg,
            siteId: campusSite,
            name: `r${String(i).padStart(4, '0')}`,
          })),
        )
        .returning({ id: rooms.id, name: rooms.name })
    ).sort((a, b) => a.name.localeCompare(b.name));
    const first = roomIds[0]?.id as string;
    const last = roomIds[2000]?.id as string;
    const inFirst = await seedDevice(campus.db.db, campusOrg, campusSite, makeDeviceKey().publicKey, { roomId: first });
    await seedDevice(campus.db.db, campusOrg, campusSite, makeDeviceKey().publicKey, { roomId: last });
    await seedDevice(campus.db.db, campusOrg, campusOtherSite, makeDeviceKey().publicKey);

    expect(await tick()).toBe('ok');
    const snap = (await detail(hubId)).json.snapshot;
    expect(snap.sites).toHaveLength(100);
    expect(snap.sites.map((s: { id: string }) => s.id)).not.toContain(campusOtherSite);
    expect(snap.rooms).toHaveLength(2000);
    expect(snap.rooms.map((r: { id: string }) => r.id)).not.toContain(last);
    expect(snap.devices.map((d: { id: string }) => d.id)).toEqual([inFirst]);
    expect((await link())?.lastError).toBe(
      'sites left out: 1 (snapshot limit 100); rooms left out: 1 (snapshot limit 2000); devices left out: 2 (snapshot limit 5000)',
    );
  });

  test('more than 5000 devices keep the most recently active 5000', async () => {
    const hubId = await joinCampus();
    const rows = Array.from({ length: 5001 }, (_, i) => {
      const der = randomBytes(44);
      return {
        organizationId: campusOrg,
        siteId: campusSite,
        hostname: `pc-${i}`,
        publicKey: der,
        keyFingerprint: createHash('sha256').update(der).digest('hex'),
        // Birinchisi hech qachon heartbeat yubormagan — u tashlanadi.
        lastHeartbeatAt: i === 0 ? null : new Date(now - i * 1000),
      };
    });
    const ids: string[] = [];
    for (let i = 0; i < rows.length; i += 1000) {
      const inserted = await campus.db.db
        .insert(devices)
        .values(rows.slice(i, i + 1000))
        .returning({ id: devices.id });
      ids.push(...inserted.map((r) => r.id));
    }
    expect(await tick()).toBe('ok');
    const snap = (await detail(hubId)).json.snapshot;
    expect(snap.devices).toHaveLength(5000);
    expect(snap.devices.map((d: { id: string }) => d.id)).not.toContain(ids[0]);
    expect((await link())?.lastError).toContain('devices left out: 1');
  });
});

describe('campus config', () => {
  test('CENTRAL_URL needs the central CA and the key file path', () => {
    const problems: string[] = [];
    expect(loadCampusConfig({}, problems)).toBeNull();
    expect(problems).toEqual([]);

    const ca = joinPath(dir, 'central-ca.pem');
    writeFileSync(ca, 'CA\n');
    expect(
      loadCampusConfig(
        { CENTRAL_URL: 'https://central.uni.lan', CENTRAL_CA_FILE: ca, CAMPUS_KEY_FILE: '/data/campus.key' },
        problems,
      ),
    ).toEqual({ centralUrl: 'https://central.uni.lan', centralCa: 'CA', keyFile: '/data/campus.key' });
    expect(problems).toEqual([]);

    loadCampusConfig({ CENTRAL_URL: 'http://central.uni.lan/x' }, problems);
    expect(problems).toEqual([
      'CENTRAL_URL must be an https origin without a path',
      'CENTRAL_CA_FILE is required when CENTRAL_URL is set',
      'CAMPUS_KEY_FILE is required when CENTRAL_URL is set',
    ]);
  });
});
