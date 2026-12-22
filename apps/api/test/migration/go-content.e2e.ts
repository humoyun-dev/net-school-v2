import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rm, stat } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { eq, sql } from 'drizzle-orm';
import { expect } from 'vitest';
import type { Db } from '../../src/db/client.ts';
import { commands } from '../../src/db/schema.ts';
import type { TestApp } from '../support/app.ts';
import { setCapabilities, setHeartbeat } from '../support/caps.ts';
import { type DeviceKey, makeDeviceKey, seedDevice, signingInput } from '../support/device.ts';
import { startLesson } from '../support/lesson.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { binary, migration } from './go-message-fixture.ts';

const run = migration.skipIf(!binary);
type Endpoint = Pick<TestApp, 'request' | 'origin' | 'ca'>;
type Step = { label: string; status: number; headers: Record<string, string | null>; body: string };

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g;
// Ikki tashkilotning identifikatorlari, vaqti va muddat soniyalari farq qiladi; baytlarning qolgani aynan bir xil bo'lishi shart.
const scrub = (text: string) =>
  text
    .replace(UUID, '<uuid>')
    .replace(TIME, '<time>')
    .replace(/"remainingSeconds":\d+/g, '"remainingSeconds":<n>')
    .replace(/"(seq|cursor)":"\d+"/g, '"$1":"<n>"'); // voqealar seq'i ikki dunyo uchun umumiy hisoblagichdan

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 7)]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(300, 5)]);
const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]),
  Buffer.alloc(300, 6),
]);
const OCTET = { 'content-type': 'application/octet-stream' };
const SHOWN = [
  'content-type',
  'content-disposition',
  'content-length',
  'accept-ranges',
  'content-range',
  'cache-control',
];

interface Pc {
  id: string;
  key: DeviceKey;
  helper: DeviceKey;
}

// Bitta tashkilot: admin, o'qituvchi, begona o'qituvchi, ikkita xona va qurilmalar.
async function world(app: TestApp, tag: string) {
  const db = app.db.db;
  const { orgId, siteId, otherSiteId } = await seedOrg(db, `Maktab ${tag}`);
  const room = await seedRoom(db, orgId, siteId, '101');
  const outsideRoom = await seedRoom(db, orgId, siteId, '102');
  await seedUser(db, orgId, `${tag}-admin`, [{ role: 'school_admin', siteId: null }]);
  await seedUser(db, orgId, `${tag}-teacher`, [{ role: 'teacher', siteId }], { roomIds: [room] });
  await seedUser(db, orgId, `${tag}-other`, [{ role: 'teacher', siteId }], { roomIds: [outsideRoom] });
  const cookies = {
    admin: await loginAs(app, `${tag}-admin`),
    teacher: await loginAs(app, `${tag}-teacher`),
    other: await loginAs(app, `${tag}-other`),
  };
  const pc = async (hostname: string, roomId: string): Promise<Pc> => {
    const key = makeDeviceKey();
    const helper = makeDeviceKey();
    const id = await seedDevice(db, orgId, siteId, key.publicKey, { roomId, hostname, helperKey: helper });
    await setCapabilities(db, orgId, id, {
      'classroom.files': { state: 'available' },
      'classroom.message': { state: 'available' },
    });
    await setHeartbeat(db, id, Date.now());
    return { id, key, helper };
  };
  const pcs = { a: await pc('pc-10', room), b: await pc('PC-02', room), outside: await pc('pc-out', outsideRoom) };
  return { orgId, siteId, otherSiteId, room, outsideRoom, cookies, pcs };
}
type World = Awaited<ReturnType<typeof world>>;

// Bitta so'rovlar ketma-ketligi; har javob scrub qilinib yozib olinadi.
function recorder(endpoint: Endpoint, w: World, db: Db) {
  const steps: Step[] = [];
  let ts = Date.now();
  const stamp = () => {
    ts = Math.max(ts + 1, Date.now());
    return ts;
  };
  // `sequence` buyruqning global commands.seq'i (qurilma eskirgan buyruqni shu bo'yicha tashlaydi): ikki dunyoda qiymat farq qiladi,
  // shuning uchun u dunyoning o'z buyruqlari ichidagi o'rniga (`#k`) almashtiriladi; DB'da yo'q yoki boshqa tartibdagi qiymat `#-1`/boshqa k beradi.
  const ranked = async (text: string) => {
    if (!text.includes('"sequence":"')) return text;
    const rows = await db
      .select({ seq: commands.seq })
      .from(commands)
      .where(eq(commands.organizationId, w.orgId))
      .orderBy(commands.seq);
    const seqs = rows.map((row) => String(row.seq));
    return text.replace(/"sequence":"(\d+)"/g, (_m, n: string) => `"sequence":"#${seqs.indexOf(n)}"`);
  };
  const record = async (label: string, res: Awaited<ReturnType<Endpoint['request']>>) => {
    const json = (res.headers.get('content-type') ?? '').startsWith('application/json');
    const text = res.bytes.toString('utf8');
    steps.push({
      label,
      status: res.status,
      headers: {
        ...Object.fromEntries(SHOWN.map((h) => [h, res.headers.get(h)])),
        // JSON ETag'i va uzunligi tanadagi identifikatorlar va raqamlarga bog'liq (tana baytlari scrub qilinib solishtiriladi);
        // fayl javoblarida ETag umuman bo'lmasligi shart.
        etag: json ? null : res.headers.get('etag'),
        'content-length': json ? null : res.headers.get('content-length'),
      },
      body: json || res.status === 400 ? await ranked(scrub(text)) : `bin:${res.bytes.length}:${sha(res.bytes)}`,
    });
    return res;
  };
  return {
    steps,
    stamp,
    async as(
      label: string,
      who: keyof World['cookies'] | null,
      method: string,
      path: string,
      init: Parameters<Endpoint['request']>[2] = {},
    ) {
      return record(label, await endpoint.request(method, path, { cookie: who ? w.cookies[who] : undefined, ...init }));
    },
    async dev(
      label: string,
      pc: Pc,
      method: string,
      path: string,
      init: { body?: unknown; raw?: Buffer; helper?: boolean; headers?: Record<string, string> } = {},
    ) {
      const t = stamp();
      const key = init.helper ? pc.helper : pc.key;
      const signed = init.raw ? '' : init.body === undefined ? '' : JSON.stringify(init.body);
      const res = await endpoint.request(method, path, {
        body: init.body,
        raw: init.raw,
        origin: null,
        headers: {
          'x-ns-device-id': pc.id,
          'x-ns-timestamp': String(t),
          'x-ns-signature': key.sign(signingInput(method, path, t, signed)),
          ...(init.helper ? { 'x-ns-signer': 'helper' } : {}),
          ...(init.raw ? OCTET : {}),
          ...init.headers,
        },
      });
      return record(label, res);
    },
  };
}
type Rec = ReturnType<typeof recorder>;

