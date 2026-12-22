import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import type { CampusActionResult, CampusDeliveredAction } from '@netschool/contracts';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { makeBundle, rawPublicKey } from '../../../scripts/release/bundle.mjs';
import { run } from '../src/cli/run.ts';
import {
  auditEvents,
  campusActionReceipts,
  campusActions,
  campusAuditEvents,
  centralLink,
  softwareActions,
  softwarePackages,
} from '../src/db/schema.ts';
import { CampusActionsService } from '../src/modules/campus/campus-actions.service.ts';
import { CampusExecutor } from '../src/modules/campus/campus-executor.service.ts';
import { CampusSyncWorker } from '../src/modules/campus/campus-sync.worker.ts';
import { RolloutService } from '../src/modules/software/rollout.service.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { makeDeviceKey, seedDevice } from './support/device.ts';
import { loginAs } from './support/login.ts';
import { seedOrg, seedUser } from './support/seed.ts';

// P3c 3-bo'lak, kampus tomoni: markazdagi paketni yuklash, kampus katalogiga o'z qoidalari bilan qo'shish va rollout.
// Ikki hub bitta soat bilan; kampus DB'si alohida — kampusni qayta ishga tushirish uchun.
const root = mkdtempSync(join(tmpdir(), 'ns-campus-sw-'));
const centralDir = join(root, 'central');
const campusDir = join(root, 'campus');
const keyFile = join(root, 'campus.key');
// Markaz reliz kaliti bilan imzolangan paketni qabul qiladi; kampus boshqa kalitga sozlangan.
const release = generateKeyPairSync('ed25519');
const campusRelease = generateKeyPairSync('ed25519');
const MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const msi = () => Buffer.concat([MAGIC, randomBytes(2000)]);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const original = CampusActionsService.prototype.downloadPackage;
const originalReported = CampusExecutor.prototype.reported;
const DAY_MS = 24 * 3_600_000;

let now = 1_900_000_000_000;
let central: TestApp;
let campus: TestApp;
let campusDb: TestDb;
let centralAdmin: string;
let centralAdminId: string;
let campusOrg: string;
let campusSite: string;

const startCampus = (publishers = ['CN=Test']) =>
  startTestApp({
    now: () => now,
    db: campusDb,
    campus: { centralUrl: central.origin, centralCa: central.ca, keyFile },
    software: {
      dir: campusDir,
      maxBytes: 100_000,
      publishers,
      updateKey: rawPublicKey(campusRelease.publicKey),
    },
  });

beforeAll(async () => {
  mkdirSync(campusDir, { recursive: true });
  central = await startTestApp({
    now: () => now,
    // Kampus chegarasidan (100 000) katta paket ham markazga sig'adi.
    software: { dir: centralDir, maxBytes: 200_000, publishers: [], updateKey: rawPublicKey(release.publicKey) },
  });
  campusDb = await createTestDb();
  campus = await startCampus();
});
beforeEach(async () => {
  now += 3_600_000;
  rmSync(keyFile, { force: true });
  for (const f of readdirSync(campusDir)) rmSync(join(campusDir, f), { force: true });
  await central.db.reset();
  await campus.db.reset();
  const c = await seedOrg(central.db.db, 'Universitet');
  centralAdminId = await seedUser(central.db.db, c.orgId, 'org1', [{ role: 'school_admin', siteId: null }]);
  centralAdmin = await loginAs(central, 'org1');
  ({ orgId: campusOrg, siteId: campusSite } = await seedOrg(campus.db.db, 'Kampus 2'));
  await seedUser(campus.db.db, campusOrg, 'admin1', [{ role: 'school_admin', siteId: null }]);
  // Markazga kelgan yuklash so'rovlari sanaladi (asl xatti-harakat bilan).
  vi.spyOn(CampusActionsService.prototype, 'downloadPackage');
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await campus?.close();
  await central?.close();
  await campusDb?.close();
  rmSync(root, { recursive: true, force: true });
});

async function joinCampus(): Promise<string> {
  const pairing = await central.request('POST', '/api/v1/campus-hubs/pairings', {
    body: { name: 'Kampus 2' },
    cookie: centralAdmin,
  });
  const env = {
    db: campus.db.db,
    driver: campus.db.driver,
    stdout: { write: () => {} },
    campus: { centralUrl: central.origin, centralCa: central.ca, keyFile },
  };
  expect(await run(['campus-join', '--token', pairing.json.token], env)).toBe(0);
  const hubId = (await link())?.hubId;
  if (!hubId) throw new Error('not joined');
  return hubId;
}

