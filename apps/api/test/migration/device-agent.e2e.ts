import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandSchema } from '@netschool/contracts';
import { expect, test } from 'vitest';
import { startTestApp, type TestApp } from '../support/app.ts';
import { seedDevice } from '../support/device.ts';
import { issueCommand, startLesson } from '../support/lesson.ts';
import { deviceHost, type HostRun, makeHostKey, runHost, writeProfile } from './device-host.ts';
import { binary, classroom, migration } from './go-message-fixture.ts';

// §15.1: .NET agent sikli haqiqiy hub'ga qarshi: heartbeat, long-poll, kvitansiya, yordam, ro'yxatdan chiqarish.
// Go varianti: `POST /device/heartbeat` va `GET /device/commands` hali tests/migration/go-routes.txt da yo'q (C Task 11 va 8),
// shuning uchun Go "old eshik" rejimida (fallback) ishlaydi: kvitansiya Go'da, qolgan yo'llar Nest'ga uzatiladi.
// Go receipt prototipi faqat `message.show` ni qabul qiladi (boshqa tur 409), shuning uchun Go variantida lock/unlock sinalmaydi.
// Heartbeat 1 s: rad etilgan holat ikki heartbeat xatosidan keyin (backoff 250 ms - 1,5 s bilan) bir necha soniyada chiqadi.
const FAST = ['--heartbeat-ms', '1000', '--poll-wait', '2', '--capability-ms', '1000'];
const until = async (check: () => Promise<boolean>, what: string, ms = 20_000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`vaqtida bajarilmadi: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

// `nest`: o'qituvchi va ma'lumotlar bazasi; `hub`: qurilma ulanadigan manzil (Nest yoki Go).
// `overlay`: lock/unlock kvitansiyasi `hub` da qabul qilinadimi (Go prototipi hozircha faqat `message.show` ni qabul qiladi).
async function scenario(nest: TestApp, hub: { origin: string; ca: string }, overlay: boolean) {
  const runs: HostRun[] = [];
  try {
    const { orgId, siteId, room, admin, teacher } = await classroom(nest);
    const key = makeHostKey();
    const id = await seedDevice(nest.db.db, orgId, siteId, key.publicKey, { roomId: room });
    const profile = await writeProfile(hub, { id, siteId, key });
    const state = await mkdtemp(join(tmpdir(), 'ns-device-state-'));
    const start = () => {
      const run = runHost(profile, state, FAST);
      runs.push(run);
      return run;
    };

    const host = start();
    await host.waitFor((l) => l.type === 'status' && l.hub === 'online', 'online holat');
    const lesson = await startLesson(nest, teacher, room);
    expect(lesson.status).toBe(201);
    const lessonId: string = lesson.json.id;
    await host.waitFor((l) => l.type === 'status' && l.lessonId === lessonId, 'dars holatda');
    // Buyruq qabul qilinishi uchun hub qurilma capability'sini bilishi kerak: host o'zi PUT qiladi.
    await until(async () => {
      const list = await nest.request('GET', `/api/v1/sites/${siteId}/devices`, { cookie: admin });
      return JSON.stringify(list.json).includes('classroom.message');
    }, 'capability hubda');

    // Xabar: host chizadi, `rendered` dan keyingina hubdagi nishon succeeded bo'ladi.
    const issued = await issueCommand(nest, teacher, lessonId, {
      type: 'message.show',
      payload: { text: 'Salom' },
      targetDeviceIds: [id],
    });
    expect(issued.status).toBe(202);
    const { id: commandId } = commandSchema.parse(issued.json);
    const shown = await host.waitFor((l) => l.type === 'message' && l.commandId === commandId, 'xabar chizish');
    expect(shown.text).toBe('Salom');
    const targetStatus = async () =>
      (await nest.request('GET', `/api/v1/commands/${commandId}`, { cookie: teacher })).json.targets[0].status;
    await until(async () => (await targetStatus()) === 'acknowledged', 'ack hubda');
    expect(await targetStatus()).not.toBe('succeeded');
    host.send(`rendered ${commandId}`);
    await until(async () => (await targetStatus()) === 'succeeded', 'succeeded hubda');

    // Qayta ishga tushish: natija diskda, xabar qayta ko'rsatilmaydi.
    expect(await host.quit()).toBe(0);
    const again = start();
    await again.waitFor((l) => l.type === 'status' && l.hub === 'online', 'qayta ishga tushgandan keyin online');
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(again.lines.filter((l) => l.type === 'message')).toEqual([]);
    expect(await targetStatus()).toBe('succeeded');

    if (overlay) {
      // Overlay: lock xabar bilan, unlock.
      const lock = await issueCommand(nest, teacher, lessonId, {
        type: 'overlay.lock',
        payload: { message: 'Diqqat' },
        targetDeviceIds: [id],
      });
      expect(lock.status).toBe(202);
      await again.waitFor(
        (l) => l.type === 'status' && l.overlay.locked && l.overlay.message === 'Diqqat',
        "lock ko'rinadi",
      );
      const unlock = await issueCommand(nest, teacher, lessonId, {
        type: 'overlay.unlock',
        payload: {},
        targetDeviceIds: [id],
      });
      expect(unlock.status).toBe(202);
      await until(
        async () =>
          again.lines.at(-1)?.type === 'status' &&
          !again.lines.filter((l) => l.type === 'status').at(-1).overlay.locked,
        "unlock ko'rinadi",
      );
    }

    // Yordam: hubda ochiladi, qaytarib olinganda yopiladi.
    const open = async () =>
      (await nest.request('GET', `/api/v1/events?roomId=${room}`, { cookie: teacher })).json.snapshot.helpRequests
        .length;
    again.send('help raise');
    await until(async () => (await open()) === 1, "yordam so'rovi hubda");
    await again.waitFor((l) => l.type === 'status' && l.help !== null, 'yordam holatda');
    again.send('help withdraw');
    await until(async () => (await open()) === 0, "yordam so'rovi yopildi");

    // Ro'yxatdan chiqarilgan qurilma: rejected.
    expect((await nest.request('DELETE', `/api/v1/devices/${id}`, { cookie: admin })).status).toBe(204);
    await again.waitFor((l) => l.type === 'status' && l.hub === 'rejected', 'rejected holat', 30_000);
    expect(await again.quit()).toBe(0);
  } finally {
    for (const run of runs) run.kill();
  }
}

test.skipIf(!deviceHost)(
  '.NET agent loop against the Nest hub: message, help, restart without redisplay, lock and retirement',
  async () => {
    const app = await startTestApp();
    try {
      await scenario(app, app, true);
    } finally {
      await app.close();
    }
  },
);

const fronted = migration.extend({ fallback: true });
fronted.skipIf(!binary || !deviceHost)('.NET agent loop through the Go front door', async ({ hub: { nest, go } }) => {
  await scenario(nest, go, false);
});