const policySteps = async (r: Rec, w: World) => {
  const site = `siteId=${w.siteId}`;
  const ifm = (n: number | string) => ({ 'if-match': String(n) });
  const base = {
    schemaVersion: 1,
    web: { blocked: ['Game.com', 'https://x.org/', 'game.com'] },
    browser: { managed: true },
  };
  await r.as('baseline empty', 'admin', 'GET', '/api/v1/policies/baseline');
  await r.as('baseline site empty', 'admin', 'GET', `/api/v1/policies/baseline?${site}`);
  await r.as('baseline bad site', 'admin', 'GET', '/api/v1/policies/baseline?siteId=nope');
  await r.as('baseline repeated site', 'admin', 'GET', `/api/v1/policies/baseline?${site}&${site}`);
  await r.as('baseline unknown site', 'admin', 'GET', `/api/v1/policies/baseline?siteId=${randomUUID()}`);
  await r.as('baseline teacher', 'teacher', 'GET', '/api/v1/policies/baseline');
  await r.as('baseline anonymous', null, 'GET', '/api/v1/policies/baseline');
  await r.as('impact', 'admin', 'GET', '/api/v1/policies/baseline/impact');
  await r.as('versions empty', 'admin', 'GET', '/api/v1/policies/baseline/versions');
  await r.as('put no if-match', 'admin', 'PUT', '/api/v1/policies/baseline', { body: base });
  await r.as('put bad if-match', 'admin', 'PUT', '/api/v1/policies/baseline', { body: base, headers: ifm('abc') });
  await r.as('put invalid body', 'admin', 'PUT', '/api/v1/policies/baseline', {
    body: { ...base, extra: 1 },
    headers: ifm(0),
  });
  await r.as('put invalid pattern', 'admin', 'PUT', '/api/v1/policies/baseline', {
    body: { schemaVersion: 1, web: { blocked: ['a b'] } },
    headers: ifm(0),
  });
  await r.as('put teacher', 'teacher', 'PUT', '/api/v1/policies/baseline', { body: base, headers: ifm(0) });
  await r.as('put v1', 'admin', 'PUT', '/api/v1/policies/baseline', { body: base, headers: ifm(0) });
  await r.as('put same', 'admin', 'PUT', '/api/v1/policies/baseline', { body: base, headers: ifm(1) });
  await r.as('put stale', 'admin', 'PUT', '/api/v1/policies/baseline', { body: base, headers: ifm(0) });
  const apps = [{ name: ' Zoom ', publisher: 'O=ZOOM VIDEO COMMUNICATIONS, INC.', product: 'Zoom' }];
  await r.as('put site v1', 'admin', 'PUT', `/api/v1/policies/baseline?${site}`, {
    body: { schemaVersion: 1, web: { blocked: ['a.com'] }, os: { allowedApps: apps, standardUser: true } },
    headers: ifm(0),
  });
  await r.as('baseline org', 'admin', 'GET', '/api/v1/policies/baseline');
  await r.as('baseline site effective', 'admin', 'GET', `/api/v1/policies/baseline?${site}`);
  const block = { schemaVersion: 1, os: { blockAppInstall: true } };
  await r.as('block needs confirm', 'admin', 'PUT', '/api/v1/policies/baseline', { body: block, headers: ifm(1) });
  await r.as('block wrong confirm', 'admin', 'PUT', '/api/v1/policies/baseline?confirmDeviceCount=1', {
    body: block,
    headers: ifm(1),
  });
  await r.as('block bad confirm', 'admin', 'PUT', '/api/v1/policies/baseline?confirmDeviceCount=x', {
    body: block,
    headers: ifm(1),
  });
  await r.as('impact count', 'admin', 'GET', `/api/v1/policies/baseline/impact?${site}`);
  await r.as('block confirmed', 'admin', 'PUT', '/api/v1/policies/baseline?confirmDeviceCount=3', {
    body: block,
    headers: ifm(1),
  });
  const versions = await r.as('versions', 'admin', 'GET', '/api/v1/policies/baseline/versions');
  const first = (versions.json.versions as { id: string; version: number }[]).find((v) => v.version === 1);
  await r.as('restore stale', 'admin', 'POST', `/api/v1/policies/baseline/versions/${first?.id}/restore`, {
    headers: ifm(1),
  });
  await r.as('restore bad if-match', 'admin', 'POST', `/api/v1/policies/baseline/versions/${first?.id}/restore`);
  await r.as('restore unknown', 'admin', 'POST', `/api/v1/policies/baseline/versions/${randomUUID()}/restore`, {
    headers: ifm(2),
  });
  await r.as('restore', 'admin', 'POST', `/api/v1/policies/baseline/versions/${first?.id}/restore`, {
    headers: ifm(2),
  });
  await r.as('status room', 'admin', 'GET', `/api/v1/policies/status?roomId=${w.room}`);
  await r.as('status site', 'admin', 'GET', `/api/v1/policies/status?${site}`);
  await r.as('status none', 'admin', 'GET', '/api/v1/policies/status');
  await r.as('status bad room', 'admin', 'GET', '/api/v1/policies/status?roomId=nope');
  await r.as('status teacher room', 'teacher', 'GET', `/api/v1/policies/status?roomId=${w.room}`);
  await r.as('status other room', 'other', 'GET', `/api/v1/policies/status?roomId=${w.room}`);
};

