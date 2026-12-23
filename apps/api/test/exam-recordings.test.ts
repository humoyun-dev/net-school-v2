import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { examRecordingListSchema } from '@netschool/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { auditEvents, deviceRecordings, lessonRecordings } from '../src/db/schema.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { setCapabilities, setHeartbeat } from './support/caps.ts';
import { type DeviceKey, deviceRequest, makeDeviceKey, seedDevice, signingInput } from './support/device.ts';
import { startLesson } from './support/lesson.ts';
import { loginAs } from './support/login.ts';
import { seedOrg, seedRoom, seedUser } from './support/seed.ts';

const dir = mkdtempSync(join(tmpdir(), 'ns-exam-'));
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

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

const declareExam = (startedAt: number, seq = 0, body = randomBytes(200)) =>
  asDevice('POST', '/api/v1/device/recordings', {
    captureMode: 'exam',
    seq,
    startedAt: new Date(startedAt).toISOString(),
    durationMs: 1,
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
      segmentSeconds: 60,
      fps: 2,
      maxWidth: 1920,
      bitrateKbps: 600,
      leaseMs: 20_000,
    });
    // Eski/indikatorsiz klient (recording bayrog'isiz) lease olmaydi.
    expect((await heartbeat(false)).json.recordingLease).toBeUndefined();
  });

  test('exam lease is issued alongside an active lesson lease', async () => {
    await enablePc();
    await startLesson(app, teacher, roomId, { recordingAuthorized: true });
    const hb = await heartbeat();
    expect(hb.json.lesson.recordingLease).toMatchObject({ segmentSeconds: 10 });
    expect(hb.json.recordingLease).toMatchObject({ segmentSeconds: 60 });
  });
});

describe('exam recording segment declare', () => {
  test('authorized lessonless segment vs scope_denied', async () => {
    const enabledAt = now;
    await enablePc();
    now += 5_000;
    // Ruxsat yo'q: enabled_at dan oldin boshlangan.
    expect((await declareExam(enabledAt - 1_000, 1)).status).toBe(403);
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

  test('declare is denied when exam recording is off for the device', async () => {
    expect((await declareExam(now - 1, 0)).status).toBe(403);
  });
});

describe('exam recording admin toggle + list', () => {
  test('enable, list, disable', async () => {
    expect((await enablePc()).json).toEqual({ enabled: true, devices: 1 });
    const listed = examRecordingListSchema.parse((await examList(admin)).json);
    expect(listed.devices).toHaveLength(1);
    expect(listed.devices[0]).toMatchObject({ deviceId: pc.id, hostname: 'pc-01', siteId });
    const off = await examPost(admin, { scope: { kind: 'devices', deviceIds: [pc.id] }, enabled: false });
    expect(off.json).toEqual({ enabled: false, devices: 1 });
    expect((await examList(admin)).json.devices).toHaveLength(0);
    const audit = (await app.db.db.select().from(auditEvents)).filter((e) => e.action === 'recording.exam');
    expect(audit).toHaveLength(2);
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

describe('exam recording merge', () => {
  // Tayyor darssiz segment qatori + diskdagi bayt.
  const seedSegment = async (seq: number, startedAt: number, data: Buffer) => {
    const id = randomUUID();
    await app.db.db.insert(lessonRecordings).values({
      id,
      organizationId: orgId,
      siteId,
      lessonId: null,
      deviceId: pc.id,
      seq,
      startedAt: new Date(startedAt),
      durationMs: 200,
      size: data.length,
      sha256: sha(data),
      status: 'ready',
      createdAt: new Date(now),
    });
    writeFileSync(join(dir, id), data);
  };
  const mergeUrl = (from: number, to: number) =>
    `/api/v1/devices/${pc.id}/recording.mp4?from=${new Date(from).toISOString()}&to=${new Date(to).toISOString()}`;

  test.runIf(hasFfmpeg)('merges ready segments into one mp4 (stream copy)', async () => {
    const at = now;
    for (const seq of [0, 1]) {
      const tmp = join(dir, `src-${seq}.mp4`);
      const r = spawnSync('ffmpeg', [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=0.2:size=128x96:rate=5',
        '-pix_fmt',
        'yuv420p',
        tmp,
      ]);
      expect(r.status).toBe(0);
      const data = readFileSync(tmp);
      rmSync(tmp);
      await seedSegment(seq, at + seq, data);
    }
    const res = await app.request('GET', mergeUrl(at - 1, at + 10_000), { cookie: admin });
    expect(res.status).toBe(200);
  });

  test('invalid or unmergeable segments return 500 internal', async () => {
    const at = now;
    await seedSegment(0, at, Buffer.from('not-a-video'));
    await seedSegment(1, at + 1, Buffer.from('still-not'));
    const res = await app.request('GET', mergeUrl(at - 1, at + 10_000), { cookie: admin });
    expect(res.status).toBe(500);
    expect(res.json.error.code).toBe('internal');
  });

  test('404 when there are no segments in range', async () => {
    const res = await app.request('GET', mergeUrl(now, now + 1000), { cookie: admin });
    expect(res.status).toBe(404);
  });
});
