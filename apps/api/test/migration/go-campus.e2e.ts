import { execFile } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { eq, sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { migrationsFolder } from '../../src/db/migrate.ts';
import { centralLink, rooms as roomsTable } from '../../src/db/schema.ts';
import { CampusSyncWorker } from '../../src/modules/campus/campus-sync.worker.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { setCapabilities, setHeartbeat } from '../support/caps.ts';
import { createTestDb, type TestDb } from '../support/db.ts';
import { makeDeviceKey, seedDevice, signingInput } from '../support/device.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedUser } from '../support/seed.ts';
import { seedCampusRooms } from './go-campus-fixture.ts';
import { adminBinary, binary, migration } from './go-message-fixture.ts';
import { parity } from './parity.ts';

// C06 (Task 14): kampus. Markaz va maktab hub’i alohida bazada; har yo‘nalishda (Go markaz ↔ Nest hub, Nest markaz ↔ Go hub)
// uch turdagi markaz amali (siyosat, quvvat, dastur) hubda haqiqatan bajariladi va natija markazga qaytadi.
const run = migration
  .extend({ software: { publishers: ['a'.repeat(40)], maxBytes: 1_000_000, updateKey: '' } })
  .skipIf(!binary);

type Endpoint = Pick<TestApp, 'request'>;
type Db = TestApp['db']['db'];

const rowsOf = async <T>(db: Db, query: ReturnType<typeof sql>) =>
  ((await db.execute(query)) as unknown as { rows: T[] }).rows;

async function centralWorld(db: Db) {
  const { orgId, siteId } = await seedOrg(db, 'Universitet');
  await seedUser(db, orgId, 'org1', [{ role: 'school_admin', siteId: null }]);
  await seedUser(db, orgId, 'site1', [{ role: 'school_admin', siteId }]);
  return { orgId, siteId };
}

// NestJS maktab hub'i uchun campus-join o'rnini bosuvchi (kalit, claim, central_link).
async function joinCampus(central: Endpoint, cookie: string, school: Db, keyFile: string) {
  const pairing = await central.request('POST', '/api/v1/campus-hubs/pairings', { body: { name: 'Kampus 2' }, cookie });
  expect(pairing.status, JSON.stringify(pairing.json)).toBe(201);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  await writeFile(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const claim = await central.request('POST', '/api/v1/campus/claim', {
    origin: null,
    body: {
      token: pairing.json.token,
      publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    },
  });
  expect(claim.status, JSON.stringify(claim.json)).toBe(201);
  await school.insert(centralLink).values({ id: 1, hubId: claim.json.hubId, joinedAt: new Date() });
  return claim.json.hubId as string;
}

// Go `netschool-admin campus-join`: rad etilgan token NestJS CLI matnini beradi va kalit qoldirmaydi, keyin bog'lanadi.
async function joinWithCli(central: TestApp, cookie: string, school: TestDb, keyFile: string, caFile: string) {
  // Asinxron: markaz shu jarayonda ishlaydi.
  const cli = (token: string) =>
    promisify(execFile)(adminBinary as string, ['campus-join', '--token', token], {
      timeout: 30_000,
      env: {
        ...process.env,
        DATABASE_URL: school.databaseUrl as string,
        HUB_MIGRATIONS_DIR: migrationsFolder(),
        CENTRAL_URL: central.origin,
        CENTRAL_CA_FILE: caFile,
        CAMPUS_KEY_FILE: keyFile,
      },
    });
  await expect(cli(`nsc_${'x'.repeat(43)}`)).rejects.toMatchObject({
    code: 2,
    stdout: 'central hub answered 401 unauthenticated\n',
    stderr: '',
  });
  await expect(stat(keyFile)).rejects.toThrow();
  const pairing = await central.request('POST', '/api/v1/campus-hubs/pairings', { body: { name: 'Kampus 2' }, cookie });
  expect(pairing.status, JSON.stringify(pairing.json)).toBe(201);
  const { stdout, stderr } = await cli(pairing.json.token);
  const [joined] = await school.db.select().from(centralLink);
  const hubId = joined?.hubId as string;
  expect([stdout, stderr]).toEqual([`joined Universitet as campus hub ${hubId}\n`, '']);
  return hubId;
}

// Bitta xona (30 kompyuter, faol dars) va helper kalitli bitta Windows kompyuter (dastur o‘rnatish uchun).
async function seedSchool(school: TestApp) {
  const { rooms } = await seedCampusRooms(school, 1);
  const roomId = rooms[0]?.roomId as string;
  const db = school.db.db;
  const [room] = await db.select().from(roomsTable).where(eq(roomsTable.id, roomId));
  if (!room) throw new Error('room');
  const { organizationId: orgId, siteId } = room;
  const pc = await seedDevice(db, orgId, siteId, makeDeviceKey().publicKey, {
    helperKey: makeDeviceKey(),
    hostname: 'win-1',
  });
  await setCapabilities(db, orgId, pc, {}, 'windows');
  await setHeartbeat(db, pc, Date.now());
  return { orgId, siteId, roomId, pc };
}

async function until<T>(what: string, sync: () => Promise<void>, check: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    await sync();
    try {
      return await check();
    } catch (err) {
      if (Date.now() > deadline) throw new Error(`${what}: ${err instanceof Error ? err.message : err}`);
    }
    await delay(100);
  }
}

const msi = () => Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), randomBytes(2000)]);

