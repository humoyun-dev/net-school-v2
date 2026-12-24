import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { makeBundle, rawPublicKey } from '../../../scripts/release/bundle.mjs';
import {
  deviceCapabilities,
  deviceRecordings,
  devices,
  softwareActions,
  softwareActionTargets,
} from '../src/db/schema.ts';
import { readBundle } from '../src/modules/software/bundle.ts';
import { MaintenanceWorker } from '../src/modules/workers/maintenance.worker.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { setCapabilities, setHeartbeat } from './support/caps.ts';
import { type DeviceKey, helperRequest, makeDeviceKey, seedDevice, seedExamWindow } from './support/device.ts';
import { idem, startLesson } from './support/lesson.ts';
import { loginAs } from './support/login.ts';
import { seedOrg, seedRoom, seedUser } from './support/seed.ts';

// NetSchool'ning o'zini markazdan yangilash (ADR 0021): faqat bosh administrator, faqat reliz kaliti bilan imzolangan
// paket, dars paytida emas.
const dir = mkdtempSync(join(tmpdir(), 'ns-update-'));
const release = generateKeyPairSync('ed25519');
const stranger = generateKeyPairSync('ed25519');
const bundle = (key = release.privateKey, version = 'v2', os?: string, arch = 'amd64') =>
  makeBundle({ zip: randomBytes(500), privateKey: key, version, sequence: 1_800_000_000, arch, os });

let now = 1_800_000_000_000;
let app: TestApp;
let orgId: string;
let siteId: string;
let roomId: string;
let boss: string;
let siteAdmin: string;
let pc: { id: string; key: DeviceKey };

beforeAll(async () => {
  app = await startTestApp({
    now: () => now,
    // Noshirlar ro'yxati bo'sh: yangilanishga u kerak emas (imzo o'rnini bosadi).
    software: { dir, maxBytes: 100_000, publishers: [], updateKey: rawPublicKey(release.publicKey) },
  });
});
afterAll(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  now += 3_600_000;
  await app.db.reset();
  ({ orgId, siteId } = await seedOrg(app.db.db));
  roomId = await seedRoom(app.db.db, orgId, siteId, '101');
  await seedUser(app.db.db, orgId, 'boss', [{ role: 'school_admin', siteId: null }]);
  await seedUser(app.db.db, orgId, 'siteadmin', [{ role: 'school_admin', siteId }]);
  boss = await loginAs(app, 'boss');
  siteAdmin = await loginAs(app, 'siteadmin');
  const key = makeDeviceKey();
  const id = await seedDevice(app.db.db, orgId, siteId, makeDeviceKey().publicKey, { roomId, helperKey: key });
  await app.db.db
    .update(devices)
    .set({ helperStatusAt: new Date(now) })
    .where(eq(devices.id, id));
  pc = { id, key };
});

const call = (method: string, path: string, cookie: string, body?: unknown, headers?: Record<string, string>) =>
  app.request(method, `/api/v1${path}`, { cookie, body, headers });
const upload = (file: Buffer, cookie = boss) =>
  app.request('POST', '/api/v1/software/packages?name=x&version=x&fileName=netschool.nsu', { cookie, raw: file });
const body = (packageId: string, over: Record<string, unknown> = {}) => ({
  type: 'update',
  packageId,
  scope: { kind: 'sites', siteIds: [siteId] },
  batchSize: 1,
  ...over,
});
const deploy = async (cookie = boss, confirmDeviceCount = 1) => {
  const pkg = (await upload(bundle(release.privateKey, `v${now}`))).json;
  return call('POST', '/software/actions', cookie, { ...body(pkg.id), confirmDeviceCount }, idem());
};
const helper = async (path: string) => {
  now += 1;
  return (await helperRequest(app, pc.key, pc.id, 'GET', `/api/v1/device/helper${path}`, undefined, now)).json;
};

describe('update packages', () => {
  test('a bundle signed with the release key is listed with its own version', async () => {
    const res = await upload(bundle(release.privateKey, 'abc1234'));
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ kind: 'netschool', name: 'NetSchool', version: 'abc1234' });
  });

  test('a foreign signature or a damaged bundle is refused at upload', async () => {
    const damaged = bundle();
    damaged[damaged.length - 1] = (damaged.at(-1) as number) ^ 1;
    for (const file of [bundle(stranger.privateKey), damaged, randomBytes(400)]) {
      expect((await upload(file)).json.error.code).toBe('validation_failed');
    }
  });
});

