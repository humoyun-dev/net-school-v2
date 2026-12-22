import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eventsResponseSchema } from '@netschool/contracts';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, expect, test } from 'vitest';
import { commands, commandTargets, devices, lessonFiles } from '../../src/db/schema.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { seedDevice } from '../support/device.ts';
import { startLesson } from '../support/lesson.ts';
import { loginAs } from '../support/login.ts';
import { seedUser } from '../support/seed.ts';
import { deviceHost, type HostLine, type HostRun, makeHostKey, runHost, writeProfile } from './device-host.ts';
import { binary, classroom, migration } from './go-message-fixture.ts';
import { type ProbeRequest, probe } from './probe.ts';

// D09 (Task 20): yangi mijozlar birga. A xonasida uchta, B xonasida bitta DeviceHost; o'qituvchi — .NET `NetSchool.Client` probi.
// Probda yo'q amallar (yozuv ruxsati bilan dars ochish, material yuklash) to'g'ridan-to'g'ri HTTP bilan. Oyna, ekran olish va
// video o'rnida DeviceHost qatorlari va sintetik kadrlar: Windows va haqiqiy SFU bu yerda sinalmaydi.
const FLAGS = ['--heartbeat-ms', '1000', '--poll-wait', '2', '--capability-ms', '1000'];
const FEATURES = ['--thumbnails', '1', '--recording', '1', '--recording-segment-ms', '1200', '--show', '1'];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check: () => Promise<boolean> | boolean, what: string, ms = 25_000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`vaqtida bajarilmadi: ${what}`);
    await sleep(100);
  }
};

// LiveKit xona boshqaruvi o'rnida (`show.e2e.ts` kabi): video yuborilmaydi.
const sfu = createServer((req, res) => {
  req.resume();
  res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
});
await new Promise<void>((resolve) => sfu.listen(0, '127.0.0.1', resolve));
const media = {
  url: `http://127.0.0.1:${(sfu.address() as { port: number }).port}`,
  apiKey: 'test',
  apiSecret: 's'.repeat(40),
};
afterAll(() => new Promise<void>((resolve) => sfu.close(() => resolve())));