interface Trip {
  central: Endpoint;
  cookie: string;
  school: Db;
  hubId: string;
  sync: () => Promise<void>;
  ids: Awaited<ReturnType<typeof seedSchool>>;
}

// Uch turdagi amal: navbatga → hubga yetkazish → hubda bajarish → natija markazda.
async function roundTrip({ central, cookie, school, hubId, sync, ids }: Trip) {
  const base = `/api/v1/campus-hubs/${hubId}`;
  const hub = await until('snapshot', sync, async () => {
    const res = await central.request('GET', base, { cookie });
    expect(res.json.lastSyncAt).not.toBeNull();
    return res.json;
  });
  expect(hub).toMatchObject({ stale: false, devices: { total: 31 }, snapshot: { activeLessons: 1 } });

  const queue = async (body: unknown) => {
    const res = await central.request('POST', `${base}/actions`, {
      body,
      cookie,
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return res.json.id as string;
  };
  const action = async (id: string) =>
    (await central.request('GET', `${base}/actions?limit=100`, { cookie })).json.actions.find(
      (a: { id: string }) => a.id === id,
    );
  // Hub audit yozuvlarida markaz aktori.
  const centralActor = async (name: string) => {
    const [row] = await rowsOf<{ actor: string | null }>(
      school,
      sql`select details->'centralActor'->>'name' as actor from audit_events where action = ${name} and result = 'succeeded'`,
    );
    expect(row?.actor, name).toBe('org1');
  };

  const baseline = await queue({
    kind: 'baseline',
    payload: {
      siteId: ids.siteId,
      expectedVersion: null,
      document: { schemaVersion: 1, web: { blocked: ['example.com'] } },
    },
  });
  const done = await until('baseline', sync, async () => {
    const a = await action(baseline);
    expect(a.status).toBe('done');
    return a;
  });
  expect(done.result).toEqual({ code: null, summary: { version: 1 } });
  await centralActor('policy.baseline_changed');

  const power = await queue({
    kind: 'power',
    payload: { type: 'reboot', scope: { kind: 'rooms', roomIds: [ids.roomId] }, confirmDeviceCount: 30 },
  });
  await until('power', sync, async () => {
    expect((await action(power)).result?.summary).toMatchObject({ total: 30 });
  });
  const [targets] = await rowsOf<{ n: number }>(school, sql`select count(*)::int as n from power_action_targets`);
  expect(targets?.n).toBe(30);
  await centralActor('power.request');

  const upload = await central.request('POST', '/api/v1/software/packages?name=7-Zip&version=24.9&fileName=app.msi', {
    cookie,
    raw: msi(),
  });
  expect(upload.status, JSON.stringify(upload.json)).toBe(201);
  const software = await queue({
    kind: 'software',
    payload: {
      type: 'install',
      packageId: upload.json.id,
      scope: { kind: 'devices', deviceIds: [ids.pc] },
      batchSize: 1,
      confirmDeviceCount: 1,
    },
  });
  await until('software', sync, async () => {
    expect((await action(software)).result?.summary).toMatchObject({ stage: 'deploying', total: 1 });
  });
  const [local] = await rowsOf<{ sha256: string }>(school, sql`select sha256 from software_packages`);
  expect(local?.sha256).toBe(upload.json.sha256);
  await centralActor('software.package_upload');
  await centralActor('software.request');

  // Hub auditi markazga yetib keladi.
  await until('audit', sync, async () => {
    const page = await central.request('GET', `${base}/audit?limit=200`, { cookie });
    const actions = page.json.events.map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['policy.baseline_changed', 'power.request', 'software.request']));
  });
  // Har amal hubda aynan bir marta bajarilgan.
  const counts = await rowsOf<{ p: number; s: number; v: number }>(
    school,
    sql`select (select count(*) from power_actions)::int as p, (select count(*) from software_actions)::int as s,
      (select count(*) from policy_versions)::int as v`,
  );
  expect(counts[0]).toEqual({ p: 1, s: 1, v: 1 });
}

