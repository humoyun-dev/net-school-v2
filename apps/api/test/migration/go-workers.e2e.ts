import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { expect } from 'vitest';
import { lessons } from '../../src/db/schema.ts';
import { MaintenanceWorker } from '../../src/modules/workers/maintenance.worker.ts';
import type { TestApp } from '../support/app.ts';
import { setCapabilities, setHeartbeat } from '../support/caps.ts';
import { makeDeviceKey, seedDevice } from '../support/device.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { lessonsMigration } from './go-lessons.fixture.ts';
import { binary } from './go-message-fixture.ts';

// C04/C05 (Task 10): fon ishchilari. Go ishchilari `HUB_WORKERS_OWNER=go` bilan advisory lock ostida yuradi; Nest ishchilari
// shu holatda ishga tushmaydi (workers-owner.test.ts).
const run = lessonsMigration.extend({ workersGo: true }).skipIf(!binary);
// Ishchilarsiz: Go hub'da ishchi yo'q, Nest `tick()` qo'lda yuritiladi.
const runManual = lessonsMigration.skipIf(!binary);
const key = () => `k-${randomUUID()}`;
const ALL = { 'classroom.message': { state: 'available' }, 'classroom.overlay': { state: 'available' } };
type Db = TestApp['db']['db'];
const rowsOf = async <T>(db: Db, query: ReturnType<typeof sql>) =>
  ((await db.execute(query)) as unknown as { rows: T[] }).rows;
const count = async (db: Db, query: ReturnType<typeof sql>) => Number((await rowsOf<{ n: string }>(db, query))[0]?.n);

// Ishchi qulfi egalari (backend pid): pg_locks klaster bo'yicha umumiy, shuning uchun joriy baza bilan cheklanadi.
const holders = async (db: Db, worker: string) =>
  (
    await rowsOf<{ pid: number }>(
      db,
      sql`select pid from pg_locks where locktype = 'advisory' and granted and objsubid = 1
        and database = (select oid from pg_database where datname = current_database())
        and objid::bigint = (hashtext(${`netschool.worker.${worker}`})::bigint & 4294967295)
        and classid::bigint = ((hashtext(${`netschool.worker.${worker}`})::bigint >> 32) & 4294967295)`,
    )
  ).map((r) => r.pid);

// Muddati o'tgan dars (ko'rsatuvi bilan): ishchi `EndLesson(timeout)` bilan yopadi va `media.close` navbatga tushadi.
async function overdueShow(db: Db, orgId: string, siteId: string, teacher: string, name: string) {
  const room = await seedRoom(db, orgId, siteId, name);
  const showId = randomUUID();
  const [row] = await db
    .insert(lessons)
    .values({
      organizationId: orgId,
      siteId,
      roomId: room,
      teacherUserId: teacher,
      startedAt: new Date(Date.now() - 3 * 3_600_000),
      scheduledEndAt: new Date(Date.now() - 3_600_000),
      showId,
      showSeenAt: new Date(),
    })
    .returning({ id: lessons.id });
  if (!row) throw new Error('lesson');
  return { id: row.id, showId };
}

async function poll<T>(what: string, read: () => Promise<T>, ok: (v: T) => boolean, timeout = 8_000) {
  let last: T | undefined;
  await expect
    .poll(
      async () => {
        last = await read();
        return ok(last);
      },
      { timeout, interval: 50, message: what },
    )
    .toBe(true);
  return last as T;
}

