import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import WebSocket from 'ws';
import { auditEvents, outbox } from '../../src/db/schema.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { seedDevice } from '../support/device.ts';
import { endLesson, startLesson } from '../support/lesson.ts';
import { deviceHost, makeHostKey, runHost, writeProfile } from './device-host.ts';
import { classroom } from './go-message-fixture.ts';

// §11: .NET agent o'quvchi ekranidan kadrni (DeviceHost'da sintetik, `NSMARK-<n>`) imzolangan WSS orqali hubga yuboradi.
// 1) Dars: o'qituvchi oqimi (`/lessons/:id/thumbnails/stream`) va oxirgi kadr (`GET .../thumbnail`) uni oladi.
// 2) Dars tugagach hub 4409 bilan yopadi va qurilma qayta ulanmaydi (heartbeat'da yo'riqnoma yo'q).
// 3) Darssiz: admin xona oqimi (`/rooms/:id/thumbnails/stream`) qurilmani kuzatuvga oladi, keyingi heartbeat yuqori daraja
//    `thumbnails` yo'riqnomasini beradi va kadr admin oqimiga keladi.
// Oxirida kadr baytlari audit va outbox'da yo'q. Go varianti yo'q: `/device/thumbnails` hali tests/migration/go-routes.txt da emas.
// Heartbeat 15 s: hub 4409 ni kadr kelganda 5 s lik a'zolik tekshiruvida beradi. Tez heartbeat (1 s) agent oqimni o'zi (1000) yopib,
// 4409 ni ko'rsatmay qo'yardi. Capability 1 s: o'zgarmagan capability yopilgan oqimni qayta ochmasligi ham shu yerda tekshiriladi.
const FLAGS = ['--heartbeat-ms', '15000', '--poll-wait', '2', '--capability-ms', '1000', '--thumbnails', '1'];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async <T>(
  check: () => Promise<T | null | false> | T | null | false,
  what: string,
  ms = 25_000,
): Promise<T> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`vaqtida bajarilmadi: ${what}`);
    await sleep(100);
  }
};

// Ko'ruvchi oqimi: har ikkilik xabar = 16 bayt qurilma UUID + JPEG.
function viewer(app: TestApp, path: string, cookie: string) {
  const ws = new WebSocket(`${app.origin.replace('https:', 'wss:')}${path}`, {
    ca: app.ca,
    headers: { cookie, origin: app.origin },
  });
  ws.on('error', () => {});
  const frames: { deviceId: string; jpeg: Buffer }[] = [];
  ws.on('message', (data: Buffer, isBinary) => {
    if (!isBinary) return;
    const hex = data.subarray(0, 16).toString('hex');
    const deviceId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    frames.push({ deviceId, jpeg: data.subarray(16) });
  });
  const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
  return { ws, frames, closed };
}

