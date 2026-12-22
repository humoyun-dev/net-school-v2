import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { makeBundle, rawPublicKey } from '../../../../scripts/release/bundle.mjs';
import { devices, meshBindings, sites } from '../../src/db/schema.ts';
import type { TestApp } from '../support/app.ts';
import { setCapabilities, setHeartbeat } from '../support/caps.ts';
import { makeDeviceKey, seedDevice } from '../support/device.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { binary, migration } from './go-message-fixture.ts';
import { compare, OCTET, type Pc, recorder, type Step, scrub } from './go-two-world.ts';

// C06: quvvat amallari/jadvallari, dastur tarqatish va hisob amallari — NestJS va Go bayt-ma-bayt, bazadagi izi ham bir xil.
const release = generateKeyPairSync('ed25519');
const PACKAGES = {
  publishers: ['a'.repeat(40)],
  maxBytes: 100_000,
  updateKey: rawPublicKey(release.publicKey),
};
const MSI = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(400, 3)]);
const DEB = Buffer.concat([Buffer.from('!<arch>\n'), Buffer.alloc(300, 4)]);
const NSU: Buffer = makeBundle({
  zip: Buffer.alloc(200, 9),
  privateKey: release.privateKey,
  version: '9.0.0',
  sequence: 9,
  arch: 'amd64',
});

async function world(app: TestApp, tag: string) {
  const db = app.db.db;
  const { orgId, siteId, otherSiteId } = await seedOrg(db, `Maktab ${tag}`);
  const room = await seedRoom(db, orgId, siteId, '101');
  const otherRoom = await seedRoom(db, orgId, otherSiteId, '102');
  const adminId = await seedUser(db, orgId, `${tag}-admin`, [{ role: 'school_admin', siteId: null }]);
  await seedUser(db, orgId, `${tag}-it`, [{ role: 'it_support', siteId }]);
  await seedUser(db, orgId, `${tag}-teacher`, [{ role: 'teacher', siteId }], { roomIds: [room] });
  const cookies = {
    admin: await loginAs(app, `${tag}-admin`),
    it: await loginAs(app, `${tag}-it`),
    teacher: await loginAs(app, `${tag}-teacher`),
  };
  const pc = async (
    hostname: string,
    site: string,
    roomId: string,
    opts: { os?: string; helper?: boolean; admins?: string[] | null; online?: boolean; features?: string[] } = {},
  ): Promise<Pc> => {
    const key = makeDeviceKey();
    const helper = makeDeviceKey();
    const withHelper = opts.helper !== false;
    const id = await seedDevice(db, orgId, site, key.publicKey, {
      roomId,
      hostname,
      helperKey: withHelper ? helper : undefined,
    });
    await setCapabilities(db, orgId, id, {}, opts.os ?? 'windows');
    if (opts.online !== false) await setHeartbeat(db, id, Date.now());
    if (withHelper) {
      const admins = opts.admins?.map((name, i) => ({
        sid: `S-1-5-21-1-2-3-${1000 + i}`,
        name,
        kind: 'local',
        enabled: true,
        builtin: false,
      }));
      await db
        .update(devices)
        .set({
          helperStatus: {
            version: '1.0.0',
            hook: 'active',
            policy: 'active',
            processGuard: 'off',
            cad: 'blocked',
            companion: 'running',
            meshAgent: 'running',
            features: opts.features ?? ['software'],
            ...(admins
              ? { inventory: { admins, consoleUser: null, domainJoined: false, edition: 'Pro', build: 26100 } }
              : {}),
          },
          helperStatusAt: new Date(),
        })
        .where(eq(devices.id, id));
    }
    return { id, key, helper };
  };
  // Tartib (hostname bo'yicha) collation farqini ko'rsatishi uchun aralash registr va kirill nomlar.
  const pcs = {
    a: await pc('pc-01', siteId, room, { admins: ['student', 'Ученик'], features: ['software', 'update'] }),
    b: await pc('PC-02', siteId, room, { admins: null }),
    c: await pc('pc-03', siteId, room, { helper: false, online: false }),
    d: await pc('Пк-04', otherSiteId, otherRoom, { os: 'linux', admins: ['student'] }),
  };
  // Bitta bog'langan qurilma: MeshCentral yo'qligida onlayn sonlari null.
  await db
    .update(sites)
    .set({ meshDomainId: `dom-${tag}` })
    .where(eq(sites.id, siteId));
  await db.insert(meshBindings).values({
    deviceId: pcs.b.id,
    organizationId: orgId,
    siteId,
    meshInstanceId: 'local',
    meshDomainId: `dom-${tag}`,
    meshNodeId: `node-${tag}`,
    boundBy: adminId,
  });
  return { db, orgId, siteId, otherSiteId, room, otherRoom, cookies, pcs };
}
type World = Awaited<ReturnType<typeof world>>;
type Rec = ReturnType<typeof recorder<World>>;

