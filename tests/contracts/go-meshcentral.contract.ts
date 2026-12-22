import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { generateMeshPassword, MeshControlClient } from '@netschool/meshcentral-adapter';
import { makeCert, tick } from '@netschool/test-support';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { migrationsFolder } from '../../apps/api/src/db/migrate.ts';
import { organizations, remoteSessions, roomMemberships, sites } from '../../apps/api/src/db/schema.ts';
import { createTestDb, type TestDb } from '../../apps/api/test/support/db.ts';
import { makeDeviceKey, seedDevice } from '../../apps/api/test/support/device.ts';
import { seedBinding } from '../../apps/api/test/support/remote.ts';
import { cookieFrom, PASSWORD, seedRoom, seedUser } from '../../apps/api/test/support/seed.ts';
import {
  GoAdapter,
  type GoHub,
  goAdminBinary,
  goBinary,
  goContractBinary,
  type MeshProxy,
  startGoHub,
  startMeshProxy,
} from './harness/go.ts';
import { type MeshCentralInstance, startMeshCentral } from './harness/meshcentral.ts';
import { attachViewer, closeBy, waitFor } from './harness/viewer.ts';

// Plan C06 qabuli: adapter.test.ts dagi har holat Go adapteri (`hub meshcentral-contract`) bilan pinlangan haqiqiy
// MeshCentral’ga qarshi; remote-sessions.test.ts holatlari va shlyuz ruxsat ro‘yxati Go hub orqali (HTTP + 8444).
// Adapter holatlari MIGRATION_GO_CONTRACT (`-tags contract` binari), hub holatlari MIGRATION_GO_HUB va TEST_DATABASE_URL bilan;
// berilmasa o‘tkazib yuboriladi. Shlyuz va viewer xavfsizlik holatlari: go-gateway.contract.ts.

const REVOKE_BUDGET_MS = 2_000;
const RETRY_BUDGET_MS = 20_000;
const scope = { InstanceID: 'mc-test', DomainID: '' };
const sites1 = { 'site-a': scope };

let mc: MeshCentralInstance;
let admin: MeshControlClient;
let go: GoAdapter;
let meshid: string;
let seq = 0;