run('a Go central hub serves a NestJS school hub', { timeout: 90_000 }, async ({ hub }) => {
  const root = await mkdtemp(join(tmpdir(), 'ns-campus-a-'));
  const schoolDb = await createTestDb();
  let school: TestApp | undefined;
  try {
    const keyFile = join(root, 'hub.key');
    await centralWorld(hub.nest.db.db);
    const cookie = await loginAs(hub.nest, 'org1');
    school = await startTestApp({
      db: schoolDb,
      campus: { centralUrl: hub.go.origin, centralCa: hub.nest.ca, keyFile },
      software: { dir: join(root, 'packages'), maxBytes: 1_000_000, publishers: ['a'.repeat(40)] },
    });
    const ids = await seedSchool(school);
    const hubId = await joinCampus(hub.go, cookie, school.db.db, keyFile);
    const worker = school.get<CampusSyncWorker>(CampusSyncWorker);
    const sync = async () => {
      expect(await worker.tick(Date.now())).toBe('ok');
    };
    await roundTrip({ central: hub.go, cookie, school: school.db.db, hubId, sync, ids });
  } finally {
    await school?.close();
    await schoolDb.close();
    await rm(root, { recursive: true, force: true });
  }
});

run('a Go school hub joins a NestJS central hub', { timeout: 90_000 }, async ({ hub }) => {
  const root = await mkdtemp(join(tmpdir(), 'ns-campus-b-'));
  const schoolDb = await createTestDb();
  // Faqat seed va taqqoslash uchun: ishchisiz va kampus sozlamasisiz.
  const seeder = await startTestApp({ db: schoolDb });
  let go: Awaited<ReturnType<typeof hub.startGateway>> | undefined;
  let second: typeof go;
  try {
    const keyFile = join(root, 'hub.key');
    const caFile = join(root, 'central-ca.pem');
    await writeFile(caFile, hub.nest.ca);
    await centralWorld(hub.nest.db.db);
    const cookie = await loginAs(hub.nest, 'org1');
    const ids = await seedSchool(seeder);
    // Go maktab hub'i haqiqiy `netschool-admin campus-join` bilan bog'lanadi; binar berilmasa o'rinbosar bilan.
    const hubId = adminBinary
      ? await joinWithCli(hub.nest, cookie, schoolDb, keyFile, caFile)
      : await joinCampus(hub.nest, cookie, schoolDb.db, keyFile);
    const env = {
      DATABASE_URL: schoolDb.databaseUrl as string,
      CENTRAL_URL: hub.nest.origin,
      CENTRAL_CA_FILE: caFile,
      CAMPUS_KEY_FILE: keyFile,
      HUB_CAMPUS_SYNC_MS: '100',
      PACKAGES_DIR: join(root, 'packages'),
    };
    // Ishchilar egasi nest (gibrid) — Go sinxronlamaydi (buni NestJS qiladi), healthz esa markaz holatini ko‘rsatadi.
    const passive = await hub.startGateway({ ...env, HUB_WORKERS_OWNER: 'nest' });
    await delay(600);
    expect((await passive.request('GET', '/api/v1/healthz')).json.central).toBe('stale');
    expect((await schoolDb.db.select().from(centralLink))[0]).toMatchObject({ lastSyncAt: null, lastError: null });
    await passive.kill();
    // Ikkita nusxa: sinxronlashni "campus" qulfi ostidagi bittasi qiladi.
    go = await hub.startGateway({ ...env, HUB_WORKERS_OWNER: 'go' });
    second = await hub.startGateway({ ...env, HUB_WORKERS_OWNER: 'go' });
    await roundTrip({ central: hub.nest, cookie, school: schoolDb.db, hubId, sync: () => delay(200), ids });
    expect((await go.request('GET', '/api/v1/healthz')).json.central).toBe('ok');
    const [holders] = await rowsOf<{ n: number }>(
      schoolDb.db,
      sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and granted and objsubid = 1
        and database = (select oid from pg_database where datname = current_database())
        and objid::bigint = (hashtext('netschool.worker.campus')::bigint & 4294967295)`,
    );
    expect(holders?.n).toBe(1);
    const [link] = await schoolDb.db.select().from(centralLink);
    expect(link).toMatchObject({ lastError: null });
    expect(link?.serviceUserId).toBeTruthy();
  } finally {
    // Go hub maktab bazasidan uzilgandan keyingina baza tashlanadi.
    await go?.kill();
    await second?.kill();
    await seeder.close();
    await schoolDb.close();
    await rm(root, { recursive: true, force: true });
  }
});

run('campus routes answer byte for byte like NestJS', { timeout: 60_000 }, async ({ hub }) => {
  const db = hub.nest.db.db;
  const { siteId } = await centralWorld(db);
  const cookie = await loginAs(hub.nest, 'org1');
  const siteAdmin = await loginAs(hub.nest, 'site1');
  const key = generateKeyPairSync('ed25519');
  const publicKey = key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const pair = async () =>
    (await hub.go.request('POST', '/api/v1/campus-hubs/pairings', { body: { name: ' Kampus 2 ' }, cookie })).json;
  const pairing = await pair();
  expect(pairing).toMatchObject({ name: 'Kampus 2' });
  const claimed = await hub.go.request('POST', '/api/v1/campus/claim', {
    origin: null,
    body: { token: pairing.token, publicKey },
  });
  expect(claimed.status).toBe(201);
  expect(claimed.headers.get('cache-control')).toBe('no-store');
  const hubId = claimed.json.hubId as string;
  const base = `/api/v1/campus-hubs/${hubId}`;
  const second = await pair();

  let timestamp = Date.now() - 20_000;
  const signed = (method: string, path: string, raw: string) => {
    timestamp += 1;
    return {
      'x-ns-hub-id': hubId,
      'x-ns-timestamp': String(timestamp),
      'x-ns-signature': sign(null, Buffer.from(signingInput(method, path, timestamp, raw)), key.privateKey).toString(
        'base64url',
      ),
    };
  };
  const room = randomUUID();
  const campusSite = randomUUID();
  const payload = JSON.stringify({
    snapshot: {
      hubVersion: '0.9.0',
      takenAt: new Date().toISOString(),
      sites: [
        {
          id: campusSite,
          name: 'Kampus <binosi> & "A"',
          baseline: { version: 3, document: { schemaVersion: 1, web: { blocked: ['Example.COM'] } } },
        },
      ],
      rooms: [{ id: room, siteId: campusSite, name: '101' }],
      devices: [1, 2].map((n) => ({
        id: randomUUID(),
        siteId: campusSite,
        roomId: room,
        hostname: `pc-${n}`,
        os: null,
        online: true,
        lastSeenAt: null,
        helperVersion: null,
        policy: { applied: 1, failed: 2, unsupported: 0, pending: 0 },
      })),
      activeLessons: 0,
    },
    audit: [1, 2, 3].map((n) => ({
      id: randomUUID(),
      siteId: null,
      actorUserId: null,
      action: 'power.request',
      targetType: null,
      targetId: null,
      result: 'succeeded',
      correlationId: `c-${n}`,
      details: { zz: 1, a: 'ü' },
      at: n === 1 ? '2026-12-09T15:00:01.000001+05:00' : `2026-12-09T10:00:0${n}.00000${n}Z`,
    })),
  });
  const sync = async (endpoint: Endpoint) =>
    endpoint.request('POST', '/api/v1/campus/sync', {
      origin: null,
      headers: { ...signed('POST', '/api/v1/campus/sync', payload), 'content-type': 'application/json' },
      raw: Buffer.from(payload),
    });
  // Yozuv pariteti: bir xil tana avval Go’ga, keyin (audit o‘chirilib) NestJS’ga — saqlangan qatorlar bir xil.
  const written = async () => ({
    snapshot: await rowsOf(db, sql`select snapshot::text from campus_hubs where id = ${hubId}`),
    audit: await rowsOf(
      db,
      sql`select id, site_id, actor_user_id, action, target_type, target_id, result, correlation_id,
        details::text, "at"::text from campus_audit_events where hub_id = ${hubId} order by id`,
    ),
  });
  const fromGo = await sync(hub.go);
  const goRows = await written();
  expect(goRows.audit).toHaveLength(3);
  await db.execute(sql`delete from campus_audit_events where hub_id = ${hubId}`);
  const fromNest = await sync(hub.nest);
  expect(await written()).toEqual(goRows);
  expect([fromGo.status, fromGo.bytes.toString()]).toEqual([fromNest.status, fromNest.bytes.toString()]);
  expect(fromNest.status).toBe(200);

  // Ikkala server bir xil holatni o‘qiydi; idempotent javob ham jsonb’dan bayt-bayt qaytadi.
  const action = {
    kind: 'power',
    payload: { type: 'sleep', scope: { kind: 'sites', siteIds: [campusSite] }, confirmDeviceCount: 2 },
  };
  const headers = { 'idempotency-key': 'campus-parity-1' };
  const created = await hub.go.request('POST', `${base}/actions`, { body: action, cookie, headers });
  expect(created.status, JSON.stringify(created.json)).toBe(201);
  const { json: page } = await hub.nest.request('GET', `${base}/audit?limit=2`, { cookie });
  const next = `${page.next.at},${page.next.id}`;
  const good = { method: 'GET', cookie, expectStatus: 200 };
  const bad = { method: 'GET', cookie, expectStatus: 400 };
  await parity(hub, [
    { name: 'ro‘yxat', path: '/api/v1/campus-hubs', ...good },
    { name: 'hub', path: base, ...good },
    { name: 'audit sahifasi', path: `${base}/audit?limit=2`, ...good },
    { name: 'audit keyingi sahifa', path: `${base}/audit?limit=2&before=${encodeURIComponent(next)}`, ...good },
    { name: 'audit yaroqsiz kursor', path: `${base}/audit?before=x`, ...bad },
    { name: 'audit ortiqcha kalit', path: `${base}/audit?after=1`, ...bad },
    { name: 'amallar', path: `${base}/actions`, ...good },
    { name: 'amallar limit=0', path: `${base}/actions?limit=0`, ...bad },
    { name: 'takror amal', method: 'POST', path: `${base}/actions`, cookie, headers, body: action, expectStatus: 201 },
    {
      name: 'kalit boshqa tana bilan',
      method: 'POST',
      path: `${base}/actions`,
      cookie,
      headers,
      body: { ...action, payload: { ...action.payload, type: 'wake' } },
      expectStatus: 409,
    },
    { name: 'kalitsiz amal', method: 'POST', path: `${base}/actions`, cookie, body: action, expectStatus: 400 },
    {
      name: 'noto‘g‘ri son',
      method: 'POST',
      path: `${base}/actions`,
      cookie,
      headers: { 'idempotency-key': 'campus-parity-2' },
      body: { ...action, payload: { ...action.payload, confirmDeviceCount: 5 } },
      expectStatus: 409,
    },
    {
      name: 'begona ko‘lam',
      method: 'POST',
      path: `${base}/actions`,
      cookie,
      headers: { 'idempotency-key': 'campus-parity-3' },
      body: { ...action, payload: { ...action.payload, scope: { kind: 'sites', siteIds: [siteId] } } },
      expectStatus: 400,
    },
    {
      name: 'tashkilot ko‘lami',
      method: 'POST',
      path: `${base}/actions`,
      cookie,
      headers: { 'idempotency-key': 'campus-parity-4' },
      body: { ...action, payload: { ...action.payload, scope: { kind: 'organization' } } },
      expectStatus: 400,
    },
    { name: 'bino admini', path: '/api/v1/campus-hubs', method: 'GET', cookie: siteAdmin, expectStatus: 403 },
    { name: 'sessiyasiz', path: base, method: 'GET', expectStatus: 401 },
    { name: 'noma’lum hub', path: `/api/v1/campus-hubs/${randomUUID()}`, method: 'GET', cookie, expectStatus: 403 },
    {
      name: 'begona Origin',
      method: 'POST',
      path: '/api/v1/campus-hubs/pairings',
      cookie,
      origin: 'https://evil.example',
      body: { name: 'x' },
      expectStatus: 403,
    },
    {
      name: 'yaroqsiz kalit',
      method: 'POST',
      path: '/api/v1/campus/claim',
      origin: null,
      body: { token: second.token, publicKey: 'AAAA' },
      expectStatus: 400,
    },
    {
      name: 'ishlatilgan token',
      method: 'POST',
      path: '/api/v1/campus/claim',
      origin: null,
      body: { token: pairing.token, publicKey },
      expectStatus: 401,
    },
    {
      name: 'band kalit',
      method: 'POST',
      path: '/api/v1/campus/claim',
      origin: null,
      body: { token: second.token, publicKey },
      expectStatus: 409,
    },
    {
      name: 'imzosiz sync',
      method: 'POST',
      path: '/api/v1/campus/sync',
      origin: null,
      body: payload,
      expectStatus: 401,
    },
    {
      name: 'noma’lum hubning katta tanasi',
      method: 'POST',
      path: '/api/v1/campus/sync',
      origin: null,
      headers: { 'x-ns-hub-id': randomUUID(), 'x-ns-timestamp': String(Date.now()), 'x-ns-signature': 'AA' },
      body: JSON.stringify({ pad: 'x'.repeat(70_000) }),
      expectStatus: 413,
    },
    {
      name: 'eski vaqtli katta tana',
      method: 'POST',
      path: '/api/v1/campus/sync',
      origin: null,
      headers: { 'x-ns-hub-id': hubId, 'x-ns-timestamp': String(Date.now() - 60_000), 'x-ns-signature': 'AA' },
      body: JSON.stringify({ pad: 'x'.repeat(70_000) }),
      expectStatus: 413,
    },
    {
      name: 'jonli hubning katta imzosiz tanasi',
      method: 'POST',
      path: '/api/v1/campus/sync',
      origin: null,
      headers: { 'x-ns-hub-id': hubId, 'x-ns-timestamp': String(Date.now()), 'x-ns-signature': 'AA' },
      body: JSON.stringify({ pad: 'x'.repeat(70_000) }),
      expectStatus: 401,
    },
    ...[
      { name: '8 MiB ichidagi imzosiz tana', pad: 8 * 1024 * 1024 - 100, expectStatus: 401 },
      { name: '8 MiB dan katta tana', pad: 8 * 1024 * 1024, expectStatus: 413 },
    ].map(({ name, pad, expectStatus }) => ({
      name,
      method: 'POST',
      path: '/api/v1/campus/sync',
      origin: null,
      headers: { 'x-ns-hub-id': hubId, 'x-ns-timestamp': String(Date.now()), 'x-ns-signature': 'AA' },
      body: JSON.stringify({ pad: 'x'.repeat(pad) }),
      expectStatus,
    })),
    {
      name: 'imzosiz paket',
      method: 'GET',
      path: `/api/v1/campus/packages/${'a'.repeat(64)}`,
      origin: null,
      expectStatus: 401,
    },
  ]);
  // Bekor qilish: birinchisi Go’da (holat va audit), takrori va noma’lum amal — ikkala serverda bir xil.
  const cancel = `${base}/actions/${created.json.id}/cancel`;
  const cancelled = await hub.go.request('POST', cancel, { cookie });
  expect([cancelled.status, cancelled.json.status]).toEqual([200, 'cancelled']);
  const [trail] = await rowsOf<{ n: number }>(
    db,
    sql`select count(*)::int as n from audit_events where action = 'campus.action_cancelled' and target_id = ${created.json.id}`,
  );
  expect(trail?.n).toBe(1);
  await parity(hub, [
    { name: 'takror bekor', method: 'POST', path: cancel, cookie, expectStatus: 200 },
    {
      name: 'noma’lum amal',
      method: 'POST',
      path: `${base}/actions/${randomUUID()}/cancel`,
      cookie,
      expectStatus: 403,
    },
  ]);
  // Imzoli, lekin havola qilinmagan paket.
  for (const endpoint of [hub.nest, hub.go]) {
    const path = `/api/v1/campus/packages/${'a'.repeat(64)}`;
    const res = await endpoint.request('GET', path, { origin: null, headers: signed('GET', path, '') });
    expect([res.status, res.json.error.code]).toEqual([403, 'scope_denied']);
  }
  // Bekor qilingandan keyin hub qabul qilinmaydi.
  const revoked = await hub.go.request('POST', `${base}/revoke`, { cookie });
  expect(revoked.status).toBe(200);
  await parity(hub, [
    { name: 'takror revoke', method: 'POST', path: `${base}/revoke`, cookie, expectStatus: 200 },
    {
      name: 'bekor hubga amal',
      method: 'POST',
      path: `${base}/actions`,
      cookie,
      headers: { 'idempotency-key': 'campus-parity-5' },
      body: action,
      expectStatus: 409,
    },
  ]);
  expect((await sync(hub.go)).status).toBe(401);
});
