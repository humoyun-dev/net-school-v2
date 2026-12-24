import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { API_CONFIG, type ApiConfig } from '../src/config/config.ts';
import {
  auditEvents,
  campusActions,
  campusHubs,
  devices,
  softwareActions,
  softwareActionTargets,
  softwarePackages,
} from '../src/db/schema.ts';
import { MaintenanceWorker } from '../src/modules/workers/maintenance.worker.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { setCapabilities } from './support/caps.ts';
import { type DeviceKey, helperRequest, makeDeviceKey, seedDevice, seedExamWindow } from './support/device.ts';
import { idem } from './support/lesson.ts';
import { loginAs } from './support/login.ts';
import { seedOrg, seedUser } from './support/seed.ts';

const dir = mkdtempSync(join(tmpdir(), 'ns-packages-'));
// MSI — OLE compound fayl.
const MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const PUBLISHER = 'a1'.repeat(20);
const msi = () => Buffer.concat([MAGIC, randomBytes(2000)]);
// deb — ar arxivi, rpm — lead magic, pkg — xar.
const deb = () => Buffer.concat([Buffer.from('!<arch>\n'), randomBytes(2000)]);
const rpm = () => Buffer.concat([Buffer.from([0xed, 0xab, 0xee, 0xdb]), randomBytes(2000)]);
const pkg = () => Buffer.concat([Buffer.from('xar!'), randomBytes(2000)]);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

let now = 1_800_000_000_000;
let app: TestApp;
let orgId: string;
let siteId: string;
let otherSiteId: string;
let boss: string;
let siteAdmin: string;
let itSupport: string;
let teacher: string;

beforeAll(async () => {
  app = await startTestApp({ now: () => now, software: { dir, maxBytes: 10_000, publishers: [PUBLISHER] } });
});
beforeEach(async () => {
  now += 3_600_000;
  await app.db.reset();
  ({ orgId, siteId, otherSiteId } = await seedOrg(app.db.db));
  await seedUser(app.db.db, orgId, 'boss', [{ role: 'school_admin', siteId: null }]);
  await seedUser(app.db.db, orgId, 'siteadmin', [{ role: 'school_admin', siteId }]);
  await seedUser(app.db.db, orgId, 'itsupport', [{ role: 'it_support', siteId }]);
  await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }]);
  boss = await loginAs(app, 'boss');
  siteAdmin = await loginAs(app, 'siteadmin');
  itSupport = await loginAs(app, 'itsupport');
  teacher = await loginAs(app, 'teacher1');
});
afterAll(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = (method: string, path: string, cookie: string, body?: unknown, headers?: Record<string, string>) =>
  app.request(method, `/api/v1${path}`, { cookie, body, headers });
const upload = (file: Buffer, cookie = boss, query = 'name=7-Zip&version=24.9&fileName=7z.msi') =>
  app.request('POST', `/api/v1/software/packages?${query}`, { cookie, raw: file });
const audit = (action: string) => app.db.db.select().from(auditEvents).where(eq(auditEvents.action, action));

describe('package catalog', () => {
  test('the organization admin uploads a package; it is stored by checksum', async () => {
    const file = msi();
    const res = await upload(file);
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ name: '7-Zip', version: '24.9', size: file.length, sha256: sha(file) });
    expect(readdirSync(dir)).toContain(`${sha(file)}.msi`);
    for (const cookie of [boss, siteAdmin, itSupport]) {
      expect((await call('GET', '/software/packages', cookie)).json.packages).toHaveLength(1);
    }
    expect((await call('GET', '/software/packages', teacher)).status).toBe(403);
    expect(await audit('software.package_upload')).toHaveLength(1);
  });

  test('only the organization admin publishes or retires', async () => {
    for (const cookie of [siteAdmin, itSupport, teacher]) expect((await upload(msi(), cookie)).status).toBe(403);
    const { json } = await upload(msi());
    expect((await call('DELETE', `/software/packages/${json.id}`, siteAdmin)).status).toBe(403);
    expect((await call('DELETE', `/software/packages/${json.id}`, boss)).status).toBe(204);
    expect((await call('GET', '/software/packages', boss)).json.packages).toEqual([]);
  });

  test('rejects non-MSI, oversized and duplicate files and leaves nothing behind', async () => {
    const before = readdirSync(dir).length;
    expect((await upload(randomBytes(500))).status).toBe(400);
    expect((await upload(Buffer.concat([MAGIC, randomBytes(20_000)]))).status).toBe(400);
    expect((await upload(msi(), boss, 'name=x&version=1&fileName=setup.exe')).status).toBe(400);
    expect(readdirSync(dir)).toHaveLength(before);
    const file = msi();
    expect((await upload(file)).status).toBe(201);
    const again = await upload(file);
    expect(again.status).toBe(409);
    expect(again.json.error.reason).toBe('package_exists');
  });
});

