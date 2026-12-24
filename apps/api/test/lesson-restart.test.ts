import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { commands, devices, powerActions, powerActionTargets } from '../src/db/schema.ts';
import { PowerWorker } from '../src/modules/power/power.worker.ts';
import { MaintenanceWorker } from '../src/modules/workers/maintenance.worker.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { setCapabilities, setHeartbeat } from './support/caps.ts';
import { type DeviceKey, deviceRequest, makeDeviceKey, seedDevice, seedExamWindow } from './support/device.ts';
import { idem, issueCommand, startLesson } from './support/lesson.ts';
import { loginAs } from './support/login.ts';
import { FakeMesh } from './support/mesh.ts';
import { setSiteDomain } from './support/power.ts';
import { seedBinding } from './support/remote.ts';
import { seedOrg, seedRoom, seedUser } from './support/seed.ts';

let now = 1_800_000_000_000;
const mesh = new FakeMesh();
let app: TestApp;
let orgId: string;
let siteId: string;
let roomId: string;
let teacher: string;
let teacherId: string;
let a: { id: string; key: DeviceKey };

const warning = (n: number) => `Dars tugadi. Ishingizni saqlang: kompyuter ${n} daqiqadan keyin qayta yuklanadi.`;

beforeAll(async () => {
  app = await startTestApp({ now: () => now, deviceManagement: mesh.factory, mesh: { connected: true } });
});
beforeEach(async () => {
  await app.db.reset();
  ({ orgId, siteId } = await seedOrg(app.db.db));
  roomId = await seedRoom(app.db.db, orgId, siteId, '101');
  teacherId = await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
  teacher = await loginAs(app, 'teacher1');
  const key = makeDeviceKey();
  const id = await seedDevice(app.db.db, orgId, siteId, key.publicKey, { roomId });
  await setCapabilities(app.db.db, orgId, id, { 'classroom.message': { state: 'available' } });
  await setHeartbeat(app.db.db, id, now);
  a = { id, key };
});
afterAll(async () => {
  await app?.close();
});

const start = async (room = roomId) => (await startLesson(app, teacher, room)).json.id as string;
const end = (lessonId: string, body: unknown, key = idem()) =>
  app.request('POST', `/api/v1/lessons/${lessonId}/end`, { body, cookie: teacher, headers: key });
const pull = async () => {
  now += 1;
  return (await deviceRequest(app, a.key, a.id, 'GET', '/api/v1/device/commands?wait=0', undefined, now)).json
    .commands as { type: string; payload: { text?: string } }[];
};
const actions = () => app.db.db.select().from(powerActions);

describe('lesson-end restart', () => {
  test('end without restart schedules nothing', async () => {
    const lessonId = await start();
    expect((await end(lessonId, { restart: false })).status).toBe(200);
    expect(await actions()).toEqual([]);
    expect(await pull()).toEqual([]);
  });

  test('end with restart schedules a reboot in 1 minute and warns the devices', async () => {
    const lessonId = await start();
    const at = now;
    expect((await end(lessonId, { restart: true })).status).toBe(200);
    const [action, ...rest] = await actions();
    expect(rest).toEqual([]);
    expect(action).toMatchObject({
      organizationId: orgId,
      type: 'reboot',
      status: 'scheduled',
      lessonId,
      requestedBy: teacherId,
      scope: { kind: 'devices', deviceIds: [a.id] },
      siteIds: [siteId],
    });
    expect(action?.runAt.getTime()).toBe(at + 60_000);
    expect(await pull()).toMatchObject([{ type: 'message.show', payload: { text: warning(1) } }]);
  });

  test('an overdue lesson schedules a reboot in 10 minutes', async () => {
    const lessonId = await start();
    now += 90 * 60_000 + 1_000;
    await setHeartbeat(app.db.db, a.id, now);
    await app.get<MaintenanceWorker>(MaintenanceWorker).tick(now);
    const [action] = await actions();
    expect(action).toMatchObject({ lessonId, status: 'scheduled', requestedBy: teacherId });
    expect(action?.runAt.getTime()).toBe(now + 600_000);
    expect(await pull()).toMatchObject([{ type: 'message.show', payload: { text: warning(10) } }]);
  });

  test('replaying end creates one action and one warning', async () => {
    const lessonId = await start();
    const key = idem();
    expect((await end(lessonId, { restart: true }, key)).status).toBe(200);
    expect((await end(lessonId, { restart: true }, key)).status).toBe(200);
    expect(await actions()).toHaveLength(1);
    expect(await app.db.db.select().from(commands)).toHaveLength(1);
  });

  test('a message sent during the lesson is not delivered after it ends', async () => {
    const lessonId = await start();
    await issueCommand(app, teacher, lessonId, { type: 'message.show', payload: { text: 'old' } });
    await end(lessonId, { restart: false });
    expect(await pull()).toEqual([]);
  });

  test('a lesson without devices ends without a reboot', async () => {
    const empty = await seedRoom(app.db.db, orgId, siteId, '102');
    await seedUser(app.db.db, orgId, 'teacher2', [{ role: 'teacher', siteId }], { roomIds: [empty] });
    teacher = await loginAs(app, 'teacher2');
    const lessonId = await start(empty);
    expect((await end(lessonId, { restart: true })).status).toBe(200);
    expect(await actions()).toEqual([]);
  });

  test('starting a lesson in the room cancels the pending reboot', async () => {
    const lessonId = await start();
    await end(lessonId, { restart: true });
    await start();
    const [action] = await app.db.db.select().from(powerActions).where(eq(powerActions.lessonId, lessonId));
    expect(action?.status).toBe('cancelled');
  });
});

