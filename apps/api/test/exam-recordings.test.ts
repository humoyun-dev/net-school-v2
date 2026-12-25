import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXAM_CONFIRM_MS, examRecordingListSchema } from '@netschool/contracts';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { API_CONFIG, type ApiConfig } from '../src/config/config.ts';
import { auditEvents, deviceRecordings, devices, lessonRecordings } from '../src/db/schema.ts';
import { RecordingsService } from '../src/modules/recordings/recordings.service.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { setCapabilities, setHeartbeat } from './support/caps.ts';
import { type DeviceKey, deviceRequest, makeDeviceKey, seedDevice, signingInput } from './support/device.ts';
import { startLesson } from './support/lesson.ts';
import { loginAs } from './support/login.ts';
import { seedOrg, seedRoom, seedUser } from './support/seed.ts';

const dir = mkdtempSync(join(tmpdir(), 'ns-exam-'));
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

let now = 1_820_000_000_000;
let app: TestApp;
let orgId: string;
let siteId: string;
let otherSiteId: string;
let roomId: string;
let teacher: string;
let admin: string;
let itSupport: string;
let adminB: string;
let pc: { id: string; key: DeviceKey };

beforeAll(async () => {
  app = await startTestApp({
    now: () => now,
    recordings: { captureEnabled: true, dir, maxSegmentBytes: 5000, quotaBytes: 50_000, retentionDays: 7 },
  });
});
beforeEach(async () => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  now += 3_600_000;
  await app.db.reset();
  ({ orgId, siteId, otherSiteId } = await seedOrg(app.db.db));
  roomId = await seedRoom(app.db.db, orgId, siteId, '101');
  await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
  await seedUser(app.db.db, orgId, 'admin1', [{ role: 'school_admin', siteId }]);
  await seedUser(app.db.db, orgId, 'adminB', [{ role: 'school_admin', siteId: otherSiteId }]);
  await seedUser(app.db.db, orgId, 'it1', [{ role: 'it_support', siteId }]);
  teacher = await loginAs(app, 'teacher1');
  admin = await loginAs(app, 'admin1');
  adminB = await loginAs(app, 'adminB');
  itSupport = await loginAs(app, 'it1');
  const key = makeDeviceKey();
  const id = await seedDevice(app.db.db, orgId, siteId, key.publicKey, { roomId, hostname: 'pc-01' });
  await setCapabilities(app.db.db, orgId, id, {});
  await setHeartbeat(app.db.db, id, now);
  pc = { id, key };
  // Ikkinchi qurilma (tasdiq soni sinovi uchun) — faqat site qamrovida topiladi, nomi bilan ishlatilmaydi.
  await seedDevice(app.db.db, orgId, siteId, makeDeviceKey().publicKey, { roomId, hostname: 'pc-02' });
});
afterAll(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});

const asDevice = (method: string, path: string, body?: unknown) => {
  now += 1;
  return deviceRequest(app, pc.key, pc.id, method, path, body, now);
};
const heartbeat = (recording = true) =>
  asDevice('POST', `/api/v1/device/heartbeat${recording ? '?recording=visible-lesson' : ''}`, {});
const examPost = (cookie: string, body: unknown) => app.request('POST', '/api/v1/exam-recordings', { cookie, body });
const examList = (cookie: string) => app.request('GET', '/api/v1/exam-recordings', { cookie });
const enablePc = () => examPost(admin, { scope: { kind: 'devices', deviceIds: [pc.id] }, enabled: true });
const disablePc = () => examPost(admin, { scope: { kind: 'devices', deviceIds: [pc.id] }, enabled: false });
const windows = () => app.db.db.select().from(deviceRecordings).orderBy(deviceRecordings.enabledAt);