// Review Focus 1 (C04/C05): ikki Go nusxasi va HUB_WORKERS_OWNER=go bilan ishlayotgan Nest'da maintenance ham, outbox ham bir
// marta bajariladi. Ma'lumot oqibati (shartli update) bir marta ham, ikki marta ham bir xil ko'rinadi, shuning uchun
// qulf egalari ham tekshiriladi: har ishchida aniq bitta ega.
run(
  'two Go hubs and Nest with HUB_WORKERS_OWNER=go run maintenance and outbox once, and a dead owner is replaced',
  async ({ hub, livekit }) => {
    const db = hub.nest.db.db;
    const { orgId, siteId } = await seedOrg(db);
    const teacher = await seedUser(db, orgId, 'teacher', [{ role: 'teacher', siteId }]);
    const second = await hub.startGateway();
    await poll(
      'ikkala ishchining egasi',
      async () => [(await holders(db, 'maintenance')).length, (await holders(db, 'outbox')).length],
      (n) => n[0] === 1 && n[1] === 1,
    );
    const shows = await Promise.all(
      Array.from({ length: 5 }, (_, i) => overdueShow(db, orgId, siteId, teacher, `r${i}`)),
    );
    await poll(
      'darslar tugamadi',
      () => count(db, sql`select count(*) n from lessons where status = 'ended'`),
      (n) => n === shows.length,
    );
    const deletes = () => livekit.calls.filter((c) => c.path.endsWith('/DeleteRoom')).map((c) => c.body.room);
    await poll(
      'xonalar o‘chmadi',
      async () => deletes().length,
      (n) => n >= shows.length,
    );
    // Ortiqcha ikkinchi bajarish bo'lsa shu vaqtda ko'rinadi.
    await new Promise((r) => setTimeout(r, 1_500));
    expect(deletes().sort()).toEqual(shows.map((s) => s.showId).sort());
    expect(await count(db, sql`select count(*) n from audit_events where action = 'lesson.end'`)).toBe(shows.length);
    expect(await count(db, sql`select count(*) n from events where type = 'lesson.ended'`)).toBe(shows.length);
    expect(
      await rowsOf<{ topic: string; attempts: number; done: boolean }>(
        db,
        sql`select topic, attempts, processed_at is not null done from outbox where topic = 'media.close'`,
      ),
    ).toEqual(shows.map(() => ({ topic: 'media.close', attempts: 1, done: true })));
    expect(await holders(db, 'maintenance')).toHaveLength(1);
    expect(await holders(db, 'outbox')).toHaveLength(1);
    // Nest ishchilari ishga tushmagan: remote.revoke (Task 15) qatorlariga ham tegmagan va Nest hech narsa yopmagan.
    expect(await count(db, sql`select count(*) n from outbox where topic = 'media.close' and attempts > 1`)).toBe(0);

    // Maintenance egasi uzildi: qulfni boshqa (yoki o'sha) nusxa qayta oladi, keyingi dars baribir bir marta yopiladi.
    const [owner] = await holders(db, 'maintenance');
    await db.execute(sql`select pg_terminate_backend(${owner}, 5000)`);
    const late = await overdueShow(db, orgId, siteId, teacher, 'keyin');
    await poll(
      'ega uzilgach dars tugamadi',
      () => count(db, sql`select count(*) n from lessons where id = ${late.id} and status = 'ended'`),
      (n) => n === 1,
      20_000,
    );
    await poll(
      'qulf qayta olinmadi',
      async () => (await holders(db, 'maintenance')).filter((p) => p !== owner),
      (p) => p.length === 1,
    );
    // Ega jarayon butunlay o'ldi (birinchi Go): ikkinchisi davom etadi. Claim o'rtasida o'ldirilgan qator lease (30 s) tugaguncha
    // kutadi (at-least-once), shuning uchun avval oldingi xona o'chib bo'lishi kutiladi.
    await poll(
      'oldingi xona',
      async () => deletes(),
      (d) => d.includes(late.showId),
    );
    await hub.go.kill();
    const last = await overdueShow(db, orgId, siteId, teacher, 'oxirgi');
    await poll(
      'jarayon o‘lgach dars tugamadi',
      () => count(db, sql`select count(*) n from lessons where id = ${last.id} and status = 'ended'`),
      (n) => n === 1,
      20_000,
    );
    // Outbox qulfini ham o'sha o'lgan jarayon ushlagan bo'lishi mumkin: ikkinchi nusxa uni olgach xona o'chadi.
    await poll(
      'keyingi xona',
      async () => deletes(),
      (d) => d.includes(late.showId) && d.includes(last.showId),
      20_000,
    );
    await new Promise((r) => setTimeout(r, 1_500));
    expect(deletes().filter((room) => room === late.showId || room === last.showId)).toHaveLength(2);
    expect(await count(db, sql`select count(*) n from audit_events where action = 'lesson.end'`)).toBe(
      shows.length + 2,
    );
    expect(await second.request('GET', '/api/v1/healthz')).toMatchObject({ status: 200 });
  },
  60_000,
);