const wallpaperSteps = async (r: Rec, w: World) => {
  const image = { sha256: sha(JPEG), contentType: 'image/jpeg', size: JPEG.length };
  const put = (label: string, version: number, doc: unknown) =>
    r.as(label, 'admin', 'PUT', `/api/v1/policies/baseline?siteId=${w.otherSiteId}`, {
      body: doc,
      headers: { 'if-match': String(version) },
    });
  await r.as('upload json type', 'admin', 'POST', '/api/v1/policies/wallpaper-image', { body: {} });
  await r.as('upload svg', 'admin', 'POST', '/api/v1/policies/wallpaper-image', {
    raw: Buffer.from('<svg/>'),
    headers: OCTET,
  });
  await r.as('upload empty', 'admin', 'POST', '/api/v1/policies/wallpaper-image', {
    raw: Buffer.alloc(0),
    headers: OCTET,
  });
  await r.as('upload teacher', 'teacher', 'POST', '/api/v1/policies/wallpaper-image', { raw: JPEG, headers: OCTET });
  await r.as('upload bad site', 'admin', 'POST', '/api/v1/policies/wallpaper-image?siteId=nope', {
    raw: JPEG,
    headers: OCTET,
  });
  await put('policy before upload', 0, { schemaVersion: 1, os: { wallpaperImage: image } });
  await r.as('upload', 'admin', 'POST', `/api/v1/policies/wallpaper-image?siteId=${w.otherSiteId}`, {
    raw: JPEG,
    headers: OCTET,
  });
  await r.as('upload again', 'admin', 'POST', `/api/v1/policies/wallpaper-image?siteId=${w.otherSiteId}`, {
    raw: JPEG,
    headers: OCTET,
  });
  await r.as(
    'read before policy',
    'admin',
    'GET',
    `/api/v1/policies/wallpaper-image/${image.sha256}?siteId=${w.otherSiteId}`,
  );
  await put('policy with wrong size', 0, { schemaVersion: 1, os: { wallpaperImage: { ...image, size: 5 } } });
  await put('policy with image', 0, { schemaVersion: 1, os: { wallpaperImage: image, lockWallpaper: true } });
  await r.as('read image', 'admin', 'GET', `/api/v1/policies/wallpaper-image/${image.sha256}?siteId=${w.otherSiteId}`);
  await r.as(
    'read image head',
    'admin',
    'HEAD',
    `/api/v1/policies/wallpaper-image/${image.sha256}?siteId=${w.otherSiteId}`,
  );
  await r.as(
    'read image range',
    'admin',
    'GET',
    `/api/v1/policies/wallpaper-image/${image.sha256}?siteId=${w.otherSiteId}`,
    { headers: { range: 'bytes=0-9' } },
  );
  await r.as('read other site', 'admin', 'GET', `/api/v1/policies/wallpaper-image/${image.sha256}?siteId=${w.siteId}`);
  await r.as('read bad sha', 'admin', 'GET', '/api/v1/policies/wallpaper-image/nothex');
  await r.as('read unknown sha', 'admin', 'GET', `/api/v1/policies/wallpaper-image/${'0'.repeat(64)}`);
  await r.as('read teacher', 'teacher', 'GET', `/api/v1/policies/wallpaper-image/${image.sha256}`);
};