function putContent(id: string, body: Buffer): Promise<number> {
  now += 1;
  const path = `/api/v1/device/recordings/${id}/content`;
  const url = new URL(app.origin);
  const headers = {
    'content-type': 'application/octet-stream',
    'x-ns-device-id': pc.id,
    'x-ns-timestamp': String(now),
    'x-ns-signature': pc.key.sign(signingInput('PUT', path, now, '')),
    'content-length': String(body.length),
  };
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      { host: '127.0.0.1', port: url.port, servername: 'localhost', ca: app.ca, method: 'PUT', path, headers },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const declareExam = (startedAt: number, seq = 0, body = randomBytes(200), durationMs = 1) =>
  asDevice('POST', '/api/v1/device/recordings', {
    captureMode: 'exam',
    seq,
    startedAt: new Date(startedAt).toISOString(),
    durationMs,
    size: body.length,
    sha256: sha(body),
  });

describe('exam recording heartbeat lease', () => {
  test('top-level lease only when a device_recordings row exists and the client records', async () => {
    expect((await heartbeat()).json.recordingLease).toBeUndefined();
    expect((await enablePc()).json).toEqual({ enabled: true, devices: 1 });
    const on = await heartbeat();
    expect(on.json.lesson).toBeNull();
    expect(on.json.recordingLease).toMatchObject({
      segmentSeconds: 10,
      fps: 2,
      maxWidth: 1920,
      bitrateKbps: 600,
      leaseMs: 20_000,
      startedAt: (await windows())[0]?.enabledAt.toISOString(),
    });
    // Eski/indikatorsiz klient (recording bayrog'isiz) lease olmaydi.
    expect((await heartbeat(false)).json.recordingLease).toBeUndefined();
  });

  test('exam lease is issued alongside an active lesson lease', async () => {
    await enablePc();
    await startLesson(app, teacher, roomId, { recordingAuthorized: true });
    const hb = await heartbeat();
    expect(hb.json.lesson.recordingLease).toMatchObject({ segmentSeconds: 10 });
    expect(hb.json.recordingLease).toMatchObject({ segmentSeconds: 10 });
  });
});

describe('exam recording segment declare', () => {
  test('authorized lessonless segment vs scope_denied', async () => {
    const enabledAt = now;
    await enablePc();
    now += 5_000;
    // Ruxsat yo'q: enabled_at dan 30 s (soat farqi bardoshi) dan ham oldin boshlangan.
    expect((await declareExam(enabledAt - 30_001, 1)).status).toBe(403);
    const ok = await declareExam(enabledAt, 0);
    expect(ok.status).toBe(201);
    const [row] = await app.db.db.select().from(lessonRecordings);
    expect(row).toMatchObject({ id: ok.json.id, lessonId: null, deviceId: pc.id, seq: 0, status: 'pending' });
    // Idempotent qayta e'lon.
    expect((await declareExam(enabledAt, 0)).json.id).toBe(ok.json.id);
    const body = randomBytes(200);
    const declared = await declareExam(enabledAt, 2, body);
    expect(await putContent(declared.json.id, body)).toBe(204);
    expect(existsSync(join(dir, declared.json.id))).toBe(true);
  });

  test('declare is denied when exam recording was never on for the device', async () => {
    expect((await declareExam(now - 1, 0)).status).toBe(403);
  });

  // Ilgari o'chirish qatorni o'chirar, qayta yoqish esa `enabled_at`ni surar edi: hub 403 berar, kompyuter bo'lakni o'chirar edi.
  test('pieces that began inside any window are accepted after Stop, and pieces begun after Stop are not', async () => {
    const first = now;
    await enablePc();
    now += 60_000;
    const stopped = now;
    await disablePc();
    now += 60_000;
    const second = now;
    await enablePc();
    now += 60_000;
    await disablePc();
    now += 60_000;
    const body = randomBytes(200);
    // To'xtatish paytida ochiq turgan bo'lak (boshi oynada, oxiri undan keyin): e'lon va baytlar.
    const open = await declareExam(stopped - 1000, 1, body, 30_000);
    expect(open.status).toBe(201);
    expect(await putContent(open.json.id, body)).toBe(204);
    // Yuborilmay qolgan eskilar: ikkala oynaning birinchi va oxirgi lahzasi.
    expect((await declareExam(first, 2)).status).toBe(201);
    expect((await declareExam(stopped, 3)).status).toBe(201);
    expect((await declareExam(second, 4)).status).toBe(201);
    // Oynadan oldin, oynalar orasida va oxirgi to'xtatishdan keyin boshlanganlari.
    expect((await declareExam(first - 30_001, 5)).status).toBe(403);
    expect((await declareExam(stopped + 1, 6)).status).toBe(403);
    expect((await declareExam(second - 30_001, 7)).status).toBe(403);
    expect((await declareExam(second + 60_001, 8)).status).toBe(403);
  });

  test('a PC clock up to 30 seconds ahead of or behind the hub does not lose its piece', async () => {
    const enabledAt = now;
    await enablePc();
    expect((await declareExam(enabledAt - 30_000, 2)).status).toBe(201);
    // declareExam soatni 1 ms suradi: tugash hub vaqtidan aynan 30 s va 30 s + 1 ms keyin.
    expect((await declareExam(now + 1, 0, randomBytes(200), 30_000)).status).toBe(201);
    expect((await declareExam(now + 1, 1, randomBytes(200), 30_001)).status).toBe(403);
  });
});

describe('exam recording admin toggle + list', () => {
  test('enable, list, disable', async () => {
    expect((await enablePc()).json).toEqual({ enabled: true, devices: 1 });
    const listed = examRecordingListSchema.parse((await examList(admin)).json);
    expect(listed.devices).toHaveLength(1);
    expect(listed.devices[0]).toMatchObject({ deviceId: pc.id, hostname: 'pc-01', siteId });
    const off = await disablePc();
    expect(off.json).toEqual({ enabled: false, devices: 1 });
    expect((await examList(admin)).json.devices).toHaveLength(0);
    const audit = (await app.db.db.select().from(auditEvents)).filter((e) => e.action === 'recording.exam');
    expect(audit).toHaveLength(2);
  });

  test('enabling a wider scope keeps the window that is already open', async () => {
    const enabledAt = now;
    await enablePc();
    now += 60_000;
    const scope = { kind: 'sites', siteIds: [siteId] };
    expect((await examPost(admin, { scope, enabled: true, confirmDeviceCount: 2 })).json.devices).toBe(2);
    const rows = await windows();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.deviceId === pc.id)?.enabledAt.getTime()).toBe(enabledAt);
    expect((await declareExam(enabledAt, 0)).status).toBe(201);
  });

  test('stop closes the window instead of deleting it, and on/off/on in one millisecond ends up on', async () => {
    for (const press of [enablePc, disablePc, enablePc]) expect((await press()).status).toBe(200);
    expect(await windows()).toMatchObject([{ deviceId: pc.id, disabledAt: null }]);
    now += 1000;
    await disablePc();
    expect(await windows()).toMatchObject([{ deviceId: pc.id, disabledAt: new Date(now) }]);
    now += 1000;
    await enablePc();
    expect((await windows()).map((w) => w.disabledAt?.getTime() ?? null)).toEqual([now - 1000, null]);
    expect((await examList(admin)).json.devices).toMatchObject([{ enabledAt: new Date(now).toISOString() }]);
  });

  test('an administrator pressing while another is still being served joins the same window', async () => {
    const enabledAt = new Date(now - 1000);
    let press: ReturnType<typeof enablePc> | undefined;
    await app.db.db.transaction(async (tx) => {
      await tx.select().from(devices).where(eq(devices.id, pc.id)).for('update');
      await tx
        .insert(deviceRecordings)
        .values({ deviceId: pc.id, organizationId: orgId, siteId, enabledAt, enabledBy: randomUUID() });
      press = enablePc();
      // Haqiqiy PostgreSQL'da ikkinchi so'rov shu orada qurilma qulfiga yetib keladi.
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect((await press)?.status).toBe(200);
    expect(await windows()).toMatchObject([{ enabledAt, disabledAt: null }]);
  });

  test('with capture disabled on the hub Start is refused and Stop still works', async () => {
    await enablePc();
    const store = app.get<ApiConfig>(API_CONFIG).recordings;
    if (!store) throw new Error('recording fixture missing');
    store.captureEnabled = false;
    try {
      const on = await enablePc();
      expect([on.status, on.json.error.code]).toEqual([409, 'capability_unavailable']);
      expect((await disablePc()).status).toBe(200);
    } finally {
      store.captureEnabled = true;
    }
    expect(await windows()).toMatchObject([{ disabledAt: new Date(now) }]);
  });

  test('a retired PC leaves the list', async () => {
    await enablePc();
    await app.db.db
      .update(devices)
      .set({ retiredAt: new Date(now) })
      .where(eq(devices.id, pc.id));
    expect((await examList(admin)).json.devices).toEqual([]);
  });

  test('state tells whether video of this window really reaches the hub', async () => {
    const state = async () => examRecordingListSchema.parse((await examList(admin)).json).devices[0]?.state;
    const piece = (seq: number, endedAt: number, status = 'ready', createdAt = endedAt) =>
      app.db.db.insert(lessonRecordings).values({
        id: randomUUID(),
        organizationId: orgId,
        siteId,
        lessonId: null,
        deviceId: pc.id,
        seq,
        startedAt: new Date(endedAt - 60_000),
        durationMs: 60_000,
        size: 1,
        sha256: 'a'.repeat(64),
        status,
        createdAt: new Date(createdAt),
      });
    const enabledAt = now;
    await enablePc();
    await piece(0, enabledAt + 59_999); // oynadan oldin boshlangan
    await piece(1, enabledAt + EXAM_CONFIRM_MS, 'pending');
    now = enabledAt + EXAM_CONFIRM_MS;
    expect(await state()).toBe('starting');
    now += 1;
    expect(await state()).toBe('silent');
    now += 60_000;
    await piece(2, now - EXAM_CONFIRM_MS);
    expect(await state()).toBe('recording');
    now += 1;
    expect(await state()).toBe('silent');
    await piece(9, now - EXAM_CONFIRM_MS - 1, 'ready', now); // uzilishdan keyin kelayotgan zaxira
    expect(await state()).toBe('recording');
    await piece(3, now);
    expect(await state()).toBe('recording');
  });

  test('every Start–Stop is its own exam with the exact span of its video', async () => {
    const body = randomBytes(200);
    const add = async (startedAt: number, seq: number, durationMs: number) =>
      putContent((await declareExam(startedAt, seq, body, durationMs)).json.id, body);
    const iso = (at: number) => new Date(at).toISOString();
    const one = now;
    await enablePc();
    now += 200_000;
    expect(await add(one + 1000, 0, 60_000)).toBe(204);
    expect(await add(one + 61_000, 1, 30_000)).toBe(204);
    const stopped = now;
    await disablePc();
    now += 1000;
    const two = now;
    await enablePc();
    const { exams } = examRecordingListSchema.parse((await examList(admin)).json);
    const video = { deviceId: pc.id, hostname: 'pc-01', from: iso(one + 1000), to: iso(one + 91_000) };
    expect(exams).toEqual([{ startedAt: iso(one), endedAt: iso(stopped), devices: [video] }]);
    now += 60_000;
    // Qayta yoqilishidan sal oldin boshlangan bo'lak ham qabul qilinadi: yangi imtihonda ko'rinadi, eskisida emas.
    expect(await add(two - 500, 3, 400)).toBe(204);
    expect(await add(two, 2, 5000)).toBe(204);
    const later = examRecordingListSchema.parse((await examList(admin)).json).exams;
    expect(later.map((e) => [e.startedAt, e.endedAt])).toEqual([
      [iso(two), null],
      [iso(one), iso(stopped)],
    ]);
    expect(later[0]?.devices).toEqual([{ ...video, from: iso(two - 500), to: iso(two + 5000) }]);
    expect(later[1]?.devices).toEqual([video]);
    expect((await examList(adminB)).json.exams).toEqual([]);
    expect((await examList(teacher)).json.exams).toEqual([]);
  });

  test('purge forgets a closed window after the retention and keeps open ones', async () => {
    await enablePc();
    now += 1000;
    await disablePc();
    const closedAt = now;
    now += 1000;
    await enablePc();
    const service = app.get<RecordingsService>(RecordingsService);
    await service.purge(closedAt + 7 * 86_400_000);
    expect(await windows()).toHaveLength(2);
    await service.purge(closedAt + 7 * 86_400_000 + 1);
    expect(await windows()).toMatchObject([{ disabledAt: null }]);
  });

  test('multi-device scope needs an exact confirm count (409)', async () => {
    const scope = { kind: 'sites', siteIds: [siteId] };
    expect((await examPost(admin, { scope, enabled: true })).status).toBe(409);
    expect((await examPost(admin, { scope, enabled: true, confirmDeviceCount: 1 })).status).toBe(409);
    const ok = await examPost(admin, { scope, enabled: true, confirmDeviceCount: 2 });
    expect(ok.json).toEqual({ enabled: true, devices: 2 });
    expect(await app.db.db.select().from(deviceRecordings)).toHaveLength(2);
  });

  test('permission: teacher denied, it_support allowed, cross-site denied', async () => {
    expect((await examPost(teacher, { scope: { kind: 'devices', deviceIds: [pc.id] }, enabled: true })).status).toBe(
      403,
    );
    expect((await examPost(itSupport, { scope: { kind: 'devices', deviceIds: [pc.id] }, enabled: true })).json).toEqual(
      {
        enabled: true,
        devices: 1,
      },
    );
    // Boshqa bino admini bu qurilmani ko'ra olmaydi/boshqara olmaydi.
    expect((await examPost(adminB, { scope: { kind: 'devices', deviceIds: [pc.id] }, enabled: true })).status).toBe(
      403,
    );
    expect((await examList(adminB)).json.devices).toHaveLength(0);
  });
});