// Go yo'llari yozgan outbox qatorlari (dars boshlanishi, ko'rsatuv to'xtatilishi) Go ishchisi tomonidan bajariladi:
// notify.* PostgreSQL ishorasiga aylanadi, media.close LiveKit xonasini o'chiradi (Nest `outbox.worker.ts`).
run(
  'the Go outbox worker runs the notify.* and media.close rows written by lessons and show',
  async ({ hub, livekit }) => {
    const db = hub.nest.db.db;
    const { orgId, siteId } = await seedOrg(db);
    const room = await seedRoom(db, orgId, siteId, '101');
    await seedUser(db, orgId, 'teacher', [{ role: 'teacher', siteId }], { roomIds: [room] });
    const device = await seedDevice(db, orgId, siteId, makeDeviceKey().publicKey, { roomId: room, hostname: 'D1' });
    await setCapabilities(db, orgId, device, ALL);
    await setHeartbeat(db, device, Date.now());
    const cookie = await loginAs(hub.nest, 'teacher');
    const listener = new pg.Client({ connectionString: hub.nest.db.databaseUrl });
    await listener.connect();
    const seen: string[] = [];
    listener.on('notification', ({ channel, payload }) => seen.push(`${channel}:${payload}`));
    await listener.query('LISTEN ns_notify_devices');
    await listener.query('LISTEN ns_notify_rooms');
    try {
      const started = await hub.go.request('POST', `/api/v1/rooms/${room}/lessons`, {
        cookie,
        body: {},
        headers: { 'idempotency-key': key() },
      });
      expect(started.status).toBe(201);
      const show = await hub.go.request('POST', `/api/v1/lessons/${started.json.id}/show`, { cookie, body: {} });
      expect(show.status).toBe(200);
      const stopped = await hub.go.request(
        'DELETE',
        `/api/v1/lessons/${started.json.id}/show?showId=${show.json.showId}`,
        { cookie },
      );
      expect(stopped.status).toBe(204);
      await poll(
        'outbox bajarilmadi',
        () => count(db, sql`select count(*) n from outbox where processed_at is null`),
        (n) => n === 0,
      );
      expect(
        (await rowsOf<{ topic: string }>(db, sql`select topic from outbox where organization_id = ${orgId}`))
          .map((r) => r.topic)
          .sort(),
      ).toEqual(['media.close', 'notify.devices', 'notify.rooms']);
      await poll(
        'ishora kelmadi',
        async () => seen,
        (n) => n.includes(`ns_notify_devices:${device}`) && n.includes(`ns_notify_rooms:${room}`),
      );
      expect(livekit.calls.filter((c) => c.path.endsWith('/DeleteRoom')).map((c) => c.body.room)).toEqual([
        show.json.showId,
      ]);
    } finally {
      await listener.end();
    }
  },
);

// media.close: LiveKit javob bermasa qator qayta uriniladi (last_error, kechikish), tiklangach bir marta bajariladi.
run('a failing LiveKit parks nothing: media.close is retried until the room is deleted', async ({ hub, livekit }) => {
  const db = hub.nest.db.db;
  const { orgId, siteId } = await seedOrg(db);
  const teacher = await seedUser(db, orgId, 'teacher', [{ role: 'teacher', siteId }]);
  livekit.fail = true;
  const show = await overdueShow(db, orgId, siteId, teacher, 'r1');
  const failed = await poll(
    'xato yozilmadi',
    () =>
      rowsOf<{ attempts: number; last_error: string | null; done: boolean }>(
        db,
        sql`select attempts, last_error, processed_at is not null done from outbox where topic = 'media.close'`,
      ),
    (rows) => rows[0]?.attempts === 1 && rows[0].last_error !== null,
  );
  expect(failed[0]).toEqual({ attempts: 1, last_error: 'media server answered 500', done: false });
  livekit.fail = false;
  await poll(
    'qayta urinish bajarilmadi',
    () =>
      rowsOf<{ attempts: number; done: boolean }>(
        db,
        sql`select attempts, processed_at is not null done from outbox where topic = 'media.close'`,
      ),
    (rows) => rows[0]?.done === true,
  );
  const calls = livekit.calls.filter((c) => c.path.endsWith('/DeleteRoom'));
  expect(calls.map((c) => c.body)).toEqual([{ room: show.showId }, { room: show.showId }]);
  expect(calls[0]?.claims).toMatchObject({ sub: 'netschool-hub', video: { roomCreate: true } });
});

