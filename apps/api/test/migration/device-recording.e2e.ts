import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { auditEvents, lessonRecordings, outbox } from '../../src/db/schema.ts';
import { startTestApp } from '../support/app.ts';
import { seedDevice } from '../support/device.ts';
import { endLesson, startLesson } from '../support/lesson.ts';
import { deviceHost, makeHostKey, runHost, writeProfile } from './device-host.ts';
import { classroom } from './go-message-fixture.ts';

// §13 (D02, Task 7): .NET agent ekran yozuvi hubning `recordingLease` ruxsati bilan: ruxsatli darsda DeviceHost sintetik MP4 bo'laklari
// (`NSMARK-REC-<n>`) `lesson_recordings` da `ready`; ruxsatsiz darsda ruxsat ham, bo'lak ham yo'q; hubda yozuv o'chiq bo'lsa 409 va spool saqlanadi;
// sakkiz kunlik arxiv fayli o'chadi; eski Companion papkalari (profil va D:) tegilmaydi. Bo'lak baytlari DB, audit va outbox'da yo'q.
// Go varianti yo'q: `/device/recordings` hali tests/migration/go-routes.txt da emas (C bosqichi).
const FAST = ['--heartbeat-ms', '1000', '--poll-wait', '2', '--capability-ms', '1000'];
const DAY = 86_400_000;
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
// Spool/arxiv fayl nomi: `<startedAt>_<seq>_<durationMs>_<lessonId>.mp4` (NetSchool.Device `RecordingSpool`).
const segmentName = (startedAt: number, lessonId: string, ext = 'mp4') =>
  `${startedAt}_${Math.floor(startedAt / 1000)}_1000_${lessonId}.${ext}`;
const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 24]),
  Buffer.from('ftypisom'),
  Buffer.from([0, 0, 2, 0]),
  Buffer.from('isomiso2'),
  Buffer.from('NSMARK-REC-SEED'),
]);

async function setup(recordings: boolean) {
  const hubDir = await mkdtemp(join(tmpdir(), 'ns-hub-rec-'));
  const nest = await startTestApp(
    recordings
      ? {
          recordings: {
            captureEnabled: true,
            dir: hubDir,
            maxSegmentBytes: 1 << 20,
            quotaBytes: 64 << 20,
            retentionDays: 7,
          },
        }
      : {},
  );
  const { orgId, siteId, room, teacher } = await classroom(nest);
  const key = makeHostKey();
  const id = await seedDevice(nest.db.db, orgId, siteId, key.publicKey, { roomId: room });
  const profile = await writeProfile(nest, { id, siteId, key });
  const state = await mkdtemp(join(tmpdir(), 'ns-device-state-'));
  const rec = await mkdtemp(join(tmpdir(), 'ns-device-rec-'));
  return { nest, hubDir, room, teacher, id, profile, state, rec };
}

