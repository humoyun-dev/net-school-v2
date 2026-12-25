import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { auditEvents, devices, meshBindings } from '../src/db/schema.ts';
import { MeshBindingService } from '../src/modules/devices/mesh-binding.service.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { type DeviceKey, deviceRequest, makeDeviceKey, seedDevice } from './support/device.ts';
import { loginAs } from './support/login.ts';
import { FakeMesh } from './support/mesh.ts';
import { seedOrg, seedUser } from './support/seed.ts';

const mesh = new FakeMesh();
let app: TestApp;
let orgId: string;
let siteId: string;
let otherSiteId: string;
let admin: string;
let ts = Date.now();

beforeAll(async () => {
  app = await startTestApp({ deviceManagement: mesh.factory });
});
beforeEach(async () => {
  mesh.nodes.clear();
  mesh.groups.clear();
  mesh.findGroupCalls = 0;
  await app.db.reset();
  ({ orgId, siteId, otherSiteId } = await seedOrg(app.db.db));
  await seedUser(app.db.db, orgId, 'admin1', [{ role: 'school_admin', siteId: null }]);
  admin = await loginAs(app, 'admin1');
  await app.request('PUT', `/api/v1/sites/${siteId}/mesh-domain`, { body: { meshDomainId: '' }, cookie: admin });
  await installerAudit('mesh//g1');
});
// O'rnatuvchi berilganda yoziladigan audit: bino guruhining mesh id'si shundan olinadi.
const installerAudit = (meshid: string) =>
  app.db.db.insert(auditEvents).values({
    organizationId: orgId,
    siteId,
    action: 'mesh.agent_installer',
    result: 'succeeded',
    correlationId: 'c',
    details: { via: 'device', arch: 'x64', meshid },
  });
afterAll(async () => {
  await app?.close();
});

async function pc(hostname = 'pc-01.lan'): Promise<{ id: string; key: DeviceKey }> {
  const key = makeDeviceKey();
  return { id: await seedDevice(app.db.db, orgId, siteId, key.publicKey, { hostname }), key };
}
const auto = (d: { id: string; key: DeviceKey }) =>
  deviceRequest(app, d.key, d.id, 'POST', '/api/v1/device/mesh-binding/auto', undefined, ++ts);
// Haqiqiy node'dagidek: `host` — agent IP'si, OS nomi `rname`da.
const node = (name: string, online = true, extra: { rname?: string | null; host?: string } = {}) =>
  mesh.nodes.set(`node-${name}`, { domain: '', name, online, host: '10.0.0.5', ...extra });