// maintenance_pg_test.go `TestMaintenanceKeepsTenReleases` va `...KeepsReleaseFilesInUse` bilan bir xil holatlar.
describe('old NetSchool releases', () => {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  type Row = typeof softwarePackages.$inferSelect;
  const tick = () => app.get<MaintenanceWorker>(MaintenanceWorker).tick(now);
  const file = (p: Row) => join(dir, `${p.sha256}.msi`);
  const here = (rows: Row[]) => rows.map((p) => existsSync(file(p)));
  const all = (n: number, value: boolean) => Array<boolean>(n).fill(value);
  let userId: string;
  let seq: number;
  beforeEach(async () => {
    userId = await seedUser(app.db.db, orgId, 'publisher', [{ role: 'school_admin', siteId: null }]);
    seq = 0;
  });
  // Har keyingisi oldingisidan yangi.
  const release = async (over: Partial<Row> = {}): Promise<Row> => {
    const content = randomBytes(40);
    const values = { name: 'NetSchool', fileName: 'n.nsu', size: 40, format: 'nsu' as const, arch: 'amd64' };
    const [row] = await app.db.db
      .insert(softwarePackages)
      .values({
        ...values,
        organizationId: orgId,
        version: `0.9.${++seq}`,
        sha256: sha(content),
        createdBy: userId,
        createdAt: new Date(now - 90 * DAY + seq * HOUR),
        ...over,
      })
      .returning();
    if (!row) throw new Error('seed package');
    writeFileSync(file(row), content);
    return row;
  };
  const releases = async (n: number, over: Partial<Row> = {}) => {
    const rows: Row[] = [];
    for (let i = 0; i < n; i++) rows.push(await release(over));
    return rows;
  };
  const listed = async () =>
    (await app.db.db.select().from(softwarePackages)).filter((p) => p.retiredAt === null).map((p) => p.id);
  const ids = (rows: Row[]) => rows.map((p) => p.id);

  test('the ten newest stay; older ones leave the list and their files go a day later', async () => {
    // Boshqa dasturlar 10 tadan oshsa ham, ro'yxatdan olingan bo'lsa ham joyida qoladi.
    const removedMsi = await release({ format: 'msi', arch: null, retiredAt: new Date(now - 30 * DAY) });
    const others = [
      ...(await releases(11, { name: '7-Zip', format: 'msi', arch: null })),
      await release({ os: 'linux' }),
      await release({ arch: 'arm64' }),
    ];
    const old = await releases(2);
    const kept = await releases(10);
    await tick();
    expect((await listed()).sort()).toEqual(ids([...others, ...kept]).sort());
    expect((await audit('software.package_retire')).map((e) => [e.targetId, e.actorUserId, e.details])).toEqual(
      expect.arrayContaining(old.map((p) => [p.id, null, { name: 'NetSchool', version: p.version, reason: 'old' }])),
    );
    // Shu paytda yaratilayotgan amal hali ko'rinmasligi mumkin: fayl bir kun turadi.
    now += DAY - 1;
    await tick();
    expect(here(old)).toEqual(all(2, true));
    now += 60_000;
    await tick();
    expect(here(old)).toEqual(all(2, false));
    expect(here([removedMsi, ...others, ...kept])).toEqual(all(24, true));
    now += 60_000;
    expect((await tick()).purged).toBe(0);
    expect(await audit('software.package_retire')).toHaveLength(2);
    // Yozuv (o'rnatish tarixi) qoladi.
    expect(await app.db.db.select().from(softwarePackages)).toHaveLength(26);
  });

  test('releases still in the list are kept before removed ones, and ten files always stay', async () => {
    const listedOnes = await releases(6);
    const removed = await releases(5, { retiredAt: new Date(now - 30 * DAY) });
    await tick();
    expect(await listed()).toHaveLength(6);
    expect(here(listedOnes)).toEqual(all(6, true));
    expect(here(removed)).toEqual([false, true, true, true, true]);
  });

  // 0040 migratsiyasigacha yuklangan relizlarda `arch` yo'q; ular Windows x64 edi.
  test('releases uploaded before the arch column count as Windows x64', async () => {
    const [again, old] = (await releases(2, { arch: null, retiredAt: new Date(now - 30 * DAY) })) as [Row, Row];
    const listedOld = await release({ arch: null });
    const kept = await releases(9);
    const uploaded = await release({ sha256: again.sha256 });
    await tick();
    expect((await listed()).sort()).toEqual(ids([...kept, uploaded]).sort());
    expect(here([again, old, listedOld])).toEqual([true, false, true]);
  });

  test('a file that can still be downloaded stays until it cannot', async () => {
    const long = new Date(now - 30 * DAY);
    const old = await releases(5, { retiredAt: long });
    const [rollout, paused, campus, recent, shared] = old as [Row, Row, Row, Row, Row];
    await releases(10);
    const device = await seedDevice(app.db.db, orgId, siteId, makeDeviceKey().publicKey);
    const action = async (packageId: string, status: string, target: string) => {
      const base = { organizationId: orgId, createdAt: long, updatedAt: long };
      const [row] = await app.db.db
        .insert(softwareActions)
        .values({
          ...base,
          packageId,
          type: 'update',
          scope: {},
          siteIds: [],
          batchSize: 1,
          status,
          requestedBy: userId,
        })
        .returning();
      if (!row) throw new Error('seed action');
      await app.db.db.insert(softwareActionTargets).values({
        ...{ actionId: row.id, deviceId: device, organizationId: orgId, siteId, batch: 0 },
        ...{ status: target, updatedAt: long },
      });
    };
    await action(rollout.id, 'completed', 'pending');
    await action(paused.id, 'paused', 'queued');
    const [hub] = await app.db.db
      .insert(campusHubs)
      .values({ organizationId: orgId, name: 'k', publicKey: randomBytes(44), createdBy: userId })
      .returning();
    const send = (p: Row, status: string, createdAt: Date) =>
      app.db.db.insert(campusActions).values({
        ...{
          organizationId: orgId,
          hubId: hub?.id as string,
          kind: 'software',
          payload: { package: { sha256: p.sha256 } },
        },
        ...{ requestedBy: userId, createdAt, expiresAt: new Date(now + DAY), status, updatedAt: createdAt },
      });
    await send(campus, 'delivered', long);
    await send(recent, 'done', new Date(now - DAY + 120_000));
    // Boshqa tashkilot katalogidagi ayni fayl.
    const other = await seedOrg(app.db.db, 'Maktab 2');
    const stranger = await seedUser(app.db.db, other.orgId, 'other', [{ role: 'school_admin', siteId: null }]);
    const { id: _, ...copy } = shared;
    await app.db.db
      .insert(softwarePackages)
      .values({ ...copy, organizationId: other.orgId, createdBy: stranger, retiredAt: null });
    await tick();
    expect(here(old)).toEqual(all(5, true));

    await app.db.db.update(softwareActionTargets).set({ status: 'done' });
    await app.db.db.update(softwareActions).set({ status: 'completed' });
    await app.db.db.update(campusActions).set({ status: 'done' });
    await app.db.db.delete(softwarePackages).where(eq(softwarePackages.organizationId, other.orgId));
    now += 180_000;
    await tick();
    expect(here(old)).toEqual(all(5, false));
  });

  test('a file that cannot be removed is retried and does not hold back the rest', async () => {
    const [stuck, next] = (await releases(2, { retiredAt: new Date(now - 30 * DAY) })) as [Row, Row];
    await releases(10);
    rmSync(file(stuck));
    mkdirSync(join(file(stuck), 'x'), { recursive: true });
    await expect(tick()).rejects.toThrow();
    expect(here([stuck, next])).toEqual([true, false]);
    rmdirSync(join(file(stuck), 'x'));
    rmdirSync(file(stuck));
    writeFileSync(file(stuck), 'x');
    now += 60_000;
    expect((await tick()).purged).toBe(1);
    expect(existsSync(file(stuck))).toBe(false);
  });
});

