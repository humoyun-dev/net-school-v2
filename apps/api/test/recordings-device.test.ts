import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { API_CONFIG, type ApiConfig } from '../src/config/config.ts';
import { auditEvents, lessonDevices, lessonRecordings, lessons } from '../src/db/schema.ts';
import { RecordingsService } from '../src/modules/recordings/recordings.service.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { setCapabilities, setHeartbeat } from './support/caps.ts';
import { type DeviceKey, deviceRequest, makeDeviceKey, seedDevice, signingInput } from './support/device.ts';
import { endLesson, startLesson } from './support/lesson.ts';
import { loginAs } from './support/login.ts';
import { seedOrg, seedRoom, seedUser } from './support/seed.ts';

const dir = mkdtempSync(join(tmpdir(), 'ns-rec-'));
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const DAY = 86_400_000;

let now = 1_800_000_000_000;
let app: TestApp;
let orgId: string;
let siteId: string;
let roomId: string;
let teacher: string;
let pc: { id: string; key: DeviceKey };
let lessonId: string;

beforeAll(async () => {
  app = await startTestApp({
    now: () => now,
    recordings: { captureEnabled: true, dir, maxSegmentBytes: 5000, quotaBytes: 12_000, retentionDays: 7 },
  });
});
beforeEach(async () => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  now += 3_600_000;
  await app.db.reset();
  ({ orgId, siteId } = await seedOrg(app.db.db));
  roomId = await seedRoom(app.db.db, orgId, siteId, '101');
  await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
  teacher = await loginAs(app, 'teacher1');
  const key = makeDeviceKey();
  const id = await seedDevice(app.db.db, orgId, siteId, key.publicKey, { roomId, hostname: 'pc-01' });
  await setCapabilities(app.db.db, orgId, id, {});
  await setHeartbeat(app.db.db, id, now);
  pc = { id, key };
  lessonId = (await startLesson(app, teacher, roomId, { recordingAuthorized: true })).json.id;
  expect(
    (await asDevice('POST', '/api/v1/device/heartbeat?recording=visible-lesson', {})).json.lesson.recordingLease,
  ).toBeDefined();
});
afterAll(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});

const asDevice = (method: string, path: string, body?: unknown) => {
  now += 1;
  return deviceRequest(app, pc.key, pc.id, method, path, body, now);
};
const declare = (body: Buffer, over: Record<string, unknown> = {}) =>
  asDevice('POST', '/api/v1/device/recordings', {
    lessonId,
    captureMode: 'visible-lesson',
    seq: 0,
    startedAt: new Date(now).toISOString(),
    durationMs: 1,
    size: body.length,
    sha256: sha(body),
    ...over,
  });

