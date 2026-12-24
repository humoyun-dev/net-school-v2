import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deviceRecordingsSchema, lessonRecordingsSchema } from '@netschool/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { auditEvents, lessonRecordings, lessons } from '../src/db/schema.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { makeDeviceKey, seedDevice } from './support/device.ts';
import { startLesson } from './support/lesson.ts';
import { loginAs } from './support/login.ts';
import { seedOrg, seedRoom, seedUser } from './support/seed.ts';

const dir = mkdtempSync(join(tmpdir(), 'ns-rec-admin-'));
let now = 1_810_000_000_000;
let app: TestApp;
let orgId: string;
let siteId: string;
let otherSiteId: string;
let roomId: string;
let lessonId: string;
let pcId: string;
let admin: string;
let teacher: string;
let itSupport: string;
let siteBAdmin: string;

beforeAll(async () => {
  app = await startTestApp({
    now: () => now,
    recordings: { captureEnabled: false, dir, maxSegmentBytes: 5000, quotaBytes: 12_000, retentionDays: 7 },
  });
});
beforeEach(async () => {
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
  siteBAdmin = await loginAs(app, 'adminB');
  itSupport = await loginAs(app, 'it1');
  pcId = await seedDevice(app.db.db, orgId, siteId, makeDeviceKey().publicKey, { roomId, hostname: 'pc-01' });
  lessonId = (await startLesson(app, teacher, roomId, { title: 'Algebra' })).json.id;
});
afterAll(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function seg(seq: number, over: Partial<typeof lessonRecordings.$inferInsert> = {}) {
  const id = crypto.randomUUID();
  await app.db.db.insert(lessonRecordings).values({
    id,
    organizationId: orgId,
    siteId,
    lessonId,
    deviceId: pcId,
    seq,
    startedAt: new Date(now + seq * 60_000),
    durationMs: 60_000,
    size: 4,
    sha256: 'a'.repeat(64),
    status: 'ready',
    createdAt: new Date(now),
    ...over,
  });
  writeFileSync(join(dir, id), 'WEBM');
  return id;
}
const list = (cookie: string, room = roomId) => app.request('GET', `/api/v1/rooms/${room}/recordings`, { cookie });
const audits = async () =>
  (await app.db.db.select().from(auditEvents)).filter((e) => e.action === 'recording.view' && e.result === 'succeeded');

describe('admin reads recordings', () => {
  test('school admin sees each PC with a ready piece once, by name', async () => {
    const pc = (hostname: string) =>
      seedDevice(app.db.db, orgId, siteId, makeDeviceKey().publicKey, { roomId, hostname });
    const [second, silent] = [await pc('PC-00'), await pc('pc-02')];
    await seg(3);
    await seg(1);
    await seg(1, { deviceId: second });
    await seg(1, { deviceId: silent, status: 'pending' });
    const res = await list(admin);
    expect(res.status).toBe(200);
    const [l] = lessonRecordingsSchema.array().parse(res.json);
    expect(l).toMatchObject({ lessonId, title: 'Algebra', endedAt: null });
    expect(res.json[0].devices).toEqual([
      { deviceId: second, hostname: 'PC-00' },
      { deviceId: pcId, hostname: 'pc-01' },
    ]);
  });

  test('capture disabled preserves existing archive listing and download', async () => {
    const id = await seg(1);
    expect((await list(admin)).json[0].devices[0].deviceId).toBe(pcId);
    expect((await app.request('GET', `/api/v1/recordings/${id}/content`, { cookie: admin })).status).toBe(200);
  });

  test('every lesson within the retention window is listed, not just the 20 newest', async () => {
    const [base] = await app.db.db.select().from(lessons);
    if (!base) throw new Error('no lesson');
    const ended = (startedAt: number) => ({
      ...base,
      id: crypto.randomUUID(),
      status: 'ended',
      startedAt: new Date(startedAt),
      endedAt: new Date(startedAt + 60_000),
      endReason: 'teacher',
    });
    // 25 yangi dars (yozuvsiz) + 5 kun oldingi (saqlash 7 kun ichida) + 8 kun oldingi (muddatdan tashqari).
    for (let i = 0; i < 25; i++) await app.db.db.insert(lessons).values(ended(now - 60_000 * (i + 1)));
    const within = ended(now - 5 * 86_400_000);
    const expired = ended(now - 8 * 86_400_000);
    await app.db.db.insert(lessons).values([within, expired]);
    await seg(1, { lessonId: within.id });
    await seg(2, { lessonId: expired.id, createdAt: new Date(now) });
    const res = await list(admin);
    expect(
      lessonRecordingsSchema
        .array()
        .parse(res.json)
        .map((l) => l.lessonId),
    ).toEqual([within.id]);
  });

  test('teacher and it_support are denied', async () => {
    await seg(1);
    expect((await list(teacher)).status).toBe(403);
    expect((await list(itSupport)).status).toBe(403);
    const id = await seg(2);
    expect((await app.request('GET', `/api/v1/recordings/${id}/content`, { cookie: teacher })).status).toBe(403);
    expect((await audits()).length).toBe(0);
  });

  test('another site admin sees nothing of this site', async () => {
    const id = await seg(1);
    expect((await list(siteBAdmin)).status).toBe(403);
    expect((await app.request('GET', `/api/v1/recordings/${id}/content`, { cookie: siteBAdmin })).status).toBe(403);
    expect((await audits()).length).toBe(0);
  });

  test('download is an attachment and writes exactly one metadata-only audit row', async () => {
    const id = await seg(7);
    const res = await app.request('GET', `/api/v1/recordings/${id}/content`, { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toContain('attachment');
    expect(res.headers.get('content-disposition')).toContain('pc-01-Algebra-7.webm');
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      result: 'succeeded',
      targetId: id,
      details: { recordingId: id, lessonId, deviceId: pcId, seq: 7 },
    });
  });

  test('pending or unknown recording is not downloadable', async () => {
    const pending = await seg(1, { status: 'pending' });
    expect((await app.request('GET', `/api/v1/recordings/${pending}/content`, { cookie: admin })).status).toBe(403);
    expect((await app.request('GET', `/api/v1/recordings/not-a-uuid/content`, { cookie: admin })).status).toBe(403);
    expect((await audits()).length).toBe(0);
  });

  test('a ready row without its file is a clean 404 and writes no succeeded audit row', async () => {
    const id = await seg(1);
    rmSync(join(dir, id));
    const res = await app.request('GET', `/api/v1/recordings/${id}/content`, { cookie: admin });
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.json)).not.toContain(dir);
    expect(await audits()).toHaveLength(0);
  });
});