const LOCK_STATE = '/api/v1/device/helper/lock-state';
const idem = (key: string) => ({ 'idempotency-key': key });
const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

// Uchinchi tashkilot: uning haqiqiy id'lari boshqa tashkilotga yopiq bo'lishi va tegilmasligi shart.
async function otherOrg(app: TestApp, software: boolean) {
  const w = await world(app, 'z');
  const scope = { kind: 'sites', siteIds: [w.siteId] };
  const post = async (path: string, init: Parameters<TestApp['request']>[2], status: number) => {
    const res = await app.request('POST', `/api/v1/${path}`, { cookie: w.cookies.admin, ...init });
    expect(res.status, path).toBe(status);
    return res.json;
  };
  const account = { type: 'demote', scope, accounts: ['student'] };
  const counted = await post('account-actions/preview', { body: account }, 200);
  const made = await post(
    'account-actions',
    { body: { ...account, confirmDeviceCount: counted.deviceCount }, headers: idem('other-account') },
    202,
  );
  const ids = { orgId: w.orgId, siteId: w.siteId, deviceId: w.pcs.a.id, accountActionId: made.id as string };
  if (!software) return { ...ids, packageId: '', packageSha: '', softwareActionId: '' };
  const raw = Buffer.concat([MSI, Buffer.from('boshqa')]);
  const pkg = await post('software/packages?name=Other&version=1.0&fileName=other.msi', { raw, headers: OCTET }, 201);
  const input = { type: 'install', packageId: pkg.id, scope, batchSize: 5 };
  const eligible = await post('software/actions/preview', { body: input }, 200);
  const action = await post(
    'software/actions',
    { body: { ...input, confirmDeviceCount: eligible.deviceCount }, headers: idem('other-software') },
    202,
  );
  return {
    ...ids,
    packageId: pkg.id as string,
    packageSha: pkg.sha256 as string,
    softwareActionId: action.id as string,
  };
}
type Other = Awaited<ReturnType<typeof otherOrg>>;

