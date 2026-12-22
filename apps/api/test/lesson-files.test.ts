import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { auditEvents, commandTargets, lessonDevices, lessonFiles } from '../src/db/schema.ts';
import { LessonFilesService, lockQuota } from '../src/modules/lesson-files/lesson-files.service.ts';
import { MaintenanceWorker } from '../src/modules/workers/maintenance.worker.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { setCapabilities, setHeartbeat } from './support/caps.ts';
import { type DeviceKey, deviceRequest, makeDeviceKey, seedDevice, signingInput } from './support/device.ts';
import { gate, lockWaiters } from './support/gate.ts';
import { endLesson, startLesson } from './support/lesson.ts';
import { loginAs } from './support/login.ts';
import { seedOrg, seedRoom, seedUser } from './support/seed.ts';

const dir = mkdtempSync(join(tmpdir(), 'ns-files-'));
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
    files: { dir, maxBytes: 5000, quotaBytes: 12_000, retentionDays: 30 },
  });
});
beforeEach(async () => {
  now += 3_600_000;
  await app.db.reset();
  ({ orgId, siteId } = await seedOrg(app.db.db));
  roomId = await seedRoom(app.db.db, orgId, siteId, '101');
  await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
  await seedUser(app.db.db, orgId, 'teacher2', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
  teacher = await loginAs(app, 'teacher1');
  pc = await device('pc-01');
  lessonId = (await startLesson(app, teacher, roomId)).json.id;
});
afterAll(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function device(hostname: string, room: string | undefined = roomId) {
  const key = makeDeviceKey();
  const id = await seedDevice(app.db.db, orgId, siteId, key.publicKey, { roomId: room, hostname });
  await setCapabilities(app.db.db, orgId, id, { 'classroom.files': { state: 'available' } });
  await setHeartbeat(app.db.db, id, now);
  return { id, key };
}
const share = (body: Buffer, cookie = teacher, name = 'Vazifa 1.docx') =>
  app.request('POST', `/api/v1/lessons/${lessonId}/files?name=${encodeURIComponent(name)}`, { cookie, raw: body });
const list = (cookie = teacher) => app.request('GET', `/api/v1/rooms/${roomId}/lesson-files`, { cookie });
const asDevice = (d: typeof pc, method: string, path: string, body?: unknown) => {
  now += 1;
  return deviceRequest(app, d.key, d.id, method, path, body, now);
};
const declare = (d: typeof pc, body: Buffer, over: Record<string, unknown> = {}) =>
  asDevice(d, 'POST', '/api/v1/device/files', {
    lessonId,
    name: 'ish.zip',
    size: body.length,
    sha256: sha(body),
    ...over,
  });

// Ikkilik PUT: imzo bo'sh tana ustida (yozuv id'si yo'lda).
function put(d: typeof pc, id: string, body: Buffer, chunked = false) {
  now += 1;
  const path = `/api/v1/device/files/${id}/content`;
  const url = new URL(app.origin);
  const headers: Record<string, string> = {
    'content-type': 'application/octet-stream',
    'x-ns-device-id': d.id,
    'x-ns-timestamp': String(now),
    'x-ns-signature': d.key.sign(signingInput('PUT', path, now, '')),
    ...(chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': String(body.length) }),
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

describe('teacher shares a file', () => {
  test('it is stored and each computer of the lesson is told to fetch it', async () => {
    const body = randomBytes(1000);
    const res = await share(body);
    expect(res.status).toBe(201);
    const commands = (await asDevice(pc, 'GET', '/api/v1/device/commands?wait=0')).json.commands;
    expect(commands).toMatchObject([
      {
        type: 'file.deliver',
        payload: { fileId: res.json.id, name: 'Vazifa 1.docx', size: 1000, sha256: sha(body) },
      },
    ]);
    const got = await asDevice(pc, 'GET', `/api/v1/device/files/${res.json.id}`);
    expect(got.bytes.equals(body)).toBe(true);
    const other = await device('elsewhere', undefined);
    expect((await asDevice(other, 'GET', `/api/v1/device/files/${res.json.id}`)).status).toBe(403);
    expect(await app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'lesson.file_share'))).toHaveLength(
      1,
    );
  });

  test('only the lesson owner shares and reads', async () => {
    const other = await loginAs(app, 'teacher2');
    expect((await share(randomBytes(10), other)).status).toBe(403);
    await share(randomBytes(10));
    expect((await list(other)).json.files).toEqual([]);
    expect((await list()).json.files).toHaveLength(1);
  });

  test('size limit and quota', async () => {
    const before = readdirSync(dir).length;
    expect((await share(randomBytes(6000))).status).toBe(400);
    expect((await share(randomBytes(5000))).status).toBe(201);
    expect((await share(randomBytes(5000))).status).toBe(201);
    const full = await share(randomBytes(5000));
    expect(full.json.error.reason).toBe('quota_exceeded');
    expect(readdirSync(dir)).toHaveLength(before + 2);
  });
});

describe('a computer submits work', () => {
  test('declare, upload, then the teacher downloads it as an attachment', async () => {
    const body = randomBytes(2000);
    const declared = await declare(pc, body);
    expect(declared.status).toBe(201);
    expect((await list()).json.files).toEqual([]);
    expect(await put(pc, declared.json.id, body)).toBe(204);
    const [file] = (await list()).json.files;
    expect(file).toMatchObject({ kind: 'submission', name: 'ish.zip', hostname: 'pc-01', size: 2000 });
    const download = await app.request('GET', `/api/v1/lesson-files/${file.id}/content`, { cookie: teacher });
    expect(download.bytes.equals(body)).toBe(true);
    expect(download.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''ish.zip");
    expect(download.headers.get('content-type')).toBe('application/octet-stream');
    const other = await loginAs(app, 'teacher2');
    expect((await app.request('GET', `/api/v1/lesson-files/${file.id}/content`, { cookie: other })).status).toBe(403);
  });

  test('a declaration from a chooser opened in the previous lesson is rejected', async () => {
    const body = randomBytes(32);
    await endLesson(app, teacher, lessonId);
    const next = await startLesson(app, teacher, roomId);
    expect(next.status).toBe(201);
    expect((await declare(pc, body)).status).toBe(403);
    // Yuborilgan, lekin yaroqsiz `lessonId` faol darsga almashtirilmaydi.
    expect((await declare(pc, body, { lessonId: null })).status).toBe(400);
    expect((await declare(pc, body, { lessonId: '' })).status).toBe(400);
    expect((await declare(pc, body, { lessonId: next.json.id })).status).toBe(201);
  });

  test('the old Companion body without lessonId submits into the active lesson of the computer', async () => {
    // dbb4a09 `LessonFiles.submit` aynan shu tanani yuboradi.
    const body = randomBytes(32);
    const old = (d: typeof pc) =>
      asDevice(d, 'POST', '/api/v1/device/files', { name: 'ish.zip', size: body.length, sha256: sha(body) });
    const declared = await old(pc);
    expect(declared.status).toBe(201);
    expect(await put(pc, declared.json.id, body)).toBe(204);
    expect((await list()).json.files).toMatchObject([{ id: declared.json.id, lessonId, kind: 'submission' }]);
    expect((await old(await device('outside', undefined))).status).toBe(403);
    await endLesson(app, teacher, lessonId);
    expect((await old(pc)).status).toBe(403);
  });

  test.each(['lesson ends', 'device leaves'])('an upload cannot finish after %s mid-stream', async (change) => {
    const body = randomBytes(32);
    const { json } = await declare(pc, body);
    const chunks = Readable.from(
      (async function* () {
        yield body.subarray(0, 1);
        if (change === 'lesson ends') await endLesson(app, teacher, lessonId);
        else
          await app.db.db
            .update(lessonDevices)
            .set({ releasedAt: new Date(now) })
            .where(eq(lessonDevices.deviceId, pc.id));
        yield body.subarray(1);
      })(),
    );
    await expect(
      app
        .get<LessonFilesService>(LessonFilesService)
        .receive({ id: pc.id, organizationId: orgId, siteId }, json.id, body.length, chunks),
    ).rejects.toMatchObject({ code: 'scope_denied' });
    expect((await list()).json.files).toEqual([]);
    expect(readdirSync(dir)).not.toContain(json.id);
    expect(await app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'lesson.file_submit'))).toEqual([]);
  });

  test('two interrupted uploads and a lost success response use one slot and one audit entry', async () => {
    const body = randomBytes(100);
    const { json } = await declare(pc, body);
    for (let i = 0; i < 2; i++) {
      const interrupted = Readable.from(
        (async function* () {
          yield body.subarray(0, 1);
          throw new Error('disconnected');
        })(),
      );
      await expect(
        app
          .get<LessonFilesService>(LessonFilesService)
          .receive({ id: pc.id, organizationId: orgId, siteId }, json.id, body.length, interrupted),
      ).rejects.toThrow('disconnected');
      expect((await declare(pc, body)).json.id).toBe(json.id);
    }
    expect(await put(pc, json.id, body)).toBe(204);
    expect((await declare(pc, body)).json).toEqual({ id: json.id, status: 'ready' });
    expect(await put(pc, json.id, body)).toBe(204);
    expect((await asDevice(pc, 'DELETE', `/api/v1/device/files/${json.id}?lessonId=${lessonId}`)).status).toBe(204);
    expect(await app.db.db.select().from(lessonFiles)).toHaveLength(1);
    expect((await list()).json.files).toHaveLength(1);
    expect(await app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'lesson.file_submit'))).toHaveLength(
      1,
    );
  });

  test('a body that does not match the declaration leaves nothing', async () => {
    const body = randomBytes(2000);
    const { json } = await declare(pc, body);
    const before = readdirSync(dir).length;
    expect(await put(pc, json.id, randomBytes(2000))).toBe(400);
    expect(await put(pc, json.id, randomBytes(4000))).toBe(400);
    expect(await put(pc, json.id, body, true)).toBe(400);
    expect(readdirSync(dir)).toHaveLength(before);
    expect((await list()).json.files).toEqual([]);
  });

  test('another computer cannot fill the slot, and no lesson means no upload', async () => {
    const body = randomBytes(100);
    const { json } = await declare(pc, body);
    const second = await device('pc-02');
    expect(await put(second, json.id, body)).toBe(403);
    const outside = await device('outside', undefined);
    expect((await declare(outside, body)).status).toBe(403);
    expect((await declare(pc, body, { size: 6000 })).status).toBe(400);
  });

  test('old files are deleted', async () => {
    const { json } = await share(randomBytes(100));
    expect(readdirSync(dir)).toContain(json.id);
    now += 31 * DAY;
    await app.get<MaintenanceWorker>(MaintenanceWorker).tick(now);
    expect(await app.db.db.select().from(lessonFiles)).toEqual([]);
    expect(readdirSync(dir)).not.toContain(json.id);
  });
});