test.skipIf(!deviceHost)(
  '.NET agent streams thumbnails to the Nest hub, stops without reconnecting when the lesson ends and leaves no frame bytes in the database',
  async () => {
    const nest = await startTestApp();
    let host: ReturnType<typeof runHost> | undefined;
    const viewers: ReturnType<typeof viewer>[] = [];
    try {
      const { orgId, siteId, room, admin, teacher } = await classroom(nest);
      const key = makeHostKey();
      const id = await seedDevice(nest.db.db, orgId, siteId, key.publicKey, { roomId: room });
      const profile = await writeProfile(nest, { id, siteId, key });
      const state = await mkdtemp(join(tmpdir(), 'ns-device-state-'));
      const lesson = await startLesson(nest, teacher, room);
      expect(lesson.status).toBe(201);
      const lessonId: string = lesson.json.id;

      host = runHost(profile, state, FLAGS);
      await host.waitFor(
        (l) => l.type === 'status' && l.lessonId === lessonId && l.thumbnails === 'on',
        'dars va miniatura holati',
      );
      const socket = (event: string) => host?.lines.filter((l) => l.type === 'thumbnail' && l.event === event) ?? [];

      // 1) O'qituvchi oqimi kadrni qurilma UUID si bilan oladi; yangi kadr eskisini almashtiradi.
      const teacherStream = viewer(nest, `/api/v1/lessons/${lessonId}/thumbnails/stream`, teacher);
      viewers.push(teacherStream);
      await until(() => teacherStream.frames.length >= 2, "o'qituvchi oqimi ikki kadr oldi");
      const [a, b] = teacherStream.frames;
      expect(a?.deviceId).toBe(id);
      expect([...(a?.jpeg.subarray(0, 3) ?? [])]).toEqual([0xff, 0xd8, 0xff]);
      expect(a?.jpeg.toString('latin1')).toMatch(/NSMARK-\d+-w480$/);
      expect(b?.jpeg.equals(a?.jpeg ?? Buffer.alloc(0))).toBe(false);
      const latest = await nest.request('GET', `/api/v1/lessons/${lessonId}/devices/${id}/thumbnail`, {
        cookie: teacher,
      });
      expect(latest.status).toBe(200);
      expect(latest.headers.get('content-type')).toBe('image/jpeg');
      expect(latest.bytes.toString('latin1')).toMatch(/NSMARK-\d+-w480$/);
      expect(socket('connect')).toHaveLength(1);

      // 2) Dars tugadi: hub keyingi a'zolik tekshiruvida (kadr bilan) 4409 bilan yopadi. Qayta ulanish yo'q.
      expect((await endLesson(nest, teacher, lessonId)).status).toBe(200);
      await host.waitFor(
        (l) => l.type === 'thumbnail' && l.event === 'close' && l.code === 4409,
        'hub 4409 bilan yopdi',
        25_000,
      );
      await sleep(3_000);
      expect(socket('connect')).toHaveLength(1);
      await host.waitFor(
        (l) => l.type === 'status' && l.lessonId === null && l.thumbnails === 'off',
        'dars tugadi: holat off',
        25_000,
      );
      await sleep(1_500);
      expect(socket('connect')).toHaveLength(1);

      // 3) Darssiz kuzatuv: admin xona oqimi qurilmani kuzatuvga oladi, keyingi heartbeat oqimni qayta boshlaydi.
      const adminStream = viewer(nest, `/api/v1/rooms/${room}/thumbnails/stream`, admin);
      viewers.push(adminStream);
      await host.waitFor(
        (l) => l.type === 'status' && l.lessonId === null && l.thumbnails === 'on',
        "kuzatuv yo'riqnomasi",
        30_000,
      );
      await until(() => adminStream.frames.length >= 1, 'admin oqimi darssiz kadr oldi', 20_000);
      expect(adminStream.frames[0]?.deviceId).toBe(id);
      expect(adminStream.frames[0]?.jpeg.toString('latin1')).toMatch(/NSMARK-\d+-w480$/);
      expect(socket('connect')).toHaveLength(2);
      expect(await host.quit()).toBe(0);

      // Kadr baytlari audit va outbox'da yo'q (xom, hex va base64 ko'rinishda).
      const sample = latest.bytes;
      const needles = [
        'NSMARK',
        sample.toString('hex'),
        sample.toString('base64'),
        Buffer.from('NSMARK').toString('base64').slice(0, 6),
      ];
      const dump = (rows: unknown[]) => JSON.stringify(rows, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
      const audit = dump(await nest.db.db.select().from(auditEvents));
      const queued = dump(await nest.db.db.select().from(outbox));
      expect(audit.length).toBeGreaterThan(2);
      for (const needle of needles) {
        expect(audit.includes(needle), `audit: ${needle.slice(0, 12)}`).toBe(false);
        expect(queued.includes(needle), `outbox: ${needle.slice(0, 12)}`).toBe(false);
      }
    } finally {
      for (const v of viewers) v.ws.terminate();
      host?.kill();
      await nest.close();
    }
  },
  150_000,
);