const powerSteps = async (r: Rec, w: World) => {
  const sitesScope = { kind: 'sites', siteIds: [w.siteId] };
  const org = { kind: 'organization' };
  const request = { type: 'shutdown', scope: sitesScope };
  const preview = (label: string, body: unknown, who: keyof World['cookies'] = 'admin') =>
    r.as(label, who, 'POST', '/api/v1/power-actions/preview', { body });
  const create = (label: string, body: unknown, key: string | null, who: keyof World['cookies'] = 'admin') =>
    r.as(label, who, 'POST', '/api/v1/power-actions', { body, headers: key === null ? {} : idem(key) });
  await preview('preview teacher', request, 'teacher');
  await preview('preview it org', { type: 'reboot', scope: org }, 'it');
  await preview('preview bad type', { type: 'explode', scope: org });
  await preview('preview extra key', { ...request, force: true });
  await preview('preview bad runAt', { ...request, runAt: '2026-12-22 10:00' });
  await preview('preview unknown room', { type: 'reboot', scope: { kind: 'rooms', roomIds: [randomUUID()] } });
  await preview('preview org', { type: 'wake', scope: org });
  const first = await preview('preview', request);
  const confirmed = { ...request, confirmDeviceCount: 3, previewToken: first.json.previewToken };
  await create('create no key', confirmed, null);
  await create('create invalid', { type: 'shutdown' }, 'power-key-01');
  await create('create unconfirmed', request, 'power-key-01');
  await create('create wrong count', { ...confirmed, confirmDeviceCount: 2 }, 'power-key-01');
  await create('create other scope', { ...confirmed, scope: org, confirmDeviceCount: 4 }, 'power-key-01');
  const made = await create('create', confirmed, 'power-key-01');
  await create('create replay', confirmed, 'power-key-01');
  await create('create conflict', { ...confirmed, type: 'reboot' }, 'power-key-01');
  await create('create token used', confirmed, 'power-key-02');
  const timed = async (label: string, runAt: string, key: string) => {
    const body = { type: 'reboot', scope: { kind: 'rooms', roomIds: [w.room] }, runAt };
    const p = await preview(`${label} preview`, body);
    return create(label, { ...body, confirmDeviceCount: 3, previewToken: p.json.previewToken }, key);
  };
  await timed('create past', inHours(-2), 'power-key-03');
  await timed('create too far', inHours(24 * 40), 'power-key-04');
  const later = await timed('create scheduled', inHours(24), 'power-key-05');
  const get = (label: string, id: string, who: keyof World['cookies'] = 'admin') =>
    r.as(label, who, 'GET', `/api/v1/power-actions/${id}`);
  await r.as('list', 'admin', 'GET', '/api/v1/power-actions');
  await r.as('list limit', 'admin', 'GET', '/api/v1/power-actions?limit=1');
  await r.as('list bad limit', 'admin', 'GET', '/api/v1/power-actions?limit=0');
  await r.as('list it', 'it', 'GET', '/api/v1/power-actions');
  await r.as('list teacher', 'teacher', 'GET', '/api/v1/power-actions');
  await get('get', made.json.id);
  await get('get teacher', made.json.id, 'teacher');
  await get('get unknown', randomUUID());
  await get('get bad id', 'nope');
  const cancel = (label: string, id: string, who: keyof World['cookies'] = 'admin') =>
    r.as(label, who, 'POST', `/api/v1/power-actions/${id}/cancel`);
  await cancel('cancel teacher', later.json.id, 'teacher');
  await cancel('cancel scheduled', later.json.id);
  await cancel('cancel again', later.json.id);
  await cancel('cancel running', made.json.id, 'it');
  await cancel('cancel unknown', randomUUID());

  const rule = { daysOfWeek: [1, 5], timeOfDay: '07:30', timezone: 'Asia/Tashkent' };
  const schedule = { type: 'wake', scope: sitesScope, rule };
  const p = await preview('schedule preview', schedule);
  const body = { ...schedule, confirmDeviceCount: 3, previewToken: p.json.previewToken };
  const add = (label: string, b: unknown, key: string, who: keyof World['cookies'] = 'admin') =>
    r.as(label, who, 'POST', '/api/v1/power-schedules', { body: b, headers: idem(key) });
  await add('schedule bad zone', { ...body, rule: { ...rule, timezone: 'Mars/Base' } }, 'sched-key-01');
  await add('schedule unconfirmed', schedule, 'sched-key-01');
  await add('schedule teacher', body, 'sched-key-01', 'teacher');
  const s = await add('schedule', body, 'sched-key-01');
  await add('schedule replay', body, 'sched-key-01');
  const patch = (label: string, id: string, b: unknown, who: keyof World['cookies'] = 'admin') =>
    r.as(label, who, 'PATCH', `/api/v1/power-schedules/${id}`, { body: b });
  await r.as('schedules', 'admin', 'GET', '/api/v1/power-schedules');
  await r.as('schedules teacher', 'teacher', 'GET', '/api/v1/power-schedules');
  await patch('patch empty', s.json.id, {});
  await patch('patch teacher', s.json.id, { enabled: false }, 'teacher');
  await patch('patch off', s.json.id, { enabled: false });
  await patch('patch rule', s.json.id, { enabled: true, rule: { ...rule, daysOfWeek: [7] } });
  await patch('patch unknown', randomUUID(), { enabled: false });
  // ICU taxalluslari NestJS'da (Node Intl) qabul qilinadi: Go ham qabul qilishi shart (hisoblangan vaqt power-vectors.json da).
  for (const timezone of ['PST', 'IST', 'SystemV/EST5EDT', 'america/port_of_spain'])
    await patch(`patch zone ${timezone}`, s.json.id, { rule: { ...rule, timezone } });
  await r.as('delete teacher', 'teacher', 'DELETE', `/api/v1/power-schedules/${s.json.id}`);
  await r.as('delete', 'it', 'DELETE', `/api/v1/power-schedules/${s.json.id}`);
  await r.as('delete again', 'admin', 'DELETE', `/api/v1/power-schedules/${s.json.id}`);
};