describe('POST /api/v1/device/mesh-binding/auto', () => {
  test('binds the single matching online unbound node, bound_by null, audit via auto', async () => {
    const d = await pc();
    node('pc-01');
    node('pc-02');
    const res = await auto(d);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ meshNodeId: 'node-pc-01' });
    const [row] = await app.db.db.select().from(meshBindings);
    expect(row).toMatchObject({ deviceId: d.id, meshNodeId: 'node-pc-01', boundBy: null });
    const [audit] = await app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'device.bind'));
    expect(audit).toMatchObject({ actorUserId: null, targetId: d.id });
    expect(audit?.details).toEqual({ meshNodeId: 'node-pc-01', via: 'auto' });
  });

  test('no matching node is mesh_node_not_found', async () => {
    const d = await pc();
    node('pc-02');
    const res = await auto(d);
    expect(res.status).toBe(409);
    expect(res.json.error.reason).toBe('mesh_node_not_found');
    expect(await app.db.db.select().from(meshBindings)).toHaveLength(0);
  });

  test('two matching nodes are mesh_node_ambiguous and nothing is bound', async () => {
    const d = await pc();
    node('pc-01');
    mesh.nodes.set('node-2', { domain: '', name: 'renamed', rname: 'PC-01', online: true, host: '10.0.0.6' });
    const res = await auto(d);
    expect(res.status).toBe(409);
    expect(res.json.error.reason).toBe('mesh_node_ambiguous');
    expect(await app.db.db.select().from(meshBindings)).toHaveLength(0);
  });

  test('offline or already bound nodes are not candidates', async () => {
    const d = await pc();
    const other = await pc('pc-09.lan');
    node('pc-01', false);
    node('pc-09');
    expect((await auto(d)).json.error.reason).toBe('mesh_node_not_found');
    // node-pc-09 qo'lda `other`ga bog'langan; `d` uchun faqat oflayn node qoldi.
    await app.request('PUT', `/api/v1/devices/${other.id}/mesh-binding`, {
      body: { meshNodeId: 'node-pc-09' },
      cookie: admin,
    });
    mesh.nodes.set('node-pc-09', { domain: '', name: 'pc-01', online: true, host: '10.0.0.9' });
    const res = await auto(d);
    expect(res.status).toBe(409);
    expect(res.json.error.reason).toBe('mesh_node_not_found');
  });

  test('matches the OS computer name (rname), not the agent address or the renamed node name', async () => {
    const d = await pc('pc-01');
    node('Lab front desk', true, { host: '10.0.0.5', rname: 'PC-01' });
    expect((await auto(d)).json).toEqual({ meshNodeId: 'node-Lab front desk' });
  });

  test('compares only the first DNS label on both sides', async () => {
    const d = await pc('pc-01');
    node('x', true, { rname: 'PC-01.corp.local' });
    expect((await auto(d)).json).toEqual({ meshNodeId: 'node-x' });
  });

  test('falls back to the node name when rname is missing; no name at all never matches', async () => {
    const d = await pc('pc-01');
    node('', true, { rname: null });
    expect((await auto(d)).json.error.reason).toBe('mesh_node_not_found');
    node('pc-01', true, { rname: null });
    expect((await auto(d)).json).toEqual({ meshNodeId: 'node-pc-01' });
  });

  test('a node in another site mesh scope is not a candidate', async () => {
    await app.request('PUT', `/api/v1/sites/${otherSiteId}/mesh-domain`, {
      body: { meshDomainId: 'other' },
      cookie: admin,
    });
    const d = await pc();
    mesh.nodes.set('node-far', { domain: 'other', name: 'pc-01', online: true });
    expect((await auto(d)).json.error.reason).toBe('mesh_node_not_found');
  });

  test('a matching node in another group of the same domain is not a candidate', async () => {
    const d = await pc();
    mesh.nodes.set('node-other-group', { domain: '', name: 'pc-01', online: true, group: 'mesh//elsewhere' });
    const res = await auto(d);
    expect(res.status).toBe(409);
    expect(res.json.error.reason).toBe('mesh_node_not_found');
    // Bino guruhidagi node bilan birga ikkinchisi e'tiborga olinmaydi: noaniqlik ham yo'q.
    node('pc-01');
    expect((await auto(d)).json).toEqual({ meshNodeId: 'node-pc-01' });
  });

  test('a site whose group is unknown never falls back to the whole domain', async () => {
    await app.db.db.delete(auditEvents).where(eq(auditEvents.action, 'mesh.agent_installer'));
    const d = await pc();
    node('pc-01');
    const res = await auto(d);
    expect(res.status).toBe(409);
    expect(res.json.error.reason).toBe('mesh_node_not_found');
    expect(await app.db.db.select().from(meshBindings)).toHaveLength(0);
  });

  test('without an installer audit the group is found by the NetSchool site name', async () => {
    await app.db.db.delete(auditEvents).where(eq(auditEvents.action, 'mesh.agent_installer'));
    const d = await pc();
    mesh.groups.set('NetSchool — Maktab 1 bino A', 'mesh//g1');
    mesh.groups.set('NetSchool — Boshqa bino', 'mesh//elsewhere');
    node('pc-01');
    mesh.nodes.set('node-other-group', { domain: '', name: 'pc-01', online: true, group: 'mesh//elsewhere' });
    expect((await auto(d)).json).toEqual({ meshNodeId: 'node-pc-01' });
    expect(mesh.findGroupCalls).toBe(1);
  });

  test('no installer audit and no group by name is mesh_node_not_found', async () => {
    await app.db.db.delete(auditEvents).where(eq(auditEvents.action, 'mesh.agent_installer'));
    mesh.groups.set('NetSchool — Boshqa bino', 'mesh//g1');
    const d = await pc();
    node('pc-01');
    const res = await auto(d);
    expect(res.status).toBe(409);
    expect(res.json.error.reason).toBe('mesh_node_not_found');
    expect(mesh.findGroupCalls).toBe(1);
    expect(await app.db.db.select().from(meshBindings)).toHaveLength(0);
  });

  test('an installer audit row makes the name lookup unnecessary', async () => {
    const d = await pc();
    node('pc-01');
    expect((await auto(d)).status).toBe(200);
    expect(mesh.findGroupCalls).toBe(0);
  });

  test('the latest installer audit decides the site group', async () => {
    const d = await pc();
    node('pc-01');
    await new Promise((r) => setTimeout(r, 5));
    await installerAudit('mesh//g2');
    expect((await auto(d)).json.error.reason).toBe('mesh_node_not_found');
    mesh.nodes.set('node-pc-01', { domain: '', name: 'pc-01', online: true, host: '10.0.0.5', group: 'mesh//g2' });
    expect((await auto(d)).json).toEqual({ meshNodeId: 'node-pc-01' });
  });

  test('a retired device is rejected and nothing is bound', async () => {
    const d = await pc();
    node('pc-01');
    await app.db.db.update(devices).set({ retiredAt: new Date() }).where(eq(devices.id, d.id));
    expect((await auto(d)).status).toBe(401);
    expect(await app.db.db.select().from(meshBindings)).toHaveLength(0);
  });

  test('two active devices with the same hostname are ambiguous for both', async () => {
    const real = await pc('pc-07.lan');
    const spoof = await pc('PC-07');
    node('pc-07');
    for (const d of [real, spoof]) {
      const res = await auto(d);
      expect(res.status).toBe(409);
      expect(res.json.error.reason).toBe('mesh_node_ambiguous');
    }
    expect(await app.db.db.select().from(meshBindings)).toHaveLength(0);
  });

  test('concurrent auto-bind of the same device succeeds for both calls', async () => {
    const d = await pc();
    node('pc-01');
    const svc = app.get<MeshBindingService>(MeshBindingService);
    const device = { id: d.id, organizationId: orgId, siteId };
    const results = await Promise.all([svc.autoBind(device, 'c1'), svc.autoBind(device, 'c2')]);
    expect(results).toEqual([{ meshNodeId: 'node-pc-01' }, { meshNodeId: 'node-pc-01' }]);
    expect(await app.db.db.select().from(meshBindings)).toHaveLength(1);
  });

  test('a binding completed while inventory is loading is returned to the waiting caller', async () => {
    const d = await pc();
    node('pc-01');
    const device = { id: d.id, organizationId: orgId, siteId };
    const svc = app.get<MeshBindingService>(MeshBindingService);
    mesh.beforeList = async () => {
      mesh.beforeList = null;
      expect(await svc.autoBind(device, 'concurrent')).toEqual({ meshNodeId: 'node-pc-01' });
    };
    try {
      expect(await svc.autoBind(device, 'waiting')).toEqual({ meshNodeId: 'node-pc-01' });
      expect(await app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'device.bind'))).toHaveLength(1);
    } finally {
      mesh.beforeList = null;
    }
  });

  test('hostname match ignores case', async () => {
    const d = await pc('PC-01.LAN');
    node('pc-01');
    expect((await auto(d)).json).toEqual({ meshNodeId: 'node-pc-01' });
  });

  test('an already bound device gets its node back; another node stays untouched', async () => {
    const d = await pc();
    node('pc-01');
    expect((await auto(d)).status).toBe(200);
    node('pc-extra');
    const again = await auto(d);
    expect(again.status).toBe(200);
    expect(again.json).toEqual({ meshNodeId: 'node-pc-01' });
    expect(await app.db.db.select().from(meshBindings)).toHaveLength(1);
    expect(await app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'device.bind'))).toHaveLength(1);
  });

  test('a device bound manually to a different node gets that node back', async () => {
    const d = await pc();
    node('pc-01');
    node('pc-09');
    await app.request('PUT', `/api/v1/devices/${d.id}/mesh-binding`, {
      body: { meshNodeId: 'node-pc-09' },
      cookie: admin,
    });
    const res = await auto(d);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ meshNodeId: 'node-pc-09' });
  });

  test('a reinstalled agent (new node) replaces the dead one', async () => {
    const d = await pc();
    node('pc-01');
    expect((await auto(d)).status).toBe(200);
    // Eski node o'chiq, yangisi hali ulanmagan: mijoz qayta urinadi, bog'lanish o'chmaydi.
    node('pc-01', false);
    expect((await auto(d)).json.error.reason).toBe('mesh_node_not_found');
    expect(await app.db.db.select().from(meshBindings)).toHaveLength(1);
    node('new', true, { rname: 'pc-01' });
    const res = await auto(d);
    expect(res.json).toEqual({ meshNodeId: 'node-new' });
    expect((await app.db.db.select().from(meshBindings)).map((b) => b.meshNodeId)).toEqual(['node-new']);
    const [audit] = await app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'device.unbind'));
    expect(audit).toMatchObject({ actorUserId: null, targetId: d.id });
    expect(audit?.details).toEqual({ meshNodeId: 'node-pc-01', via: 'auto' });
  });

  test('site without a mesh domain is capability_unavailable', async () => {
    await app.db.reset();
    ({ orgId, siteId } = await seedOrg(app.db.db));
    const d = await pc();
    const res = await auto(d);
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe('capability_unavailable');
  });
});