describe('pending restart', () => {
  const state = async (cookie = teacher) =>
    (await app.request('GET', `/api/v1/rooms/${roomId}/restart`, { cookie })).json;
  const runNow = (lessonId: string, cookie = teacher) =>
    app.request('POST', `/api/v1/lessons/${lessonId}/restart`, { body: {}, cookie, headers: idem() });
  const cancel = (lessonId: string, cookie = teacher) =>
    app.request('DELETE', `/api/v1/lessons/${lessonId}/restart`, { cookie });
  const overdue = async () => {
    const lessonId = await start();
    now += 90 * 60_000 + 1_000;
    await setHeartbeat(app.db.db, a.id, now);
    await app.get<MaintenanceWorker>(MaintenanceWorker).tick(now);
    teacher = await loginAs(app, 'teacher1');
    return lessonId;
  };

  test('the owner sees it and can run it in 1 minute', async () => {
    const lessonId = await overdue();
    expect(await state()).toEqual({
      restart: { lessonId, runAt: new Date(now + 600_000).toISOString(), deviceCount: 1, canManage: true },
    });
    await pull();
    expect((await runNow(lessonId)).status).toBe(200);
    expect((await actions())[0]?.runAt.getTime()).toBe(now + 60_000);
    expect((await pull()).map((c) => c.payload.text)).toContain(warning(1));
  });

  // Laptop sinovida topildi: har bosishda qayta yuklash yana 1 daqiqaga surilib, ogohlantirish qayta chiqardi.
  test('pressing "run now" again does not postpone the reboot or warn again', async () => {
    const lessonId = await overdue();
    await pull();
    await runNow(lessonId);
    const due = now + 60_000;
    const warnings = async () => (await app.db.db.select().from(commands)).length;
    const sent = await warnings();
    now += 40_000;
    expect((await runNow(lessonId)).status).toBe(200);
    expect((await actions())[0]?.runAt.getTime()).toBe(due);
    expect(await warnings()).toBe(sent);
  });

  test('the owner can cancel it', async () => {
    const lessonId = await overdue();
    expect((await cancel(lessonId)).status).toBe(204);
    expect((await actions())[0]?.status).toBe('cancelled');
    expect(await state()).toEqual({ restart: null });
  });

  test('another teacher cannot run or cancel it', async () => {
    const lessonId = await overdue();
    await seedUser(app.db.db, orgId, 'teacher2', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
    const other = await loginAs(app, 'teacher2');
    expect((await runNow(lessonId, other)).json.error.code).toBe('scope_denied');
    expect((await cancel(lessonId, other)).json.error.code).toBe('scope_denied');
    expect((await actions())[0]?.status).toBe('scheduled');
  });

  test('a started reboot can no longer be changed', async () => {
    const lessonId = await overdue();
    now += 600_000;
    await app.get<PowerWorker>(PowerWorker).tick(now);
    expect((await runNow(lessonId)).status).toBe(409);
    expect((await cancel(lessonId)).status).toBe(409);
  });
});

describe('no unintended reboot', () => {
  const tick = () => app.get<MaintenanceWorker>(MaintenanceWorker).tick(now);
  const endRestart = async () => {
    const lessonId = await start();
    await end(lessonId, { restart: true });
    return lessonId;
  };
  const timedOut = async () => {
    const lessonId = await start();
    now += 90 * 60_000 + 1_000;
    await setHeartbeat(app.db.db, a.id, now);
    await tick();
    teacher = await loginAs(app, 'teacher1');
    return lessonId;
  };
  const cancel = (lessonId: string) =>
    app.request('DELETE', `/api/v1/lessons/${lessonId}/restart`, { cookie: teacher });

  test('a lesson found long after its end (hub was down) is not rebooted', async () => {
    await start();
    now += 15 * 3_600_000;
    await setHeartbeat(app.db.db, a.id, now);
    await tick();
    expect(await actions()).toEqual([]);
    expect(await pull()).toEqual([]);
  });

  test('a lesson reboot missed by more than 2 minutes does not run', async () => {
    await endRestart();
    now += 60_000 + 121_000;
    await app.get<PowerWorker>(PowerWorker).tick(now);
    expect((await actions())[0]?.status).toBe('missed');
  });

  test('a new lesson stops a reboot that started but was not sent', async () => {
    await endRestart();
    const [action] = await actions();
    if (!action) throw new Error('no action');
    await app.db.db.update(powerActions).set({ status: 'running' }).where(eq(powerActions.id, action.id));
    await app.db.db.insert(powerActionTargets).values({
      actionId: action.id,
      deviceId: a.id,
      organizationId: orgId,
      siteId,
      status: 'pending',
      updatedAt: new Date(now),
    });
    await start();
    const [target] = await app.db.db.select().from(powerActionTargets);
    expect(target?.status).toBe('cancelled');
  });

  async function dueReboot() {
    mesh.powerRequests.length = 0;
    mesh.forcedRequests.length = 0;
    await setSiteDomain(app.db.db, siteId, '');
    await seedBinding(app.db.db, {
      orgId,
      siteId,
      deviceId: a.id,
      meshDomainId: '',
      meshNodeId: a.id,
      boundBy: teacherId,
    });
    mesh.nodes.set(a.id, { domain: '', name: 'pc', online: true });
    await endRestart();
    now += 60_000;
    return app.get<PowerWorker>(PowerWorker);
  }

  async function sentReboot() {
    const power = await dueReboot();
    await power.tick(now);
    expect(mesh.powerRequests.map((r) => r.type)).toEqual(['reboot']);
    return power;
  }

  // Dars tugagach admin imtihon yozuvini darssiz yoqdi: qayta yuklash ishni va yozuvni uzardi.
  test('a computer in exam recording is not rebooted after the lesson', async () => {
    const power = await dueReboot();
    await seedExamWindow(app.db.db, orgId, siteId, a.id, now - 30_000);
    mesh.beforeList = async () => {
      mesh.beforeList = null;
      now += 9_000; // ro'yxat sekin keldi
    };
    await power.tick(now);
    expect(mesh.powerRequests).toEqual([]);
    // Tugash vaqti yuborish vaqtidan oldin emas.
    expect(await app.db.db.select().from(powerActionTargets)).toMatchObject([
      { status: 'cancelled', sentAt: new Date(now), finishedAt: new Date(now) },
    ]);
  });

  test('a soft reboot cannot escalate once exam recording starts', async () => {
    const power = await sentReboot();
    await seedExamWindow(app.db.db, orgId, siteId, a.id, now + 30_000);
    now += 61_000;
    await power.tick(now);
    expect(mesh.forcedRequests).toEqual([]);
    expect(await app.db.db.select().from(powerActionTargets)).toMatchObject([{ status: 'cancelled', forcedAt: null }]);
  });

  test('a finished exam recording does not hold the reboot back', async () => {
    const power = await dueReboot();
    await seedExamWindow(app.db.db, orgId, siteId, a.id, now - 30_000, now - 10_000);
    await power.tick(now);
    expect(mesh.powerRequests.map((r) => r.type)).toEqual(['reboot']);
  });

  test('a soft reboot cannot escalate in the next lesson', async () => {
    const power = await sentReboot();
    now += 30_000;
    expect(await start()).toBeTruthy();
    now += 31_000;
    await power.tick(now);
    expect(mesh.forcedRequests).toEqual([]);
    expect(await app.db.db.select().from(powerActionTargets)).toMatchObject([{ status: 'cancelled', forcedAt: null }]);
  });

  test('a legacy sent row cannot escalate after the device moves to another active lesson', async () => {
    const power = await sentReboot();
    const other = await seedRoom(app.db.db, orgId, siteId, '102');
    await seedUser(app.db.db, orgId, 'teacher2', [{ role: 'teacher', siteId }], { roomIds: [other] });
    await app.db.db.update(devices).set({ roomId: other }).where(eq(devices.id, a.id));
    teacher = await loginAs(app, 'teacher2');
    expect(await start(other)).toBeTruthy();
    // Oldingi versiya dars ochilganda yuborilgan targetni bekor qilmagan.
    await app.db.db
      .update(powerActionTargets)
      .set({ status: 'sent', finishedAt: null })
      .where(eq(powerActionTargets.deviceId, a.id));
    now += 61_000;
    await power.tick(now);
    expect(mesh.forcedRequests).toEqual([]);
    expect(await app.db.db.select().from(powerActionTargets)).toMatchObject([{ status: 'cancelled', forcedAt: null }]);
  });

  test('a force observation already in flight cannot override a new lesson', async () => {
    const power = await sentReboot();
    now += 61_000;
    let reached!: () => void;
    let release!: () => void;
    const observing = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mesh.beforeList = async () => {
      reached();
      await gate;
    };
    const tick = power.tick(now);
    try {
      await observing;
      expect(await start()).toBeTruthy();
    } finally {
      mesh.beforeList = null;
      release();
      await tick;
    }
    expect(mesh.forcedRequests).toEqual([]);
    expect(await app.db.db.select().from(powerActionTargets)).toMatchObject([{ status: 'cancelled', forcedAt: null }]);
  });

  test('without a new lesson the stalled reboot still escalates once', async () => {
    const power = await sentReboot();
    now += 61_000;
    await power.tick(now);
    await power.tick(now + 5_000);
    expect(mesh.forcedRequests.map((r) => r.nodeId)).toEqual([a.id]);
  });

  test('a device moved to another room is not rebooted during that lesson', async () => {
    await endRestart();
    const other = await seedRoom(app.db.db, orgId, siteId, '102');
    await seedUser(app.db.db, orgId, 'teacher2', [{ role: 'teacher', siteId }], { roomIds: [other] });
    await app.db.db.update(devices).set({ roomId: other }).where(eq(devices.id, a.id));
    teacher = await loginAs(app, 'teacher2');
    await start(other);
    expect((await actions())[0]?.status).toBe('cancelled');
  });

  test('cancelling withdraws the undelivered warning', async () => {
    const lessonId = await timedOut();
    await cancel(lessonId);
    expect(await pull()).toEqual([]);
  });

  test('a new lesson withdraws the undelivered warning', async () => {
    await endRestart();
    await start();
    expect(await pull()).toEqual([]);
  });

  test('"run now" replaces the earlier warning', async () => {
    const lessonId = await timedOut();
    await app.request('POST', `/api/v1/lessons/${lessonId}/restart`, { body: {}, cookie: teacher, headers: idem() });
    expect((await pull()).map((c) => c.payload.text)).toEqual([warning(1)]);
  });

  test('a warning older than a minute is not delivered', async () => {
    await timedOut();
    now += 61_000;
    expect(await pull()).toEqual([]);
  });

  test('another teacher of the room sees the restart but cannot manage it', async () => {
    await timedOut();
    await seedUser(app.db.db, orgId, 'teacher3', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
    const other = await loginAs(app, 'teacher3');
    const res = await app.request('GET', `/api/v1/rooms/${roomId}/restart`, { cookie: other });
    expect(res.json.restart.canManage).toBe(false);
  });
});