// Yangilanmay qolgan ko'rsatuv (lease 30 s) tugaydi va media xonasi yopiladi; yangilangani tegilmaydi.
run('unrenewed shows expire and their rooms are deleted once', async ({ hub, livekit }) => {
  const db = hub.nest.db.db;
  const { orgId, siteId } = await seedOrg(db);
  const teacher = await seedUser(db, orgId, 'teacher', [{ role: 'teacher', siteId }]);
  const make = async (name: string, seen: string) => {
    const room = await seedRoom(db, orgId, siteId, name);
    const showId = randomUUID();
    const [row] = await db
      .insert(lessons)
      .values({
        organizationId: orgId,
        siteId,
        roomId: room,
        teacherUserId: teacher,
        startedAt: new Date(),
        scheduledEndAt: new Date(Date.now() + 3_600_000),
        showId,
        showSeenAt: new Date(Date.now() - Number(seen)),
      })
      .returning({ id: lessons.id });
    return { id: row?.id as string, showId };
  };
  const stale = await make('eskirgan', '31000');
  const fresh = await make('yangi', '5000');
  await poll(
    'ko‘rsatuv tugamadi',
    () =>
      count(
        db,
        sql`select count(*) n from lessons where id = ${stale.id} and show_id is null and show_seen_at is null`,
      ),
    (n) => n === 1,
  );
  await poll(
    'xona o‘chmadi',
    async () => livekit.calls.filter((c) => c.path.endsWith('/DeleteRoom')),
    (c) => c.length >= 1,
  );
  await new Promise((r) => setTimeout(r, 1_200));
  expect(livekit.calls.filter((c) => c.path.endsWith('/DeleteRoom')).map((c) => c.body.room)).toEqual([stale.showId]);
  expect(
    await count(db, sql`select count(*) n from lessons where id = ${fresh.id} and show_id = ${fresh.showId}`),
  ).toBe(1);
  expect(await count(db, sql`select count(*) n from outbox where topic = 'media.close'`)).toBe(1);
});

// ---- Ma'lumot oqibati parity: bir xil ikki dunyo, birini Nest `tick()`, ikkinchisini Go ishchisi yuritadi. ----

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const TIME_RE = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|\+00:00)/g;

class Names {
  readonly #map = new Map<string, string>();
  set(id: string, name: string) {
    this.#map.set(id, name);
  }
  text(value: string) {
    return value.replace(UUID_RE, (id) => this.#map.get(id) ?? 'ID?').replace(TIME_RE, 'TS');
  }
  // Satr massivlari (deviceIds, roomIds) UUID tartibida keladi: nomga almashgach tartiblanadi.
  norm(value: unknown): unknown {
    if (Array.isArray(value)) {
      const items = value.map((v) => this.norm(v));
      return items.every((v) => typeof v === 'string') ? [...(items as string[])].sort() : items;
    }
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.norm(v)]));
    }
    return typeof value === 'string' ? this.text(value) : value;
  }
}

interface World {
  orgId: string;
  names: Names;
}