function put(id: string, body: Buffer) {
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
  return new Promise<number>((resolve, reject) => {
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

// Purge testlari uchun to'g'ridan-to'g'ri qator + fayl.
async function seedRow(id: string, seq: number, size: number, createdAt: number) {
  await app.db.db.insert(lessonRecordings).values({
    id,
    organizationId: orgId,
    siteId,
    lessonId,
    deviceId: pc.id,
    seq,
    startedAt: new Date(createdAt),
    durationMs: 60_000,
    size,
    sha256: 'a'.repeat(64),
    status: 'ready',
    createdAt: new Date(createdAt),
  });
  writeFileSync(join(dir, id), Buffer.alloc(size));
}

describe('device uploads recording segments', () => {
  test('declare then PUT makes the segment ready and stores the bytes', async () => {
    const body = randomBytes(2000);
    const declared = await declare(body);
    expect(declared.status).toBe(201);
    expect(await put(declared.json.id, body)).toBe(204);
    const [row] = await app.db.db.select().from(lessonRecordings);
    expect(row).toMatchObject({ id: declared.json.id, status: 'ready', seq: 0, size: 2000, lessonId });
    expect(existsSync(join(dir, declared.json.id))).toBe(true);
    // Qayta yuborish no-op.
    expect(await put(declared.json.id, body)).toBe(204);
  });

  test('declaring the same seq again returns the same id', async () => {
    const body = randomBytes(100);
    const a = await declare(body);
    const b = await declare(body);
    expect(b.json.id).toBe(a.json.id);
    expect(await app.db.db.select().from(lessonRecordings)).toHaveLength(1);
    expect(await put(a.json.id, body)).toBe(204);
    expect((await declare(body)).json.id).toBe(a.json.id);
    expect(await app.db.db.select().from(lessonRecordings)).toHaveLength(1);
  });

  test('a mismatching body is rejected', async () => {
    const body = randomBytes(100);
    const { json } = await declare(body);
    expect(await put(json.id, randomBytes(100))).toBe(400);
    expect(existsSync(join(dir, json.id))).toBe(false);
  });

  // Kvota har yuklashda hisoblanmaydi (butun jadval yig'indisi edi): ortiqchani daqiqalik tozalash eng eskisidan o'chiradi.
  test('an upload over the quota is stored at once and the purge evicts the oldest ready segment', async () => {
    const oldId = '00000000-0000-4000-8000-000000000001';
    await seedRow(oldId, 1, 10_000, now - 3_600_000);
    const body = randomBytes(3000); // 10_000 + 3000 > 12_000
    const { json } = await declare(body, { seq: 2 });
    expect(await put(json.id, body)).toBe(204);
    expect(existsSync(join(dir, oldId))).toBe(true);
    expect(await app.get<RecordingsService>(RecordingsService).purge(now)).toBe(1);
    expect(existsSync(join(dir, oldId))).toBe(false);
    expect(existsSync(join(dir, json.id))).toBe(true);
    const rows = await app.db.db.select().from(lessonRecordings);
    expect(rows.map((r) => [r.id, r.status])).toEqual([[json.id, 'ready']]);
  });

  test('a row purged mid-upload is a retriable 503, not a silent 204', async () => {
    const body = randomBytes(100);
    const { json } = await declare(body);
    const svc = app.get<RecordingsService>(RecordingsService);
    // purge qatorni yuklash paytida o'chiradi: oqim ochilganda qator yo'qoladi.
    const stream = Readable.from(
      (async function* () {
        await app.db.db.delete(lessonRecordings).where(eq(lessonRecordings.id, json.id));
        yield body;
      })(),
    );
    await expect(svc.receive({ id: pc.id } as never, json.id, body.length, stream)).rejects.toMatchObject({
      code: 'upstream_unavailable',
    });
    expect(existsSync(join(dir, json.id))).toBe(false);
  });

  test('delayed declarations and pending uploads are accepted only inside the historical grant and lesson', async () => {
    const body = randomBytes(200);
    const startedAt = new Date(now).toISOString();
    const pending = await declare(body);
    now += 2000;
    await endLesson(app, teacher, lessonId);
    now += 60_000;
    expect(await put(pending.json.id, body)).toBe(204);
    const after = await declare(body, { seq: 2, startedAt, durationMs: 1000 });
    expect(after.status).toBe(201);
    expect(await put(after.json.id, body)).toBe(204);
    expect((await declare(body, { seq: 3, startedAt, durationMs: 3000 })).status).toBe(403);
    expect((await declare(body)).status).toBe(403);
  });

  // Dars tugagach kelgan oxirgi segment (Go bilan bir xil chegara): segment tugashi dars haqiqiy tugashidan (ended_at) kech bo'lmasa
  // 201, bir millisekund kech bo'lsa 403. Dars paytida e'lon qilingan segmentning baytlari dars tugagach ham qabul qilinadi.
  test('the tail segment is accepted up to the lesson end and refused one millisecond past it', async () => {
    const body = randomBytes(200);
    const startedAt = new Date(now).toISOString();
    const pending = await declare(body, { seq: 1, startedAt, durationMs: 1 });
    expect(pending.status).toBe(201);
    now += 2000;
    await endLesson(app, teacher, lessonId);
    const [ended] = await app.db.db.select({ at: lessons.endedAt }).from(lessons).where(eq(lessons.id, lessonId));
    const endedAt = ended?.at?.getTime() ?? 0;
    // Soat tugashdan keyin yuradi: "segment hozirdan keyin tugaydi" sharti emas, aynan ended_at sharti sinaladi.
    now += 60_000;
    const duration = (ms: number) => ({
      seq: 5 + ms,
      startedAt,
      durationMs: endedAt - new Date(startedAt).getTime() + ms,
    });
    expect((await declare(body, duration(1))).status).toBe(403);
    expect((await declare(body, duration(0))).status).toBe(201);
    now += 60_000;
    expect(await put(pending.json.id, body)).toBe(204);
  });

  // Kompyuter soati bir necha soniya oldinda: ruxsat (20 s) ichidagi bo'lak hub vaqtidan keyin tugasa ham qabul qilinadi.
  test('a piece ending slightly after the hub clock is accepted, the grant still bounds it', async () => {
    const at = now;
    const body = randomBytes(200);
    const ahead = (seq: number, durationMs: number) =>
      declare(body, { seq, startedAt: new Date(at).toISOString(), durationMs });
    const accepted = await ahead(1, 15_000);
    expect(accepted.status).toBe(201);
    expect(await put(accepted.json.id, body)).toBe(204);
    expect((await ahead(2, 25_000)).status).toBe(403);
  });

  test('a released member can send earlier media but cannot cross its release time', async () => {
    const at = now;
    now += 2000;
    await app.db.db
      .update(lessonDevices)
      .set({ releasedAt: new Date(now) })
      .where(eq(lessonDevices.deviceId, pc.id));
    expect((await declare(randomBytes(200), { startedAt: new Date(at).toISOString() })).status).toBe(201);
    expect((await declare(randomBytes(200))).status).toBe(403);
  });

  test('renewals cover contiguous segments and exclude the gap between leases', async () => {
    const at = now;
    const beat = () => asDevice('POST', '/api/v1/device/heartbeat?recording=visible-lesson', {});
    now += 15_000;
    await beat();
    now += 30_000;
    await beat();
    now += 2000;
    expect(
      (await declare(randomBytes(100), { startedAt: new Date(at).toISOString(), durationMs: 30_000 })).status,
    ).toBe(201);
    expect(
      (await declare(randomBytes(100), { seq: 2, startedAt: new Date(at + 30_000).toISOString(), durationMs: 16_000 }))
        .status,
    ).toBe(403);
  });

  test('a lesson the device was never in is scope_denied', async () => {
    const room2 = await seedRoom(app.db.db, orgId, siteId, '102');
    await seedUser(app.db.db, orgId, 'teacher2', [{ role: 'teacher', siteId }], { roomIds: [room2] });
    const teacher2 = await loginAs(app, 'teacher2');
    const pc2 = await seedDevice(app.db.db, orgId, siteId, makeDeviceKey().publicKey, {
      roomId: room2,
      hostname: 'pc-02',
    });
    await setCapabilities(app.db.db, orgId, pc2, {});
    await setHeartbeat(app.db.db, pc2, now);
    const otherLesson = (await startLesson(app, teacher2, room2)).json.id;
    expect((await declare(randomBytes(10), { lessonId: otherLesson })).status).toBe(403);
  });

  test('a lesson whose membership row is gone is scope_denied', async () => {
    await app.db.db.delete(lessonDevices).where(eq(lessonDevices.deviceId, pc.id));
    expect((await declare(randomBytes(10))).status).toBe(403);
  });

  test('a lesson id that does not exist is scope_denied', async () => {
    expect((await declare(randomBytes(10), { lessonId: '00000000-0000-4000-8000-0000000000ff' })).status).toBe(403);
  });

  test('a segment over the limit is rejected', async () => {
    expect((await declare(randomBytes(6000))).status).toBe(400);
  });

  test('uploads write no audit entry', async () => {
    const before = (await app.db.db.select().from(auditEvents)).length;
    const body = randomBytes(100);
    const { json } = await declare(body);
    await put(json.id, body);
    expect(await app.db.db.select().from(auditEvents)).toHaveLength(before);
  });
});

// dbb4a09 Companion tanasi (darsdagi va darssiz): 400 da u bo‘lakni diskdan o‘chiradi, 409 da saqlab qayta urinadi.
test('an old Companion segment is refused with 409 so the PC keeps it', async () => {
  const data = randomBytes(100);
  for (const over of [{ captureMode: undefined }, { captureMode: undefined, lessonId: undefined }]) {
    const res = await declare(data, over);
    expect([res.status, res.json.error.code]).toEqual([409, 'capability_unavailable']);
  }
  expect((await asDevice('POST', '/api/v1/device/recordings', {})).status).toBe(400);
  expect(await app.db.db.select().from(lessonRecordings)).toEqual([]);
});

test('no lessonless capture, implicit opt-in or overdue lesson', async () => {
  const data = randomBytes(100);
  expect((await declare(data, { lessonId: undefined })).status).toBe(400);
  now += 91 * 60_000;
  const beat = () => asDevice('POST', '/api/v1/device/heartbeat?recording=visible-lesson', {});
  expect((await beat()).json.lesson.recordingLease).toBeUndefined();
  expect((await declare(data)).status).toBe(403);
  await endLesson(app, teacher, lessonId);
  lessonId = (await startLesson(app, teacher, roomId)).json.id;
  expect((await beat()).json.lesson.recordingLease).toBeUndefined();
  expect((await declare(data)).status).toBe(403);
});

describe('purge', () => {
  test('files older than the retention are removed', async () => {
    await seedRow('00000000-0000-4000-8000-000000000001', 1, 100, now - 8 * DAY);
    await seedRow('00000000-0000-4000-8000-000000000002', 2, 100, now - DAY);
    expect(await app.get<RecordingsService>(RecordingsService).purge(now)).toBe(1);
    expect(existsSync(join(dir, '00000000-0000-4000-8000-000000000001'))).toBe(false);
    expect(existsSync(join(dir, '00000000-0000-4000-8000-000000000002'))).toBe(true);
  });

  test.skipIf(!process.env.TEST_DATABASE_URL)(
    'a pending upload becoming ready while purge waits keeps its file',
    async () => {
      const id = crypto.randomUUID();
      await seedRow(id, 3, 200, now - 2 * 3_600_000);
      await app.db.db.update(lessonRecordings).set({ status: 'pending' }).where(eq(lessonRecordings.id, id));
      const service = app.get<RecordingsService>(RecordingsService);
      let purging: Promise<number> | undefined;
      await app.db.db.transaction(async (tx) => {
        await tx.update(lessonRecordings).set({ status: 'ready' }).where(eq(lessonRecordings.id, id));
        purging = service.purge(now);
        await vi.waitFor(
          async () => {
            const waits = await app.db.db.execute(
              sql`select 1 from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like 'update %lesson_recordings%'`,
            );
            expect((waits as { rows: unknown[] }).rows.length).toBeGreaterThan(0);
          },
          { timeout: 4000 },
        );
      });
      expect(await purging).toBe(0);
      expect(existsSync(join(dir, id))).toBe(true);
    },
  );

  test('an unavailable archive retains removal tasks until the directory returns', async () => {
    const id = crypto.randomUUID();
    await seedRow(id, 1, 200, now - 8 * DAY);
    const moved = `${dir}.offline`;
    const body = randomBytes(200);
    const pending = await declare(body);
    renameSync(dir, moved);
    const service = app.get<RecordingsService>(RecordingsService);
    try {
      expect(await put(pending.json.id, body)).toBe(503);
      expect(existsSync(dir)).toBe(false);
      expect(await service.purge(now)).toBe(0);
      expect(await app.db.db.select().from(lessonRecordings).where(eq(lessonRecordings.id, id))).toMatchObject([
        { id, status: 'deleting' },
      ]);
    } finally {
      renameSync(moved, dir);
    }
    expect(await service.purge(now)).toBe(1);
    expect(existsSync(join(dir, id))).toBe(false);
  });

  test('orphan reconciliation removes only recognizable expired archive files', async () => {
    const recent = new Date(now);
    for (let i = 0; i < 500; i++) {
      const temp = join(dir, `.upload-${crypto.randomUUID()}`);
      writeFileSync(temp, '');
      utimesSync(temp, recent, recent);
    }
    const orphan = join(dir, crypto.randomUUID());
    writeFileSync(orphan, 'old');
    const oldTime = new Date(now - 8 * DAY);
    utimesSync(orphan, oldTime, oldTime);
    const other = join(dir, 'keep.txt');
    writeFileSync(other, 'unrelated');
    expect(await app.get<RecordingsService>(RecordingsService).purge(now)).toBe(1);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(other)).toBe(true);
  });

  test.each(['retention', 'quota', 'pending'])(
    '%s retries unlink errors and counts only completed removals',
    async (mode) => {
      const id = crypto.randomUUID();
      const path = join(dir, id);
      await seedRow(
        id,
        50,
        mode === 'quota' ? 13_000 : 100,
        now - (mode === 'quota' ? 0 : mode === 'pending' ? 2 * 3_600_000 : 8 * DAY),
      );
      if (mode === 'pending')
        await app.db.db.update(lessonRecordings).set({ status: 'pending' }).where(eq(lessonRecordings.id, id));
      rmSync(path);
      mkdirSync(path);
      const store = app.get<ApiConfig>(API_CONFIG).recordings;
      if (!store) throw new Error('recording fixture missing');
      store.captureEnabled = false;
      try {
        const service = app.get<RecordingsService>(RecordingsService);
        expect(await service.purge(now)).toBe(0);
        expect(await app.db.db.select().from(lessonRecordings)).toMatchObject([{ id, status: 'deleting' }]);
        rmSync(path, { recursive: true });
        writeFileSync(path, 'video');
        expect(await service.purge(now)).toBe(1);
        expect(existsSync(path)).toBe(false);
        expect(await service.purge(now)).toBe(0);
      } finally {
        store.captureEnabled = true;
      }
    },
  );

  test('over quota the oldest ready segments go first', async () => {
    const [a, b, c] = ['1', '2', '3'].map((n) => `00000000-0000-4000-8000-00000000000${n}`) as [string, string, string];
    await seedRow(a, 1, 5000, now - 3 * 3_600_000);
    await seedRow(b, 2, 5000, now - 2 * 3_600_000);
    await seedRow(c, 3, 5000, now - 3_600_000);
    expect(await app.get<RecordingsService>(RecordingsService).purge(now)).toBe(1);
    const left = (await app.db.db.select().from(lessonRecordings)).map((r) => r.id).sort();
    expect(left).toEqual([b, c]);
    expect(existsSync(join(dir, a))).toBe(false);
    expect(existsSync(join(dir, c))).toBe(true);
  });

  test('a quota reduction drains multiple pages and keeps the newest segments', async () => {
    const rows = Array.from({ length: 503 }, (_, seq) => {
      const at = new Date(now - 1000 + seq);
      return {
        id: crypto.randomUUID(),
        organizationId: orgId,
        siteId,
        lessonId,
        deviceId: pc.id,
        seq,
        startedAt: at,
        createdAt: at,
        durationMs: 1,
        size: 5000,
        sha256: 'a'.repeat(64),
        status: 'ready',
      };
    });
    await app.db.db.insert(lessonRecordings).values(rows);
    expect(await app.get<RecordingsService>(RecordingsService).purge(now)).toBe(501);
    const kept = await app.db.db
      .select({ id: lessonRecordings.id })
      .from(lessonRecordings)
      .orderBy(lessonRecordings.seq);
    expect(kept.map((r) => r.id)).toEqual(rows.slice(-2).map((r) => r.id));
  });
});
