import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { auditEvents, outbox } from '../../src/db/schema.ts';
import { startTestApp } from '../support/app.ts';
import { seedDevice } from '../support/device.ts';
import { endLesson, startLesson } from '../support/lesson.ts';
import { deviceHost, makeHostKey, runHost, writeProfile } from './device-host.ts';
import { classroom } from './go-message-fixture.ts';

// §11: .NET agent o'quvchi ekranidan kadrni (DeviceHost'da sintetik, `NSMARK-<n>`) imzolangan WSS orqali hubga yuboradi,
// o'qituvchi uni oladi. Dars tugagach hub 4409 bilan yopadi va qurilma qayta ulanmaydi. Kadr DB, audit va outbox'ga tushmaydi.
// Go varianti yo'q: `POST|WS /device/thumbnails` hali tests/migration/go-routes.txt da emas (C bosqichi), Nest har doim yuradi.
// Heartbeat 10 s: hub 4409 ni kadr kelganda 5 s lik a'zolik tekshiruvida beradi, tez heartbeat esa oqimni o'zi (1000) yopib qo'yardi.
const HEARTBEAT = ['--heartbeat-ms', '10000', '--poll-wait', '2', '--capability-ms', '1000', '--thumbnails', '1'];
const until = async <T>(check: () => Promise<T | null | false>, what: string, ms = 20_000): Promise<T> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`vaqtida bajarilmadi: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

test.skipIf(!deviceHost)(
  '.NET agent streams thumbnails to the Nest hub, stops without reconnecting when the lesson ends and leaves no frame bytes in the database',
  async () => {
    const nest = await startTestApp();
    let host: ReturnType<typeof runHost> | undefined;
    try {
      const { orgId, siteId, room, teacher } = await classroom(nest);
      const key = makeHostKey();
      const id = await seedDevice(nest.db.db, orgId, siteId, key.publicKey, { roomId: room });
      const profile = await writeProfile(nest, { id, siteId, key });
      const state = await mkdtemp(join(tmpdir(), 'ns-device-state-'));
      const lesson = await startLesson(nest, teacher, room);
      expect(lesson.status).toBe(201);
      const lessonId: string = lesson.json.id;

      host = runHost(profile, state, HEARTBEAT);
      await host.waitFor(
        (l) => l.type === 'status' && l.lessonId === lessonId && l.thumbnails === 'on',
        'dars va miniatura holati',
      );

      const url = `/api/v1/lessons/${lessonId}/devices/${id}/thumbnail`;
      const read = async (after = 0) => {
        const res = await nest.request('GET', url, { cookie: teacher });
        return res.status === 200 && Number(res.headers.get('x-ns-frame-seq')) > after ? res : null;
      };
      const first = await until(() => read(), 'birinchi kadr');
      expect(first.headers.get('content-type')).toBe('image/jpeg');
      expect([...first.bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
      expect(first.bytes.toString('latin1')).toMatch(/NSMARK-\d+-w480$/);
      // Yangi kadr eskisini almashtiradi (hub faqat oxirgisini saqlaydi).
      const later = await until(() => read(Number(first.headers.get('x-ns-frame-seq'))), 'ikkinchi kadr');
      expect(later.bytes.equals(first.bytes)).toBe(false);

      const socket = (event: string) => host?.lines.filter((l) => l.type === 'thumbnail' && l.event === event) ?? [];
      expect(socket('connect')).toHaveLength(1);

      // Dars tugadi: hub keyingi a'zolik tekshiruvida (kadr bilan) 4409 bilan yopadi.
      expect((await endLesson(nest, teacher, lessonId)).status).toBe(200);
      await host.waitFor(
        (l) => l.type === 'thumbnail' && l.event === 'close' && l.code === 4409,
        'hub 4409 bilan yopdi',
        25_000,
      );
      // Qayta ulanish yo'q: avval (to'liq jitter, 1 s gacha) ham, keyingi heartbeat'dan keyin ham (yo'riqnoma yo'q).
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect(socket('connect')).toHaveLength(1);
      await host.waitFor(
        (l) => l.type === 'status' && l.lessonId === null && l.thumbnails === 'off',
        'dars tugadi: holat off',
        20_000,
      );
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(socket('connect')).toHaveLength(1);
      expect(await host.quit()).toBe(0);

      // Kadr baytlari DB, audit va outbox'da yo'q (xom, hex va base64 ko'rinishda).
      const sample = first.bytes;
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
      host?.kill();
      await nest.close();
    }
  },
  90_000,
);
