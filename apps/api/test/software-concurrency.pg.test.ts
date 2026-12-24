import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { softwareActionTargets } from '../src/db/schema.ts';
import { MaintenanceWorker } from '../src/modules/workers/maintenance.worker.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { type DeviceKey, helperRequest, makeDeviceKey, seedDevice } from './support/device.ts';
import { idem } from './support/lesson.ts';
import { loginAs } from './support/login.ts';
import { seedOrg, seedUser } from './support/seed.ts';

// Faqat real PostgreSQL'da (CI: TEST_DATABASE_URL): PGlite bitta ulanishda tranzaksiyalarni ketma-ket bajaradi.
const realPg = Boolean(process.env.TEST_DATABASE_URL);
const COMPUTERS = 40;
const BATCH = 10;

describe.skipIf(!realPg)('software rollout under parallel results (real PostgreSQL)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ns-rollout-'));
  let now = 1_800_000_000_000;
  let app: TestApp;
  let boss: string;
  let pcs: { id: string; key: DeviceKey }[];
  let actionId: string;

  beforeAll(async () => {
    app = await startTestApp({ now: () => now, software: { dir, maxBytes: 100_000, publishers: ['ab'.repeat(20)] } });
  });
  beforeEach(async () => {
    now += 3_600_000;
    await app.db.reset();
    const { orgId, siteId } = await seedOrg(app.db.db);
    await seedUser(app.db.db, orgId, 'boss', [{ role: 'school_admin', siteId: null }]);
    boss = await loginAs(app, 'boss');
    pcs = [];
    for (let i = 0; i < COMPUTERS; i++) {
      const key = makeDeviceKey();
      const id = await seedDevice(app.db.db, orgId, siteId, makeDeviceKey().publicKey, {
        hostname: `pc-${String(i).padStart(2, '0')}`,
        helperKey: key,
      });
      pcs.push({ id, key });
    }
    const msi = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(100)]);
    const pkg = await app.request('POST', '/api/v1/software/packages?name=a&version=1&fileName=a.msi', {
      cookie: boss,
      raw: msi,
    });
    const created = await app.request('POST', '/api/v1/software/actions', {
      cookie: boss,
      headers: idem(),
      body: {
        type: 'install',
        packageId: pkg.json.id,
        scope: { kind: 'organization' },
        batchSize: BATCH,
        confirmDeviceCount: COMPUTERS,
      },
    });
    expect(created.status).toBe(202);
    actionId = created.json.id;
  });
  afterAll(async () => {
    await app?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const targets = () =>
    app.db.db.select().from(softwareActionTargets).where(eq(softwareActionTargets.actionId, actionId));
  const pending = async () => {
    const ids = new Set((await targets()).filter((t) => t.status === 'pending').map((t) => t.deviceId));
    return pcs.filter((p) => ids.has(p.id));
  };
  const report = (pc: { id: string; key: DeviceKey }, outcome: 'done' | 'failed') => {
    now += 1;
    return helperRequest(
      app,
      pc.key,
      pc.id,
      'PUT',
      `/api/v1/device/helper/software-action/${actionId}/result`,
      { outcome },
      now,
    );
  };
  const tick = () => app.get<MaintenanceWorker>(MaintenanceWorker).tick(now);
  const view = async () => (await app.request('GET', `/api/v1/software/actions/${actionId}`, { cookie: boss })).json;

  test('every batch opens exactly once and the action completes', async () => {
    for (let round = 0; round < COMPUTERS / BATCH; round++) {
      const batch = await pending();
      expect(batch).toHaveLength(BATCH);
      const results = await Promise.all([...batch.map((pc) => report(pc, 'done')), tick(), tick(), tick()]);
      expect(results.slice(0, BATCH).map((r) => (r as { status: number }).status)).toEqual(Array(BATCH).fill(204));
      // Ikki oxirgi natija bir-birini ko'rmasa fon tsikli siljitadi.
      await tick();
    }
    expect((await view()).status).toBe('completed');
    const released = new Map<number, Set<number>>();
    for (const t of await targets()) {
      const set = released.get(t.batch as number) ?? new Set<number>();
      set.add(t.releasedAt?.getTime() ?? 0);
      released.set(t.batch as number, set);
    }
    expect([...released.values()].map((s) => s.size)).toEqual([1, 1, 1, 1]);
  });

  test('a failed batch stays paused however results and ticks race', async () => {
    const batch = await pending();
    await Promise.all([...batch.map((pc) => report(pc, 'failed')), tick(), tick(), tick()]);
    await tick();
    expect((await view()).status).toBe('paused');
    expect((await targets()).filter((t) => t.status === 'queued')).toHaveLength(COMPUTERS - BATCH);
    const resumed = await app.request('POST', `/api/v1/software/actions/${actionId}/resume`, {
      cookie: boss,
      body: {},
    });
    expect(resumed.status).toBe(200);
    expect(await pending()).toHaveLength(BATCH);
  });

  // Fayl nomi SHA-256: tozalash o'chirayotgan eski fayl shu paytda qayta yuklansa, yangi nusxa ham o'chib ketardi.
  test('an upload waits for a running package purge', async () => {
    const msi = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(50)]);
    const files = () => readdirSync(dir).filter((f) => f.endsWith('.msi')).length;
    const before = files();
    let upload: Promise<{ status: number }> | undefined;
    await app.db.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(7310003)`);
      upload = app.request('POST', '/api/v1/software/packages?name=b&version=1&fileName=b.msi', {
        cookie: boss,
        raw: msi,
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(files()).toBe(before);
    });
    expect((await upload)?.status).toBe(201);
    expect(files()).toBe(before + 1);
  });

  test('cancel races results without deadlock and late results are kept', async () => {
    const batch = await pending();
    const reports = batch.map((pc) => report(pc, 'done'));
    const cancel = app.request('POST', `/api/v1/software/actions/${actionId}/cancel`, { cookie: boss, body: {} });
    const results = await Promise.all([...reports, cancel, tick()]);
    expect(results.slice(0, BATCH).map((r) => (r as { status: number }).status)).toEqual(Array(BATCH).fill(204));
    const rows = await targets();
    expect(rows.filter((t) => batch.some((p) => p.id === t.deviceId)).map((t) => t.status)).toEqual(
      Array(BATCH).fill('done'),
    );
    // Navbatda 30 ta kompyuter bor edi, shuning uchun tartib qanday bo'lsa ham amal bekor bo'ladi va ular o'rnatmaydi.
    expect((await view()).status).toBe('cancelled');
    expect((await targets()).filter((t) => t.status === 'pending' || t.status === 'queued')).toEqual([]);
  });
});