const link = async () => (await campus.db.db.select().from(centralLink))[0];
async function tick(): Promise<void> {
  now += 1000;
  expect(await campus.get<CampusSyncWorker>(CampusSyncWorker).tick(now)).toBe('ok');
}
const receipt = async (id: string) =>
  (await campus.db.db.select().from(campusActionReceipts).where(eq(campusActionReceipts.id, id)))[0];
const centralAction = async (id: string) =>
  (await central.db.db.select().from(campusActions).where(eq(campusActions.id, id)))[0];
const catalog = () => campus.db.db.select().from(softwarePackages);
const rollouts = () => campus.db.db.select().from(softwareActions);
const downloads = () => vi.mocked(CampusActionsService.prototype.downloadPackage).mock.calls.length;
// Kampus katalog papkasidagi vaqtinchalik fayllar.
const temps = () => readdirSync(campusDir).filter((f) => f.startsWith('.'));
// Yuklash va import tick'dan tashqarida — natija kutiladi.
const until = (check: () => unknown) => vi.waitFor(check, { timeout: 10_000, interval: 20 });
const deployed = (id: string) => until(async () => expect((await receipt(id))?.localRef).toBeTruthy());

// Kampus join qilingan, helper kalitli bitta kompyuter, snapshot markazda.
async function ready() {
  const hubId = await joinCampus();
  const deviceId = await seedDevice(campus.db.db, campusOrg, campusSite, makeDeviceKey().publicKey, {
    helperKey: makeDeviceKey(),
  });
  await tick();
  return { hubId, deviceId };
}