const deviceSteps = async (r: Rec, w: World) => {
  const { a, b, outside } = w.pcs;
  const first = await r.dev('device policy', a, 'GET', '/api/v1/device/policy');
  const helperPolicy = await r.dev('helper policy', a, 'GET', '/api/v1/device/helper/policy', { helper: true });
  await r.dev('helper key on device route', a, 'GET', '/api/v1/device/policy', { helper: true });
  await r.dev('companion key on helper route', a, 'GET', '/api/v1/device/helper/policy');
  const hash: string = first.json.baseline.hash;
  const revision = first.json.baseline.revision;
  const receipt = {
    layer: 'baseline',
    revision,
    hash,
    rules: { 'os.standardUser': { state: 'applied' }, 'web.blocked': { state: 'failed', code: 'denied' } },
  };
  await r.dev('receipt companion', a, 'PUT', '/api/v1/device/policy/receipt', { body: receipt });
  await r.dev('receipt helper', b, 'PUT', '/api/v1/device/helper/policy/receipt', {
    body: { ...receipt, repaired: ['web.blocked'] },
    helper: true,
  });
  await r.dev('receipt invalid', a, 'PUT', '/api/v1/device/policy/receipt', {
    body: { ...receipt, rules: { nope: { state: 'applied' } } },
  });
  await r.dev('receipt invalid layer', a, 'PUT', '/api/v1/device/policy/receipt', { body: { layer: 'x' } });
  await r.dev('receipt older', a, 'PUT', '/api/v1/device/policy/receipt', {
    body: { ...receipt, revision: { org: 0, site: 0 } },
  });
  await r.as('status after receipts', 'admin', 'GET', `/api/v1/policies/status?roomId=${w.room}`);
  await r.dev('policy outside room', outside, 'GET', '/api/v1/device/policy');
  void helperPolicy;
};

const lessonPolicySteps = async (r: Rec, w: World, lessonId: string) => {
  const { a } = w.pcs;
  await r.as('lesson policy put', 'teacher', 'PUT', `/api/v1/lessons/${lessonId}/policy`, {
    body: { schemaVersion: 1, web: { mode: 'allowlist', patterns: ['Docs.example.com'] } },
    headers: { 'if-match': '0' },
  });
  const policy = await r.dev('device policy with lesson', a, 'GET', '/api/v1/device/policy');
  const lesson = policy.json.lesson;
  await r.dev('lesson receipt', a, 'PUT', '/api/v1/device/helper/policy/receipt', {
    helper: true,
    body: {
      layer: 'lesson',
      lessonId: lesson.lessonId,
      version: lesson.version,
      hash: lesson.hash,
      rules: { 'web.lesson': { state: 'applied' } },
    },
  });
  await r.as('status with lesson', 'admin', 'GET', `/api/v1/policies/status?roomId=${w.room}`);
};

const suspensionSteps = async (r: Rec, w: World) => {
  const idem = { 'idempotency-key': `suspend-${randomUUID()}` };
  const body = { scope: { kind: 'rooms', roomIds: [w.room] }, minutes: 30 };
  const created = { ...body, confirmDeviceCount: 2 };
  await r.as('suspend no key', 'admin', 'POST', '/api/v1/policies/app-block-suspensions', { body: created });
  await r.as('suspend invalid', 'admin', 'POST', '/api/v1/policies/app-block-suspensions', {
    body: { ...created, minutes: 0 },
    headers: idem,
  });
  await r.as('suspend teacher', 'teacher', 'POST', '/api/v1/policies/app-block-suspensions', {
    body: created,
    headers: idem,
  });
  await r.as('suspend needs confirm', 'admin', 'POST', '/api/v1/policies/app-block-suspensions', {
    body,
    headers: idem,
  });
  await r.as('suspend unknown room', 'admin', 'POST', '/api/v1/policies/app-block-suspensions', {
    body: { scope: { kind: 'rooms', roomIds: [randomUUID()] }, minutes: 5 },
    headers: idem,
  });
  const made = await r.as('suspend', 'admin', 'POST', '/api/v1/policies/app-block-suspensions', {
    body: created,
    headers: idem,
  });
  await r.as('suspend replay', 'admin', 'POST', '/api/v1/policies/app-block-suspensions', {
    body: created,
    headers: idem,
  });
  await r.as('suspend other body', 'admin', 'POST', '/api/v1/policies/app-block-suspensions', {
    body: { ...created, minutes: 31 },
    headers: idem,
  });
  await r.as('suspend list', 'admin', 'GET', `/api/v1/policies/app-block-suspensions?siteId=${w.siteId}`);
  await r.as('suspend list no site', 'admin', 'GET', '/api/v1/policies/app-block-suspensions');
  await r.dev('helper policy with lease', w.pcs.a, 'GET', '/api/v1/device/helper/policy', { helper: true });
  await r.dev('lock state with lease', w.pcs.a, 'GET', '/api/v1/device/helper/lock-state', { helper: true });
  const id: string = made.json.id;
  await r.as('suspend cancel teacher', 'teacher', 'POST', `/api/v1/policies/app-block-suspensions/${id}/cancel`);
  await r.as('suspend cancel', 'admin', 'POST', `/api/v1/policies/app-block-suspensions/${id}/cancel`);
  await r.as('suspend cancel again', 'admin', 'POST', `/api/v1/policies/app-block-suspensions/${id}/cancel`);
  await r.as(
    'suspend cancel unknown',
    'admin',
    'POST',
    `/api/v1/policies/app-block-suspensions/${randomUUID()}/cancel`,
  );
  await r.as('suspend list after', 'admin', 'GET', `/api/v1/policies/app-block-suspensions?siteId=${w.siteId}`);
};

