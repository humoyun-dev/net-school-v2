import { mkdtemp } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { startTestApp, type TestApp } from '../support/app.ts';
import { seedDevice } from '../support/device.ts';
import { issueCommand, startLesson } from '../support/lesson.ts';
import { deviceHost, type HostLine, type HostRun, makeHostKey, runHost, writeProfile } from './device-host.ts';
import { classroom } from './go-message-fixture.ts';

// D04: .NET agent ko'rsatuv ruxsatini oladi va oynani ochish/yopishni qaror qiladi (DeviceHost'da oyna o'rniga stdout qatorlari).
// A va B xonalarida ikki namoyish: A dagi qurilma faqat A ruxsatini oladi. X dan keyin Y boshlansa X ni yangilash 409, qurilma Y da qoladi.
// O'quvchi taqdimoti: taqdimotchi `publish`, sinfdosh `watch` (yashirin). Lock kelsa taqdimot to'xtaydi, unlock qaytaradi.
// LiveKit xona boshqaruviga alohida javob beriladi (`show.e2e.ts` kabi): bu sinov video yubormaydi. Haqiqiy SFU orqali `role=publish` nashrini
// o'qituvchi obunachisi olishi `native/media/test-interop.sh --nest` (`media-interop.ts`) da. Go varianti yo'q: `/device/show*` hali
// tests/migration/go-routes.txt da emas (C vazifasi). Heartbeat 0,5 s: oyna holati heartbeat bilan keladi.
const FLAGS = ['--heartbeat-ms', '500', '--poll-wait', '1', '--capability-ms', '1000', '--show', '1'];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check: () => Promise<boolean>, what: string, ms = 20_000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`vaqtida bajarilmadi: ${what}`);
    await sleep(100);
  }
};

let roomService: Server;
let nest: TestApp;

beforeAll(async () => {
  roomService = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise<void>((resolve) => roomService.listen(0, '127.0.0.1', resolve));
  const { port } = roomService.address() as { port: number };
  nest = await startTestApp({ media: { url: `http://127.0.0.1:${port}`, apiKey: 'test', apiSecret: 's'.repeat(40) } });
});

afterAll(async () => {
  await nest?.close();
  if (roomService?.listening) await new Promise<void>((resolve) => roomService.close(() => resolve()));
});

const shows = (host: HostRun, event: string): HostLine[] =>
  host.lines.filter((l) => l.type === 'show' && l.event === event);
const opened = (showId: string, role: string) => (l: HostLine) =>
  l.type === 'show' && l.event === 'open' && l.showId === showId && l.role === role;
const closed = (showId: string) => (l: HostLine) => l.type === 'show' && l.event === 'close' && l.showId === showId;