async function upload(file: Buffer, fileName = 'app.msi') {
  const res = await central.request('POST', `/api/v1/software/packages?name=7-Zip&version=24.9&fileName=${fileName}`, {
    cookie: centralAdmin,
    raw: file,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json as { id: string; sha256: string };
}

async function queue(hubId: string, packageId: string, type = 'install'): Promise<string> {
  const res = await central.request('POST', `/api/v1/campus-hubs/${hubId}/actions`, {
    body: {
      kind: 'software',
      payload: {
        type,
        packageId,
        scope: { kind: 'sites', siteIds: [campusSite] },
        batchSize: 1,
        confirmDeviceCount: 1,
      },
    },
    cookie: centralAdmin,
    headers: { 'idempotency-key': randomUUID() },
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.id;
}

// Markaz paketni sekin beradi: 100 bayt darhol, qolgani release()dan keyin; cut() ulanishni o'rtada uzadi.
// corrupt — yo'lda oxirgi bayt o'zgaradi (hajm bir xil).
function slowDownload(corrupt = false) {
  let release!: () => void;
  let cut!: () => void;
  const gate = new Promise<void>((resolve, reject) => {
    release = resolve;
    cut = () => reject(new Error('connection lost'));
  });
  vi.mocked(CampusActionsService.prototype.downloadPackage).mockImplementationOnce(async function (
    this: CampusActionsService,
    hub,
    sha256,
  ) {
    const { size, stream } = await original.call(this, hub, sha256);
    const bytes = await buffer(stream);
    if (corrupt) bytes[bytes.length - 1] = (bytes.at(-1) as number) ^ 1;
    const out = new PassThrough();
    out.write(bytes.subarray(0, 100));
    gate.then(
      () => out.end(bytes.subarray(100)),
      (err: Error) => out.destroy(err),
    );
    return { size, stream: out as unknown as typeof stream };
  });
  return { release, cut };
}

// Sync natijalarni yuborib bo'lgach, reported() chaqirilishidan oldin fon ishi tugaydi (`finished` kutiladi).
function finishWhileReporting(release: () => void, finished: () => Promise<unknown>) {
  vi.spyOn(CampusExecutor.prototype, 'reported').mockImplementationOnce(async function (this: CampusExecutor, ...args) {
    release();
    await finished();
    return originalReported.apply(this, args);
  });
}

// Yuklash fon ishini kutish 5 s'dan oshishi mumkin.
describe('campus software executor', { timeout: 30_000 }, () => {
  test('a software action downloads the package, adds it to the campus catalog and starts a rollout', async () => {
    const { hubId, deviceId } = await ready();
    const file = msi();
    const pkg = await upload(file);
    const id = await queue(hubId, pkg.id);
    await tick();
    await deployed(id);

    const serviceUserId = (await link())?.serviceUserId;
    const [local] = await catalog();
    expect(local).toMatchObject({
      organizationId: campusOrg,
      name: '7-Zip',
      version: '24.9',
      fileName: 'app.msi',
      size: file.length,
      sha256: sha(file),
      createdBy: serviceUserId,
    });
    const [rollout] = await rollouts();
    expect(rollout).toMatchObject({ packageId: local?.id, type: 'install', batchSize: 1, requestedBy: serviceUserId });
    expect((await receipt(id))?.localRef).toBe(rollout?.id);
    // Kampus auditida markaz nomidan.
    const [request] = await campus.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'software.request'));
    expect(request).toMatchObject({ actorUserId: serviceUserId, correlationId: id, targetId: rollout?.id });
    expect(request?.details).toMatchObject({ centralActor: { id: centralAdminId, name: 'org1' } });
    expect(temps()).toEqual([]);
    expect(readdirSync(campusDir)).toEqual([`${sha(file)}.msi`]);

    await tick();
    expect(await centralAction(id)).toMatchObject({
      status: 'delivered',
      result: { code: null, summary: { stage: 'deploying', total: 1, done: 0, failed: 0, pending: 1 } },
    });

    // Kompyuter o'rnatdi: rollout yakunlandi, markazda done.
    if (!rollout) throw new Error('no rollout');
    await campus
      .get<RolloutService>(RolloutService)
      .report({ id: deviceId, organizationId: campusOrg, siteId: campusSite }, rollout.id, { outcome: 'done' }, 'c1');
    await tick();
    expect(await centralAction(id)).toMatchObject({
      status: 'done',
      result: { code: null, summary: { stage: 'deploying', total: 1, done: 1, failed: 0, pending: 0 } },
    });
    expect(await receipt(id)).toMatchObject({ status: 'done' });
  });

  test.each(['cancelled', 'completed'] as const)(
    'late success corrects a %s rollout once without reopening it',
    async (closed) => {
      const { hubId, deviceId } = await ready();
      const id = await queue(hubId, (await upload(msi())).id);
      await tick();
      await deployed(id);
      const rolloutId = (await receipt(id))?.localRef;
      if (!rolloutId) throw new Error('missing rollout');
      const service = campus.get<RolloutService>(RolloutService);
      const device = { id: deviceId, organizationId: campusOrg, siteId: campusSite };
      expect((await service.fetch(device)).action?.id).toBe(rolloutId);
      if (closed === 'cancelled') {
        const cookie = await loginAs(campus, 'admin1');
        expect((await campus.request('POST', `/api/v1/software/actions/${rolloutId}/cancel`, { cookie })).status).toBe(
          200,
        );
      } else {
        now += DAY_MS + 1;
        await service.advanceAll(now);
      }
      await tick();
      const terminal = closed === 'cancelled' ? 'failed' : 'done';
      const code = closed === 'cancelled' ? 'cancelled' : null;
      const original = await receipt(id);
      const old: CampusActionResult = {
        id,
        status: terminal,
        code,
        version: original?.resultVersion,
        summary: { stage: 'deploying', total: 1, done: 0, failed: 1, pending: 0 },
      };
      expect(await centralAction(id)).toMatchObject({ status: terminal, result: { code, summary: old.summary } });

      await service.report(device, rolloutId, { outcome: 'done' }, 'late');
      expect(await service.view(campus.db.db, rolloutId)).toMatchObject({ status: closed, summary: { done: 1 } });
      await tick();
      const corrected = await centralAction(id);
      expect(corrected).toMatchObject({
        status: terminal,
        result: { code, summary: { ...old.summary, done: 1, failed: 0 } },
      });
      expect(corrected?.resultVersion).toBeGreaterThan(old.version ?? 0);
      expect(corrected?.result).toMatchObject({ summary: (await receipt(id))?.summary });

      // Eski partiya, eski kampus natijasi va takroriy terminal tuzatish sanog'ni ortga qaytarmaydi.
      vi.spyOn(campus.get<CampusExecutor>(CampusExecutor), 'unreported').mockResolvedValueOnce([
        old,
        { ...old, version: undefined },
        { ...old, version: corrected?.resultVersion },
        { ...old, status: 'running', version: (corrected?.resultVersion ?? 0) + 1 },
      ]);
      await tick();
      expect(await centralAction(id)).toEqual(corrected);
      expect(
        await central.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'campus.action_result')),
      ).toHaveLength(1);
      expect(await rollouts()).toHaveLength(1);
    },
  );

  test('a package already in the campus catalog is not downloaded again', async () => {
    const { hubId } = await ready();
    const pkg = await upload(msi());
    // Bitta paket ikki amalda, bitta tick'da: bir marta yuklanadi.
    const first = await queue(hubId, pkg.id);
    const second = await queue(hubId, pkg.id);
    await tick();
    await deployed(first);
    await deployed(second);
    expect(downloads()).toBe(1);

    // Keyingi amal katalogdagi paketni oladi.
    const third = await queue(hubId, pkg.id);
    await tick();
    await deployed(third);
    expect(downloads()).toBe(1);
    expect(await catalog()).toHaveLength(1);
    expect(await rollouts()).toHaveLength(3);
  });

  test('an ineligible campus scope reaches central as a rejection without creating a rollout', async () => {
    const hubId = await joinCampus();
    await seedDevice(campus.db.db, campusOrg, campusSite, makeDeviceKey().publicKey);
    await tick();
    const id = await queue(hubId, (await upload(msi())).id);
    await tick();
    await until(async () =>
      expect(await receipt(id)).toMatchObject({ status: 'rejected', code: 'no_eligible_devices' }),
    );
    await tick();
    expect(await centralAction(id)).toMatchObject({ status: 'rejected', result: { code: 'no_eligible_devices' } });
    expect(await rollouts()).toHaveLength(0);
  });

  test('a hash mismatch fails the action and keeps the catalog clean', async () => {
    const { hubId } = await ready();
    const pkg = await upload(msi());
    // Yo'lda bitta bayt o'zgardi (hajm bir xil).
    vi.mocked(CampusActionsService.prototype.downloadPackage).mockImplementationOnce(async function (
      this: CampusActionsService,
      hub,
      sha256,
    ) {
      const { size, stream } = await original.call(this, hub, sha256);
      const bytes = await buffer(stream);
      bytes[bytes.length - 1] = (bytes.at(-1) as number) ^ 1;
      return { size, stream: Readable.from([bytes]) as unknown as typeof stream };
    });
    const id = await queue(hubId, pkg.id);
    await tick();
    await until(async () => expect((await receipt(id))?.status).toBe('failed'));

    expect(await receipt(id)).toMatchObject({ code: 'hash_mismatch', localRef: null });
    expect(await catalog()).toEqual([]);
    expect(await rollouts()).toEqual([]);
    expect(readdirSync(campusDir)).toEqual([]);
    await tick();
    expect(await centralAction(id)).toMatchObject({ status: 'failed', result: { code: 'hash_mismatch' } });
  });

  test('a bundle the campus release key rejects is rejected', async () => {
    const { hubId } = await ready();
    const nsu = makeBundle({
      zip: randomBytes(500),
      privateKey: release.privateKey,
      version: 'v2',
      sequence: 1_800_000_000,
      arch: 'amd64',
    });
    const pkg = await upload(nsu, 'netschool.nsu');
    const id = await queue(hubId, pkg.id, 'update');
    await tick();
    await until(async () => expect((await receipt(id))?.status).toBe('rejected'));

    expect(await receipt(id)).toMatchObject({ code: 'package_invalid', localRef: null });
    expect(await catalog()).toEqual([]);
    expect(await rollouts()).toEqual([]);
    expect(temps()).toEqual([]);
    const audits = await campus.db.db.select().from(auditEvents).where(eq(auditEvents.correlationId, id));
    expect(audits).toMatchObject([
      {
        action: 'campus.central_action_rejected',
        result: 'denied',
        details: { kind: 'software', code: 'package_invalid', centralActor: { id: centralAdminId, name: 'org1' } },
      },
    ]);
    await tick();
    expect(await centralAction(id)).toMatchObject({ status: 'rejected', result: { code: 'package_invalid' } });
  });

  test('the same action delivered twice creates one rollout', async () => {
    const { hubId } = await ready();
    const pkg = await upload(msi());
    const id = await queue(hubId, pkg.id);
    await tick();
    await deployed(id);
    const localRef = (await receipt(id))?.localRef;

    // Markaz natijani olmagan deb qayta yuboradi: saqlangan natija qaytadi.
    const [row] = await central.db.db.select().from(campusActions).where(eq(campusActions.id, id));
    if (!row) throw new Error('no central action');
    const again: CampusDeliveredAction = {
      id,
      kind: row.kind,
      payload: row.payload,
      requestedBy: { id: centralAdminId, name: 'org1' },
      expiresAt: row.expiresAt.toISOString(),
    };
    expect(await campus.get<CampusExecutor>(CampusExecutor).run(again, now)).toMatchObject({ id, status: 'running' });

    // Rollout yaratildi, lekin receipt yangilanmay qoldi (jarayon uzildi): qayta urinish o'sha rollout'ni oladi.
    await campus.db.db
      .update(campusActionReceipts)
      .set({ localRef: null, summary: { stage: 'downloading' } })
      .where(eq(campusActionReceipts.id, id));
    await tick();
    await deployed(id);
    expect((await receipt(id))?.localRef).toBe(localRef);
    expect(await rollouts()).toHaveLength(1);
    expect(downloads()).toBe(1);
  });

  test('sync keeps running while a large package downloads', async () => {
    const { hubId } = await ready();
    const pkg = await upload(msi());
    const slow = slowDownload();
    const id = await queue(hubId, pkg.id);
    await tick();
    await until(() => expect(temps()).toHaveLength(1));

    // Yuklash davom etyapti: holat va audit markazga yetadi.
    await loginAs(campus, 'admin1');
    await tick();
    expect(await centralAction(id)).toMatchObject({
      status: 'delivered',
      result: { code: null, summary: { stage: 'downloading' } },
    });
    const logins = await central.db.db
      .select()
      .from(campusAuditEvents)
      .where(eq(campusAuditEvents.action, 'auth.login'));
    expect(logins).toHaveLength(1);
    await tick();

    slow.release();
    await deployed(id);
    await tick();
    expect(await centralAction(id)).toMatchObject({ result: { summary: { stage: 'deploying', total: 1 } } });
  });

  test('an interrupted download restarts after a campus restart', async () => {
    const { hubId } = await ready();
    const file = msi();
    const pkg = await upload(file);
    const slow = slowDownload();
    const id = await queue(hubId, pkg.id);
    await tick();
    await until(() => expect(temps()).toHaveLength(1));
    slow.cut();
    await until(() => expect(temps()).toEqual([]));
    expect(await receipt(id)).toMatchObject({ status: 'running', summary: { stage: 'downloading' }, localRef: null });
    expect(await catalog()).toEqual([]);

    // Kampus qayta ishga tushdi, amal muddati ham o'tdi: boshlangan yuklash receipt'dan qaytadan boshlanadi.
    // Yuklash shu tick'ning sync so'rovi bilan bir vaqtda imzolanadi — umumiy hisoblagich: ikkalasi ham o'tadi.
    await campus.close();
    now += 3_600_000;
    campus = await startCampus();
    await tick();
    await deployed(id);
    expect(downloads()).toBe(2);
    expect(await catalog()).toMatchObject([{ sha256: sha(file), size: file.length }]);
    expect(await rollouts()).toHaveLength(1);
    await tick();
    expect(await centralAction(id)).toMatchObject({ result: { summary: { stage: 'deploying' } } });
  });

  test('an expired software action is rejected before downloading', async () => {
    const { hubId } = await ready();
    const pkg = await upload(msi());
    const id = await queue(hubId, pkg.id);
    // Kampus yetkazilganini olmagan; markaz uni muddatidan keyin ham qayta yuboradi.
    const next = now + 1000;
    await central.db.db
      .update(campusActions)
      .set({ status: 'delivered', deliveredAt: new Date(now), expiresAt: new Date(next - 30_001) })
      .where(eq(campusActions.id, id));
    await tick();
    expect(await receipt(id)).toMatchObject({ status: 'rejected', code: 'expired' });
    expect(downloads()).toBe(0);
    expect(await catalog()).toEqual([]);
    expect(await rollouts()).toEqual([]);
  });

  test('a result that changes while the sync is in flight is still sent', async () => {
    const { hubId } = await ready();
    const pkg = await upload(msi());
    const slow = slowDownload();
    const id = await queue(hubId, pkg.id);
    await tick();
    await until(() => expect(temps()).toHaveLength(1));

    // Markaz "downloading"ni oldi; reported() oldidan rollout boshlandi — bu holat hali yuborilmagan.
    finishWhileReporting(slow.release, () => deployed(id));
    await tick();
    expect(await centralAction(id)).toMatchObject({ result: { summary: { stage: 'downloading' } } });
    await tick();
    expect(await centralAction(id)).toMatchObject({
      status: 'delivered',
      result: { summary: { stage: 'deploying', total: 1 } },
    });
  });

  test('a download failure while the sync is in flight reaches the central hub', async () => {
    const { hubId } = await ready();
    const pkg = await upload(msi());
    const slow = slowDownload(true);
    const id = await queue(hubId, pkg.id);
    await tick();
    await until(() => expect(temps()).toHaveLength(1));

    finishWhileReporting(slow.release, () => until(async () => expect((await receipt(id))?.status).toBe('failed')));
    await tick();
    await tick();
    expect(await centralAction(id)).toMatchObject({ status: 'failed', result: { code: 'hash_mismatch' } });
  });

  test('a download that keeps failing ends as download_failed after 24 hours', async () => {
    const { hubId } = await ready();
    const pkg = await upload(msi());
    // Markaz fayli yo'q (500): 403 emas — kampus qayta urinadi.
    vi.mocked(CampusActionsService.prototype.downloadPackage).mockRejectedValue(new Error('file is gone'));
    const id = await queue(hubId, pkg.id);
    await tick();
    await until(() => expect(downloads()).toBe(1));
    expect(await receipt(id)).toMatchObject({ status: 'running', localRef: null });

    now += DAY_MS;
    // Yuklash ishi hali tugamagan bo'lishi mumkin — u tugaguncha kutiladi.
    await until(async () => {
      await tick();
      expect(await receipt(id)).toMatchObject({ status: 'failed', code: 'download_failed' });
    });
    expect((await receipt(id))?.summary).toEqual({});
    const tried = downloads();
    await tick();
    expect(downloads()).toBe(tried);
    expect(await centralAction(id)).toMatchObject({ status: 'failed', result: { code: 'download_failed' } });
    expect(await catalog()).toEqual([]);
    expect(await rollouts()).toEqual([]);
  });

  test('a package larger than the campus limit is rejected before downloading', async () => {
    const { hubId } = await ready();
    const pkg = await upload(Buffer.concat([MAGIC, randomBytes(150_000)]));
    const id = await queue(hubId, pkg.id);
    await tick();
    await until(async () => expect((await receipt(id))?.status).toBe('rejected'));

    expect(await receipt(id)).toMatchObject({ code: 'package_invalid', localRef: null });
    expect(downloads()).toBe(0);
    expect(temps()).toEqual([]);
    expect(await catalog()).toEqual([]);
    await tick();
    expect(await centralAction(id)).toMatchObject({ status: 'rejected', result: { code: 'package_invalid' } });
  });

  test('a campus without SOFTWARE_PUBLISHERS rejects an MSI action', async () => {
    await campus.close();
    campus = await startCampus([]);
    try {
      const { hubId } = await ready();
      const pkg = await upload(msi());
      const id = await queue(hubId, pkg.id);
      await tick();
      await until(async () => expect((await receipt(id))?.status).toBe('rejected'));

      // Paket katalogga qo'shiladi, rollout esa kampus qoidasi bilan rad etiladi.
      expect(await receipt(id)).toMatchObject({ code: 'publishers_not_configured', localRef: null });
      expect(await rollouts()).toEqual([]);
      await tick();
      expect(await centralAction(id)).toMatchObject({
        status: 'rejected',
        result: { code: 'publishers_not_configured' },
      });
    } finally {
      await campus.close();
      campus = await startCampus();
    }
  });
});