// `nest`: ma'lumotlar bazasi va sessiyalar; `hub`: o'qituvchi ham, qurilmalar ham ulanadigan server (Nest yoki Go).
async function scenario(nest: TestApp, hub: Pick<TestApp, 'origin' | 'ca' | 'request'>) {
  const runs: HostRun[] = [];
  const temp: string[] = [];
  const scratch = async (name: string) => {
    const dir = await mkdtemp(join(tmpdir(), `ns-d09-${name}-`));
    temp.push(dir);
    return dir;
  };
  try {
    const db = nest.db.db;
    const { orgId, siteId, room, otherRoom, admin, teacher, otherTeacher } = await classroom(nest);
    // A xonasiga biriktirilgan, lekin dars egasi emas: yordamni yopish huquqi xonadan emas, darsdan kelishini ko'rsatadi.
    await seedUser(db, orgId, 'colleague', [{ role: 'teacher', siteId }], { roomIds: [room] });
    const colleague = await loginAs(nest, 'colleague');

    const start = async (name: string, roomId: string) => {
      const key = makeHostKey();
      const id = await seedDevice(db, orgId, siteId, key.publicKey, { roomId, hostname: name });
      const profile = await writeProfile(hub, { id, siteId, key }, await scratch('profile'));
      const documents = await scratch('documents');
      const host = runHost(profile, await scratch('state'), [
        ...FLAGS,
        ...FEATURES,
        ...['--files-dir', documents, '--recording-dir', await scratch('recording')],
      ]);
      runs.push(host);
      await host.waitFor((l) => l.type === 'status' && l.hub === 'online', `${name} online`);
      return { id, host, documents };
    };
    type Pc = Awaited<ReturnType<typeof start>>;
    const roomA = [await start('a-1', room), await start('a-2', room), await start('a-3', room)];
    const [a1, a2, a3] = roomA as [Pc, Pc, Pc];
    const b = await start('b-1', otherRoom);
    const idsA = roomA.map((pc) => pc.id).sort();

    const lines = (pc: Pc, type: string) => pc.host.lines.filter((l) => l.type === type);
    const status = (pc: Pc): HostLine => lines(pc, 'status').at(-1);
    const events = (pc: Pc, type: string, event: string) => lines(pc, type).filter((l) => l.event === event);
    const teach = async (request: ProbeRequest) => {
      const [row] = await probe(hub, 'dotnet', 'd09', [request]);
      if (!row) throw new Error('probe javobi yo‘q');
      return row;
    };

    // 1) Darsga kirish: dars heartbeat bilan keladi, har qurilma faqat o'z xonasining darsini ko'radi.
    const startedA = await startLesson(hub as TestApp, teacher, room, { recordingAuthorized: true });
    expect(startedA.status).toBe(201);
    const lessonA: string = startedA.json.id;
    const startedB = await teach({
      path: `/api/v1/rooms/${otherRoom}/lessons`,
      cookie: otherTeacher,
      lifecycle: { action: 'start', requestId: crypto.randomUUID() },
    });
    expect(startedB.http).toBe(201);
    const lessonB: string = startedB.body.id;
    for (const pc of roomA) await pc.host.waitFor((l) => l.type === 'status' && l.lessonId === lessonA, 'A darsi');
    await b.host.waitFor((l) => l.type === 'status' && l.lessonId === lessonB, 'B darsi');
    await until(async () => {
      const list = await hub.request('GET', `/api/v1/sites/${siteId}/devices`, { cookie: admin });
      return (JSON.stringify(list.json).match(/classroom\.overlay/g) ?? []).length >= 4;
    }, "to'rt qurilma imkoniyatini hubga yozdi");

    // Miniatura va yozuv darsda boshlandi; yozuv faqat ruxsatli A darsida.
    const thumbnail = (lesson: string, pc: Pc, cookie = teacher) =>
      hub.request('GET', `/api/v1/lessons/${lesson}/devices/${pc.id}/thumbnail`, { cookie });
    for (const pc of roomA) {
      await until(async () => (await thumbnail(lessonA, pc)).status === 200, 'A miniaturasi');
      await pc.host.waitFor((l) => l.type === 'recording' && l.event === 'segment', 'A yozuvi', 25_000);
    }
    await until(async () => (await thumbnail(lessonB, b, otherTeacher)).status === 200, 'B miniaturasi');
    expect((await thumbnail(lessonA, b)).status).not.toBe(200);
    expect((await thumbnail(lessonA, a1, otherTeacher)).status).toBe(403);
    expect(lines(b, 'recording')).toEqual([]);

    // 2) Yordam: faqat dars egasi yopadi.
    a1.host.send('help raise');
    await until(() => status(a1).help !== null, 'yordam qurilmada');
    const page = eventsResponseSchema.parse(
      (await teach({ path: '/api/v1/events', cookie: teacher, events: { roomId: room } })).body,
    );
    const [hand, ...more] = page.snapshot?.helpRequests ?? [];
    expect(more).toEqual([]);
    expect(hand).toMatchObject({ deviceId: a1.id, lessonId: lessonA });
    const clear = (cookie: string) =>
      teach({ path: `/api/v1/help-requests/${hand?.id}`, cookie, help: 'clear' as const });
    for (const outsider of [colleague, otherTeacher]) {
      const denied = await clear(outsider);
      expect(denied.http).toBe(403);
      expect(denied.body.error.code).toBe('scope_denied');
    }
    await sleep(1_500);
    expect(status(a1).help).not.toBeNull();
    expect((await clear(teacher)).http).toBe(204);
    await until(() => status(a1).help === null, "yordam yopilgani qurilmada ko'rindi");

    // 3) Xabar: A dagi uch qurilma `succeeded`; B o'qituvchisi A darsiga yubora olmaydi.
    const send = (lesson: string, cookie: string, text: string) =>
      teach({
        path: `/api/v1/lessons/${lesson}/commands`,
        cookie,
        message: { text, requestId: crypto.randomUUID() },
      });
    const deliver = async (lesson: string, cookie: string, text: string, pcs: Pc[]) => {
      const sent = await send(lesson, cookie, text);
      expect(sent.http).toBe(202);
      const id: string = sent.body.id;
      expect((sent.body.targets as { deviceId: string }[]).map((t) => t.deviceId).sort()).toEqual(
        pcs.map((pc) => pc.id).sort(),
      );
      for (const pc of pcs) {
        await pc.host.waitFor((l) => l.type === 'message' && l.commandId === id, `${text}: chizish`);
        pc.host.send(`rendered ${id}`);
      }
      await until(async () => {
        const row = await teach({ path: `/api/v1/commands/${id}`, cookie, result: true });
        return row.body.summary.succeeded === pcs.length;
      }, `${text}: hammasi succeeded`);
      return id;
    };
    expect((await send(lessonA, otherTeacher, 'begona')).http).toBe(403);
    const message = await deliver(lessonA, teacher, 'A xonasiga', roomA);
    // B tirik va o'z xabarini oladi: aks holda «B ga hech narsa yetmadi» bo'sh tekshiruv bo'lardi.
    const messageB = await deliver(lessonB, otherTeacher, 'B xonasiga', [b]);

    // 4) Fayl: material A dagi uch papkaga, topshiriq A darsiga.
    const material = randomBytes(256 * 1024);
    const upload = (cookie: string) =>
      hub.request('POST', `/api/v1/lessons/${lessonA}/files?name=dars.bin`, { cookie, raw: material });
    expect((await upload(otherTeacher)).status).toBe(403);
    expect((await upload(teacher)).status).toBe(201);
    const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    for (const pc of roomA) {
      const notice = await pc.host.waitFor((l) => l.type === 'notice' && l.kind === 'fileReceived', 'material keldi');
      expect(notice.name).toBe('dars.bin');
      expect(sha256(await readFile(join(pc.documents, 'dars.bin')))).toBe(sha256(material));
    }
    const work = join(await scratch('work'), 'ishim.txt');
    await writeFile(work, 'A-2 ning ishi');
    a2.host.send(`submit ${lessonA} ${work}`);
    await a2.host.waitFor((l) => l.type === 'notice' && l.kind === 'submitted', 'topshirildi');
    const submitted = await db
      .select()
      .from(lessonFiles)
      .where(and(eq(lessonFiles.kind, 'submission'), inArray(lessonFiles.lessonId, [lessonA, lessonB])));
    expect(submitted.map((f) => [f.lessonId, f.deviceId, f.status, f.sha256])).toEqual([
      [lessonA, a2.id, 'ready', sha256(Buffer.from('A-2 ning ishi'))],
    ]);

    // 5) Qayta yetkazish: hub kvitansiyani yo'qotgandek nishonlar orqaga qaytariladi. Hub `message.show` ni `sent` holatida,
    // `file.deliver` ni bir daqiqalik `acknowledged` holatida qayta beradi; qurilma natijani qayta yuboradi, ishni takrorlamaydi.
    const ofLessonA = await db.select().from(commands).where(eq(commands.lessonId, lessonA));
    expect(ofLessonA).toHaveLength(2);
    const delivered = inArray(
      commandTargets.commandId,
      ofLessonA.map((c) => c.id),
    );
    const statuses = async () => (await db.select().from(commandTargets).where(delivered)).map((t) => t.status);
    await until(async () => (await statuses()).every((s) => s === 'succeeded'), 'fayl buyrug‘i yakunlandi');
    for (const command of ofLessonA)
      await db
        .update(commandTargets)
        .set({
          status: command.type === 'message.show' ? 'sent' : 'acknowledged',
          updatedAt: new Date(Date.now() - 61_000),
        })
        .where(eq(commandTargets.commandId, command.id));
    await until(async () => (await statuses()).every((s) => s === 'succeeded'), 'kvitansiya qayta keldi', 20_000);
    expect(await statuses()).toHaveLength(6);
    for (const pc of roomA) {
      expect(lines(pc, 'message').map((l) => l.commandId)).toEqual([message]);
      expect(lines(pc, 'notice').filter((l) => l.kind === 'fileReceived')).toHaveLength(1);
      expect(await readdir(pc.documents)).toEqual(['dars.bin']);
    }

    // 6) Namoyish: ruxsatni faqat A oladi.
    const show = await teach({ path: `/api/v1/lessons/${lessonA}/show`, cookie: teacher, show: 'start' });
    expect(show.http).toBe(200);
    const showId: string = show.body.showId;
    for (const pc of roomA) {
      const open = await pc.host.waitFor((l) => l.type === 'show' && l.event === 'open', 'namoyish oynasi');
      expect(open).toMatchObject({ showId, room: showId, role: 'watch', canPublish: false });
    }

    // 7) Darsdan chiqish. Avval a-1 va a-2 bloklanadi; a-3 namoyishni ko'rib turadi.
    const locked = await teach({
      path: `/api/v1/lessons/${lessonA}/commands`,
      cookie: teacher,
      overlay: { action: 'lock', requestId: crypto.randomUUID(), targetDeviceIds: [a1.id, a2.id] },
    });
    expect(locked.http).toBe(202);
    const lock: string = locked.body.id;
    for (const pc of [a1, a2]) await until(() => status(pc).overlay.locked, 'qulf');
    await until(async () => {
      const row = await teach({ path: `/api/v1/commands/${lock}`, cookie: teacher, result: true });
      return row.body.summary.succeeded === 2;
    }, 'qulf kvitansiyasi');
    expect(status(a3).overlay.locked).toBe(false);
    expect(events(a3, 'show', 'close')).toEqual([]);
    // Ko'rsatilayotgan oqim tirikligi: tugagandan keyingi «to'xtadi» bo'sh tekshiruv bo'lmasin.
    for (const pc of roomA) expect(events(pc, 'thumbnail', 'connect').length).toBeGreaterThan(0);

    const ended = await teach({
      path: `/api/v1/lessons/${lessonA}/end`,
      cookie: teacher,
      lifecycle: { action: 'end', requestId: crypto.randomUUID() },
    });
    expect(ended.http).toBe(200);
    for (const pc of roomA) {
      await until(
        () => status(pc).lessonId === null && !status(pc).overlay.locked && status(pc).thumbnails === 'off',
        'dars tugadi: overlay va miniatura holati',
      );
      await until(
        () => events(pc, 'thumbnail', 'close').length === events(pc, 'thumbnail', 'connect').length,
        'miniatura soketi yopildi',
      );
      await until(() => events(pc, 'recording', 'stop').length > 0, 'yozuv to‘xtadi');
    }
    await until(() => events(a3, 'show', 'close').length > 0, 'a-3 namoyishi yopildi');
    const activity = () =>
      roomA.map((pc) => ({
        connects: events(pc, 'thumbnail', 'connect').length,
        starts: events(pc, 'recording', 'start').length,
        segments: events(pc, 'recording', 'segment').length,
        shows: events(pc, 'show', 'open').length,
      }));
    await sleep(1_500);
    const after = activity();
    await sleep(3_000);
    expect(activity()).toEqual(after);

    // Chiqishdagi `upload failed (Http 403)` kutilgan: dars tugashidan keyin tugaydigan yozuv bo'lagini hub qabul qilmaydi (ADR 0030).

    // 8) Chegara va takror: B faqat o'z darsi va o'z xabarini ko'rdi; hubdagi har nishon o'z xonasida.
    await until(() => status(b).lessonId === lessonB, 'B darsi davom etadi');
    expect(lines(b, 'message').map((l) => l.commandId)).toEqual([messageB]);
    expect(lines(b, 'notice')).toEqual([]);
    expect(lines(b, 'show')).toEqual([]);
    expect(lines(b, 'recording')).toEqual([]);
    for (const line of lines(b, 'status')) {
      expect([null, lessonB]).toContain(line.lessonId);
      expect(line.overlay.locked).toBe(false);
      expect(line.help).toBeNull();
    }
    for (const pc of roomA) expect(lines(pc, 'message').map((l) => l.commandId)).toEqual([message]);
    const targets = await db
      .select({ lesson: commands.lessonId, device: commandTargets.deviceId, room: devices.roomId })
      .from(commandTargets)
      .innerJoin(commands, eq(commands.id, commandTargets.commandId))
      .innerJoin(devices, eq(devices.id, commandTargets.deviceId));
    const expected = new Map([
      [lessonA, room],
      [lessonB, otherRoom],
    ]);
    expect(targets.filter((t) => expected.get(t.lesson) !== t.room)).toEqual([]);
    expect(targets.filter((t) => t.lesson === lessonA).map((t) => t.device)).toHaveLength(3 + 3 + 2);
    expect([...new Set(targets.filter((t) => t.lesson === lessonA).map((t) => t.device))].sort()).toEqual(idsA);

    for (const pc of [...roomA, b]) expect(await pc.host.quit()).toBe(0);
  } finally {
    for (const run of runs) run.kill();
    for (const dir of temp) await rm(dir, { recursive: true, force: true });
  }
}