describe('review fixes', () => {
  // Faqat haqiqiy PostgreSQL'da (CI): PGlite bitta ulanishda tranzaksiyalarni ketma-ket bajaradi.
  test.skipIf(!process.env.TEST_DATABASE_URL)('the quota lock does not block audit writes (no deadlock)', async () => {
    await app.db.db.transaction(async (tx) => {
      await lockQuota(tx, orgId);
      const insert = app.db.db
        .insert(auditEvents)
        .values({ organizationId: orgId, action: 'x.y', result: 'succeeded', correlationId: 'c', details: {} })
        .then(() => 'written');
      const timeout = new Promise((resolve) => setTimeout(() => resolve('blocked'), 3000));
      expect(await Promise.race([insert, timeout])).toBe('written');
    });
  });

  test('an acknowledged delivery is offered again only after a minute without a result', async () => {
    await share(randomBytes(10));
    const pull = async () => (await asDevice(pc, 'GET', '/api/v1/device/commands?wait=0')).json.commands;
    const [command] = await pull();
    await asDevice(pc, 'POST', `/api/v1/device/commands/${command.commandId}/receipt`, { status: 'acknowledged' });
    expect(await pull()).toEqual([]);
    now += 61_000;
    expect(await pull()).toHaveLength(1);
    // Long-poll aylanib qolmaydi: yana bir daqiqa jim.
    expect(await pull()).toEqual([]);
  });

  test('simultaneous declarations of the same work reserve one slot', async () => {
    const files = app.get<LessonFilesService>(LessonFilesService);
    const body = randomBytes(64);
    const input = { lessonId, name: 'ish.zip', size: body.length, sha256: sha(body) };
    const device = { id: pc.id, organizationId: orgId, siteId };
    const [first, second] = await Promise.all([files.declare(device, input), files.declare(device, input)]);
    expect(first.id).toBe(second.id);
    expect(await app.db.db.select().from(lessonFiles)).toHaveLength(1);
  });

  test('one computer cannot fill the storage', async () => {
    const body = randomBytes(1000);
    const first = await declare(pc, body);
    expect((await declare(pc, body, { name: 'other.zip' })).status).toBe(201);
    // Bir vaqtda ko'pi bilan ikkita ochiq e'lon.
    expect((await declare(pc, randomBytes(body.length))).json.error.reason).toBe('quota_exceeded');
    expect(await put(pc, first.json.id, body)).toBe(204);
    expect((await declare(pc, randomBytes(body.length))).status).toBe(201);
  });

  test('submissions leave room for the teacher', async () => {
    const body = randomBytes(5000);
    expect((await declare(pc, body)).status).toBe(201);
    expect((await declare(pc, randomBytes(body.length))).json.error.reason).toBe('quota_exceeded');
    expect((await share(randomBytes(5000))).status).toBe(201);
  });

  test('the teacher can delete a file', async () => {
    const { json } = await share(randomBytes(100));
    const other = await loginAs(app, 'teacher2');
    const remove = (cookie: string) => app.request('DELETE', `/api/v1/lesson-files/${json.id}`, { cookie });
    expect((await remove(other)).status).toBe(403);
    expect((await remove(teacher)).status).toBe(204);
    expect((await list()).json.files).toEqual([]);
    expect(readdirSync(dir)).not.toContain(json.id);
  });

  test('names with direction-override characters are refused', async () => {
    expect((await share(randomBytes(10), teacher, 'hisobot\u202excod.exe')).status).toBe(400);
  });
});