const accountSteps = async (r: Rec, w: World, other: Other) => {
  const { a, b, c } = w.pcs;
  const scope = { kind: 'sites', siteIds: [w.siteId] };
  const body = { type: 'demote', scope, accounts: [' student ', 'Ученик'] };
  const inv = (label: string, who: keyof World['cookies'], query = '') =>
    r.as(label, who, 'GET', `/api/v1/account-actions/inventory${query}`);
  await inv('inventory', 'admin');
  await inv('inventory it', 'it');
  await inv('inventory teacher', 'teacher');
  await inv('inventory site', 'admin', `?siteId=${w.otherSiteId}`);
  await inv('inventory empty site', 'admin', '?siteId=');
  await inv('inventory bad site', 'admin', '?siteId=nope');
  await inv('inventory unknown site', 'admin', `?siteId=${randomUUID()}`);
  await inv('inventory other org site', 'admin', `?siteId=${other.siteId}`);
  const preview = (label: string, b: unknown, who: keyof World['cookies'] = 'admin') =>
    r.as(label, who, 'POST', '/api/v1/account-actions/preview', { body: b });
  await preview('preview teacher', body, 'teacher');
  await preview('preview domain name', { ...body, accounts: ['CORP\\x'] });
  await preview('preview duplicate', { ...body, accounts: ['a', 'A'] });
  await preview('preview restore', { ...body, type: 'restore' });
  const p = await preview('preview', body);
  const confirmed = { ...body, confirmDeviceCount: p.json.deviceCount };
  const create = (label: string, b: unknown, key: string | null) =>
    r.as(label, 'admin', 'POST', '/api/v1/account-actions', { body: b, headers: key === null ? {} : idem(key) });
  await create('create no key', confirmed, null);
  await create('create unconfirmed', body, 'account-key-01');
  await create('create wrong count', { ...confirmed, confirmDeviceCount: 1 }, 'account-key-01');
  const made = await create('create', confirmed, 'account-key-01');
  await create('create replay', confirmed, 'account-key-01');
  await create('create conflict', { ...confirmed, accounts: ['student'] }, 'account-key-01');
  const theirs = { kind: 'sites', siteIds: [other.siteId] };
  await preview('preview other org site', { ...body, scope: theirs });
  await preview('preview other org device', { ...body, scope: { kind: 'devices', deviceIds: [other.deviceId] } });
  await create('create other org', { ...confirmed, scope: theirs }, 'account-key-02');
  await r.as('get other org', 'admin', 'GET', `/api/v1/account-actions/${other.accountActionId}`);
  // Helper amalni lock-state ishorasi orqali biladi: nishon va nishon bo'lmagan qurilma.
  await r.dev('lock state target', a, 'GET', LOCK_STATE, { helper: true });
  await r.dev('lock state outside', w.pcs.d, 'GET', LOCK_STATE, { helper: true });
  await r.as('list', 'admin', 'GET', '/api/v1/account-actions');
  await r.as('list it', 'it', 'GET', '/api/v1/account-actions?limit=1');
  await r.as('list teacher', 'teacher', 'GET', '/api/v1/account-actions');
  await r.as('list bad limit', 'admin', 'GET', '/api/v1/account-actions?limit=101');
  await r.as('get', 'admin', 'GET', `/api/v1/account-actions/${made.json.id}`);
  await r.as('get unknown', 'admin', 'GET', `/api/v1/account-actions/${randomUUID()}`);
  const pending = '/api/v1/device/helper/account-action';
  await r.dev('pending companion key', a, 'GET', pending);
  const mine = await r.dev('pending', a, 'GET', pending, { helper: true });
  await r.dev('pending b', b, 'GET', pending, { helper: true });
  await r.dev('pending c', c, 'GET', pending, { helper: true });
  const results = { results: [{ account: 'student', outcome: 'done', code: 'relogon_required' }] };
  const report = (label: string, pc: Pc, id: string, body: unknown) =>
    r.dev(label, pc, 'PUT', `${pending}/${id}/result`, { body, helper: true });
  const actionId = mine.json.action.id;
  await report('result invalid', a, actionId, { results: [{ account: 'student', outcome: 'maybe' }] });
  await report('result unknown', a, randomUUID(), results);
  // Nishon bo'lmagan qurilma haqiqiy amal id'siga, nishon qurilma boshqa tashkilot amaliga natija yozolmaydi.
  await report('result non-target', w.pcs.d, actionId, results);
  await report('result other org', a, other.accountActionId, results);
  await report('result', a, actionId, results);
  await report('result again', a, actionId, results);
  await report('result failed', b, actionId, {
    results: [{ account: 'student', outcome: 'failed', code: 'account_not_found' }],
  });
  await r.dev('pending after', a, 'GET', pending, { helper: true });
  await r.as('get after', 'admin', 'GET', `/api/v1/account-actions/${made.json.id}`);
  await inv('inventory after', 'admin');
};

