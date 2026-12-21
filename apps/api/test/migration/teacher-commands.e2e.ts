import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandSchema, eventsResponseSchema } from '@netschool/contracts';
import { lte } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { events } from '../../src/db/schema.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { seedDevice } from '../support/device.ts';
import { startLesson } from '../support/lesson.ts';
import { deviceHost, type HostRun, makeHostKey, runHost, writeProfile } from './device-host.ts';
import { binary, classroom, migration } from './go-message-fixture.ts';
import { probe } from './probe.ts';

// D03: .NET o'qituvchi mijozi bloklaydi/ochadi, har qurilma natijasini o'qiydi va xona hodisalarini kursor bilan kuzatadi.
// Go varianti: buyruqlar (C Task 8) va hodisalar (C Task 9) yo'llari tests/migration/go-routes.txt ga tushgach yoqiladi.
const goRoutes = readFileSync(new URL('../../../../tests/migration/go-routes.txt', import.meta.url), 'utf8').split(
  '\n',
);
const goOwnsCommands = [
  'POST /api/v1/lessons/:lessonId/commands',
  'GET /api/v1/commands/:commandId',
  'GET /api/v1/events',
].every((route) => goRoutes.includes(route));

const FAST = ['--heartbeat-ms', '1000', '--poll-wait', '2', '--capability-ms', '1000'];
const until = async (check: () => Promise<boolean> | boolean, what: string, ms = 20_000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`vaqtida bajarilmadi: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

async function scenario(nest: TestApp, hub: Pick<TestApp, 'origin' | 'ca'>) {
  const runs: HostRun[] = [];
  try {
    const { orgId, siteId, room, admin, teacher, otherTeacher } = await classroom(nest);
    const pcs: { id: string; host: HostRun }[] = [];
    for (const name of ['pc-a', 'pc-b']) {
      const key = makeHostKey();
      const id = await seedDevice(nest.db.db, orgId, siteId, key.publicKey, { roomId: room, hostname: name });
      const profile = await writeProfile(hub, { id, siteId, key });
      const host = runHost(profile, await mkdtemp(join(tmpdir(), 'ns-device-state-')), FAST);
      runs.push(host);
      await host.waitFor((l) => l.type === 'status' && l.hub === 'online', `${name} online`);
      pcs.push({ id, host });
    }
    const [a, b] = pcs as [(typeof pcs)[0], (typeof pcs)[0]];
    const lesson = await startLesson(nest, teacher, room);
    expect(lesson.status).toBe(201);
    const lessonId: string = lesson.json.id;
    await until(async () => {
      const list = await nest.request('GET', `/api/v1/sites/${siteId}/devices`, { cookie: admin });
      return (JSON.stringify(list.json).match(/classroom\.overlay/g) ?? []).length >= 2;
    }, 'qurilmalar overlay imkoniyatini hubga yozdi');

    const path = `/api/v1/lessons/${lessonId}/commands`;
    const [snapshotRow] = await probe(hub, 'dotnet', 'teacher-events-snapshot', [
      { path: '/api/v1/events', cookie: teacher, events: { roomId: room } },
    ]);
    const snapshot = eventsResponseSchema.parse(snapshotRow?.body);
    expect(snapshot.resync).toBe(true);
    expect(snapshot.snapshot?.lesson?.id).toBe(lessonId);

    // Bloklash: bir bosish — bitta Idempotency-Key. Ayni kalit ayni buyruqni qaytaradi, boshqa o'qituvchi 403 oladi.
    const lockKey = randomUUID();
    const lock = { path, cookie: teacher, overlay: { action: 'lock' as const, requestId: lockKey, message: 'Diqqat' } };
    const issued = await probe(hub, 'dotnet', 'teacher-lock', [
      lock,
      lock,
      { ...lock, cookie: otherTeacher },
      { ...lock, overlay: { ...lock.overlay, requestId: randomUUID(), targetDeviceIds: [randomUUID()] } },
    ]);
    expect(issued.map((row) => row.http)).toEqual([202, 202, 403, 403]);
    expect(issued[1]?.body).toEqual(issued[0]?.body);
    expect(issued[2]?.body.error.code).toBe('scope_denied');
    expect(issued[3]?.body.error.code).toBe('scope_denied');
    const locked = commandSchema.parse(issued[0]?.body);
    expect(locked.type).toBe('overlay.lock');
    // Probe qaytargan zahoti har qurilma nishoni ko'rinadi.
    expect(locked.targets.map((t) => t.deviceId).sort()).toEqual([a.id, b.id].sort());

    const result = async (id: string, cookie = teacher) =>
      commandSchema.parse(
        (await probe(hub, 'dotnet', 'teacher-result', [{ path: `/api/v1/commands/${id}`, cookie, result: true }]))[0]
          ?.body,
      );
    // DeviceHost kvitansiya yuborgach nishonlar succeeded bo'ladi.
    let current = locked;
    await until(async () => {
      current = await result(locked.id);
      return current.summary.succeeded === 2;
    }, 'ikkala nishon succeeded');
    expect(current.targets.every((t) => t.status === 'succeeded' && t.reason === null)).toBe(true);
    await a.host.waitFor(
      (l) => l.type === 'status' && l.overlay.locked && l.overlay.message === 'Diqqat',
      'pc-a bloklandi',
    );
    await b.host.waitFor((l) => l.type === 'status' && l.overlay.locked, 'pc-b bloklandi');
    expect(
      (
        await probe(hub, 'dotnet', 'teacher-result-denied', [
          { path: `/api/v1/commands/${locked.id}`, cookie: otherTeacher, result: true },
        ])
      )[0]?.http,
    ).toBe(403);

    // Tanlangan qator: faqat pc-a ochiladi, pc-b bloklangan qoladi.
    const [unlockRow] = await probe(hub, 'dotnet', 'teacher-unlock-one', [
      { path, cookie: teacher, overlay: { action: 'unlock', requestId: randomUUID(), targetDeviceIds: [a.id] } },
    ]);
    const unlocked = commandSchema.parse(unlockRow?.body);
    expect(unlocked.targets.map((t) => t.deviceId)).toEqual([a.id]);
    await until(async () => (await result(unlocked.id)).summary.succeeded === 1, 'pc-a ochildi');
    await until(
      () => a.host.lines.filter((l) => l.type === 'status').at(-1)?.overlay.locked === false,
      'pc-a holati ochiq',
    );
    expect(b.host.lines.filter((l) => l.type === 'status').at(-1)?.overlay.locked).toBe(true);

    // Kursordan keyingi hodisalar: command.created va nishon o'zgarishlari, so'ng bo'sh sahifa.
    const [deltaRow] = await probe(hub, 'dotnet', 'teacher-events-delta', [
      { path: '/api/v1/events', cookie: teacher, events: { roomId: room, after: snapshot.cursor } },
    ]);
    const delta = eventsResponseSchema.parse(deltaRow?.body);
    expect(delta.resync).toBe(false);
    const created = delta.events.filter((e) => e.type === 'command.created').map((e) => e.data.commandId);
    expect(created).toEqual([locked.id, unlocked.id]);
    expect(delta.events.filter((e) => e.type === 'command.target_updated').length).toBeGreaterThanOrEqual(6);
    for (const e of delta.events) expect(BigInt(e.seq)).toBeGreaterThan(BigInt(snapshot.cursor));

    // Long-poll: kursor oxirgisi bo'lsa so'rov yangi hodisagacha kutadi va unlock paydo bo'lishi bilan qaytadi.
    const started = Date.now();
    const waiting = probe(hub, 'dotnet', 'teacher-events-wait', [
      { path: '/api/v1/events', cookie: teacher, events: { roomId: room, after: delta.cursor, wait: 8 } },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const [unlockAll] = await probe(hub, 'dotnet', 'teacher-unlock-all', [
      { path, cookie: teacher, overlay: { action: 'unlock', requestId: randomUUID() } },
    ]);
    const woken = eventsResponseSchema.parse((await waiting)[0]?.body);
    expect(Date.now() - started).toBeLessThan(7_000);
    expect(woken.events.map((e) => e.type)).toContain('command.created');
    expect(woken.events.some((e) => e.data.commandId === unlockAll?.body.id)).toBe(true);

    // Eskirgan kursor: hub to'liq holatni qaytaradi (resync), mijoz uni qabul qiladi.
    await nest.db.db.delete(events).where(lte(events.seq, Number(snapshot.cursor) + 2));
    const [staleRow] = await probe(hub, 'dotnet', 'teacher-events-stale', [
      { path: '/api/v1/events', cookie: teacher, events: { roomId: room, after: String(Number(snapshot.cursor) - 1) } },
    ]);
    const stale = eventsResponseSchema.parse(staleRow?.body);
    expect(stale.resync).toBe(true);
    expect(stale.snapshot?.lesson?.id).toBe(lessonId);
    expect(stale.snapshot?.commands.map((c) => c.id)).toEqual(expect.arrayContaining([locked.id, unlocked.id]));
  } finally {
    for (const run of runs) run.kill();
  }
}

test.skipIf(!deviceHost)(
  '.NET teacher locks and unlocks the room, reads per-device results and follows the lesson events (Nest)',
  async () => {
    // Long-poll uyg'onishi outbox workeri orqali keladi: fon workerlari yoqiladi.
    const app = await startTestApp({ workers: true });
    try {
      await scenario(app, app);
    } finally {
      await app.close();
    }
  },
);

// Qurilma va o'qituvchi Go orqali ulanadi (old eshik, Nest zaxirada).
migration.extend({ fallback: true }).skipIf(!binary || !deviceHost || !goOwnsCommands)(
  '.NET teacher talks to the Go hub for commands and events',
  async ({ hub: { nest, go } }) => {
    await scenario(nest, go);
  },
);