const fileSteps = async (r: Rec, w: World, lessonId: string, filesDir: string) => {
  const { a, b, outside } = w.pcs;
  const name = "Vazifa (1)'!*+&o‘ q.docx";
  const share = (
    label: string,
    who: keyof World['cookies'],
    n: string,
    raw: Buffer,
    headers: Record<string, string> = OCTET,
  ) => r.as(label, who, 'POST', `/api/v1/lessons/${lessonId}/files?name=${encodeURIComponent(n)}`, { raw, headers });
  const material = Buffer.from('Salom, dars materiali '.repeat(40));
  await share('share json type', 'teacher', name, material, { 'content-type': 'application/json' });
  await share('share empty name', 'teacher', '', material);
  await share('share control name', 'teacher', 'a\u202eb.exe', material);
  await share('share other teacher', 'other', name, material);
  await share('share empty', 'teacher', name, Buffer.alloc(0));
  await share('share too large', 'teacher', name, Buffer.alloc(2 ** 20 + 1, 1));
  await r.as('share no name', 'teacher', 'POST', `/api/v1/lessons/${lessonId}/files`, {
    raw: material,
    headers: OCTET,
  });
  await r.as('share unknown lesson', 'teacher', 'POST', `/api/v1/lessons/${randomUUID()}/files?name=a`, {
    raw: material,
    headers: OCTET,
  });
  const shared = await share('share', 'teacher', name, material);
  const fileId: string = shared.json.id;
  await r.as('list', 'teacher', 'GET', `/api/v1/rooms/${w.room}/lesson-files`);
  await r.as('list other', 'other', 'GET', `/api/v1/rooms/${w.room}/lesson-files`);
  await r.as('list bad room', 'teacher', 'GET', '/api/v1/rooms/nope/lesson-files');
  await r.as('download', 'teacher', 'GET', `/api/v1/lesson-files/${fileId}/content`);
  await r.as('download range', 'teacher', 'GET', `/api/v1/lesson-files/${fileId}/content`, {
    headers: { range: 'bytes=0-9' },
  });
  await r.as('download head', 'teacher', 'HEAD', `/api/v1/lesson-files/${fileId}/content`);
  await r.as('download conditional', 'teacher', 'GET', `/api/v1/lesson-files/${fileId}/content`, {
    headers: { 'if-none-match': '*' },
  });
  await r.as('download other', 'other', 'GET', `/api/v1/lesson-files/${fileId}/content`);
  await r.as('download anonymous', null, 'GET', `/api/v1/lesson-files/${fileId}/content`);
  await r.as('download unknown', 'teacher', 'GET', `/api/v1/lesson-files/${randomUUID()}/content`);
  await r.as('download bad id', 'teacher', 'GET', '/api/v1/lesson-files/nope/content');
  await r.dev('device download', a, 'GET', `/api/v1/device/files/${fileId}`);
  await r.dev('device download outside', outside, 'GET', `/api/v1/device/files/${fileId}`);
  await r.dev('device download unknown', a, 'GET', `/api/v1/device/files/${randomUUID()}`);

  // O'quvchi ishi.
  const work = Buffer.from('o\u2018quvchi ishi '.repeat(30));
  const declare = (label: string, over: Record<string, unknown> = {}, pc = a) =>
    r.dev(label, pc, 'POST', '/api/v1/device/files', {
      body: { lessonId, name: 'ish.zip', size: work.length, sha256: sha(work), ...over },
    });
  await declare('declare invalid', { size: 0 });
  await declare('declare too large', { size: 2 ** 20 + 1 });
  await declare('declare wrong lesson', { lessonId: randomUUID() });
  await declare('declare outside', {}, outside);
  const declared = await declare('declare');
  const workId: string = declared.json.id;
  await declare('declare again');
  const put = (label: string, id: string, raw: Buffer, pc = a, headers: Record<string, string> = {}) =>
    r.dev(label, pc, 'PUT', `/api/v1/device/files/${id}/content`, { raw, headers });
  await put('put wrong size', workId, work.subarray(1));
  await put('put wrong content', workId, Buffer.alloc(work.length, 1));
  await put('put json type', workId, work, a, { 'content-type': 'application/json' });
  await put('put other device', workId, work, b);
  await put('put unknown', randomUUID(), work);
  await put('put', workId, work);
  await put('put again', workId, work);
  await declare('declare ready');
  const second = await declare('declare second', { name: 'ikkinchi.zip' });
  await r.dev('discard bad lesson', a, 'DELETE', `/api/v1/device/files/${second.json.id}?lessonId=nope`);
  await r.dev('discard no lesson', a, 'DELETE', `/api/v1/device/files/${second.json.id}`);
  await r.dev('discard other device', b, 'DELETE', `/api/v1/device/files/${second.json.id}?lessonId=${lessonId}`);
  await r.dev('discard', a, 'DELETE', `/api/v1/device/files/${second.json.id}?lessonId=${lessonId}`);
  await r.dev('discard again', a, 'DELETE', `/api/v1/device/files/${second.json.id}?lessonId=${lessonId}`);
  await r.as('list with work', 'teacher', 'GET', `/api/v1/rooms/${w.room}/lesson-files`);
  await r.as('download work', 'teacher', 'GET', `/api/v1/lesson-files/${workId}/content`);
  await r.dev('device download work', a, 'GET', `/api/v1/device/files/${workId}`);

  // Fayl diskdan yo'qolgan: Nest oqim xatosini 400 `Bad Request` qiladi.
  await rm(join(filesDir, fileId), { force: true });
  await r.as('download missing', 'teacher', 'GET', `/api/v1/lesson-files/${fileId}/content`);
  await r.as('delete other', 'other', 'DELETE', `/api/v1/lesson-files/${fileId}`);
  await r.as('delete', 'teacher', 'DELETE', `/api/v1/lesson-files/${fileId}`);
  await r.as('delete again', 'teacher', 'DELETE', `/api/v1/lesson-files/${fileId}`);
};