describe('update package os', () => {
  // Eski (os maydonisiz) paket: bundle.mjs hozir doim yozadi, shu sabab qo'lda yig'iladi.
  test('an nsu without os is windows', async () => {
    const zip = randomBytes(500);
    const manifest = Buffer.from(
      JSON.stringify({
        purpose: 'netschool-companion-update',
        version: 'old',
        sequence: 1,
        arch: 'amd64',
        size: zip.length,
        sha256: createHash('sha256').update(zip).digest('hex'),
      }),
    );
    const signature = sign(null, manifest, release.privateKey).toString('base64');
    const path = join(dir, 'old.nsu');
    writeFileSync(path, Buffer.concat([Buffer.from('NSUPDATE1\n'), manifest, Buffer.from(`\n${signature}\n`), zip]));
    expect((await readBundle(path, rawPublicKey(release.publicKey)))?.os).toBe('windows');
    const written = join(dir, 'new.nsu');
    writeFileSync(written, bundle(release.privateKey, 'new', 'darwin'));
    expect((await readBundle(written, rawPublicKey(release.publicKey)))?.os).toBe('darwin');
  });

  test('an update action is not created for devices whose os differs from the bundle os', async () => {
    const linux = (await upload(bundle(release.privateKey, 'lin', 'linux'))).json;
    await setCapabilities(app.db.db, orgId, pc.id, {}, 'macos');
    const req = body(linux.id);
    expect((await call('POST', '/software/actions/preview', boss, req)).json).toMatchObject({
      deviceCount: 1,
      eligibleCount: 0,
      osMismatch: 1,
    });
    const res = await call('POST', '/software/actions', boss, { ...req, confirmDeviceCount: 1 }, idem());
    expect(res.status).toBe(409);
    expect(res.json.error.reason).toBe('no_eligible_devices');
    expect(await app.db.db.select().from(softwareActions)).toHaveLength(0);
  });
});

describe('update package arch', () => {
  // Aralash Intel / Apple Silicon xonada birinchi partiya muvaffaqiyatsiz bo'lib to'xtab qolmasin.
  test('an update action skips devices whose processor differs from the bundle arch (arch_mismatch)', async () => {
    const amd64 = (await upload(bundle(release.privateKey, 'mac-amd', 'darwin'))).json;
    const arm64 = (await upload(bundle(release.privateKey, 'mac-arm', 'darwin', 'arm64'))).json;
    await seedDevice(app.db.db, orgId, siteId, makeDeviceKey().publicKey, { roomId, helperKey: makeDeviceKey() });
    const run = async (pkg: { id: string }, architecture: string | null, mismatches = 0) => {
      if (architecture === null) await app.db.db.delete(deviceCapabilities);
      else await setCapabilities(app.db.db, orgId, pc.id, {}, 'macos', architecture);
      const req = body(pkg.id);
      expect((await call('POST', '/software/actions/preview', boss, req)).json).toMatchObject({
        deviceCount: 2,
        eligibleCount: 2 - mismatches,
        archMismatch: mismatches,
      });
      const res = await call('POST', '/software/actions', boss, { ...req, confirmDeviceCount: 2 }, idem());
      expect(res.status).toBe(202);
      return (await call('GET', `/software/actions/${res.json.id}`, boss)).json.targets.find(
        (target: { deviceId: string }) => target.deviceId === pc.id,
      );
    };
    expect(await run(amd64, 'x64')).toMatchObject({ status: 'pending' });
    expect(await run(amd64, 'arm64', 1)).toMatchObject({ status: 'failed', code: 'arch_mismatch' });
    expect(await run(arm64, 'x64', 1)).toMatchObject({ status: 'failed', code: 'arch_mismatch' });
    expect(await run(arm64, 'arm64')).toMatchObject({ status: 'pending' });
    expect(await run(amd64, 'ia32')).toMatchObject({ status: 'pending' });
    expect(await run(amd64, null)).toMatchObject({ status: 'pending' });
  });
});