// Doimiy yozuv: kompyuter bo'yicha ko'rinish (darsdagi va darssiz bo'laklar bir qatorda, vaqt tartibida).
describe('admin reads one computer over a time range', () => {
  const ofDevice = (cookie: string, from: number, to: number, device = pcId) =>
    app.request(
      'GET',
      `/api/v1/devices/${device}/recordings?from=${new Date(from).toISOString()}&to=${new Date(to).toISOString()}`,
      { cookie },
    );

  test('lesson and lesson-less segments in the range come back in time order', async () => {
    const free = await seg(5, { lessonId: null });
    const inLesson = await seg(2);
    await seg(3, { status: 'pending' });
    await seg(500, { lessonId: null }); // oraliqdan tashqarida
    const res = await ofDevice(admin, now, now + 60 * 60_000);
    expect(res.status).toBe(200);
    const body = deviceRecordingsSchema.parse(res.json);
    expect(body).toMatchObject({ deviceId: pcId, hostname: 'pc-01' });
    expect(body.segments.map((s) => [s.id, s.lessonId])).toEqual([
      [inLesson, lessonId],
      [free, null],
    ]);
  });

  test('a lesson-less segment downloads with an audit row that has no lesson', async () => {
    const id = await seg(4, { lessonId: null });
    const res = await app.request('GET', `/api/v1/recordings/${id}/content`, { cookie: admin });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('pc-01-4.webm');
    expect((await audits())[0]).toMatchObject({ details: { recordingId: id, lessonId: null, deviceId: pcId, seq: 4 } });
  });

  test('teacher and another site admin are denied, and an over-long range is rejected', async () => {
    await seg(1, { lessonId: null });
    expect((await ofDevice(teacher, now, now + 60_000)).status).toBe(403);
    expect((await ofDevice(siteBAdmin, now, now + 60_000)).status).toBe(403);
    expect((await ofDevice(admin, now, now + 32 * 86_400_000)).status).toBe(400);
  });
});