const helpSteps = async (r: Rec, w: World, lessonId: string) => {
  const { a, outside } = w.pcs;
  await r.dev('help outside lesson', outside, 'POST', '/api/v1/device/help-request', { body: {} });
  await r.dev('help invalid body', a, 'POST', '/api/v1/device/help-request', { body: { text: 'x' } });
  const raised = await r.dev('help raise', a, 'POST', '/api/v1/device/help-request', { body: {} });
  await r.dev('help raise again', a, 'POST', '/api/v1/device/help-request', { body: {} });
  // Cursorsiz so'rov: ochiq qo'l snapshot'ga tushadi (helprequests.OpenOfLesson Nest bilan bayt-ma-bayt).
  await r.as('help resync open', 'teacher', 'GET', `/api/v1/events?roomId=${w.room}`);
  const id: string = raised.json.id;
  await r.as('help clear other', 'other', 'DELETE', `/api/v1/help-requests/${id}`);
  await r.as('help clear', 'teacher', 'DELETE', `/api/v1/help-requests/${id}`);
  await r.as('help clear again', 'teacher', 'DELETE', `/api/v1/help-requests/${id}`);
  await r.as('help clear unknown', 'teacher', 'DELETE', `/api/v1/help-requests/${randomUUID()}`);
  await r.dev('help raise new', a, 'POST', '/api/v1/device/help-request', { body: {} });
  await r.as('help resync new', 'teacher', 'GET', `/api/v1/events?roomId=${w.room}`);
  await r.dev('help withdraw', a, 'DELETE', '/api/v1/device/help-request');
  await r.dev('help withdraw none', a, 'DELETE', '/api/v1/device/help-request');
  await r.as('help events', 'teacher', 'GET', `/api/v1/events?roomId=${w.room}&after=0`);
  void lessonId;
};

// Boshqa xonaning faol darsi: uning a'zosi A darsining faylini ololmaydi, A darsiga fayl e'lon qilolmaydi, yordam B darsiga tushadi.
const crossLessonSteps = async (r: Rec, w: World, lessonId: string) => {
  const { outside } = w.pcs;
  const material = Buffer.from('boshqa dars materiali');
  const shared = await r.as('cross share', 'teacher', 'POST', `/api/v1/lessons/${lessonId}/files?name=cross.txt`, {
    raw: material,
    headers: OCTET,
  });
  await r.dev('device download from another lesson', outside, 'GET', `/api/v1/device/files/${shared.json.id}`);
  await r.dev('declare from another lesson', outside, 'POST', '/api/v1/device/files', {
    body: { lessonId, name: 'ish.zip', size: material.length, sha256: sha(material) },
  });
  await r.dev('help in another lesson', outside, 'POST', '/api/v1/device/help-request', { body: {} });
};