test.skipIf(!deviceHost)(
  '.NET agent follows teacher shows per room, stays on the newest show and stops presenting when locked',
  async () => {
    const runs: HostRun[] = [];
    try {
      const { orgId, siteId, room, otherRoom, admin, teacher, otherTeacher } = await classroom(nest);
      const origin = nest.origin.replace('https:', 'wss:');
      const start = async (roomId: string) => {
        const key = makeHostKey();
        const id = await seedDevice(nest.db.db, orgId, siteId, key.publicKey, { roomId });
        const profile = await writeProfile(nest, { id, siteId, key });
        const run = runHost(profile, await mkdtemp(join(tmpdir(), 'ns-device-state-')), FLAGS);
        runs.push(run);
        return { id, run };
      };
      const a = await start(room);
      const b = await start(otherRoom);
      const c = await start(room);
      const lessonA: string = (await startLesson(nest, teacher, room)).json.id;
      const lessonB: string = (await startLesson(nest, otherTeacher, otherRoom)).json.id;
      for (const [host, lesson] of [
        [a, lessonA],
        [b, lessonB],
        [c, lessonA],
      ] as const)
        await host.run.waitFor((l) => l.type === 'status' && l.lessonId === lesson, 'dars holatda');
      // Buyruq qabul qilinishi uchun hub qurilma capability'sini bilishi kerak: host o'zi PUT qiladi.
      await until(async () => {
        const list = await nest.request('GET', `/api/v1/sites/${siteId}/devices`, { cookie: admin });
        return JSON.stringify(list.json).includes('classroom.overlay');
      }, 'capability hubda');
      const show = async (lesson: string, cookie: string, deviceId?: string) => {
        const started = await nest.request('POST', `/api/v1/lessons/${lesson}/show`, {
          cookie,
          body: deviceId ? { deviceId } : {},
        });
        expect(started.status).toBe(200);
        return started.json as { showId: string; role: string };
      };
      const renew = (lesson: string, cookie: string, showId: string) =>
        nest.request('POST', `/api/v1/lessons/${lesson}/show/renew?showId=${showId}`, { cookie });

      // 1) Ikki xona, ikki namoyish: har qurilma faqat o'z xonasining ruxsatini oladi.
      const x = await show(lessonA, teacher);
      const y = await show(lessonB, otherTeacher);
      expect(x.showId).not.toBe(y.showId);
      const openA = await a.run.waitFor(opened(x.showId, 'watch'), 'A qurilma X ni ochdi');
      const openB = await b.run.waitFor(opened(y.showId, 'watch'), 'B qurilma Y ni ochdi');
      for (const [line, id] of [
        [openA, x.showId],
        [openB, y.showId],
      ] as const) {
        expect(line).toMatchObject({ room: id, canPublish: false, hidden: true, url: origin, origin: nest.origin });
        expect(JSON.stringify(line)).not.toMatch(/eyJ/); // token chiqarilmaydi
      }
      await sleep(1_500);
      expect(shows(a.run, 'open').every((l) => l.showId === x.showId)).toBe(true);
      expect(shows(b.run, 'open').every((l) => l.showId === y.showId)).toBe(true);
      expect(shows(c.run, 'open').map((l) => l.showId)).toEqual([x.showId]);
      // Tasdiq har 5 s da hubdan tekshirib yuboriladi.
      await a.run.waitFor(
        (l) => l.type === 'show' && l.event === 'confirm' && l.showId === x.showId,
        'UI ga tasdiq',
        12_000,
      );

      // 2) O'qituvchi X dan keyin X2 ni boshlaydi: X ni yangilash 409, qurilma X2 da qoladi.
      const x2 = await show(lessonA, teacher);
      expect((await renew(lessonA, teacher, x.showId)).status).toBe(409);
      expect((await renew(lessonA, teacher, x2.showId)).status).toBe(204);
      await a.run.waitFor(opened(x2.showId, 'watch'), 'A qurilma X2 ni ochdi');
      expect(a.run.lines.findIndex(closed(x.showId))).toBeGreaterThanOrEqual(0);
      expect(a.run.lines.findIndex(closed(x.showId))).toBeLessThan(a.run.lines.findIndex(opened(x2.showId, 'watch')));
      // Eski oynadan kelgan muvaffaqiyatsizlik X2 ga ta'sir qilmaydi.
      const closesBefore = shows(a.run, 'close').length;
      a.run.send(`show failed ${x.showId}`);
      await sleep(2_000);
      expect(shows(a.run, 'close')).toHaveLength(closesBefore);
      expect(shows(a.run, 'open').filter((l) => l.showId === x2.showId)).toHaveLength(1);
      // B xonasi A ning boshqa ko'rsatuvidan ta'sirlanmadi.
      // Aloqa uzilsa oyna yopilib qayta ochiladi: sinov yiqilsa sabab B ning hub holatida ko'rinadi.
      const hubB = JSON.stringify(b.run.lines.filter((l) => l.type === 'status').map((l) => l.hub));
      expect(
        shows(b.run, 'open').map((l) => l.showId),
        hubB,
      ).toEqual([y.showId]);
      expect((await renew(lessonB, otherTeacher, y.showId)).status).toBe(204);

      // 3) O'qituvchi to'xtatdi: qurilma oynani yopadi.
      expect(
        (await nest.request('DELETE', `/api/v1/lessons/${lessonA}/show?showId=${x2.showId}`, { cookie: teacher }))
          .status,
      ).toBe(204);
      await a.run.waitFor(closed(x2.showId), "A: ko'rsatuv to'xtadi");
      await c.run.waitFor(closed(x2.showId), "C: ko'rsatuv to'xtadi");

      // 4) O'quvchi taqdimoti: taqdimotchi `publish`, sinfdosh `watch`. Taqdimotchi o'qituvchi tokenini olmaydi.
      const present = await show(lessonA, teacher, a.id);
      expect(present.role).toBe('watch'); // o'qituvchi faqat ko'radi
      const publish = await a.run.waitFor(opened(present.showId, 'publish'), 'A qurilma taqdimotni boshladi');
      expect(publish).toMatchObject({ room: present.showId, canPublish: true });
      const peer = await c.run.waitFor(opened(present.showId, 'watch'), "C sinfdosh taqdimotni ko'radi");
      expect(peer).toMatchObject({ room: present.showId, canPublish: false, hidden: true });
      await sleep(1_000);
      expect(shows(b.run, 'open').map((l) => l.showId)).toEqual([y.showId]);
      expect((await renew(lessonA, teacher, present.showId)).status).toBe(204);

      // 5) Lock kelganda taqdimot to'xtaydi (sinfdosh davom etadi), unlock qaytaradi.
      const locked = await issueCommand(nest, teacher, lessonA, {
        type: 'overlay.lock',
        payload: { message: 'Diqqat' },
        targetDeviceIds: [a.id],
      });
      expect(locked.status).toBe(202);
      await a.run.waitFor(
        (l) => closed(present.showId)(l) && a.run.lines.filter(opened(present.showId, 'publish')).length === 1,
        "lock: taqdimot to'xtadi",
      );
      await a.run.waitFor((l) => l.type === 'status' && l.overlay.locked === true, "lock ko'rinadi");
      await sleep(1_500);
      expect(shows(a.run, 'open').filter((l) => l.showId === present.showId && l.role === 'publish')).toHaveLength(1);
      expect(shows(c.run, 'close').filter((l) => l.showId === present.showId)).toHaveLength(0);
      const unlocked = await issueCommand(nest, teacher, lessonA, {
        type: 'overlay.unlock',
        payload: {},
        targetDeviceIds: [a.id],
      });
      expect(unlocked.status).toBe(202);
      await a.run.waitFor(
        () => shows(a.run, 'open').filter((l) => l.showId === present.showId && l.role === 'publish').length === 2,
        'unlock: taqdimot qayta ochildi',
      );

      // 6) Hub ko'rsatuvni tugatdi: taqdimotchi ham, sinfdosh ham yopadi.
      expect(
        (await nest.request('DELETE', `/api/v1/lessons/${lessonA}/show?showId=${present.showId}`, { cookie: teacher }))
          .status,
      ).toBe(204);
      await a.run.waitFor(
        () => a.run.lines.filter(closed(present.showId)).length >= 2,
        "taqdimotchi: ko'rsatuv tugadi",
      );
      await c.run.waitFor(closed(present.showId), "sinfdosh: ko'rsatuv tugadi");
    } finally {
      for (const run of runs) run.kill();
    }
  },
  120_000,
);