describe('update rollout', () => {
  test('only the organization admin deploys it, and it needs no publisher list', async () => {
    const pkg = (await upload(bundle())).json;
    expect((await call('POST', '/software/actions/preview', siteAdmin, body(pkg.id))).status).toBe(403);
    expect((await call('POST', '/software/actions/preview', boss, body(pkg.id))).status).toBe(200);
    const wrong = await call('POST', '/software/actions/preview', boss, body(pkg.id, { type: 'install' }));
    expect(wrong.json.error.reason).toBe('package_kind');
    expect((await deploy()).status).toBe(202);
    expect((await helper('/software-action')).action).toMatchObject({ type: 'update', format: 'nsu', publishers: [] });
  });

  test('a helper that cannot update itself is reported as outdated', async () => {
    await app.db.db
      .update(devices)
      .set({
        helperStatus: {
          version: '1',
          hook: 'off',
          policy: 'off',
          cad: 'unavailable',
          companion: 'running',
          meshAgent: 'running',
          processGuard: 'off',
          features: ['software'],
        },
      })
      .where(eq(devices.id, pc.id));
    const pkg = (await upload(bundle())).json;
    expect((await call('POST', '/software/actions/preview', boss, body(pkg.id))).json).toMatchObject({
      eligibleCount: 0,
      outdated: 1,
    });
  });

  // Unix helper'da `features` bo'sh (outdated), lekin Windows `.nsu` uchun haqiqiy sabab — OS.
  test('a Windows package for a Unix device with an empty feature list is os_mismatch, not outdated', async () => {
    await setCapabilities(app.db.db, orgId, pc.id, {}, 'linux');
    await app.db.db
      .update(devices)
      .set({
        helperStatus: {
          version: '1',
          hook: 'off',
          policy: 'off',
          cad: 'unavailable',
          companion: 'running',
          meshAgent: 'running',
          processGuard: 'off',
          features: [],
        },
      })
      .where(eq(devices.id, pc.id));
    const pkg = (await upload(bundle())).json;
    expect((await call('POST', '/software/actions/preview', boss, body(pkg.id))).json).toMatchObject({
      eligibleCount: 0,
      osMismatch: 1,
      outdated: 0,
    });
  });

  // Yangilanish Companion'ni qayta ishga tushiradi: dars paytida bloklangan sinf ochilib qolmasin.
  test('waits while the computer is in a lesson, without pausing the rollout', async () => {
    await setHeartbeat(app.db.db, pc.id, now);
    await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
    const teacher = await loginAs(app, 'teacher1');
    expect((await startLesson(app, teacher, roomId)).status).toBe(201);
    await deploy();
    expect((await helper('/lock-state')).softwareAction).toBeNull();
    expect((await helper('/software-action')).action).toBeNull();
    for (let i = 0; i < 4; i += 1) {
      now += 10 * 60_000;
      await app.get<MaintenanceWorker>(MaintenanceWorker).tick(now);
    }
    expect((await app.db.db.select().from(softwareActions))[0]?.status).toBe('running');
  });

  // Imtihon darssiz yoziladi: mijoz qayta ishga tushsa yozuv uzilardi.
  test('waits while the computer is in exam recording, without pausing the rollout', async () => {
    await seedExamWindow(app.db.db, orgId, siteId, pc.id, now - 1_000);
    // Navbatda ikkinchi kompyuter bor: javobsiz birinchi partiya tarqatishni to'xtatib qo'yardi.
    await seedDevice(app.db.db, orgId, siteId, makeDeviceKey().publicKey, { roomId, helperKey: makeDeviceKey() });
    expect((await deploy(boss, 2)).status).toBe(202);
    expect((await helper('/lock-state')).softwareAction).toBeNull();
    expect((await helper('/software-action')).action).toBeNull();
    for (let i = 0; i < 4; i += 1) {
      now += 10 * 60_000;
      await app.get<MaintenanceWorker>(MaintenanceWorker).tick(now);
    }
    expect((await app.db.db.select().from(softwareActions))[0]?.status).toBe('running');
    await app.db.db.update(deviceRecordings).set({ disabledAt: new Date(now) });
    expect((await helper('/lock-state')).softwareAction).toEqual(expect.any(String));
    expect((await helper('/software-action')).action).toMatchObject({ type: 'update' });
  });

  // Imtihon jadvalsiz: qo'lda o'chirilguncha turadi, bitta unutilgan kompyuter qolgan maktabni yangilanishsiz qoldirmasin.
  test('a computer left in exam recording does not hold back the later batches', async () => {
    for (let i = 0; i < 5; i += 1)
      await seedDevice(app.db.db, orgId, siteId, makeDeviceKey().publicKey, { roomId, helperKey: makeDeviceKey() });
    const pkg = (await upload(bundle())).json;
    const id = (
      await call(
        'POST',
        '/software/actions',
        boss,
        { ...body(pkg.id, { batchSize: 2 }), confirmDeviceCount: 6 },
        idem(),
      )
    ).json.id;
    const targets = () => app.db.db.select().from(softwareActionTargets).where(eq(softwareActionTargets.actionId, id));
    const ofBatch = async (batch: number) => (await targets()).filter((t) => t.batch === batch);
    const statuses = async (batch: number) => (await ofBatch(batch)).map((t) => t.status).sort();
    const exam = (deviceId = '') => seedExamWindow(app.db.db, orgId, siteId, deviceId, now - 1_000);
    const set = (deviceId = '', values: Partial<typeof softwareActionTargets.$inferInsert> = {}) =>
      app.db.db.update(softwareActionTargets).set(values).where(eq(softwareActionTargets.deviceId, deviceId));
    const tick = async () => {
      now += 60_000;
      await app.get<MaintenanceWorker>(MaintenanceWorker).tick(now);
    };
    const [a, b] = (await ofBatch(0)).map((t) => t.deviceId);
    await exam(a);
    await tick();
    // Imtihonda bo'lmagan ikkinchisi hali javob bermagan: kutiladi.
    expect(await statuses(1)).toEqual(['queued', 'queued']);
    await exam(b);
    await tick();
    // Hech kim o'rnatmagan: isbotsiz davom etmaydi, "to'xtatildi" ham demaydi.
    expect(await statuses(1)).toEqual(['queued', 'queued']);
    expect((await app.db.db.select().from(softwareActions))[0]?.status).toBe('running');
    // Paketni imtihon yoqilishidan oldin olgan: o'rnatmaydi ham, javob ham bermaydi. Bir soatdan keyin ham, imtihon tugagan
    // zahoti ham "to'xtatildi" emas.
    for (const id of [a, b]) await set(id, { fetchedAt: new Date(now) });
    now += 2 * 3_600_000;
    await tick();
    expect((await app.db.db.select().from(softwareActions))[0]?.status).toBe('running');
    await app.db.db.update(deviceRecordings).set({ disabledAt: new Date(now) });
    await tick();
    expect((await app.db.db.select().from(softwareActions))[0]?.status).toBe('running');
    expect(await statuses(1)).toEqual(['queued', 'queued']);
    await exam(a);
    await set(b, { status: 'done' });
    await tick();
    expect(await statuses(0)).toEqual(['done', 'pending']);
    expect(await statuses(1)).toEqual(['pending', 'pending']);
    // Butun partiya imtihondagi xona: birinchi partiya paketni isbotlagan, keyingisi ochiladi.
    // Hozirgina olgan kompyuter o'rnatayotgan bo'lishi mumkin: natijasi (yiqilsa ham) shu partiyada sanalsin.
    for (const t of await ofBatch(1)) {
      await set(t.deviceId, { fetchedAt: new Date(now) });
      await exam(t.deviceId);
    }
    await tick();
    expect(await statuses(2)).toEqual(['queued', 'queued']);
    now += 15 * 60_000;
    await tick();
    expect(await statuses(2)).toEqual(['pending', 'pending']);
    expect((await app.db.db.select().from(softwareActions))[0]?.status).toBe('running');
  });

  test('is delivered once the lesson has ended', async () => {
    await setHeartbeat(app.db.db, pc.id, now);
    await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
    const teacher = await loginAs(app, 'teacher1');
    const lesson = (await startLesson(app, teacher, roomId)).json.id as string;
    await deploy();
    await call('POST', `/lessons/${lesson}/end`, teacher, { restart: false }, idem());
    expect((await helper('/software-action')).action).toMatchObject({ type: 'update' });
  });

  test('only the organization admin resumes or cancels it', async () => {
    const id = (await deploy()).json.id as string;
    expect((await call('POST', `/software/actions/${id}/cancel`, siteAdmin, {})).status).toBe(403);
    expect((await call('POST', `/software/actions/${id}/resume`, siteAdmin, {})).status).toBe(403);
    expect((await call('GET', `/software/actions/${id}`, siteAdmin)).status).toBe(200);
    expect((await call('POST', `/software/actions/${id}/cancel`, boss, {})).status).toBe(200);
  });
});