// Ekran yozuvi: dars + ruxsat (heartbeat grant yaratadi), so'ng oyna vaqti soatlab orqaga suriladi (haqiqiy soat bilan segment tugagan bo'lishi uchun).
const recordingSteps = async (r: Rec, w: World, nest: TestApp, recordingsDir: string) => {
  const { a, b } = w.pcs;
  const lesson = await startLesson(nest, w.cookies.teacher, w.room, { recordingAuthorized: true, title: 'Algebra' });
  expect(lesson.status).toBe(201);
  const lessonId: string = lesson.json.id;
  for (const pc of [a, b])
    await r.dev('heartbeat', pc, 'POST', '/api/v1/device/heartbeat?recording=visible-lesson', { body: {} });
  await nest.db.db.execute(sql`update lessons set started_at = started_at - interval '2 hours' where id = ${lessonId}`);
  await nest.db.db.execute(
    sql`update lesson_devices set joined_at = joined_at - interval '2 hours' where lesson_id = ${lessonId}`,
  );
  await nest.db.db.execute(
    sql`update lesson_recording_grants set starts_at = starts_at - interval '2 hours' where lesson_id = ${lessonId}`,
  );
  const start = new Date(Date.now() - 30 * 60_000).toISOString();
  const seg = (body: Buffer, seq: number, over: Record<string, unknown> = {}) => ({
    lessonId,
    captureMode: 'visible-lesson',
    seq,
    startedAt: start,
    durationMs: 60_000,
    size: body.length,
    sha256: sha(body),
    ...over,
  });
  const declare = (label: string, body: unknown, pc = a) =>
    r.dev(label, pc, 'POST', '/api/v1/device/recordings', { body });
  await declare('declare invalid mode', seg(WEBM, 0, { captureMode: 'hidden' }));
  await declare('declare invalid seq', seg(WEBM, -1));
  await declare('declare too large', seg(WEBM, 0, { size: 2 ** 25 + 1 }));
  await declare('declare future', seg(WEBM, 0, { startedAt: new Date(Date.now() + 60_000).toISOString() }));
  await declare(
    'declare before lesson',
    seg(WEBM, 0, { startedAt: new Date(Date.now() - 4 * 3600_000).toISOString() }),
  );
  await declare('declare outside', seg(WEBM, 0), w.pcs.outside);
  const first = await declare('declare webm', seg(WEBM, 0));
  await declare('declare again', seg(WEBM, 0));
  const second = await declare(
    'declare mp4',
    seg(MP4, 1, { startedAt: new Date(Date.now() - 20 * 60_000).toISOString() }),
    b,
  );
  const put = (label: string, id: string, raw: Buffer, pc = a, headers: Record<string, string> = {}) =>
    r.dev(label, pc, 'PUT', `/api/v1/device/recordings/${id}/content`, { raw, headers });
  await put('put wrong size', first.json.id, WEBM.subarray(1));
  await put('put wrong content', first.json.id, Buffer.alloc(WEBM.length, 9));
  await put('put json type', first.json.id, WEBM, a, { 'content-type': 'application/json' });
  await put('put other device', first.json.id, WEBM, b);
  await put('put unknown', randomUUID(), WEBM);
  await put('put webm', first.json.id, WEBM);
  await put('put webm again', first.json.id, WEBM);
  await put('put mp4', second.json.id, MP4, b);
  await r.as('room list', 'admin', 'GET', `/api/v1/rooms/${w.room}/recordings`);
  await r.as('room list teacher', 'teacher', 'GET', `/api/v1/rooms/${w.room}/recordings`);
  await r.as('room list unknown', 'admin', 'GET', `/api/v1/rooms/${randomUUID()}/recordings`);
  const range = `from=${encodeURIComponent(new Date(Date.now() - 3600_000).toISOString())}&to=${encodeURIComponent(new Date().toISOString())}`;
  await r.as('device list', 'admin', 'GET', `/api/v1/devices/${a.id}/recordings?${range}`);
  await r.as('device list teacher', 'teacher', 'GET', `/api/v1/devices/${a.id}/recordings?${range}`);
  await r.as('device list no range', 'admin', 'GET', `/api/v1/devices/${a.id}/recordings`);
  await r.as(
    'device list reversed',
    'admin',
    'GET',
    `/api/v1/devices/${a.id}/recordings?from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z`,
  );
  await r.as(
    'device list too long',
    'admin',
    'GET',
    `/api/v1/devices/${a.id}/recordings?from=2026-12-01T00:00:00Z&to=2026-12-04T00:00:00Z`,
  );
  await r.as('device list unknown', 'admin', 'GET', `/api/v1/devices/${randomUUID()}/recordings?${range}`);
  await r.as('view webm', 'admin', 'GET', `/api/v1/recordings/${first.json.id}/content`);
  await r.as('view head', 'admin', 'HEAD', `/api/v1/recordings/${first.json.id}/content`);
  await r.as('view range', 'admin', 'GET', `/api/v1/recordings/${first.json.id}/content`, {
    headers: { range: 'bytes=0-9' },
  });
  await r.as('view mp4', 'admin', 'GET', `/api/v1/recordings/${second.json.id}/content`);
  await r.as('view teacher', 'teacher', 'GET', `/api/v1/recordings/${first.json.id}/content`);
  await r.as('view unknown', 'admin', 'GET', `/api/v1/recordings/${randomUUID()}/content`);
  await r.as('view bad id', 'admin', 'GET', '/api/v1/recordings/nope/content');
  await rm(join(recordingsDir, first.json.id), { force: true });
  await r.as('view missing', 'admin', 'GET', `/api/v1/recordings/${first.json.id}/content`);
};

run('Go and Nest answer policies, wallpaper, device policy and suspensions with the same bytes', async ({ hub }) => {
  const worlds = [await world(hub.nest, 'a'), await world(hub.nest, 'b')] as const;
  const nest = recorder(hub.nest, worlds[0], hub.nest.db.db);
  const go = recorder(hub.go, worlds[1], hub.nest.db.db);
  for (const [r, w] of [
    [nest, worlds[0]],
    [go, worlds[1]],
  ] as const) {
    await policySteps(r, w);
    await wallpaperSteps(r, w);
    await deviceSteps(r, w);
    await suspensionSteps(r, w);
  }
  compare(nest.steps, go.steps);
});