const softwareSteps = async (r: Rec, w: World, other: Other) => {
  const { a, b, c, d } = w.pcs;
  const sitesScope = { kind: 'sites', siteIds: [w.siteId] };
  const upload = (
    label: string,
    name: string,
    fileName: string,
    raw: Buffer,
    who: keyof World['cookies'] = 'admin',
    headers: Record<string, string> = OCTET,
  ) =>
    r.as(label, who, 'POST', `/api/v1/software/packages?name=${name}&version=1.0&fileName=${fileName}`, {
      raw,
      headers,
    });
  const packages = (label: string, who: keyof World['cookies'] = 'admin') =>
    r.as(label, who, 'GET', '/api/v1/software/packages');
  await packages('packages empty');
  await packages('packages teacher', 'teacher');
  await upload('upload json', 'App', 'app.msi', MSI, 'admin', { 'content-type': 'application/json' });
  await upload('upload bad extension', 'App', 'app.exe', MSI);
  await upload('upload no name', '', 'app.msi', MSI);
  await upload('upload it', 'App', 'app.msi', MSI, 'it');
  await upload('upload empty', 'App', 'app.msi', Buffer.alloc(0));
  await upload('upload too large', 'App', 'app.msi', Buffer.concat([MSI, Buffer.alloc(PACKAGES.maxBytes)]));
  await upload('upload wrong magic', 'App', 'app.msi', DEB);
  await upload('upload wrong signature', 'NS', 'ns.nsu', MSI);
  const msi = await upload('upload msi', '%20App%20', 'app.msi', MSI);
  await upload('upload duplicate', 'App', 'app.msi', MSI);
  const deb = await upload('upload deb', 'Tool', 'tool.deb', DEB);
  const nsu = await upload('upload nsu', 'NetSchool', 'netschool.nsu', NSU);
  await packages('packages');
  await packages('packages it', 'it');

  const input = { type: 'install', packageId: msi.json.id, scope: sitesScope, batchSize: 1 };
  const preview = (label: string, body: unknown, who: keyof World['cookies'] = 'admin') =>
    r.as(label, who, 'POST', '/api/v1/software/actions/preview', { body });
  await preview('preview teacher', input, 'teacher');
  await preview('preview invalid', { ...input, batchSize: 0 });
  await preview('preview unknown package', { ...input, packageId: randomUUID() });
  await preview('preview msi update', { ...input, type: 'update' });
  await preview('preview nsu install', { ...input, packageId: nsu.json.id });
  await preview('preview deb', { ...input, packageId: deb.json.id });
  await preview('preview update it', { ...input, type: 'update', packageId: nsu.json.id }, 'it');
  await preview('preview update', { ...input, type: 'update', packageId: nsu.json.id });
  await preview('preview org', { ...input, scope: { kind: 'organization' } });
  await preview('preview other org package', { ...input, packageId: other.packageId });
  await preview('preview other org site', { ...input, scope: { kind: 'sites', siteIds: [other.siteId] } });
  const p = await preview('preview', input);
  const confirmed = { ...input, confirmDeviceCount: p.json.deviceCount };
  const create = (label: string, body: unknown, key: string | null, who: keyof World['cookies'] = 'admin') =>
    r.as(label, who, 'POST', '/api/v1/software/actions', { body, headers: key === null ? {} : idem(key) });
  await create('create no key', confirmed, null);
  await create('create unconfirmed', input, 'soft-key-01');
  await create('create wrong count', { ...confirmed, confirmDeviceCount: 1 }, 'soft-key-01');
  await create('create no eligible', { ...confirmed, packageId: deb.json.id }, 'soft-key-02');
  await create('create other org package', { ...confirmed, packageId: other.packageId }, 'soft-key-03');
  const made = await create('create', confirmed, 'soft-key-01');
  await create('create replay', confirmed, 'soft-key-01');
  await create('create conflict', { ...confirmed, batchSize: 2 }, 'soft-key-01');
  const id: string = made.json.id;
  // Kampusdan kelgan amal: kech natija hisobotni qayta yuborishga belgilaydi (campus_action_receipts).
  await w.db.execute(
    sql`insert into campus_action_receipts (id, organization_id, received_at, status, summary, needs_refresh, local_ref)
      values (gen_random_uuid(), ${w.orgId}, now(), 'running', '{}', false, ${id})`,
  );
  const action = (label: string, path = '', method = 'GET', who: keyof World['cookies'] = 'admin') =>
    r.as(label, who, method, `/api/v1/software/actions${path}`);
  await action('list');
  await action('list teacher', '', 'GET', 'teacher');
  await action('get', `/${id}`);
  await action('get unknown', `/${randomUUID()}`);
  await action('resume not paused', `/${id}/resume`, 'POST');
  await action('get other org', `/${other.softwareActionId}`);
  await action('resume other org', `/${other.softwareActionId}/resume`, 'POST');
  await action('cancel other org', `/${other.softwareActionId}/cancel`, 'POST');
  await r.as('retire other org', 'admin', 'DELETE', `/api/v1/software/packages/${other.packageId}`);

  const helper = '/api/v1/device/helper';
  const atA = await r.dev('helper action', a, 'GET', `${helper}/software-action`, { helper: true });
  const atB = await r.dev('helper action b', b, 'GET', `${helper}/software-action`, { helper: true });
  // batchSize 1: birinchi partiyada bitta qurilma (baza tartibi bo'yicha), ikkinchisi navbatda.
  const [held, waiting] = atA.json.action ? [a, b] : [b, a];
  const actionId: string = (atA.json.action ?? atB.json.action).id;
  await r.dev('helper action d', d, 'GET', `${helper}/software-action`, { helper: true });
  await r.dev('lock state target', held, 'GET', LOCK_STATE, { helper: true });
  await r.dev('lock state queued', waiting, 'GET', LOCK_STATE, { helper: true });
  await r.dev('lock state outside', d, 'GET', LOCK_STATE, { helper: true });
  await r.dev('helper action c', c, 'GET', `${helper}/software-action`, { helper: true });
  const sha = createHash('sha256').update(MSI).digest('hex');
  await r.dev('package', held, 'GET', `${helper}/packages/${sha}`, { helper: true });
  await r.dev('package queued', waiting, 'GET', `${helper}/packages/${sha}`, { helper: true });
  await r.dev('package other device', d, 'GET', `${helper}/packages/${sha}`, { helper: true });
  await r.dev('package unknown', held, 'GET', `${helper}/packages/${'0'.repeat(64)}`, { helper: true });
  await r.dev('package companion key', held, 'GET', `${helper}/packages/${sha}`);
  const report = (label: string, pc: Pc, target: string, body: unknown) =>
    r.dev(label, pc, 'PUT', `${helper}/software-action/${target}/result`, { body, helper: true });
  await report('result invalid', held, actionId, { outcome: 'ok' });
  await report('result unknown', held, randomUUID(), { outcome: 'done' });
  await report('result queued', waiting, actionId, { outcome: 'done' });
  await r.dev('package other org', held, 'GET', `${helper}/packages/${other.packageSha}`, { helper: true });
  await report('result non-target', d, actionId, { outcome: 'done' });
  await report('result other org', held, other.softwareActionId, { outcome: 'done' });
  await report('result', held, actionId, { outcome: 'done', rebootRequired: true });
  await report('result again', held, actionId, { outcome: 'failed', code: 'msi_1603' });
  await action('get after result', `/${id}`);
  // Muvaffaqiyatli davom ettirish: to'xtatilgan amal va navbatdagi partiya bazada qo'yiladi (bu dunyoda xato chegarasiga
  // yetilmaydi).
  await w.db.execute(sql`update software_actions set status = 'paused' where id = ${id}`);
  await w.db.execute(
    sql`update software_action_targets set status = 'queued', released_at = null where action_id = ${id} and status = 'pending'`,
  );
  await action('resume', `/${id}/resume`, 'POST');
  await action('cancel teacher', `/${id}/cancel`, 'POST', 'teacher');
  await action('cancel', `/${id}/cancel`, 'POST', 'it');
  await action('cancel again', `/${id}/cancel`, 'POST');
  await action('get cancelled', `/${id}`);
  await report('result late', waiting, actionId, { outcome: 'failed', code: 'msi_1603' });
  await r.as('retire it', 'it', 'DELETE', `/api/v1/software/packages/${msi.json.id}`);
  await r.as('retire', 'admin', 'DELETE', `/api/v1/software/packages/${msi.json.id}`);
  await r.as('retire again', 'admin', 'DELETE', `/api/v1/software/packages/${msi.json.id}`);
  await r.as('retire bad id', 'admin', 'DELETE', '/api/v1/software/packages/nope');
  await packages('packages after retire');
};