// Hamma narsa muddati o'tgan holda: Nest `tick(Date.now())` yoki Go ishchisi bir xil ishni qilishi kerak.
async function seedWorld(hub: { nest: TestApp }, label: 'N' | 'G'): Promise<World> {
  const app = hub.nest;
  const db = app.db.db;
  const names = new Names();
  const { orgId, siteId } = await seedOrg(db, `Dunyo ${label}`);
  const r1 = await seedRoom(db, orgId, siteId, '101');
  const r2 = await seedRoom(db, orgId, siteId, '102');
  const teacher = await seedUser(db, orgId, `teacher-${label}`, [{ role: 'teacher', siteId }], { roomIds: [r1, r2] });
  const admin = await seedUser(db, orgId, `admin-${label}`, [{ role: 'school_admin', siteId: null }]);
  const cookie = await loginAs(app, `teacher-${label}`);
  const pc = async (room: string, name: string, online: boolean) => {
    const id = await seedDevice(db, orgId, siteId, makeDeviceKey().publicKey, { roomId: room, hostname: name });
    await setCapabilities(db, orgId, id, ALL);
    if (online) await setHeartbeat(db, id, Date.now());
    return id;
  };
  const d1 = await pc(r1, 'D1', true);
  const d2 = await pc(r1, 'D2', true);
  const d3 = await pc(r2, 'D3', false);
  for (const [id, name] of Object.entries({
    [orgId]: 'ORG',
    [siteId]: 'SITE',
    [r1]: 'R1',
    [r2]: 'R2',
    [teacher]: 'TEACHER',
    [admin]: 'ADMIN',
    [d1]: 'D1',
    [d2]: 'D2',
    [d3]: 'D3',
  })) {
    names.set(id, name);
  }
  const start = async (room: string, name: string) => {
    const res = await app.request('POST', `/api/v1/rooms/${room}/lessons`, {
      cookie,
      body: {},
      headers: { 'idempotency-key': key() },
    });
    expect(res.status).toBe(201);
    names.set(res.json.id, name);
    return res.json.id as string;
  };
  const l1 = await start(r1, 'L1');
  const l2 = await start(r2, 'L2');
  const issued = await app.request('POST', `/api/v1/lessons/${l1}/commands`, {
    cookie,
    body: { type: 'message.show', payload: { text: 'x' }, ttlSeconds: 10 },
    headers: { 'idempotency-key': key() },
  });
  expect(issued.status).toBe(202);
  names.set(issued.json.id, 'C1');
  // L1: muddati o'tgan (qayta yuklash oynasida), ko'rsatuvi bor, bitta nishon javob bergan; C1 muddati o'tgan.
  await db.execute(
    sql`update lessons set scheduled_end_at = now() - interval '2 minutes', show_id = gen_random_uuid(), show_seen_at = now() where id = ${l1}`,
  );
  await db.execute(sql`update commands set expires_at = now() - interval '1 minute' where id = ${issued.json.id}`);
  await db.execute(
    sql`update command_targets set status = 'succeeded', finished_at = now() where command_id = ${issued.json.id} and device_id = ${d2}`,
  );
  // L2: muddati o'tmagan, lekin ko'rsatuv yangilanmagan.
  await db.execute(
    sql`update lessons set show_id = gen_random_uuid(), show_seen_at = now() - interval '2 minutes' where id = ${l2}`,
  );
  await db.execute(
    sql`insert into help_requests (organization_id, site_id, room_id, lesson_id, device_id, raised_at) values (${orgId}, ${siteId}, ${r1}, ${l1}, ${d1}, now())`,
  );
  // Masofaviy sessiyalar: RS1 dars bilan yopiladi (lesson_ended), RS2 muddati o'tgan (lease_expired).
  const [rs1] = await rowsOf<{ id: string }>(
    db,
    sql`insert into remote_sessions (organization_id, site_id, room_id, lesson_id, device_id, actor_user_id, mode, status, opened_at, expires_at)
    values (${orgId}, ${siteId}, ${r1}, ${l1}, ${d1}, ${teacher}, 'view', 'active', now(), now() + interval '5 minutes') returning id`,
  );
  const [rs2] = await rowsOf<{ id: string }>(
    db,
    sql`insert into remote_sessions (organization_id, site_id, room_id, device_id, actor_user_id, mode, status, opened_at, expires_at)
    values (${orgId}, ${siteId}, ${r1}, ${d2}, ${admin}, 'control', 'active', now() - interval '10 minutes', now() - interval '1 minute') returning id`,
  );
  names.set(rs1?.id as string, 'RS1');
  names.set(rs2?.id as string, 'RS2');
  await db.execute(
    sql`insert into control_leases (device_id, organization_id, session_id, fencing, acquired_at, expires_at) values (${d2}, ${orgId}, ${rs2?.id}, 1, now() - interval '10 minutes', now() - interval '1 minute')`,
  );
  // Hisob amali, taqiq istisnosi va kampus amallari.
  const [account] = await rowsOf<{ id: string }>(
    db,
    sql`insert into account_actions (organization_id, type, accounts, scope, site_ids, requested_by, created_at, expires_at)
    values (${orgId}, 'demote', '["ali"]', '{}', '[]', ${admin}, now() - interval '1 hour', now() - interval '1 minute') returning id`,
  );
  names.set(account?.id as string, 'ACCOUNT');
  await db.execute(
    sql`insert into account_action_targets (action_id, device_id, organization_id, site_id, status, updated_at) values (${account?.id}, ${d1}, ${orgId}, ${siteId}, 'pending', now())`,
  );
  const [suspension] = await rowsOf<{ id: string }>(
    db,
    sql`insert into app_block_suspensions (organization_id, site_id, scope, created_by, created_at, ends_at)
    values (${orgId}, ${siteId}, '{}', ${admin}, now() - interval '1 hour', now() - interval '1 minute') returning id`,
  );
  names.set(suspension?.id as string, 'SUSPENSION');
  const [campus] = await rowsOf<{ id: string }>(
    db,
    sql`insert into campus_hubs (organization_id, name, public_key, created_by) values (${orgId}, 'Markaz', ${Buffer.from(`hub-${label}-${randomUUID()}`)}, ${admin}) returning id`,
  );
  names.set(campus?.id as string, 'HUB');
  for (const [status, name, expiresAgo] of [
    ['pending', 'CAMPUS-PENDING', '1 minute'],
    ['delivered', 'CAMPUS-DELIVERED', '11 minutes'],
    ['delivered', 'CAMPUS-RECENT', '5 minutes'],
  ] as const) {
    const [row] = await rowsOf<{ id: string }>(
      db,
      sql`insert into campus_actions (organization_id, hub_id, kind, payload, requested_by, created_at, expires_at, status, updated_at)
      values (${orgId}, ${campus?.id}, 'power', '{}', ${admin}, now() - interval '1 hour', now() - ${expiresAgo}::interval, ${status}, now()) returning id`,
    );
    names.set(row?.id as string, name);
  }
  // Dasturiy ta'minot rollouti: birinchi partiya oflayn (24 soatdan oshgan) — muddati o'tadi, rollout to'xtaydi.
  const [pkg] = await rowsOf<{ id: string }>(
    db,
    sql`insert into software_packages (organization_id, name, version, file_name, size, sha256, created_by, created_at)
    values (${orgId}, 'p', '1', 'p.msi', 1, ${randomUUID()}, ${admin}, now()) returning id`,
  );
  const [rollout] = await rowsOf<{ id: string }>(
    db,
    sql`insert into software_actions (organization_id, package_id, type, scope, site_ids, batch_size, status, requested_by, created_at, updated_at)
    values (${orgId}, ${pkg?.id}, 'install', '{}', '[]', 1, 'running', ${admin}, now() - interval '30 hours', now() - interval '30 hours') returning id`,
  );
  names.set(rollout?.id as string, 'ROLLOUT');
  await db.execute(
    sql`insert into software_action_targets (action_id, device_id, organization_id, site_id, batch, status, released_at, updated_at) values (${rollout?.id}, ${d1}, ${orgId}, ${siteId}, 0, 'pending', now() - interval '25 hours', now())`,
  );
  await db.execute(
    sql`insert into software_action_targets (action_id, device_id, organization_id, site_id, batch, status, updated_at) values (${rollout?.id}, ${d2}, ${orgId}, ${siteId}, 1, 'queued', now())`,
  );
  // Eski yozuvlar: idempotentlik kaliti (1 kun), bajarilgan outbox (1 kun), voqea (7 kun), yozuv segmenti va grant (7 kun).
  await db.execute(
    sql`insert into idempotency_keys (actor_user_id, scope, key, request_hash, created_at) values (${teacher}, 's', ${`old-${label}`}, 'h', now() - interval '25 hours')`,
  );
  await db.execute(
    sql`insert into outbox (organization_id, topic, payload, created_at, next_attempt_at, processed_at) values (${orgId}, 'notify.rooms', '{}', now() - interval '25 hours', now() - interval '25 hours', now() - interval '25 hours')`,
  );
  await db.execute(
    sql`insert into events (organization_id, site_id, room_id, type, data, at) values (${orgId}, ${siteId}, ${r1}, 'lesson.started', '{}', now() - interval '8 days')`,
  );
  await db.execute(sql`insert into lesson_recordings (organization_id, site_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
    values (${orgId}, ${siteId}, ${d1}, 1, now() - interval '8 days', 1000, 10, 'sha', 'ready', now() - interval '8 days')`);
  await db.execute(
    sql`insert into lesson_recording_grants (organization_id, site_id, lesson_id, device_id, starts_at, expires_at) values (${orgId}, ${siteId}, ${l1}, ${d1}, now() - interval '9 days', now() - interval '8 days')`,
  );
  return { orgId, names };
}

