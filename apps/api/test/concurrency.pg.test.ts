import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  commandTargets,
  controlLeases,
  events,
  helpRequests,
  lessons,
  outbox,
  remoteSessions,
  sites,
} from '../src/db/schema.ts';
import { EventLog } from '../src/modules/events/event-log.ts';
import { PowerWorker } from '../src/modules/power/power.worker.ts';
import { OutboxWorker } from '../src/modules/workers/outbox.worker.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { setCapabilities, setHeartbeat } from './support/caps.ts';
import { type DeviceKey, deviceRequest, makeDeviceKey, seedDevice } from './support/device.ts';
import { endLesson, idem, issueCommand, startLesson } from './support/lesson.ts';
import { loginAs } from './support/login.ts';
import { FakeMesh } from './support/mesh.ts';
import { confirmedPower, seedBoundDevice } from './support/power.ts';
import { FakeRemote, seedBinding } from './support/remote.ts';
import { seedOrg, seedRoom, seedUser } from './support/seed.ts';

// Faqat real PostgreSQL'da (CI: TEST_DATABASE_URL): PGlite bitta ulanishda tranzaksiyalarni ketma-ket bajaradi.
const realPg = Boolean(process.env.TEST_DATABASE_URL);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!realPg)('concurrency on real PostgreSQL', () => {
  let now = 1_800_000_000_000;
  let app: TestApp;
  let orgId: string;
  let siteId: string;
  let roomId: string;
  let teacher: string;
  let device: { id: string; key: DeviceKey };
  const mesh = new FakeMesh();
  const remote = new FakeRemote();

  beforeAll(async () => {
    app = await startTestApp({ now: () => now, deviceManagement: mesh.factory, remote: remote.upstream });
  });
  beforeEach(async () => {
    await app.db.reset();
    ({ orgId, siteId } = await seedOrg(app.db.db));
    roomId = await seedRoom(app.db.db, orgId, siteId, '101');
    const teacherId = await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], {
      roomIds: [roomId],
    });
    teacher = await loginAs(app, 'teacher1');
    const key = makeDeviceKey();
    const id = await seedDevice(app.db.db, orgId, siteId, key.publicKey, { roomId });
    await setCapabilities(app.db.db, orgId, id, { 'classroom.message': { state: 'available' } });
    await setHeartbeat(app.db.db, id, now);
    device = { id, key };
    // MeshCentral'da bog'langan, agenti online qurilma (remote sessiya darvozasi uchun).
    await app.db.db.update(sites).set({ meshDomainId: 'dom-a' }).where(eq(sites.id, siteId));
    await seedBinding(app.db.db, {
      orgId,
      siteId,
      deviceId: id,
      meshDomainId: 'dom-a',
      meshNodeId: 'node-1',
      boundBy: teacherId,
    });
    mesh.nodes.clear();
    mesh.nodes.set('node-1', { domain: 'dom-a', name: 'pc', online: true });
    remote.reset();
  });
  afterAll(async () => {
    await app?.close();
  });

  test('a later event of a room is never visible before an earlier uncommitted one', async () => {
    const log = app.get<EventLog>(EventLog);
    const event = (type: 'lesson.started' | 'lesson.ended') => ({
      organizationId: orgId,
      siteId,
      roomId,
      lessonId: null,
      type,
      data: {},
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const first = app.db.db.transaction(async (tx) => {
      await log.append(tx, event('lesson.started'));
      await gate;
    });
    let second: Promise<void> = Promise.resolve();
    let visible: string[];
    try {
      await sleep(100);
      second = app.db.db.transaction((tx) => log.append(tx, event('lesson.ended')));
      await sleep(300);
      visible = (await app.db.db.select().from(events).where(eq(events.roomId, roomId))).map((e) => e.type);
    } finally {
      release();
      await Promise.all([first, second]);
    }
    // Cursor reader hech qachon 'ended'ni 'started'dan oldin ko'rmasligi kerak.
    expect(visible).toEqual([]);
    const ordered = (await app.db.db.select().from(events).where(eq(events.roomId, roomId)).orderBy(events.seq)).map(
      (e) => e.type,
    );
    expect(ordered).toEqual(['lesson.started', 'lesson.ended']);
  });

  test('a pull racing a lesson end does not deliver the cancelled command', async () => {
    const lesson = (await startLesson(app, teacher, roomId)).json;
    const cmd = (await issueCommand(app, teacher, lesson.id, { type: 'message.show', payload: { text: 'x' } })).json;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    // Dars tugashini taqlid qiluvchi tranzaksiya: target bekor, commit kechiktirilgan.
    const ending = app.db.db.transaction(async (tx) => {
      await tx
        .update(lessons)
        .set({ status: 'ended', endedAt: new Date(now), endReason: 'admin' })
        .where(eq(lessons.id, lesson.id));
      await tx
        .update(commandTargets)
        .set({ status: 'cancelled', updatedAt: new Date(now), finishedAt: new Date(now) })
        .where(eq(commandTargets.commandId, cmd.id));
      await gate;
    });
    now += 1;
    let pulling: ReturnType<typeof deviceRequest> | undefined;
    try {
      await sleep(100);
      pulling = deviceRequest(app, device.key, device.id, 'GET', '/api/v1/device/commands?wait=0', undefined, now);
      await sleep(300);
    } finally {
      release();
      await ending;
    }
    const res = await pulling;
    expect(res?.status).toBe(200);
    expect(res?.json.commands).toEqual([]);
    const sent = (await app.db.db.select().from(events)).filter(
      (e) => e.type === 'command.target_updated' && (e.data as { status: string }).status === 'sent',
    );
    expect(sent).toEqual([]);
  });

  test('outbox handlers run outside the claim transaction', async () => {
    const worker = app.get<OutboxWorker>(OutboxWorker);
    const [row] = await app.db.db
      .insert(outbox)
      .values({
        organizationId: orgId,
        topic: 'test.lock',
        payload: {},
        createdAt: new Date(now),
        nextAttemptAt: new Date(now),
      })
      .returning();
    if (!row) throw new Error('outbox');
    let lockError: unknown;
    // Handler boshqa pool ulanishidan shu qatorni NOWAIT bilan qulflaydi: claim tranzaksiyasi ochiq bo'lsa 55P03.
    worker.register('test.lock', async () => {
      try {
        await app.db.db.transaction((tx) =>
          tx.execute(sql`select id from outbox where id = ${row.id} for update nowait`),
        );
      } catch (err) {
        lockError = err;
        throw err;
      }
    });
    const processed = await worker.tick(now);
    expect(lockError).toBeUndefined();
    expect(processed).toBe(1);
    const [after] = await app.db.db.select().from(outbox).where(eq(outbox.id, row.id));
    expect(after).toMatchObject({ attempts: 1, lastError: null });
    expect(after?.processedAt?.getTime()).toBe(now);
  });

  // raise (dars + a'zolik FOR SHARE, keyin xona lock'i) va endLesson (dars UPDATE, keyin clearOpen, keyin xona lock'i)
  // parallel: deadlock yo'q, oxirida ochiq so'rov qolmaydi; raise yo 200 (keyin yopilgan), yo 409.
  test('raising help while the lesson ends leaves no open request', async () => {
    for (let i = 0; i < 20; i += 1) {
      const lesson = (await startLesson(app, teacher, roomId)).json;
      now += 1;
      const at = now;
      // Ikki tomondan tasodifiy kechikish: raise ham oldin, ham keyin keladi.
      const raising = sleep(Math.random() * 8).then(() =>
        deviceRequest(app, device.key, device.id, 'POST', '/api/v1/device/help-request', {}, at),
      );
      const ending = sleep(Math.random() * 8).then(() => endLesson(app, teacher, lesson.id));
      const [raised, ended] = await Promise.all([raising, ending]);
      expect(ended.status).toBe(200);
      expect([200, 409]).toContain(raised.status);
      const open = await app.db.db.select().from(helpRequests).where(isNull(helpRequests.clearedAt));
      expect(open).toEqual([]);
      if (raised.status === 200) {
        const [row] = await app.db.db.select().from(helpRequests).where(eq(helpRequests.id, raised.json.id));
        expect(row).toMatchObject({ lessonId: lesson.id, clearReason: 'lesson_ended' });
      }
    }
  });

  // ADR 0008: yopuvchi tranzaksiyalar avval hamma qator lock'larini (help, sessiya), keyin xona lock'ini oladi.
  // Ochiq help + faol sessiya bilan dars tugashi sessiyani yopish (DELETE) bilan parallel: 40P01 (500) bo'lmasligi kerak.
  test('ending a lesson with open help never deadlocks with remote session close', async () => {
    for (let round = 0; round < 15; round += 1) {
      const lesson = (await startLesson(app, teacher, roomId)).json;
      now += 1;
      expect(
        (await deviceRequest(app, device.key, device.id, 'POST', '/api/v1/device/help-request', {}, now)).status,
      ).toBe(200);
      const session = await app.request('POST', `/api/v1/lessons/${lesson.id}/remote-sessions`, {
        body: { deviceId: device.id, mode: 'view' },
        cookie: teacher,
        headers: idem(),
      });
      expect(session.status).toBe(201);
      const [ended, closed] = await Promise.all([
        sleep(Math.random() * 6).then(() => endLesson(app, teacher, lesson.id)),
        sleep(Math.random() * 6).then(() =>
          app.request('DELETE', `/api/v1/remote-sessions/${session.json.id}`, { cookie: teacher }),
        ),
      ]);
      expect([ended.status, closed.status]).toEqual([200, 204]);
      expect(await app.db.db.select().from(helpRequests).where(isNull(helpRequests.clearedAt))).toEqual([]);
      expect(
        await app.db.db
          .select()
          .from(remoteSessions)
          .where(and(eq(remoteSessions.lessonId, lesson.id), ne(remoteSessions.status, 'closed'))),
      ).toEqual([]);
    }
  });

  test('control lease is exclusive under concurrency', async () => {
    const lesson = (await startLesson(app, teacher, roomId)).json;
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        app.request('POST', `/api/v1/lessons/${lesson.id}/remote-sessions`, {
          body: { deviceId: device.id, mode: 'control' },
          cookie: teacher,
          headers: idem(),
        }),
      ),
    );
    const statuses = results.map((r) => (r.status === 201 ? 201 : `${r.status}/${r.json.error.code}`)).sort();
    expect(statuses).toEqual([201, '409/control_busy', '409/control_busy', '409/control_busy', '409/control_busy']);
    const winner = results.find((r) => r.status === 201)?.json;
    expect(await app.db.db.select().from(remoteSessions)).toEqual([expect.objectContaining({ id: winner.id })]);
    expect(await app.db.db.select().from(controlLeases)).toEqual([expect.objectContaining({ sessionId: winner.id })]);
    expect(remote.opened.map((o) => o.sessionId)).toEqual([winner.id]);
  });

  // Ochish bog'lanishni tranzaksiyadan oldin o'qiydi; parallel unbind qaysi tartibda commit bo'lmasin, bog'lanmagan
  // node'da yopilmagan sessiya qolmasligi kerak (yo ochish 409, yo unbind sessiyani device_left bilan yopadi).
  test('an unbind racing an open never leaves a live session on the unbound node', async () => {
    const adminId = await seedUser(app.db.db, orgId, 'admin1', [{ role: 'school_admin', siteId }]);
    const admin = await loginAs(app, 'admin1');
    const lesson = (await startLesson(app, teacher, roomId)).json;
    mesh.beforeList = async () => {
      await sleep(Math.random() * 5);
    };
    try {
      for (let round = 0; round < 10; round++) {
        if (round > 0) {
          await seedBinding(app.db.db, {
            orgId,
            siteId,
            deviceId: device.id,
            meshDomainId: 'dom-a',
            meshNodeId: 'node-1',
            boundBy: adminId,
          });
        }
        const [opened, unbound] = await Promise.all([
          app.request('POST', `/api/v1/lessons/${lesson.id}/remote-sessions`, {
            body: { deviceId: device.id, mode: 'view' },
            cookie: teacher,
            headers: idem(),
          }),
          sleep(Math.random() * 5).then(() =>
            app.request('DELETE', `/api/v1/devices/${device.id}/mesh-binding`, { cookie: admin }),
          ),
        ]);
        expect(unbound.status).toBe(204);
        expect([201, 409]).toContain(opened.status);
        if (opened.status === 409) expect(opened.json.error.code).toBe('capability_unavailable');
        const live = await app.db.db
          .select()
          .from(remoteSessions)
          .where(and(eq(remoteSessions.deviceId, device.id), ne(remoteSessions.status, 'closed')));
        expect(live).toEqual([]);
      }
    } finally {
      mesh.beforeList = null;
    }
  });
  test('concurrent workers send each target once', async () => {
    const adminId = await seedUser(app.db.db, orgId, 'poweradmin', [{ role: 'school_admin', siteId: null }]);
    const cookie = await loginAs(app, 'poweradmin');
    mesh.powerRequests.length = 0;
    for (let i = 0; i < 60; i++) {
      await seedBoundDevice(app.db.db, mesh, { orgId, siteId, domain: 'dom-a', boundBy: adminId });
    }
    const res = await app.request('POST', '/api/v1/power-actions', {
      body: await confirmedPower(app, cookie, { type: 'reboot', scope: { kind: 'sites', siteIds: [siteId] } }, 61),
      cookie,
      headers: { 'idempotency-key': `power-${now}` },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(202);
    const link = { connected: true };
    const a = await startTestApp({ db: app.db, deviceManagement: mesh.factory, mesh: link, now: () => now });
    const b = await startTestApp({ db: app.db, deviceManagement: mesh.factory, mesh: link, now: () => now });
    try {
      for (const at of [now, now + 5_000, now + 10_000]) {
        await Promise.all([a.get<PowerWorker>(PowerWorker).tick(at), b.get<PowerWorker>(PowerWorker).tick(at)]);
      }
      const perNode = new Map<string, number>();
      for (const r of mesh.powerRequests) perNode.set(r.nodeId, (perNode.get(r.nodeId) ?? 0) + 1);
      // 60 yangi + beforeEach'dagi bog'langan qurilma (agenti online bo'lsa u ham yuboriladi).
      expect(perNode.size).toBeGreaterThanOrEqual(60);
      expect([...perNode.values()].every((n) => n === 1)).toBe(true);
    } finally {
      await a.close();
      await b.close();
    }
  });
});