// Amallar bazada qoldirgan iz: id va vaqtlar niqoblanadi, qatorlar tartibsiz solishtiriladi.
async function trace(app: TestApp, orgId: string) {
  const db = app.db.db;
  const read = async (query: ReturnType<typeof sql>) => {
    const res = (await db.execute(query)) as unknown as { rows: { row: unknown }[] };
    return res.rows
      .map((r) => scrub(JSON.stringify(r.row)).replace(/\d{4}-\d\d-\d\dT[\d:.]+\+00:00/g, '<time>'))
      .sort();
  };
  const targets = (table: string) =>
    read(
      sql`select to_jsonb(t) || jsonb_build_object('hostname', d.hostname) as row from ${sql.identifier(table)} t join devices d on d.id = t.device_id where t.organization_id = ${orgId}`,
    );
  const rows = (table: string) =>
    read(sql`select to_jsonb(t) as row from ${sql.identifier(table)} t where t.organization_id = ${orgId}`);
  return {
    audit: await rows('audit_events'),
    powerActions: await rows('power_actions'),
    powerTargets: await targets('power_action_targets'),
    schedules: await rows('power_schedules'),
    accountActions: await rows('account_actions'),
    accountTargets: await targets('account_action_targets'),
    packages: await rows('software_packages'),
    softwareActions: await rows('software_actions'),
    softwareTargets: await targets('software_action_targets'),
    campusReceipts: await rows('campus_action_receipts'),
  };
}