describe('unix package formats', () => {
  const software = () => app.get<ApiConfig>(API_CONFIG).software as NonNullable<ApiConfig['software']>;
  afterEach(() => {
    software().publishers = [PUBLISHER];
  });
  const deployBody = (packageId: string) => ({
    type: 'install',
    packageId,
    scope: { kind: 'sites', siteIds: [siteId] },
    batchSize: 1,
    confirmDeviceCount: 1,
  });
  const up = (file: Buffer, fileName: string) => upload(file, boss, `name=Tool&version=1&fileName=${fileName}`);

  test('catalog accepts deb and rpm as linux and pkg as darwin', async () => {
    const [d, r, p, m] = [deb(), rpm(), pkg(), msi()];
    expect((await up(d, 'tool.deb')).json).toMatchObject({ kind: 'deb', fileName: 'tool.deb' });
    expect((await up(r, 'tool.RPM')).json).toMatchObject({ kind: 'rpm' });
    expect((await up(p, 'tool.pkg')).json).toMatchObject({ kind: 'pkg' });
    expect((await up(m, 'tool.msi')).json).toMatchObject({ kind: 'msi' });
    const rows = await app.db.db.select().from(softwarePackages);
    expect(Object.fromEntries(rows.map((x) => [x.format, x.os]))).toEqual({
      deb: 'linux',
      rpm: 'linux',
      pkg: 'darwin',
      msi: 'windows',
    });
    // Unix paketi o'z kengaytmasi bilan, Windows paketi avvalgidek `.msi` bilan saqlanadi.
    expect(readdirSync(dir)).toEqual(expect.arrayContaining([`${sha(d)}.deb`, `${sha(r)}.rpm`, `${sha(p)}.pkg`]));
    expect(readdirSync(dir)).toContain(`${sha(m)}.msi`);
  });

  test('catalog rejects unknown extensions and a header that does not match the extension', async () => {
    const before = readdirSync(dir).length;
    for (const [file, name] of [
      [deb(), 'tool.exe'],
      [deb(), 'tool.tar.gz'],
      [rpm(), 'tool.deb'],
      [deb(), 'tool.rpm'],
      [pkg(), 'tool.deb'],
      [deb(), 'tool.pkg'],
      [msi(), 'tool.deb'],
      [deb(), 'tool.msi'],
    ] as const) {
      expect((await up(file, name)).status, name).toBe(400);
    }
    expect(readdirSync(dir)).toHaveLength(before);
  });

  test('software action carries format; publishers are Windows-only and not required for Unix packages', async () => {
    const a = await pc('a');
    await setCapabilities(app.db.db, orgId, a.id, {}, 'linux');
    software().publishers = [];
    for (const [file, name, format] of [
      [deb(), 'tool.deb', 'deb'],
      [rpm(), 'tool.rpm', 'rpm'],
    ] as const) {
      const row = (await upload(file, boss, `name=Tool&version=1&fileName=${name}`)).json;
      const res = await call('POST', '/software/actions', boss, deployBody(row.id), idem());
      expect(res.status).toBe(202);
      expect((await helper(a, 'GET', '/software-action')).json.action).toMatchObject({
        type: 'install',
        format,
        sha256: sha(file),
        publishers: [],
      });
      const downloaded = await helper(a, 'GET', `/packages/${sha(file)}`);
      expect(downloaded.status).toBe(200);
      await report(a, res.json.id);
    }
    // MSI: format `msi` va ro'yxat avvalgidek.
    software().publishers = [PUBLISHER];
    const w = await pc('w');
    await deploy(msi(), 1, { scope: { kind: 'devices', deviceIds: [w.id] } });
    expect((await helper(w, 'GET', '/software-action')).json.action).toMatchObject({
      format: 'msi',
      publishers: [PUBLISHER],
    });
  });

  test('a deb is not rolled out to a windows or macOS device (os_mismatch)', async () => {
    const d = (await upload(deb(), boss, 'name=Tool&version=1&fileName=tool.deb')).json;
    const pcs = [];
    for (const os of ['windows', 'macos', 'linux']) {
      const device = await pc(os);
      pcs.push(device.id);
      await setCapabilities(app.db.db, orgId, device.id, {}, os);
    }
    const body = { type: 'install', packageId: d.id, scope: { kind: 'devices', deviceIds: pcs }, batchSize: 1 };
    expect((await call('POST', '/software/actions/preview', boss, body)).json).toMatchObject({
      deviceCount: 3,
      eligibleCount: 1,
      osMismatch: 2,
      archMismatch: 0,
    });
    const res = await call('POST', '/software/actions', boss, { ...body, confirmDeviceCount: 3 }, idem());
    expect(res.status).toBe(202);
    expect((await view(res.json.id)).targets).toMatchObject([
      { hostname: 'linux', status: 'pending' },
      { hostname: 'macos', code: 'os_mismatch' },
      { hostname: 'windows', code: 'os_mismatch' },
    ]);
  });
});