migration.extend({ files: { maxBytes: 2 ** 20 } }).skipIf(!binary)(
  'Go and Nest answer lesson files, submissions, help requests and lesson policy with the same bytes',
  async ({ hub }) => {
    const worlds = [await world(hub.nest, 'c'), await world(hub.nest, 'd')] as const;
    const nest = recorder(hub.nest, worlds[0], hub.nest.db.db);
    const go = recorder(hub.go, worlds[1], hub.nest.db.db);
    for (const [r, w] of [
      [nest, worlds[0]],
      [go, worlds[1]],
    ] as const) {
      const lesson = await startLesson(hub.nest, w.cookies.teacher, w.room);
      expect(lesson.status).toBe(201);
      await lessonPolicySteps(r, w, lesson.json.id);
      await fileSteps(r, w, lesson.json.id, hub.dirs.files);
      await helpSteps(r, w, lesson.json.id);
      // Boshqa xonada dars boshlangach (yuqoridagi "outside" qadamlar faol darssiz o'tgan): qurilma boshqa dars a'zosi.
      expect((await startLesson(hub.nest, w.cookies.other, w.outsideRoom)).status).toBe(201);
      await crossLessonSteps(r, w, lesson.json.id);
    }
    // `sequence` niqoblanmaydi, dunyo ichidagi o'ringa (`#k`) aylanadi: kamida bitta javobda uchrashi va ikki serverda bir xil bo'lishi shart.
    expect(JSON.stringify(go.steps)).toMatch(/"sequence\\":\\"#\d+/);
    // `#-1`: DB'da yo'q qiymat; ikkala dunyoda ham bo'lsa taqqoslash buni sezmaydi.
    expect(JSON.stringify([nest.steps, go.steps])).not.toContain('#-1');
    compare(nest.steps, go.steps);
  },
);

migration.extend({ recordings: true }).skipIf(!binary)(
  'Go and Nest answer recording declare, upload, listing and download with the same bytes',
  async ({ hub }) => {
    const worlds = [await world(hub.nest, 'e'), await world(hub.nest, 'f')] as const;
    const nest = recorder(hub.nest, worlds[0], hub.nest.db.db);
    const go = recorder(hub.go, worlds[1], hub.nest.db.db);
    for (const [r, w] of [
      [nest, worlds[0]],
      [go, worlds[1]],
    ] as const) {
      await recordingSteps(r, w, hub.nest, hub.dirs.recordings);
    }
    // Yagona ongli farq: Nest hamma segmentni `.webm` deb nomlaydi, Go MP4 (ISO-BMFF `ftyp`) ni `.mp4`.
    const mp4 = (steps: Step[]) => steps.find((s) => s.label === 'view mp4')?.headers['content-disposition'];
    expect(mp4(nest.steps)).toBe("attachment; filename*=UTF-8''PC-02-Algebra-1.webm");
    expect(mp4(go.steps)).toBe("attachment; filename*=UTF-8''PC-02-Algebra-1.mp4");
    for (const steps of [nest.steps, go.steps]) {
      const step = steps.find((s) => s.label === 'view mp4');
      if (step) step.headers['content-disposition'] = "attachment; filename*=UTF-8''PC-02-Algebra-1.<ext>";
    }
    compare(nest.steps, go.steps);
  },
);

const MIB = 2 ** 20;
const rssKiB = async (pid: number) =>
  Number((await promisify(execFile)('ps', ['-o', 'rss=', '-p', String(pid)])).stdout.trim());

// 200 MiB talaba ishi oqim bilan diskka yoziladi: butun fayl xotiraga olinmaydi (Go jarayoni RSS o'sishi 64 MiB dan kam).
migration.extend({ files: { maxBytes: 250 * MIB, quotaBytes: 1024 * MIB } }).skipIf(!binary)(
  'Go streams a 200 MiB upload to disk without buffering it',
  { timeout: 300_000 },
  async ({ hub }) => {
    const w = await world(hub.nest, 'g');
    const lesson = await startLesson(hub.nest, w.cookies.teacher, w.room);
    expect(lesson.status).toBe(201);
    const go = recorder(hub.go, w, hub.nest.db.db);
    const block = randomBytes(MIB);
    const total = 200 * MIB;
    const hash = createHash('sha256');
    for (let i = 0; i < 200; i++) hash.update(block);
    const declared = await go.dev('declare', w.pcs.a, 'POST', '/api/v1/device/files', {
      body: { lessonId: lesson.json.id, name: 'katta.bin', size: total, sha256: hash.digest('hex') },
    });
    expect(declared.status).toBe(201);
    const pid = hub.go.pid;
    if (!pid) throw new Error('Go jarayoni pid yo‘q');
    const before = await rssKiB(pid);
    let peak = before;
    const sampler = setInterval(() => void rssKiB(pid).then((v) => (peak = Math.max(peak, v))), 100);
    const path = `/api/v1/device/files/${declared.json.id}/content`;
    const t = go.stamp();
    const { port } = new URL(hub.go.origin);
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpsRequest(
        {
          host: '127.0.0.1',
          port,
          servername: 'localhost',
          ca: hub.go.ca,
          method: 'PUT',
          path,
          headers: {
            ...OCTET,
            'content-length': String(total),
            'x-ns-device-id': w.pcs.a.id,
            'x-ns-timestamp': String(t),
            'x-ns-signature': w.pcs.a.key.sign(signingInput('PUT', path, t, '')),
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      pipeline(
        Readable.from(
          (async function* () {
            for (let i = 0; i < 200; i++) yield block;
          })(),
        ),
        req,
      ).catch(reject);
    }).finally(() => clearInterval(sampler));
    expect(status).toBe(204);
    peak = Math.max(peak, await rssKiB(pid));
    const growthMiB = (peak - before) / 1024;
    console.log(
      `Go RSS: ${(before / 1024).toFixed(0)} MiB -> ${(peak / 1024).toFixed(0)} MiB (+${growthMiB.toFixed(1)} MiB)`,
    );
    expect(growthMiB).toBeLessThan(64);
    expect((await stat(join(hub.dirs.files, declared.json.id))).size).toBe(total);
  },
);

function compare(nest: Step[], go: Step[]) {
  expect(go.map((s) => s.label)).toEqual(nest.map((s) => s.label));
  for (const [i, step] of nest.entries()) expect(go[i], step.label).toEqual(step);
}