// Fayl yetkazish (`dispatch`) a'zolarni FOR NO KEY UPDATE bilan o'qiydi (Issue kabi): qurilma ko'chirilsa (#leaveLesson) u shu
// yetkazish commit bo'lguncha kutadi va yangi nishonni ham bekor qiladi. Faqat haqiqiy PostgreSQL'da.
describe.skipIf(!process.env.TEST_DATABASE_URL)('file delivery racing a device move', () => {
  test('a move after the delivery read the members waits for it and cancels the new target', {
    timeout: 20_000,
  }, async () => {
    await seedUser(app.db.db, orgId, 'admin1', [{ role: 'school_admin', siteId: null }]);
    const admin = await loginAs(app, 'admin1');
    const elsewhere = await seedRoom(app.db.db, orgId, siteId, '102');
    const g = await gate(app, 'command_targets', 'BEFORE INSERT', 7431921);
    const sharing = share(randomBytes(100));
    await lockWaiters(app, 1);
    const moving = app.request('PUT', `/api/v1/devices/${pc.id}/room`, { cookie: admin, body: { roomId: elsewhere } });
    // Ko'chirish UPDATE lesson_devices da yetkazishning qator qulfini kutadi.
    await lockWaiters(app, 2);
    await g.release();
    const [shared, moved] = await Promise.all([sharing, moving]);
    expect([shared.status, moved.status]).toEqual([201, 200]);
    const targets = await app.db.db.select().from(commandTargets).where(eq(commandTargets.deviceId, pc.id));
    expect(targets.map((t) => t.status)).toEqual(['cancelled']);
  });
});
