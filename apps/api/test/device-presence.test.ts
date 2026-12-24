import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { auditEvents, deviceCapabilities, devices } from '../src/db/schema.ts';
import { ThumbnailWatch } from '../src/modules/thumbnails/thumbnail-watch.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { type DeviceKey, deviceRequest, makeDeviceKey, seedDevice, seedExamWindow } from './support/device.ts';
import { endLesson, startLesson } from './support/lesson.ts';
import { loginAs } from './support/login.ts';
import { seedOrg, seedRoom, seedUser } from './support/seed.ts';

let now = 1_800_000_000_000;
let app: TestApp;
let orgId: string;
let siteId: string;
let key: DeviceKey;
let deviceId: string;

const report = {
  protocolVersion: 1,
  os: 'macos',
  architecture: 'arm64',
  desktopSession: 'macos',
  capabilities: {
    'screen.view': { state: 'requires_permission', provider: 'screen_recording' },
    'classroom.overlay': { state: 'available', enforcement: 'soft' },
  },
};

beforeAll(async () => {
  app = await startTestApp({ now: () => now });
});
beforeEach(async () => {
  await app.db.reset();
  ({ orgId, siteId } = await seedOrg(app.db.db));
  key = makeDeviceKey();
  deviceId = await seedDevice(app.db.db, orgId, siteId, key.publicKey);
});
afterAll(async () => {
  await app?.close();
});

const send = (method: string, path: string, body: unknown) => {
  now += 1; // har so'rov yangi timestamp bilan
  return deviceRequest(app, key, deviceId, method, path, body, now);
};
const changes = () => app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'device.capabilities_changed'));

describe('device presence', () => {
  test('heartbeat updates last seen', async () => {
    const res = await send('POST', '/api/v1/device/heartbeat', {});
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      heartbeatIntervalSeconds: 10,
      lesson: null,
      policy: { baseline: { org: 0, site: 0 }, lesson: null },
    });
    const [row] = await app.db.db.select().from(devices).where(eq(devices.id, deviceId));
    expect(row?.lastHeartbeatAt?.getTime()).toBe(now);
    expect((await send('POST', '/api/v1/device/heartbeat', { extra: 1 })).status).toBe(400);
  });

  test('heartbeat tells a lesson device to send thumbnails', async () => {
    const roomId = await seedRoom(app.db.db, orgId, siteId, '101');
    await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
    const teacher = await loginAs(app, 'teacher1');
    const k = makeDeviceKey();
    const id = await seedDevice(app.db.db, orgId, siteId, k.publicKey, { roomId });
    const beat = () => {
      now += 1;
      return deviceRequest(app, k, id, 'POST', '/api/v1/device/heartbeat', {}, now);
    };
    expect((await beat()).json.lesson).toBeNull();
    const lessonId = (await startLesson(app, teacher, roomId)).json.id;
    const res = await beat();
    expect(res.json.lesson).toMatchObject({
      id: lessonId,
      thumbnails: { intervalMs: 1000, maxWidth: 480 },
      helpRequest: null,
    });
    await endLesson(app, teacher, lessonId);
    expect((await beat()).json).toEqual({
      heartbeatIntervalSeconds: 10,
      lesson: null,
      policy: { baseline: { org: 0, site: 0 }, lesson: null },
    });
  });

  test('heartbeat asks a watched device for thumbnails and stops after the last viewer leaves', async () => {
    const watch = app.get<ThumbnailWatch>(ThumbnailWatch);
    const beat = () => send('POST', '/api/v1/device/heartbeat', {});
    expect((await beat()).json.thumbnails).toBeUndefined();
    const first = watch.watch([deviceId]);
    const second = watch.watch([deviceId]);
    expect((await beat()).json).toMatchObject({ lesson: null, thumbnails: { intervalMs: 1000, maxWidth: 480 } });
    first();
    first(); // qaytgan funksiya bir marta ishlaydi
    expect((await beat()).json.thumbnails).toBeDefined();
    second();
    expect((await beat()).json.thumbnails).toBeUndefined();
  });

  test('a watched lesson device gets only the lesson directive', async () => {
    const roomId = await seedRoom(app.db.db, orgId, siteId, '101');
    await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
    const teacher = await loginAs(app, 'teacher1');
    const k = makeDeviceKey();
    const id = await seedDevice(app.db.db, orgId, siteId, k.publicKey, { roomId });
    const release = app.get<ThumbnailWatch>(ThumbnailWatch).watch([id]);
    await startLesson(app, teacher, roomId);
    now += 1;
    const res = await deviceRequest(app, k, id, 'POST', '/api/v1/device/heartbeat', {}, now);
    expect(res.json.thumbnails).toBeUndefined();
    expect(res.json.lesson.thumbnails).toEqual({ intervalMs: 1000, maxWidth: 480 });
    release();
  });

  test('capability change is stored and audited once', async () => {
    expect((await send('PUT', '/api/v1/device/capabilities', report)).status).toBe(204);
    const granted = {
      ...report,
      capabilities: { ...report.capabilities, 'screen.view': { state: 'available', provider: 'screen_recording' } },
    };
    expect((await send('PUT', '/api/v1/device/capabilities', granted)).status).toBe(204);
    const [row] = await app.db.db.select().from(deviceCapabilities);
    expect(row?.report).toEqual(granted);
    expect(row?.reportedAt.getTime()).toBe(now);
    const audits = await changes();
    expect(audits).toHaveLength(2);
    expect(audits.map((a) => (a.details as { changed: string[] }).changed)).toContainEqual(['screen.view']);
    expect(audits.every((a) => a.organizationId === orgId && a.targetId === deviceId && a.actorUserId === null)).toBe(
      true,
    );
  });

  test('identical capability report is not audited', async () => {
    // jsonb kalit tartibini o'zgartiradi; taqqoslash tartibga bog'liq bo'lmasligi kerak.
    await app.db.db.insert(deviceCapabilities).values({
      deviceId,
      organizationId: orgId,
      report: { ...report, capabilities: Object.fromEntries(Object.entries(report.capabilities).reverse()) },
      reportedAt: new Date(now - 60_000),
    });
    expect((await send('PUT', '/api/v1/device/capabilities', report)).status).toBe(204);
    expect(await changes()).toHaveLength(0);
    const [row] = await app.db.db.select().from(deviceCapabilities);
    expect(row?.reportedAt.getTime()).toBe(now);
  });

  test('invalid capability report is 400 and changes nothing', async () => {
    const bad = { ...report, capabilities: { 'screen.view': { state: 'maybe' } } };
    const res = await send('PUT', '/api/v1/device/capabilities', bad);
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe('validation_failed');
    expect(await app.db.db.select().from(deviceCapabilities)).toHaveLength(0);
    expect(await changes()).toHaveLength(0);
  });
});

