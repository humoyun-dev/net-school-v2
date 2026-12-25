import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { auditEvents, devices, sites } from '../src/db/schema.ts';
import { MeshAgentController } from '../src/modules/devices/mesh-agent.controller.ts';
import type { MeshAgentSource } from '../src/modules/devices/mesh-agent-source.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { type DeviceKey, deviceRequest, makeDeviceKey, seedDevice } from './support/device.ts';
import { seedOrg } from './support/seed.ts';

const BYTES = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(30, 7)]);

let now = 1_800_000_000_000;
let app: TestApp;
let calls: { group: string; arch: string }[];
let failing = false;
let orgId: string;
let siteId: string;
let otherSiteId: string;
let device: { id: string; key: DeviceKey };

const source: MeshAgentSource = {
  async installer(group, arch) {
    calls.push({ group, arch });
    if (failing) throw new Error('mesh down');
    return { meshid: `mesh//${group}`, bytes: BYTES };
  },
};

const get = (query = 'arch=x64') =>
  deviceRequest(app, device.key, device.id, 'GET', `/api/v1/device/mesh-agent?${query}`, undefined, ++now);

async function boot(meshAgents: MeshAgentSource | null) {
  await app?.close();
  app = await startTestApp({ now: () => now, meshAgents });
}

beforeAll(() => boot(source));
beforeEach(async () => {
  now += 3_600_000;
  calls = [];
  failing = false;
  await boot(source);
  await app.db.reset();
  ({ orgId, siteId, otherSiteId } = await seedOrg(app.db.db));
  const key = makeDeviceKey();
  device = { id: await seedDevice(app.db.db, orgId, siteId, key.publicKey), key };
});
afterAll(async () => {
  await app?.close();
});

describe('GET /api/v1/device/mesh-agent', () => {
  test('signed device gets the installer for its own site group', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="meshagent.exe"');
    expect(res.bytes.equals(BYTES)).toBe(true);
    expect(calls).toEqual([{ group: 'NetSchool — Maktab 1 bino A', arch: 'x64' }]);
    const [site] = await app.db.db.select().from(sites).where(eq(sites.id, siteId));
    expect(site?.meshDomainId).toBe('');
  });

  test('second request within 10 minutes is served from cache, expired one is not', async () => {
    await get();
    now += 9 * 60_000;
    expect((await get()).status).toBe(200);
    expect(calls).toHaveLength(1);
    await get('arch=arm64');
    expect(calls).toHaveLength(2);
    now += 2 * 60_000;
    expect((await get()).status).toBe(200);
    expect(calls).toHaveLength(3);
  });

  test('every request writes an audit row, cached or not', async () => {
    await get();
    await get();
    const rows = await app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'mesh.agent_installer'));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      organizationId: orgId,
      siteId,
      actorUserId: null,
      targetType: 'site',
      targetId: siteId,
      result: 'succeeded',
      details: { via: 'device', arch: 'x64', meshid: 'mesh//NetSchool — Maktab 1 bino A', deviceId: device.id },
    });
  });

  test('the 6th download of a device within an hour is 429 with no audit row; another device and the next hour are fine', async () => {
    for (let i = 0; i < 5; i++) expect((await get()).status).toBe(200);
    const audits = () => app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'mesh.agent_installer'));
    expect(await audits()).toHaveLength(5);
    const limited = await get();
    expect(limited.status).toBe(429);
    expect(limited.json.error.code).toBe('rate_limited');
    expect(await audits()).toHaveLength(5);

    const key = makeDeviceKey();
    const other = { id: await seedDevice(app.db.db, orgId, siteId, key.publicKey), key };
    const res = await deviceRequest(
      app,
      other.key,
      other.id,
      'GET',
      '/api/v1/device/mesh-agent?arch=x64',
      undefined,
      ++now,
    );
    expect(res.status).toBe(200);

    now += 3_600_000;
    expect((await get()).status).toBe(200);
  });

  test('unconfigured source answers 409 capability_unavailable', async () => {
    await boot(null);
    await app.db.reset();
    ({ orgId, siteId, otherSiteId } = await seedOrg(app.db.db));
    const key = makeDeviceKey();
    device = { id: await seedDevice(app.db.db, orgId, siteId, key.publicKey), key };
    const res = await get();
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe('capability_unavailable');
  });

  test('unknown arch answers 400 validation_failed and never calls the source', async () => {
    for (const q of ['arch=mips', '']) {
      const res = await get(q);
      expect(res.status).toBe(400);
      expect(res.json.error.code).toBe('validation_failed');
    }
    expect(calls).toHaveLength(0);
  });

  test('retired device is rejected', async () => {
    await app.db.db
      .update(devices)
      .set({ retiredAt: new Date(now) })
      .where(eq(devices.id, device.id));
    expect((await get()).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  test('source failure answers 503 and is not cached', async () => {
    failing = true;
    const res = await get();
    expect(res.status).toBe(503);
    expect(res.json.error.code).toBe('upstream_unavailable');
    failing = false;
    expect((await get()).status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  test('site rename within the TTL gets the new group, and expired entries are swept', async () => {
    await get();
    await app.db.db.update(sites).set({ name: 'Yangi bino' }).where(eq(sites.id, siteId));
    await get();
    expect(calls.map((c) => c.group)).toEqual(['NetSchool — Maktab 1 bino A', 'NetSchool — Yangi bino']);
    const controller = app.get<MeshAgentController>(MeshAgentController);
    expect(controller.cacheSize).toBe(2);
    now += 11 * 60_000;
    await get();
    expect(controller.cacheSize).toBe(1);
  });

  test('first download links the site with one site.configure_mesh audit row, second writes none', async () => {
    const configure = () => app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'site.configure_mesh'));
    await get();
    const rows = await configure();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      siteId,
      actorUserId: null,
      targetId: siteId,
      details: { meshDomainId: '', previous: null, via: 'device', deviceId: device.id },
    });
    await get();
    expect(await configure()).toHaveLength(1);
  });

  test('a site with its own MeshCentral domain answers 409 mesh_domain_unsupported, no download, no audit', async () => {
    await app.db.db.update(sites).set({ meshDomainId: 'bino-a' }).where(eq(sites.id, siteId));
    const res = await get();
    expect(res.status).toBe(409);
    expect(res.json.error).toMatchObject({ code: 'conflict', reason: 'mesh_domain_unsupported' });
    expect(calls).toHaveLength(0);
    expect(
      await app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'mesh.agent_installer')),
    ).toHaveLength(0);
    const [site] = await app.db.db.select().from(sites).where(eq(sites.id, siteId));
    expect(site?.meshDomainId).toBe('bino-a');
  });

  test('a second building joins the default domain and gets its own group installer', async () => {
    await app.db.db.update(sites).set({ meshDomainId: '' }).where(eq(sites.id, siteId));
    const key = makeDeviceKey();
    const second = { id: await seedDevice(app.db.db, orgId, otherSiteId, key.publicKey), key };
    const res = await deviceRequest(
      app,
      second.key,
      second.id,
      'GET',
      '/api/v1/device/mesh-agent?arch=x64',
      undefined,
      ++now,
    );
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    const [site] = await app.db.db.select().from(sites).where(eq(sites.id, otherSiteId));
    expect(site?.meshDomainId).toBe('');
  });
});