// Bir dunyoning mijoz ko'radigan oqibatlari: id'lar nomga, vaqtlar "bor/yo'q" ga almashtirilgan, qatorlar tartiblangan.
async function snapshot(db: Db, w: World) {
  const o = w.orgId;
  const queries: Record<string, ReturnType<typeof sql>> = {
    lessons: sql`select id, status, end_reason, ended_by, ended_at is not null ended, show_id is null no_show, show_seen_at is null no_seen, show_device_id from lessons where organization_id = ${o}`,
    lessonDevices: sql`select lesson_id, device_id, released_at is not null released from lesson_devices where organization_id = ${o}`,
    commands: sql`select c.type, c.payload, ct.device_id, ct.status, ct.finished_at is not null finished from command_targets ct join commands c on c.id = ct.command_id where c.organization_id = ${o}`,
    events: sql`select type, data, lesson_id from events where organization_id = ${o}`,
    audit: sql`select action, result, actor_user_id, site_id is not null has_site, target_type, target_id, details, case when correlation_id like 'maintenance-%' then 'maintenance' else 'other' end corr from audit_events where organization_id = ${o}`,
    outbox: sql`select topic, payload from outbox where organization_id = ${o}`,
    remoteSessions: sql`select id, status, close_reason, closed_by, closed_at is not null closed from remote_sessions where organization_id = ${o}`,
    leases: sql`select device_id, session_id from control_leases where organization_id = ${o}`,
    accounts: sql`select device_id, status, finished_at is not null finished from account_action_targets where organization_id = ${o}`,
    suspensions: sql`select id, expiry_audited_at is not null audited from app_block_suspensions where organization_id = ${o}`,
    campus: sql`select id, status, result from campus_actions where organization_id = ${o}`,
    rollout: sql`select a.status, t.device_id, t.status target, t.batch, t.finished_at is not null finished from software_actions a join software_action_targets t on t.action_id = a.id where a.organization_id = ${o}`,
    power: sql`select lesson_id, type, scope, site_ids, status from power_actions where organization_id = ${o}`,
    help: sql`select lesson_id, device_id, clear_reason, cleared_by, cleared_at is not null cleared from help_requests where organization_id = ${o}`,
    idempotency: sql`select count(*) n from idempotency_keys k join users u on u.id = k.actor_user_id where u.organization_id = ${o} and k.key like 'old-%'`,
    recordings: sql`select count(*) n from lesson_recordings where organization_id = ${o}`,
    grants: sql`select count(*) n from lesson_recording_grants where organization_id = ${o}`,
  };
  const out: Record<string, string[]> = {};
  for (const [name, query] of Object.entries(queries)) {
    out[name] = (await rowsOf<Record<string, unknown>>(db, query)).map((r) => JSON.stringify(w.names.norm(r))).sort();
  }
  return out;
}