// Ekran yozuvi yo'riqnomasi: faqat faol darsda va config.recordings bor bo'lsa beriladi.
describe('heartbeat recording directive', () => {
  let recApp: TestApp;
  let dir: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ns-presence-rec-'));
    recApp = await startTestApp({
      now: () => now,
      recordings: { captureEnabled: true, dir, maxSegmentBytes: 5000, quotaBytes: 12_000, retentionDays: 7 },
    });
  });
  afterAll(async () => {
    await recApp?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Xona, o'qituvchi va qurilma tayyorlab, dars boshlanmagan holda heartbeat funksiyasini qaytaradi.
  const setup = async (a: TestApp) => {
    await a.db.reset();
    const org = await seedOrg(a.db.db);
    const roomId = await seedRoom(a.db.db, org.orgId, org.siteId, '101');
    await seedUser(a.db.db, org.orgId, 'teacher1', [{ role: 'teacher', siteId: org.siteId }], { roomIds: [roomId] });
    const teacher = await loginAs(a, 'teacher1');
    const k = makeDeviceKey();
    const id = await seedDevice(a.db.db, org.orgId, org.siteId, k.publicKey, { roomId });
    const beat = (visible = true) => {
      now += 1;
      return deviceRequest(
        a,
        k,
        id,
        'POST',
        visible ? '/api/v1/device/heartbeat?recording=visible-lesson' : '/api/v1/device/heartbeat',
        {},
        now,
      );
    };
    return { teacher, roomId, beat, id, org };
  };

  test('active lesson with recordings configured carries the directive', async () => {
    const { teacher, roomId, beat } = await setup(recApp);
    await startLesson(recApp, teacher, roomId, { recordingAuthorized: true });
    const legacy = (await beat(false)).json;
    expect(legacy.lesson.recordingLease ?? legacy.lesson.recording ?? legacy.recording).toBeUndefined();
    expect((await beat()).json.lesson.recordingLease).toMatchObject({
      leaseMs: 20_000,
      segmentSeconds: 10,
      fps: 2,
      maxWidth: 1920,
      bitrateKbps: 600,
    });
  });

  test('active lesson without recordings configured gets recording null', async () => {
    const { teacher, roomId, beat } = await setup(app);
    await startLesson(app, teacher, roomId);
    expect((await beat()).json.lesson.recordingLease).toBeUndefined();
  });

  test('no lesson means no lesson object and no top-level recording directive', async () => {
    const { beat } = await setup(recApp);
    const res = await beat();
    expect(res.json.lesson).toBeNull();
    expect(res.json.recording ?? res.json.recordingLease).toBeUndefined();
  });

  test('only an open exam window carries the lessonless directive', async () => {
    const { beat, id, org } = await setup(recApp);
    await seedExamWindow(recApp.db.db, org.orgId, org.siteId, id, now - 2_000, now - 1_000);
    expect((await beat()).json.recordingLease).toBeUndefined();
    await seedExamWindow(recApp.db.db, org.orgId, org.siteId, id, now);
    expect((await beat()).json.recordingLease).toMatchObject({ leaseMs: 20_000, segmentSeconds: 60 });
  });

  test('no lesson and recordings not configured means no recording directive', async () => {
    const { beat } = await setup(app);
    expect((await beat()).json.recording).toBeUndefined();
  });
});