test.skipIf(!deviceHost)(
  '.NET agent records only under the hub lease: authorized lesson segments become ready, bytes stay out of the database',
  async () => {
    const t = await setup(true);
    let host: ReturnType<typeof runHost> | undefined;
    try {
      const lesson = await startLesson(t.nest, t.teacher, t.room, { recordingAuthorized: true });
      expect(lesson.status).toBe(201);
      const lessonId: string = lesson.json.id;
      host = runHost(t.profile, t.state, [
        ...FAST,
        '--recording-dir',
        t.rec,
        '--recording',
        '1',
        '--recording-segment-ms',
        '1200',
      ]);

      const started = await host.waitFor(
        (l) => l.type === 'recording' && l.event === 'start',
        'ruxsat bilan yozuv boshlandi',
      );
      expect(started.lessonId).toBe(lessonId);
      expect(started.leaseMs).toBeGreaterThan(5_000);
      await host.waitFor((l) => l.type === 'status' && l.recording === 'on', 'holat: recording on');

      const ready = await until(async () => {
        const rows = await t.nest.db.db.select().from(lessonRecordings).where(eq(lessonRecordings.lessonId, lessonId));
        return rows.filter((r) => r.status === 'ready').length >= 2 ? rows.filter((r) => r.status === 'ready') : null;
      }, "sintetik bo'laklar hubda ready");
      expect(ready.every((r) => r.deviceId === t.id)).toBe(true);
      const stored = await readFile(join(t.hubDir, ready[0]?.id ?? ''));
      expect(stored.subarray(4, 8).toString()).toBe('ftyp');
      expect(stored.toString('latin1')).toMatch(/NSMARK-REC-\d+$/);
      expect(ready[0]?.size).toBe(stored.length);

      // Qabul qilingan bo'lak kompyuterda arxivda qoladi (7 kun), spool bo'shaydi.
      await until(
        async () => (await readdir(join(t.rec, 'archive'))).some((n) => n.includes(lessonId)),
        'arxivda bo‘lak',
      );
      expect(
        (
          await Promise.all((await readdir(join(t.rec, 'archive'))).map((n) => readFile(join(t.rec, 'archive', n))))
        ).every((b) => b.toString('latin1').includes('NSMARK-REC')),
      ).toBe(true);

      // Dars tugadi: ruxsat qaytariladi, yozuv to'xtaydi (oxirgi bo'lak hanuz yuboriladi) va qayta boshlanmaydi.
      const before = host.lines.filter((l) => l.type === 'recording' && l.event === 'start').length;
      expect((await endLesson(t.nest, t.teacher, lessonId)).status).toBe(200);
      await host.waitFor((l) => l.type === 'recording' && l.event === 'stop', 'dars tugadi: yozuv to‘xtadi');
      await sleep(2_500);
      expect(host.lines.filter((l) => l.type === 'recording' && l.event === 'start')).toHaveLength(before);
      await until(
        async () => (await readdir(join(t.rec, 'spool'))).length === 0,
        "spool to'liq bo'shatildi (dars tugagach ham)",
      );

      // Media qoidasi: bo'lak baytlari DB, audit va outbox'da yo'q.
      const dump = JSON.stringify([
        await t.nest.db.db.select().from(lessonRecordings),
        await t.nest.db.db.select().from(auditEvents),
        await t.nest.db.db.select().from(outbox),
      ]);
      expect(dump).not.toContain('NSMARK-REC');
      expect(dump).not.toContain(Buffer.from('NSMARK-REC').toString('base64'));
      expect(dump).not.toContain(Buffer.from('NSMARK-REC').toString('hex'));
      expect(await host.quit()).toBe(0);
    } finally {
      host?.kill();
      await t.nest.close();
      await rm(t.hubDir, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!deviceHost)(
  '.NET agent does not record a lesson without the recording authorization and creates no segment',
  async () => {
    const t = await setup(true);
    let host: ReturnType<typeof runHost> | undefined;
    try {
      const lesson = await startLesson(t.nest, t.teacher, t.room, {});
      expect(lesson.status).toBe(201);
      const lessonId: string = lesson.json.id;
      host = runHost(t.profile, t.state, [
        ...FAST,
        '--recording-dir',
        t.rec,
        '--recording',
        '1',
        '--recording-segment-ms',
        '500',
      ]);
      await host.waitFor((l) => l.type === 'status' && l.lessonId === lessonId && l.hub === 'online', 'dars holatda');
      await sleep(3_500);
      expect(host.lines.filter((l) => l.type === 'recording')).toHaveLength(0);
      expect(host.lines.filter((l) => l.type === 'status').every((l) => l.recording === 'off')).toBe(true);
      expect(await t.nest.db.db.select().from(lessonRecordings)).toHaveLength(0);
      expect(existsSync(join(t.rec, 'spool')) ? await readdir(join(t.rec, 'spool')) : []).toHaveLength(0);
      expect(await host.quit()).toBe(0);
    } finally {
      host?.kill();
      await t.nest.close();
      await rm(t.hubDir, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!deviceHost)(
  '.NET agent keeps the spooled segment when the hub has recording disabled (409) and does not archive it',
  async () => {
    const t = await setup(false);
    let host: ReturnType<typeof runHost> | undefined;
    try {
      await mkdir(join(t.rec, 'spool'), { recursive: true });
      const name = segmentName(Date.now() - 60_000, randomUUID());
      await writeFile(join(t.rec, 'spool', name), MP4);
      host = runHost(t.profile, t.state, [...FAST, '--recording-dir', t.rec]);
      await host.waitFor(
        (l) => l.type === 'status' && l.recording === 'buffering',
        'hub 409: spool yig‘ilmoqda (buffering)',
      );
      await sleep(2_500);
      expect(await readdir(join(t.rec, 'spool'))).toEqual([name]);
      expect(existsSync(join(t.rec, 'archive')) ? await readdir(join(t.rec, 'archive')) : []).toHaveLength(0);
      expect(await t.nest.db.db.select().from(lessonRecordings)).toHaveLength(0);
      expect(await host.quit()).toBe(0);
    } finally {
      host?.kill();
      await t.nest.close();
      await rm(t.hubDir, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!deviceHost)(
  '.NET agent deletes its own archive older than eight days at startup and never touches the old Companion folders',
  async () => {
    const t = await setup(true);
    let host: ReturnType<typeof runHost> | undefined;
    try {
      const now = Date.now();
      const lesson = randomUUID();
      const own = join(t.rec, 'archive');
      // Eski Companion papkalari o'quvchi yoza oladigan joy: SYSTEM xizmati ularga tegmaydi (junction/havola orqali ixtiyoriy fayl o'chishi mumkin edi).
      // Eski fayllar va yuborilmagan bo'lak xost tozalashidan keyin ham butun qolishi kerak.
      const users = await mkdtemp(join(tmpdir(), 'ns-users-'));
      const dRoot = await mkdtemp(join(tmpdir(), 'ns-droot-'));
      const profileArchive = join(users, 'ali', 'AppData', 'Roaming', 'netschool-companion', 'recordings-archive');
      const profileSpool = join(users, 'ali', 'AppData', 'Roaming', 'netschool-companion', 'recordings-spool');
      const dArchive = join(dRoot, 'ali-0123456789ab', 'recordings-archive');
      for (const dir of [own, profileArchive, profileSpool, dArchive]) await mkdir(dir, { recursive: true });
      const files = {
        oldOwn: join(own, segmentName(now - 8 * DAY, lesson)),
        youngOwn: join(own, segmentName(now - 2 * DAY, lesson)),
        oldProfile: join(profileArchive, segmentName(now - 9 * DAY, lesson, 'webm')),
        unsentProfile: join(profileSpool, segmentName(now - 60_000, lesson, 'webm')),
        oldD: join(dArchive, segmentName(now - 10 * DAY, lesson, 'webm')),
        foreign: join(own, 'notes.txt'),
      };
      for (const path of Object.values(files)) await writeFile(path, MP4);
      host = runHost(t.profile, t.state, [...FAST, '--recording-dir', t.rec]);
      await host.waitFor(
        (l) => l.type === 'status' && l.hub === 'online',
        'online (tozalash ishga tushganda bajarilgan)',
      );
      expect(existsSync(files.oldOwn)).toBe(false);
      expect(
        [files.youngOwn, files.foreign, files.oldProfile, files.unsentProfile, files.oldD].map((p) => existsSync(p)),
      ).toEqual([true, true, true, true, true]);
      expect(await t.nest.db.db.select().from(lessonRecordings)).toHaveLength(0);
      expect(await host.quit()).toBe(0);
    } finally {
      host?.kill();
      await t.nest.close();
      await rm(t.hubDir, { recursive: true, force: true });
    }
  },
  120_000,
);