const nodeKey = (id: string) => id.replace(/^node\/[^/]*\//, '');

async function newClient(over: Record<string, unknown> = {}): Promise<string> {
  const name = `c${++seq}`;
  const created = await go.call('client', {
    client: name,
    options: {
      URL: mc.url,
      CA: mc.ca,
      Username: mc.admin.username,
      Password: mc.admin.password,
      ReconnectMinMs: 100,
      ReconnectMaxMs: 1_000,
      ...over,
    },
  });
  if (!created.ok) throw new Error(created.message);
  return name;
}

async function connected(over: Record<string, unknown> = {}): Promise<string> {
  const name = await newClient(over);
  const r = await go.call('connect', { client: name });
  if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
  return name;
}

async function deviceNamed(client: string, name: string) {
  const r = await go.call('listDevices', { client, sites: sites1, site: 'site-a' });
  const found = (r.result ?? []).find((d: { Name: string }) => d.Name === name);
  if (!found) throw new Error(`${name} not found`);
  return found.Upstream;
}

describe.skipIf(!goContractBinary)('Go MeshCentral adapter against pinned upstream', () => {
  let goAdmin: string;
  const created: string[] = [];

  beforeAll(async () => {
    mc = await startMeshCentral();
    admin = new MeshControlClient({ url: mc.url, ca: mc.ca, username: mc.admin.username, password: mc.admin.password });
    await admin.connect();
    meshid = (await admin.request<{ meshid: string }>('createmesh', { meshname: 'contract', meshtype: 3 })).meshid;
    for (const name of ['pc-01', 'pc-02']) {
      await admin.request('addlocaldevice', { meshid, devicename: name, hostname: `${name}.lan`, type: 4 });
    }
    go = new GoAdapter(goContractBinary as string);
    goAdmin = await connected();
  });

  afterAll(async () => {
    for (const userId of created) await go?.call('principalRevoke', { client: goAdmin, userId });
    await go?.close();
    await admin?.close();
    await mc?.stop();
  });

  async function principal(mode: 'view' | 'control', session = `contract-${++seq}`) {
    const r = await go.call('principalCreate', {
      client: goAdmin,
      upstream: await deviceNamed(goAdmin, 'pc-01'),
      mode,
      session,
    });
    if (!r.ok) throw new Error(r.message);
    created.push(r.result.UserID);
    return r.result as { UserID: string; Username: string; Password: string };
  }

  test('connects with valid credentials and the instance CA', async () => {
    expect((await go.call('connect', { client: await newClient() })).ok).toBe(true);
  });

  test('rejects wrong password with upstream_auth_failed', async () => {
    expect((await go.call('connect', { client: await newClient({ Password: 'wrong-password' }) })).code).toBe(
      'upstream_auth_failed',
    );
  });

  test('rejects a foreign CA with upstream_tls_failed', async () => {
    const foreign = await makeCert();
    expect((await go.call('connect', { client: await newClient({ CA: foreign.cert }) })).code).toBe(
      'upstream_tls_failed',
    );
  });

  test('lists both local devices as offline', async () => {
    const r = await go.call('listDevices', { client: goAdmin, sites: sites1, site: 'site-a' });
    expect(r.result.map((d: { Name: string }) => d.Name).sort()).toEqual(['pc-01', 'pc-02']);
    expect(r.result.every((d: { AgentOnline: boolean }) => d.AgentOnline === false)).toBe(true);
  });

  test('reconcileEnrollment binds an existing node and reports an unknown one', async () => {
    const bound = await go.call('reconcile', {
      client: goAdmin,
      sites: sites1,
      site: 'site-a',
      upstream: await deviceNamed(goAdmin, 'pc-01'),
    });
    expect(bound.result).toMatchObject({ Status: 'bound', Snapshot: { Name: 'pc-01' } });
    const missing = await go.call('reconcile', {
      client: goAdmin,
      sites: sites1,
      site: 'site-a',
      upstream: { ...scope, NodeID: 'AAAAnotarealnode' },
    });
    expect(missing.result).toMatchObject({ Status: 'node_not_found' });
  });

  test('requestPowerAction accepts shutdown; waking a device without network information is wake_unsupported', async () => {
    const shutdown = await go.call('power', {
      client: goAdmin,
      sites: sites1,
      site: 'site-a',
      upstream: await deviceNamed(goAdmin, 'pc-01'),
      type: 'shutdown',
    });
    expect(shutdown.result).toEqual({ Accepted: true, Reason: '' });
    const wake = await go.call('power', {
      client: goAdmin,
      sites: sites1,
      site: 'site-a',
      upstream: await deviceNamed(goAdmin, 'pc-02'),
      type: 'wake',
    });
    expect(wake.result).toEqual({ Accepted: false, Reason: 'wake_unsupported' });
  });

  test('ensureDeviceGroup creates then reuses a group', async () => {
    const name = `NetSchool — contract ${Date.now()}`;
    const first = await go.call('ensureGroup', { client: goAdmin, name });
    expect(first.result).toMatch(/^mesh\/\/.+/);
    expect((await go.call('ensureGroup', { client: goAdmin, name })).result).toBe(first.result);
    expect((await go.call('findGroup', { client: goAdmin, name })).result).toBe(first.result);
    expect((await go.call('agentPath', { meshid: first.result, arch: 'x64' })).result).toContain('id=4&meshid=');
  });

  test('emits device.added when a device is added', async () => {
    const events: { Type: string }[] = [];
    const watcher = await connected();
    await go.call('subscribe', { client: watcher, sites: sites1 }, (e) => events.push(e as { Type: string }));
    await admin.request('addlocaldevice', { meshid, devicename: 'pc-03', hostname: 'pc-03.lan', type: 4 });
    await expect.poll(() => events.some((e) => e.Type === 'device.added'), { timeout: 10_000 }).toBe(true);
    await go.call('close', { client: watcher });
    const pc03 = await deviceNamed(goAdmin, 'pc-03');
    await admin.request('removedevices', { nodeids: [`node//${pc03.NodeID}`] });
  });

  test('principal is created under strict password requirements and sees only the granted node', async () => {
    const p = await principal('view');
    const as = await connected({ Username: p.Username, Password: p.Password });
    const visible = await go.call('listDevices', { client: as, sites: sites1, site: 'site-a' });
    expect(visible.result.map((d: { Name: string }) => d.Name)).toEqual(['pc-01']);
  });

  test('principal has no site rights and cannot create device groups', async () => {
    const p = await principal('control');
    const as = await connected({ Username: p.Username, Password: p.Password });
    const adduser = await go.call('request', {
      client: as,
      action: 'adduser',
      payload: { username: 'escalate', pass: 'Escalate-123!', siteadmin: 0 },
    });
    expect([adduser.code, adduser.detail]).toEqual(['upstream_rejected', 'Permission denied']);
    const mesh = await go.call('request', {
      client: as,
      action: 'createmesh',
      payload: { meshname: 'escape', meshtype: 2 },
    });
    expect(mesh.detail).toBe('Permission denied');
  });

  test('revoked principal can no longer authenticate', async () => {
    const p = await principal('view', 'contract-revoke');
    expect(
      (await go.call('connect', { client: await newClient({ Username: p.Username, Password: p.Password }) })).ok,
    ).toBe(true);
    expect((await go.call('principalRevoke', { client: goAdmin, userId: p.UserID })).ok).toBe(true);
    expect((await go.call('principalRevoke', { client: goAdmin, userId: p.UserID })).ok).toBe(true);
    const again = await go.call('connect', { client: await newClient({ Username: p.Username, Password: p.Password }) });
    expect(again.code).toBe('upstream_auth_failed');
  });

  test('lists only session principals; listing fails for a user without account-management rights', async () => {
    const foreign = { username: 'someone-else', password: generateMeshPassword() };
    await admin.request('adduser', { username: foreign.username, pass: foreign.password, siteadmin: 0 });
    try {
      const before = (await go.call('principalList', { client: goAdmin })).result.length;
      const a = await principal('view', 'list-aaa');
      const b = await principal('control', 'List-Bbb-2');
      const listed = (await go.call('principalList', { client: goAdmin })).result as {
        UserID: string;
        SessionID: string;
      }[];
      expect(listed).toEqual(
        expect.arrayContaining([
          { UserID: a.UserID, SessionID: 'list-aaa' },
          { UserID: b.UserID, SessionID: 'List-Bbb-2' },
        ]),
      );
      expect(listed).toHaveLength(before + 2);
      expect(listed.some((p) => p.UserID.endsWith('someone-else'))).toBe(false);
      const as = await connected({ Username: a.Username, Password: a.Password });
      expect((await go.call('principalList', { client: as })).code).toBe('upstream_rejected');
    } finally {
      await admin.request('deleteuser', { userid: `user//${foreign.username}` });
    }
  });

  // Oxirgi adapter holati: MeshCentral qayta ishga tushadi.
  test('adapter resyncs after MeshCentral restart', async () => {
    const events: { Type: string }[] = [];
    const watcher = await connected();
    await go.call('subscribe', { client: watcher, sites: sites1 }, (e) => events.push(e as { Type: string }));
    await admin.close();
    await mc.restart();
    await expect
      .poll(() => events.filter((e) => e.Type === 'resync').length, { timeout: 30_000, interval: 200 })
      .toBe(1);
    const r = await go.call('listDevices', { client: watcher, sites: sites1, site: 'site-a' });
    expect(r.result.map((d: { Name: string }) => d.Name).sort()).toEqual(['pc-01', 'pc-02']);
    admin = new MeshControlClient({ url: mc.url, ca: mc.ca, username: mc.admin.username, password: mc.admin.password });
    await admin.connect();
  });
});

// Sinov drayveri faqat `-tags contract` binarida: ishlab chiqarish binari uni noma’lum buyruq deb rad etadi.
test.skipIf(!goBinary)('the production Go binary has no MeshCentral contract mode', () => {
  const run = spawnSync(goBinary as string, ['meshcentral-contract'], { input: '', encoding: 'utf8', timeout: 10_000 });
  expect(run.status).toBe(2);
  expect(run.stderr).toContain('usage: hub');
});

// Go hub: remote-sessions.test.ts holatlari, shlyuz ruxsat ro‘yxati va MeshAgent holati haqiqiy MeshCentral bilan.
describe.skipIf(!goBinary || !process.env.TEST_DATABASE_URL)(
  'Go hub remote sessions against pinned MeshCentral',
  () => {
    let hubMc: MeshCentralInstance;
    let proxy: MeshProxy;
    let hub: GoHub;
    let db: TestDb;
    let seedAdmin: MeshControlClient;
    let orgId: string;
    let siteId: string;
    let teacherId: string;
    let adminId: string;
    let groupId: string;
    let n = 0;

    beforeAll(async () => {
      hubMc = await startMeshCentral();
      proxy = await startMeshProxy(hubMc);
      seedAdmin = new MeshControlClient({
        url: hubMc.url,
        ca: hubMc.ca,
        username: hubMc.admin.username,
        password: hubMc.admin.password,
      });
      await seedAdmin.connect();
      groupId = (await seedAdmin.request<{ meshid: string }>('createmesh', { meshname: 'go-contract', meshtype: 3 }))
        .meshid;
      db = await createTestDb();
      if (!db.databaseUrl) throw new Error('Go hub uchun haqiqiy PostgreSQL (TEST_DATABASE_URL) kerak');
      const [org] = await db.db.insert(organizations).values({ name: 'Maktab 1' }).returning();
      orgId = org?.id ?? '';
      const [site] = await db.db
        .insert(sites)
        .values({ organizationId: orgId, name: 'Bino A', meshDomainId: '' })
        .returning();
      siteId = site?.id ?? '';
      teacherId = await seedUser(db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }]);
      adminId = await seedUser(db.db, orgId, 'admin1', [{ role: 'school_admin', siteId }]);
      hub = await startGoHub(goBinary as string, {
        databaseUrl: db.databaseUrl,
        meshUrl: proxy.url,
        meshCa: proxy.ca,
        username: hubMc.admin.username,
        password: hubMc.admin.password,
      });
    });

    afterAll(async () => {
      await hub?.stop();
      await seedAdmin?.close();
      await proxy?.close();
      await db?.close();
      await hubMc?.stop();
    });

    const login = async (username: string) => {
      const res = await hub.api.request('POST', '/api/v1/auth/login', { body: { username, password: PASSWORD } });
      if (res.status !== 200) throw new Error(`login ${username}: ${res.status}`);
      return cookieFrom(res.headers.get('set-cookie'));
    };
    const key = () => ({ 'idempotency-key': `k-${crypto.randomUUID()}` });
    const principals = async () =>
      ((await seedAdmin.request<{ users?: { name: string }[] }>('users', {}, { correlate: 'tag' })).users ?? [])
        .map((u) => u.name)
        .filter((name) => name.startsWith('ns-sess-'))
        .map((name) => name.slice('ns-sess-'.length).toLowerCase());
    const sessionRow = async (id: string) => (await db.db.select().from(remoteSessions)).find((r) => r.id === id);
    // C Task 17: `netschool-admin mesh-agent-installer` o‘rnatuvchini shu MeshCentral’dan CA tekshiruvi bilan oladi.
    test.skipIf(!goAdminBinary)('netschool-admin downloads the Windows agent installer', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'ns-admin-'));
      try {
        const out = join(dir, 'agent.exe');
        const cli = await promisify(execFile)(
          goAdminBinary as string,
          ['mesh-agent-installer', '--site', 'Bino A', '--arch', 'x64', '--out', out],
          {
            timeout: 90_000,
            env: {
              ...process.env,
              DATABASE_URL: db.databaseUrl,
              HUB_MIGRATIONS_DIR: migrationsFolder(),
              MESHCENTRAL_URL: hubMc.url,
              MESHCENTRAL_USERNAME: hubMc.admin.username,
              MESHCENTRAL_PASSWORD: hubMc.admin.password,
              MESHCENTRAL_CA: hubMc.ca,
            },
          },
        );
        const installer = await readFile(out);
        expect(installer.subarray(0, 2).toString()).toBe('MZ');
        expect(cli.stdout).toBe(`${out}: ${installer.length} bytes, group "NetSchool — Bino A", x64\n`);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    const api = () => ({
      request: (method: string, path: string, init: { cookie?: string } = {}) => hub.api.request(method, path, init),
      gatewayOrigin: hub.gatewayOrigin,
      browser: () => hub.browser(),
    });

    async function addNode(name: string, online = true): Promise<string> {
      await seedAdmin.request('addlocaldevice', {
        meshid: groupId,
        devicename: name,
        hostname: `${name}.lan`,
        type: 4,
      });
      const nodes = await seedAdmin.request<{ nodes: Record<string, { _id: string; name: string }[]> }>('nodes');
      const node = Object.values(nodes.nodes)
        .flat()
        .find((x) => x.name === name);
      if (!node) throw new Error(name);
      if (online) proxy.online.add(nodeKey(node._id));
      return nodeKey(node._id);
    }

    async function lessonWithBoundDevice() {
      const i = ++n;
      const roomId = await seedRoom(db.db, orgId, siteId, `room-${i}`);
      await db.db.insert(roomMemberships).values({ organizationId: orgId, roomId, userId: teacherId });
      const deviceId = await seedDevice(db.db, orgId, siteId, makeDeviceKey().publicKey, {
        roomId,
        hostname: `pc-${i}`,
      });
      const meshNodeId = await addNode(`pc-${i}`);
      await seedBinding(db.db, { orgId, siteId, deviceId, meshDomainId: '', meshNodeId, boundBy: adminId });
      const teacher = await login('teacher1');
      const lesson = await hub.api.request('POST', `/api/v1/rooms/${roomId}/lessons`, {
        cookie: teacher,
        body: {},
        headers: key(),
      });
      if (lesson.status !== 201) throw new Error(`lesson: ${lesson.status}`);
      return { lessonId: (lesson.json as { id: string }).id, roomId, deviceId, meshNodeId, teacher };
    }

    const open = (cookie: string, lessonId: string, deviceId: string, mode: 'view' | 'control') =>
      hub.api.request('POST', `/api/v1/lessons/${lessonId}/remote-sessions`, {
        cookie,
        body: { deviceId, mode },
        headers: key(),
      });

    async function principalGoneAt(id: string, deadline: number): Promise<number> {
      for (;;) {
        const ids = await principals();
        const at = Date.now();
        if (!ids.includes(id)) return at;
        if (at > deadline) throw new Error(`principal ns-sess-${id} still present after the deadline`);
        await tick(25);
      }
    }

    test('mesh nodes, binding and the roster agent state come from MeshCentral through the Go adapter', async () => {
      const adminCookie = await login('admin1');
      const free = await addNode('pc-free', false);
      const roomId = await seedRoom(db.db, orgId, siteId, 'room-bind');
      const deviceId = await seedDevice(db.db, orgId, siteId, makeDeviceKey().publicKey, {
        roomId,
        hostname: 'pc-free',
      });
      const nodes = await hub.api.request('GET', `/api/v1/sites/${siteId}/mesh-nodes`, { cookie: adminCookie });
      expect(nodes.status).toBe(200);
      expect((nodes.json as { nodes: { meshNodeId: string; agentOnline: boolean }[] }).nodes).toContainEqual(
        expect.objectContaining({ meshNodeId: free, name: 'pc-free', agentOnline: false, boundDeviceId: null }),
      );
      const missing = await hub.api.request('PUT', `/api/v1/devices/${deviceId}/mesh-binding`, {
        cookie: adminCookie,
        body: { meshNodeId: 'AAAAnotarealnode' },
      });
      expect([missing.status, (missing.json as { error: { reason: string } }).error.reason]).toEqual([
        409,
        'mesh_node_not_found',
      ]);
      const bound = await hub.api.request('PUT', `/api/v1/devices/${deviceId}/mesh-binding`, {
        cookie: adminCookie,
        body: { meshNodeId: free },
      });
      expect([bound.status, (bound.json as { agent: string }).agent]).toEqual([200, 'offline']);
      const roster = async () =>
        (
          (await hub.api.request('GET', `/api/v1/rooms/${roomId}/devices`, { cookie: adminCookie })).json as {
            devices: { agent: string }[];
          }
        ).devices[0]?.agent;
      expect(await roster()).toBe('offline');
      proxy.online.add(free);
      expect(await roster()).toBe('online');
      proxy.online.delete(free);
    });

    test('control session opens through the Go API and gateway; the gateway forwards only allow-listed paths', async () => {
      const lesson = await lessonWithBoundDevice();
      const opened = await open(lesson.teacher, lesson.lessonId, lesson.deviceId, 'control');
      expect(opened.status).toBe(201);
      expect(opened.json).toMatchObject({ status: 'active', mode: 'control', lease: { fencing: expect.any(String) } });
      const id = (opened.json as { id: string }).id;
      expect(await principals()).toContain(id);

      const viewer = await attachViewer(api() as never, lesson.teacher, id);
      expect(viewer.control.readyState).toBe(viewer.control.OPEN);
      const entry = await viewer.browser.get(`/?gotonode=${lesson.meshNodeId}&viewmode=11&hide=31`);
      expect(entry.status).toBe(200);
      expect(entry.body).toMatch(/var authCookie = 'nsh_[A-Za-z0-9_-]+';/);
      for (const path of [
        '/logout',
        '/devicefile.ashx',
        '/scripts/../meshcentral.db',
        '/?gotonode=other&viewmode=11&hide=31',
      ]) {
        expect((await viewer.browser.get(path)).status, path).toBe(403);
      }

      let deadline = Number.POSITIVE_INFINITY;
      const closed = closeBy(viewer.control, () => deadline);
      expect(
        (await hub.api.request('DELETE', `/api/v1/remote-sessions/${id}`, { cookie: lesson.teacher })).status,
      ).toBe(204);
      deadline = Date.now() + REVOKE_BUDGET_MS;
      expect(await closed).toMatchObject({ code: 1008 });
      await principalGoneAt(id, deadline);
      expect(await sessionRow(id)).toMatchObject({ status: 'closed', closeReason: 'teacher' });
    });

    test('ending the lesson closes viewer sockets within two seconds and deletes the principal', async () => {
      const lesson = await lessonWithBoundDevice();
      const id = ((await open(lesson.teacher, lesson.lessonId, lesson.deviceId, 'control')).json as { id: string }).id;
      const viewer = await attachViewer(api() as never, lesson.teacher, id);
      let deadline = Number.POSITIVE_INFINITY;
      const closed = closeBy(viewer.control, () => deadline);
      const ended = await hub.api.request('POST', `/api/v1/lessons/${lesson.lessonId}/end`, {
        cookie: lesson.teacher,
        body: {},
        headers: key(),
      });
      deadline = Date.now() + REVOKE_BUDGET_MS;
      expect(ended.status).toBe(200);
      const [socket, goneAt] = await Promise.all([closed, principalGoneAt(id, deadline)]);
      expect(socket?.code).toBe(1008);
      expect(goneAt).toBeLessThanOrEqual(deadline);
      expect(await sessionRow(id)).toMatchObject({ status: 'closed', closeReason: 'lesson_ended' });
    });

    test('second controller gets control_busy and an offline agent gets device_offline', async () => {
      const lesson = await lessonWithBoundDevice();
      const id = ((await open(lesson.teacher, lesson.lessonId, lesson.deviceId, 'control')).json as { id: string }).id;
      const before = await principals();
      for (const cookie of [lesson.teacher, await login('admin1')]) {
        const busy = await open(cookie, lesson.lessonId, lesson.deviceId, 'control');
        expect([busy.status, (busy.json as { error: { code: string } }).error.code]).toEqual([409, 'control_busy']);
      }
      expect((await principals()).sort()).toEqual(before.sort());
      expect(
        (await hub.api.request('DELETE', `/api/v1/remote-sessions/${id}`, { cookie: lesson.teacher })).status,
      ).toBe(204);
      proxy.online.delete(lesson.meshNodeId);
      const offline = await open(lesson.teacher, lesson.lessonId, lesson.deviceId, 'view');
      expect([offline.status, (offline.json as { error: { code: string } }).error.code]).toEqual([
        503,
        'device_offline',
      ]);
    });

    // Oxirgi holat: qayta ishga tushish hamma sessiyani yopadi.
    test('restart reconciliation deletes leftover principals', async () => {
      const lesson = await lessonWithBoundDevice();
      const id = ((await open(lesson.teacher, lesson.lessonId, lesson.deviceId, 'control')).json as { id: string }).id;
      await hub.kill();
      expect(await principals()).toContain(id);
      expect(await sessionRow(id)).toMatchObject({ status: 'active', closedAt: null });
      await hub.start();
      expect(await sessionRow(id)).toMatchObject({ status: 'closed', closeReason: 'restart', closedBy: null });
      await waitFor(async () => !(await principals()).includes(id), RETRY_BUDGET_MS, 'principal deleted');
    });
  },
);