async function sideBySide(
  hub: { nest: TestApp; go: Parameters<typeof recorder>[0] },
  steps: (r: Rec, w: World, other: Other) => Promise<void>,
  software = false,
) {
  const other = await otherOrg(hub.nest, software);
  const untouched = await trace(hub.nest, other.orgId);
  const worlds = [await world(hub.nest, 'n'), await world(hub.nest, 'g')] as const;
  const nest = recorder(hub.nest, worlds[0], hub.nest.db.db);
  const go = recorder(hub.go, worlds[1], hub.nest.db.db);
  await steps(nest, worlds[0], other);
  await steps(go, worlds[1], other);
  compare(nest.steps, go.steps);
  // Ikkala server ham boshqa tashkilotga hech narsa yozmagan.
  expect(await trace(hub.nest, other.orgId)).toEqual(untouched);
  const [left, right] = [await trace(hub.nest, worlds[0].orgId), await trace(hub.nest, worlds[1].orgId)];
  for (const [table, rows] of Object.entries(left)) expect(right[table as keyof typeof right], table).toEqual(rows);
  return { steps: nest.steps, trace: left };
}

const statuses = (steps: Step[]) => Object.fromEntries(steps.map((s) => [s.label, s.status]));

migration.skipIf(!binary)(
  'Go and Nest answer power actions, schedules and account actions with the same bytes and database trace',
  async ({ hub }) => {
    const { steps, trace } = await sideBySide(hub, async (r, w, other) => {
      await powerSteps(r, w);
      await accountSteps(r, w, other);
    });
    // Ikkala tomon ham bir xil xato bilan "teng" bo'lib qolmasligi uchun asosiy yo'l muvaffaqiyatli o'tgani tekshiriladi.
    expect(statuses(steps)).toMatchObject({
      preview: 200,
      create: 202,
      'create replay': 202,
      'create conflict': 409,
      'create unconfirmed': 409,
      'create scheduled': 202,
      'cancel scheduled': 200,
      schedule: 201,
      'patch zone PST': 200,
      'patch zone IST': 200,
      'patch zone SystemV/EST5EDT': 200,
      'patch zone america/port_of_spain': 200,
      delete: 204,
      result: 204,
      'pending companion key': 401,
      'preview other org site': 403,
      'preview other org device': 403,
      'create other org': 403,
      'get other org': 403,
      'result non-target': 403,
      'result other org': 403,
    });
    expect(trace.accountTargets.length).toBe(3);
    expect(steps.find((s) => s.label === 'lock state target')?.body).toContain('"accountAction":"<uuid>"');
    expect(trace.powerTargets.length).toBeGreaterThan(0);
  },
);

migration.extend({ software: PACKAGES }).skipIf(!binary)(
  'Go and Nest answer the software catalog, rollout and helper routes with the same bytes and database trace',
  async ({ hub }) => {
    const { steps, trace } = await sideBySide(hub, softwareSteps, true);
    expect(statuses(steps)).toMatchObject({
      'upload msi': 201,
      'upload deb': 201,
      'upload nsu': 201,
      'upload duplicate': 409,
      'preview update': 200,
      create: 202,
      package: 200,
      result: 204,
      resume: 200,
      cancel: 200,
      retire: 204,
      'preview other org package': 404,
      'preview other org site': 403,
      'create other org package': 404,
      'get other org': 403,
      'resume other org': 403,
      'cancel other org': 403,
      'retire other org': 404,
      'package other org': 403,
      'result non-target': 403,
      'result other org': 403,
    });
    expect(trace.softwareTargets.length).toBeGreaterThan(0);
    expect(steps.find((s) => s.label === 'lock state target')?.body).toContain('"softwareAction":"<uuid>"');
    expect(trace.campusReceipts.join()).toContain('"result_version":2');
  },
);