runManual(
  'a Go maintenance pass leaves the same rows as a Nest tick on an identical world',
  async ({ hub }) => {
    const db = hub.nest.db.db;
    const nestWorld = await seedWorld(hub, 'N');
    const nestWorker = hub.nest.get<MaintenanceWorker>(MaintenanceWorker);
    const result = await nestWorker.tick(Date.now());
    expect(result).toMatchObject({ expiredTargets: 1, expiredAccountTargets: 1, endedLessons: 1, expiredSessions: 1 });
    const goWorld = await seedWorld(hub, 'G');
    // Dunyo G tayyor bo'lgach ishchilari yoqilgan Go nusxasi ishga tushadi.
    const restarted = await hub.startGateway({ HUB_WORKERS_OWNER: 'go' });
    await poll(
      'Go tozalashgacha yetmadi',
      () => count(db, sql`select count(*) n from idempotency_keys where key = 'old-G'`),
      (n) => n === 0,
    );
    await new Promise((r) => setTimeout(r, 1_500));
    const expected = await snapshot(db, nestWorld);
    const actual = await snapshot(db, goWorld);
    // Bo'sh yoki qisman natija "teng" chiqib qolmasligi uchun asosiy oqibatlar Nest tomonida tasdiqlanadi.
    const text = JSON.stringify(expected);
    for (const needle of [
      'lesson.end',
      'remote_session.close',
      'account.result',
      'policy.app_block_expired',
      'campus.action_expired',
      'software.pause',
      'software.result',
      'command.target_updated',
      'lease_expired',
      'lesson_ended',
    ]) {
      expect(text, needle).toContain(needle);
    }
    expect(expected.power?.length).toBe(1);
    for (const table of Object.keys(expected)) expect(actual[table], table).toEqual(expected[table]);
    expect(await restarted.request('GET', '/api/v1/healthz')).toMatchObject({ status: 200 });
  },
  60_000,
);