describe('upload robustness', () => {
  // Disk to'la yoki yozib bo'lmas katalog butun hub'ni qulatmasin.
  test.skipIf(process.getuid?.() === 0)('a write error fails the request, not the server', async () => {
    chmodSync(dir, 0o500);
    try {
      expect((await upload(msi())).status).toBe(500);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect((await upload(msi())).status).toBe(201);
  });

  test('the same file uploaded at once is listed once', async () => {
    const file = msi();
    const results = await Promise.all(Array.from({ length: 8 }, () => upload(file)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(new Set(results.filter((r) => r.status !== 201).map((r) => r.json.error.reason))).toEqual(
      new Set(['package_exists']),
    );
    expect((await call('GET', '/software/packages', boss)).json.packages).toHaveLength(1);
  });
});

interface Pc {
  id: string;
  key: DeviceKey;
}
async function pc(name: string, opts: { site?: string; helper?: boolean; online?: boolean } = {}): Promise<Pc> {
  const key = makeDeviceKey();
  const id = await seedDevice(app.db.db, orgId, opts.site ?? siteId, makeDeviceKey().publicKey, {
    hostname: name,
    helperKey: opts.helper === false ? undefined : key,
  });
  if (opts.online !== false) {
    await app.db.db
      .update(devices)
      .set({ helperStatusAt: new Date(now) })
      .where(eq(devices.id, id));
  }
  return { id, key };
}
const helper = (d: Pc, method: string, path: string, body?: unknown) => {
  now += 1;
  return helperRequest(app, d.key, d.id, method, `/api/v1/device/helper${path}`, body, now);
};
const pendingFor = async (d: Pc) => (await helper(d, 'GET', '/software-action')).json.action as { id: string } | null;
const report = (d: Pc, actionId: string, body: unknown = { outcome: 'done' }) =>
  helper(d, 'PUT', `/software-action/${actionId}/result`, body);

async function deploy(file: Buffer, count: number, over: Record<string, unknown> = {}, cookie = boss) {
  const pkg = (await upload(file)).json;
  return call(
    'POST',
    '/software/actions',
    cookie,
    {
      type: 'install',
      packageId: pkg.id,
      scope: { kind: 'sites', siteIds: [siteId] },
      batchSize: 2,
      confirmDeviceCount: count,
      ...over,
    },
    idem(),
  );
}
const view = async (id: string, cookie = boss) => (await call('GET', `/software/actions/${id}`, cookie)).json;
const statuses = async (id: string) =>
  Object.fromEntries(
    ((await view(id)).targets as { hostname: string; status: string }[]).map((t) => [t.hostname, t.status]),
  );
const tick = () => app.get<MaintenanceWorker>(MaintenanceWorker).tick(now);

describe('staged rollout', () => {
  // Bitta buzilgan amal fon tsiklini (darslarning avtomatik tugashini ham) to'xtatmasin.
  test('a failing action does not stop the maintenance tick', async () => {
    await pc('a', { online: false });
    const id = (await deploy(msi(), 1)).json.id as string;
    await app.db.db.execute(
      sql.raw(`create or replace function ns_fail() returns trigger language plpgsql as
        $$ begin raise exception 'broken'; end $$`),
    );
    await app.db.db.execute(
      sql.raw(
        'create trigger ns_fail before update on software_action_targets for each row execute function ns_fail()',
      ),
    );
    try {
      now += 24 * 3_600_000 + 1;
      await expect(tick()).resolves.toBeDefined();
    } finally {
      await app.db.db.execute(sql.raw('drop trigger ns_fail on software_action_targets'));
    }
    boss = await loginAs(app, 'boss');
    await tick();
    expect((await statuses(id)).a).toBe('expired');
  });

  test('releases one batch at a time and completes', async () => {
    const [a, b, c] = [await pc('a'), await pc('b'), await pc('c')];
    const file = msi();
    const res = await deploy(file, 3);
    expect(res.status).toBe(202);
    const id = res.json.id as string;
    expect(await statuses(id)).toEqual({ a: 'pending', b: 'pending', c: 'queued' });
    expect((await helper(a, 'GET', '/lock-state')).json.softwareAction).toBe(id);
    expect((await helper(c, 'GET', '/lock-state')).json.softwareAction).toBeNull();
    expect(await pendingFor(a)).toEqual({
      id,
      type: 'install',
      format: 'msi',
      sha256: sha(file),
      size: file.length,
      publishers: [PUBLISHER],
    });
    const download = await helper(a, 'GET', `/packages/${sha(file)}`);
    expect(download.status).toBe(200);
    expect(download.bytes.equals(file)).toBe(true);

    expect((await report(a, id)).status).toBe(204);
    expect((await statuses(id)).c).toBe('queued');
    await report(b, id, { outcome: 'done', rebootRequired: true });
    expect((await statuses(id)).c).toBe('pending');
    await pendingFor(c);
    await report(c, id);
    const done = await view(id);
    expect(done.status).toBe('completed');
    expect(done.summary).toMatchObject({ done: 3, pending: 0, queued: 0 });
    expect(await audit('software.result')).toHaveLength(3);
  });

  // Faqat NetSchool yangilanishi kutadi (self-update.test.ts): oddiy dastur mijozni qayta ishga tushirmaydi.
  test('an install still reaches a computer in exam recording', async () => {
    const a = await pc('a');
    await seedExamWindow(app.db.db, orgId, siteId, a.id, now - 1_000);
    await deploy(msi(), 1);
    expect(await pendingFor(a)).toMatchObject({ type: 'install' });
  });

  test('pauses when more fail than succeed and continues only when told', async () => {
    const [a, b] = [await pc('a'), await pc('b')];
    await pc('c');
    const id = (await deploy(msi(), 3)).json.id as string;
    await report(a, id, { outcome: 'failed', code: 'msi_1603' });
    await report(b, id, { outcome: 'failed', code: 'unsigned' });
    expect((await view(id)).status).toBe('paused');
    await tick();
    expect((await statuses(id)).c).toBe('queued');
    expect((await call('POST', `/software/actions/${id}/resume`, boss, {})).status).toBe(200);
    expect((await statuses(id)).c).toBe('pending');
  });

  test('offline computers do not block the rollout, but an unproven first batch pauses', async () => {
    const a = await pc('a');
    await pc('b', { online: false });
    await pc('c', { online: false });
    const id = (await deploy(msi(), 3)).json.id as string;
    await pendingFor(a);
    await report(a, id);
    await tick();
    // b hali 15 daqiqa kutilmadi.
    expect((await statuses(id)).c).toBe('queued');
    now += 16 * 60_000;
    await tick();
    expect(await statuses(id)).toEqual({ a: 'done', b: 'pending', c: 'pending' });

    await app.db.reset();
    ({ orgId, siteId } = await seedOrg(app.db.db));
    await seedUser(app.db.db, orgId, 'boss', [{ role: 'school_admin', siteId: null }]);
    now += 3_600_000;
    boss = await loginAs(app, 'boss');
    await pc('x', { online: false });
    await pc('y', { online: false });
    await pc('z', { online: false });
    const idle = (await deploy(msi(), 3)).json.id as string;
    now += 16 * 60_000;
    await tick();
    expect((await view(idle)).status).toBe('paused');
  });

  test('pending targets expire, cancel stops the queue and late results are kept', async () => {
    const [a, b] = [await pc('a'), await pc('b')];
    await pc('c');
    const id = (await deploy(msi(), 3)).json.id as string;
    await pendingFor(a);
    expect((await call('POST', `/software/actions/${id}/cancel`, boss, {})).status).toBe(200);
    expect(await statuses(id)).toEqual({ a: 'cancelled', b: 'cancelled', c: 'cancelled' });
    expect(await pendingFor(b)).toBeNull();
    // a allaqachon olib ketgan va bajargan.
    expect((await report(a, id)).status).toBe(204);
    expect((await statuses(id)).a).toBe('done');
    expect((await view(id)).status).toBe('cancelled');
  });

  test('an unfetched target expires after a day and a computer without helper fails at once', async () => {
    await pc('a', { online: false });
    await pc('bare', { helper: false });
    const id = (await deploy(msi(), 2)).json.id as string;
    expect((await statuses(id)).bare).toBe('failed');
    now += 24 * 3_600_000 + 1;
    boss = await loginAs(app, 'boss');
    await tick();
    expect((await statuses(id)).a).toBe('expired');
  });

  // Eski helper o'rnatishni umuman bilmaydi: 24 soat "kutilmoqda" o'rniga darhol sababi ko'rinsin.
  test('a helper too old to install fails at once; one that never reported waits', async () => {
    const [old, current] = [await pc('old'), await pc('new')];
    await pc('silent', { online: false });
    const status = {
      version: 'x',
      hook: 'off',
      policy: 'off',
      processGuard: 'off',
      cad: 'off',
      companion: 'running',
      meshAgent: 'running',
    };
    await app.db.db.update(devices).set({ helperStatus: status }).where(eq(devices.id, old.id));
    await app.db.db
      .update(devices)
      .set({ helperStatus: { ...status, features: ['software'] } })
      .where(eq(devices.id, current.id));
    const pkg = (await upload(msi())).json;
    const body = { type: 'install', packageId: pkg.id, scope: { kind: 'sites', siteIds: [siteId] }, batchSize: 10 };
    expect((await call('POST', '/software/actions/preview', boss, body)).json).toMatchObject({ outdated: 1 });
    const id = (await call('POST', '/software/actions', boss, { ...body, confirmDeviceCount: 3 }, idem())).json.id;
    expect(await statuses(id)).toEqual({ new: 'pending', old: 'failed', silent: 'pending' });
    const target = (await view(id)).targets.find((x: { hostname: string }) => x.hostname === 'old');
    expect(target.code).toBe('outdated');
  });

  test('needs the right count, rights over every site, and a live package', async () => {
    await pc('a');
    await pc('b');
    await pc('far', { site: otherSiteId });
    // Quvvat amallaridagi kabi: bitta kompyuterga son tasdig'i shart emas.
    const wrong = await deploy(msi(), 5);
    expect(wrong.json.error.code).toBe('confirmation_required');
    const both = { scope: { kind: 'organization' } };
    expect((await deploy(msi(), 3, both, siteAdmin)).status).toBe(403);
    expect((await deploy(msi(), 2, {}, teacher)).status).toBe(403);
    const mine = await deploy(msi(), 2, {}, itSupport);
    expect(mine.status).toBe(202);
    const all = (await deploy(msi(), 3, both)).json.id as string;
    expect((await call('GET', `/software/actions/${all}`, siteAdmin)).status).toBe(403);
    expect((await call('POST', `/software/actions/${all}/cancel`, siteAdmin, {})).status).toBe(403);
    expect((await call('GET', '/software/actions', siteAdmin)).json.actions.map((x: { id: string }) => x.id)).toEqual([
      mine.json.id,
    ]);
  });

  test('a computer cannot download or report what is not its own', async () => {
    const a = await pc('a');
    const other = await pc('far', { site: otherSiteId });
    const file = msi();
    const id = (await deploy(file, 1)).json.id as string;
    expect((await helper(other, 'GET', `/packages/${sha(file)}`)).status).toBe(403);
    expect((await helper(a, 'GET', `/packages/${'0'.repeat(64)}`)).status).toBe(403);
    expect((await report(other, id)).status).toBe(403);
  });
});

// Noshirlar ro'yxati hub server sozlamasidan: paketni yuklay oladigan admin uni paneldan o'zgartira olmaydi.
describe('allowed publishers', () => {
  const software = () => app.get<ApiConfig>(API_CONFIG).software as NonNullable<ApiConfig['software']>;
  afterEach(() => {
    software().publishers = [PUBLISHER];
  });

  test('every action carries the list to the helper', async () => {
    const a = await pc('a');
    await deploy(msi(), 1);
    expect((await helper(a, 'GET', '/software-action')).json.action.publishers).toEqual([PUBLISHER]);
  });

  test('without a list nothing can be rolled out', async () => {
    await pc('a');
    const pkg = (await upload(msi())).json;
    software().publishers = [];
    const body = { type: 'install', packageId: pkg.id, scope: { kind: 'sites', siteIds: [siteId] }, batchSize: 1 };
    const preview = await call('POST', '/software/actions/preview', boss, body);
    expect(preview.json.error.reason).toBe('publishers_not_configured');
    const created = await call('POST', '/software/actions', boss, { ...body, confirmDeviceCount: 1 }, idem());
    expect(created.status).toBe(409);
    expect(created.json.error.reason).toBe('publishers_not_configured');
  });
});