// Gibrid o'tish davri: bir serverda boshlangan tasdiq va idempotentlik ikkinchisida ham ishlashi shart (umumiy hashlar).
migration.extend({ software: PACKAGES }).skipIf(!binary)(
  'preview tokens and idempotency keys written by one server are honoured by the other',
  async ({ hub }) => {
    const w = await world(hub.nest, 'x');
    const cookie = w.cookies.admin;
    const scope = { kind: 'sites', siteIds: [w.siteId] };
    const post = (server: 'nest' | 'go', path: string, body: unknown, key?: string) =>
      hub[server].request('POST', path, { cookie, body, headers: key ? idem(key) : {} });
    const replayed = async (path: string, body: unknown, key: string, made: 'nest' | 'go') => {
      const [first, second] = [
        await post(made, path, body, key),
        await post(made === 'nest' ? 'go' : 'nest', path, body, key),
      ];
      // Birinchi so'rov o'tishi shart: aks holda ikkala tomondagi bir xil rad javobi "teng" ko'rinardi.
      expect(first.status, `${path} ${key}`).toBe(path.endsWith('schedules') ? 201 : 202);
      expect(second.status, `${path} ${key}`).toBe(first.status);
      expect(second.json.id, `${path} ${key}`).toBe(first.json.id);
    };
    for (const [preview, create] of [
      ['nest', 'go'],
      ['go', 'nest'],
    ] as const) {
      const request = { type: 'reboot', scope, runAt: inHours(24) };
      const p = await post(preview, '/api/v1/power-actions/preview', request);
      expect(p.status).toBe(200);
      const body = { ...request, confirmDeviceCount: p.json.deviceCount, previewToken: p.json.previewToken };
      await replayed('/api/v1/power-actions', body, `cross-power-${create}`, create);
      const rule = { daysOfWeek: [2], timeOfDay: '08:00', timezone: 'Europe/Berlin' };
      const schedule = { type: 'shutdown', scope, rule };
      const s = await post(preview, '/api/v1/power-actions/preview', schedule);
      await replayed(
        '/api/v1/power-schedules',
        { ...schedule, confirmDeviceCount: s.json.deviceCount, previewToken: s.json.previewToken },
        `cross-schedule-${create}`,
        create,
      );
      const account = { type: 'demote', scope, accounts: ['student'] };
      const a = await post(preview, '/api/v1/account-actions/preview', account);
      await replayed(
        '/api/v1/account-actions',
        { ...account, confirmDeviceCount: a.json.deviceCount },
        `cross-account-${create}`,
        create,
      );
    }
    const upload = await hub.go.request('POST', '/api/v1/software/packages?name=App&version=1&fileName=app.msi', {
      cookie,
      raw: MSI,
      headers: OCTET,
    });
    expect(upload.status).toBe(201);
    for (const [create, batchSize] of [
      ['nest', 1],
      ['go', 2],
    ] as const) {
      const input = { type: 'install', packageId: upload.json.id, scope, batchSize };
      const p = await post(create, '/api/v1/software/actions/preview', input);
      await replayed(
        '/api/v1/software/actions',
        { ...input, confirmDeviceCount: p.json.deviceCount },
        `cross-software-${create}`,
        create,
      );
    }
  },
);

// MeshCentral'siz haqiqiy taymerli yo'l: Go quvvat ishchisi bog'lanmagan qurilmalarni yopib amalni yakunlaydi.
migration.extend({ workersGo: true }).skipIf(!binary)(
  'the Go power worker completes an action on unbound devices',
  async ({ hub }) => {
    const w = await world(hub.nest, 'w');
    const cookie = w.cookies.admin;
    const request = { type: 'shutdown', scope: { kind: 'sites', siteIds: [w.otherSiteId] } };
    const p = await hub.go.request('POST', '/api/v1/power-actions/preview', { cookie, body: request });
    const made = await hub.go.request('POST', '/api/v1/power-actions', {
      cookie,
      body: { ...request, confirmDeviceCount: 1, previewToken: p.json.previewToken },
      headers: idem('worker-key-01'),
    });
    expect(made.status).toBe(202);
    await expect
      .poll(
        async () => (await hub.go.request('GET', `/api/v1/power-actions/${made.json.id}`, { cookie })).json.status,
        { timeout: 10_000, interval: 200 },
      )
      .toBe('completed');
    const after = await hub.go.request('GET', `/api/v1/power-actions/${made.json.id}`, { cookie });
    expect(after.json.targets).toMatchObject([{ status: 'failed', reason: 'unbound' }]);
    const done = (await trace(hub.nest, w.orgId)).audit.filter((row) => row.includes('"power.completed"'));
    expect(done.length).toBe(1);
  },
);
