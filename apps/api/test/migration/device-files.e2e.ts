import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { commandTargets, lessonFiles, lessons } from '../../src/db/schema.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { seedDevice } from '../support/device.ts';
import { startLesson } from '../support/lesson.ts';
import { deviceHost, makeHostKey, runHost, writeProfile } from './device-host.ts';
import { classroom } from './go-message-fixture.ts';

// D06 (Task 11): .NET agent dars faylini yuklab o'quvchi papkasiga saqlaydi va topshiriqni navbatdan hubga yuboradi.
// Agent hubga TCP proksi orqali ulanadi (TLS uchidan uchigacha, CA pin o'zgarmaydi): proksi uzadi yoki ushlab turadi.
// Go varianti yo'q: `/device/files` hali tests/migration/go-routes.txt da emas (C bosqichi).
const FAST = ['--heartbeat-ms', '500', '--poll-wait', '1', '--capability-ms', '500'];
const MIB = 1 << 20;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const until = async <T>(check: () => Promise<T | null | false> | T | null | false, what: string, ms = 25_000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`vaqtida bajarilmadi: ${what}`);
    await sleep(50);
  }
};

type Side = 'upload' | 'download';

async function tcpProxy(target: number) {
  const open = new Set<Socket>();
  let down = false;
  let rule: { side: Side; after: number; fired: () => void } | null = null;
  const server = createServer((client) => {
    if (down) return void client.destroy();
    const upstream = connect(target, '127.0.0.1');
    const seen = { upload: 0, download: 0 };
    const forward = (from: Socket, to: Socket, side: Side) => {
      open.add(from);
      from.on('data', (chunk: Buffer) => {
        seen[side] += chunk.length;
        if (rule?.side === side && seen[side] > rule.after) {
          const { fired } = rule;
          rule = null;
          // Yuklab olish uziladi; yuklash esa o'rtada ushlab turiladi (xost o'ldirilguncha).
          if (side === 'download') {
            client.destroy();
            upstream.destroy();
          } else from.pause();
          fired();
          return;
        }
        to.write(chunk);
      });
      from.on('error', () => {});
      from.on('close', () => {
        open.delete(from);
        to.destroy();
      });
    };
    forward(client, upstream, 'upload');
    forward(upstream, client, 'download');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address !== 'object') throw new Error('proksi porti yo‘q');
  const drop = () => {
    for (const socket of open) socket.destroy();
  };
  return {
    origin: `https://localhost:${address.port}`,
    // Keyingi ulanishlardan birida `after` baytdan oshganda bir marta ishlaydi.
    trip: (side: Side, after: number) =>
      new Promise<void>((fired) => {
        rule = { side, after, fired };
      }),
    down() {
      down = true;
      drop();
    },
    up() {
      down = false;
      drop();
    },
    close() {
      drop();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function setup() {
  const hubDir = await mkdtemp(join(tmpdir(), 'ns-hub-files-'));
  const nest = await startTestApp({
    files: { dir: hubDir, maxBytes: 20 * MIB, quotaBytes: 200 * MIB, retentionDays: 30 },
  });
  const { orgId, siteId, admin, room, otherRoom, teacher, otherTeacher } = await classroom(nest);
  const key = makeHostKey();
  const id = await seedDevice(nest.db.db, orgId, siteId, key.publicKey, { roomId: room });
  const proxy = await tcpProxy(Number(new URL(nest.origin).port));
  const profile = await writeProfile({ origin: proxy.origin, ca: nest.ca }, { id, siteId, key });
  const state = await mkdtemp(join(tmpdir(), 'ns-device-state-'));
  const documents = await mkdtemp(join(tmpdir(), 'ns-device-documents-'));
  const work = await mkdtemp(join(tmpdir(), 'ns-device-work-'));
  return { nest, hubDir, proxy, admin, room, otherRoom, teacher, otherTeacher, id, profile, state, documents, work };
}

type Setup = Awaited<ReturnType<typeof setup>>;

const start = (t: Setup) => runHost(t.profile, t.state, [...FAST, '--files-dir', t.documents]);

// Dars ochiladi va agent unda online bo'ladi (qobiliyatlari hubga yetgan).
async function inLesson(t: Setup) {
  const lesson = await startLesson(t.nest, t.teacher, t.room);
  expect(lesson.status).toBe(201);
  const lessonId: string = lesson.json.id;
  const host = start(t);
  await host.waitFor((l) => l.type === 'status' && l.hub === 'online' && l.lessonId === lessonId, 'darsda online');
  return { lessonId, host };
}

const rows = (nest: TestApp, lessonIds: string[]) =>
  nest.db.db.select().from(lessonFiles).where(inArray(lessonFiles.lessonId, lessonIds));

const queued = (t: Setup) => readdir(join(t.state, 'submissions')).catch(() => [] as string[]);

async function close(t: Setup, host?: ReturnType<typeof runHost>) {
  host?.kill();
  await t.proxy.close();
  await t.nest.close({ force: true });
}

test.skipIf(!deviceHost)(
  '.NET agent keeps no outcome for a download cut at 50% and saves exactly one verified file on redelivery',
  async () => {
    const t = await setup();
    let host: ReturnType<typeof runHost> | undefined;
    try {
      const lesson = await inLesson(t);
      host = lesson.host;
      const body = randomBytes(4 * MIB);
      const cut = t.proxy.trip('download', body.length / 2);
      const shared = await t.nest.request('POST', `/api/v1/lessons/${lesson.lessonId}/files?name=dars.bin`, {
        cookie: t.teacher,
        raw: body,
      });
      expect(shared.status).toBe(201);
      await cut;
      const targets = () => t.nest.db.db.select().from(commandTargets).where(eq(commandTargets.deviceId, t.id));
      // Bir necha poll o'tadi: natija yozilmaydi, hub buyruqni hali "acknowledged" deb turadi.
      await sleep(1500);
      const [target] = await targets();
      expect(target?.status).toBe('acknowledged');
      expect(await readFile(join(t.state, 'outcomes.json'), 'utf8').catch(() => '')).not.toContain(target?.commandId);
      expect(await readdir(t.documents)).toEqual([]);
      expect(await readdir(join(t.state, 'files'))).toEqual([]);
      expect(host.lines.filter((l) => l.type === 'notice')).toEqual([]);

      // Hubning qayta yetkazish oralig'i (60 s) kutilmaydi: yozuv eskirtiriladi.
      await t.nest.db.db
        .update(commandTargets)
        .set({ updatedAt: new Date(Date.now() - 61_000) })
        .where(eq(commandTargets.deviceId, t.id));
      const notice = await host.waitFor((l) => l.type === 'notice', 'fayl keldi');
      expect(notice).toMatchObject({ kind: 'fileReceived', name: 'dars.bin' });
      await until(async () => (await targets())[0]?.status === 'succeeded', 'hubda succeeded');
      expect(await readdir(t.documents)).toEqual(['dars.bin']);
      expect(sha256(await readFile(join(t.documents, 'dars.bin')))).toBe(sha256(body));
      expect(await readdir(join(t.state, 'files'))).toEqual([]);
    } finally {
      await close(t, host);
    }
  },
);

test.skipIf(!deviceHost)(
  '.NET agent resumes a submission after being killed mid-upload: one ready copy with the right checksum',
  async () => {
    const t = await setup();
    let host: ReturnType<typeof runHost> | undefined;
    try {
      const lesson = await inLesson(t);
      host = lesson.host;
      const body = randomBytes(6 * MIB);
      const path = join(t.work, 'Mening ishim.bin');
      await writeFile(path, body);
      const stalled = t.proxy.trip('upload', MIB);
      host.send(`submit ${lesson.lessonId} ${path}`);
      expect(await host.waitFor((l) => l.type === 'submit', 'navbatga')).toMatchObject({ ok: true });
      await stalled;
      host.kill();
      await until(() => host?.child.exitCode !== null || host?.child.signalCode !== null, 'xost o‘ldi');
      // Yuklash haqiqatan o'rtada uzilgan: hubda faqat e'lon bor, navbatda yozuv qolgan.
      expect((await rows(t.nest, [lesson.lessonId])).map((r) => r.status)).toEqual(['pending']);
      expect(await queued(t)).toHaveLength(1);

      t.proxy.up();
      host = start(t);
      const notice = await host.waitFor((l) => l.type === 'notice', 'topshirildi');
      expect(notice).toMatchObject({ kind: 'submitted', name: 'Mening ishim.bin' });
      const submissions = await rows(t.nest, [lesson.lessonId]);
      expect(submissions.map((r) => [r.kind, r.status, r.name, r.sha256])).toEqual([
        ['submission', 'ready', 'Mening ishim.bin', sha256(body)],
      ]);
      expect(sha256(await readFile(join(t.hubDir, submissions[0]?.id ?? '')))).toBe(sha256(body));
      expect(await queued(t)).toEqual([]);
    } finally {
      await close(t, host);
    }
  },
);

test.skipIf(!deviceHost)(
  '.NET agent drops a queued submission once the device has left its lesson and never sends it to the next lesson',
  async () => {
    const t = await setup();
    let host: ReturnType<typeof runHost> | undefined;
    try {
      const a = await inLesson(t);
      host = a.host;
      const path = join(t.work, 'A darsi ishi.txt');
      await writeFile(path, 'A darsi uchun ish');
      t.proxy.down();
      host.send(`submit ${a.lessonId} ${path}`);
      expect(await host.waitFor((l) => l.type === 'submit', 'navbatga')).toMatchObject({ ok: true });
      await sleep(1000);
      expect(await queued(t)).toHaveLength(1);

      // A darsi davom etadi: xonani almashtirish qurilmani darsdan chiqaradi.
      const moved = await t.nest.request('PUT', `/api/v1/devices/${t.id}/room`, {
        cookie: t.admin,
        body: { roomId: t.otherRoom },
      });
      expect(moved.status).toBeLessThan(300);
      const b = await startLesson(t.nest, t.otherTeacher, t.otherRoom);
      expect(b.status).toBe(201);
      const [lessonA] = await t.nest.db.db.select().from(lessons).where(eq(lessons.id, a.lessonId));
      expect(lessonA?.status).toBe('active');
      t.proxy.up();

      const notice = await host.waitFor((l) => l.type === 'notice', 'dars tugagani');
      expect(notice).toMatchObject({ kind: 'submitLessonEnded', name: 'A darsi ishi.txt' });
      await host.waitFor((l) => l.type === 'status' && l.lessonId === b.json.id, 'B darsida');
      await sleep(1000);
      expect(await rows(t.nest, [a.lessonId, b.json.id])).toEqual([]);
      expect(await queued(t)).toEqual([]);
    } finally {
      await close(t, host);
    }
  },
);