test.skipIf(!deviceHost)(
  'D09: the .NET teacher and student clients run a lesson together on the Nest hub without leaving the room',
  async () => {
    const files = await mkdtemp(join(tmpdir(), 'ns-d09-hub-files-'));
    const recordings = await mkdtemp(join(tmpdir(), 'ns-d09-hub-recordings-'));
    let nest: TestApp | undefined;
    try {
      nest = await startTestApp({
        media,
        files: { dir: files, maxBytes: 2 ** 20, quotaBytes: 2 ** 28, retentionDays: 30 },
        recordings: {
          captureEnabled: true,
          dir: recordings,
          maxSegmentBytes: 2 ** 20,
          quotaBytes: 2 ** 28,
          retentionDays: 7,
        },
      });
      await scenario(nest, nest);
    } finally {
      await nest?.close({ force: true });
      await rm(files, { recursive: true, force: true });
      await rm(recordings, { recursive: true, force: true });
    }
  },
  180_000,
);

const onGo = migration.extend({ files: { maxBytes: 2 ** 20 }, recordings: true, media });

onGo.skipIf(!binary || !deviceHost)(
  'D09: the .NET teacher and student clients run a lesson together on the Go hub without leaving the room',
  async ({ hub: { nest, go } }) => scenario(nest, go),
  180_000,
);
