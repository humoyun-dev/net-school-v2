import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { eq, sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { WebSocket } from 'ws';
import { auditEvents, events, outbox, remoteSessions } from '../../src/db/schema.ts';
import { MaintenanceWorker } from '../../src/modules/workers/maintenance.worker.ts';
import type { TestApp, TestResponse } from '../support/app.ts';
import { setCapabilities, setHeartbeat } from '../support/caps.ts';
import { TABLES } from '../support/db.ts';
import { seedDevice, signingInput } from '../support/device.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { deviceHost, type HostKey, hostRequest, makeHostKey, writeProfile } from './device-host.ts';
import { lessonsMigration } from './go-lessons.fixture.ts';
import { binary } from './go-message-fixture.ts';

// E06: begona xona, begona sayt, muddati tugagan dars va imzosiz so‘rov rad etiladi, media baytlari bazaga tushmaydi.
// Har rad etishning yonida o‘sha so‘rovning ruxsatli nusxasi (nazorat) turadi: nazorat o‘tmasa, rad etish qo‘riqlangan kodga
// yetmagan bo‘lishi mumkin. Bir xil ssenariy NestJS va Go’da o‘z tashkilotida yuradi, qadamlar oxirida solishtiriladi.

type Hub = {
  nest: TestApp;
  go: Pick<TestApp, 'request' | 'origin' | 'ca'> & { kill(): Promise<void> };
  dirs: { files: string; recordings: string };
  startGateway(env?: Record<string, string>): Promise<Hub['go']>;
};
type Endpoint = Pick<TestApp, 'request' | 'origin' | 'ca'>;
type Call = { method: string; path: string; json?: unknown; raw?: Buffer; type?: string; key?: boolean };
type Auth = { cookie?: string; sig?: Record<string, string> };
type Pc = { id: string; key: HostKey };

// Har media namunasi shu belgini olib yuradi: bazada uning istalgan kodlanishi ko‘rinsa, media bazaga tushgan.
const MARK = 'NSE06MEDIA';
const START_CODE = Buffer.from([0, 0, 0, 1, 0x67]); // H.264 SPS
const media = (...head: (Buffer | number[])[]) =>
  Buffer.concat([...head.map((h) => Buffer.from(h)), Buffer.from(MARK), randomBytes(16), Buffer.from([0xff, 0xd9])]);
const JPEG = () => media([0xff, 0xd8, 0xff, 0xe0]);
const MP4 = media([0, 0, 0, 0x18], Buffer.from('ftypisom'), START_CODE);
const WEBM = media([0x1a, 0x45, 0xdf, 0xa3], START_CODE);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const OCTET = 'application/octet-stream';

// Baytlar DB matnida shu ko‘rinishlarda paydo bo‘lishi mumkin: oddiy matn, hex (bytea ham), base64 (3 siljish), Buffer massivi.
const encodings = (bytes: Buffer) => [
  bytes.toString('hex'),
  ...[0, 1, 2].map((k) =>
    Buffer.concat([Buffer.alloc(k), bytes])
      .toString('base64')
      .slice(Math.ceil((k * 4) / 3), Math.floor(((k + bytes.length) * 4) / 3))
      .toLowerCase(),
  ),
  [...bytes].join(','),
];
const MARK_NEEDLES = [MARK.toLowerCase(), ...encodings(Buffer.from(MARK))];
// Magik naqshlar faqat jsonb maydonlarida qidiriladi (boshqa ustunlardagi tasodifiy hex bilan adashmaslik uchun).
// Har biri hex, base64 (fayl boshidan kodlangan) va Buffer massivi ko‘rinishida: JPEG, H.264 start code, MP4 `ftyp`.
const MAGIC_NEEDLES = [
  ...['ffd8ff', '/9j/', '255,216,255'],
  ...['00000001', 'aaaaaw', '0,0,0,1'],
  ...['ftyp', '66747970', 'z0ex', '102,116,121,112'],
];
// Tasodifiy UUID ichida `ffd8ff` uchrab qolishi mumkin; magik qidiruvdan oldin olib tashlanadi.
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const hits = (text: string, needles: string[]) => {
  const flat = text.replace(/\s/g, '').toLowerCase();
  return needles.filter((n) => flat.includes(n));
};

async function scan(app: TestApp) {
  const query = async (text: string) =>
    ((await app.db.db.execute(sql.raw(text))) as unknown as { rows: Record<string, string>[] }).rows;
  const columns = await query(`select c.table_name t, c.column_name c, c.data_type d from information_schema.columns c
    join information_schema.tables tb using (table_schema, table_name) where c.table_schema = 'public' and tb.table_type = 'BASE TABLE'`);
  const found = new Set<string>();
  for (const table of new Set(columns.map((c) => c.t as string))) {
    const rows = await query(`select x::text v from "${table}" x`);
    for (const { v } of rows) for (const n of hits(v as string, MARK_NEEDLES)) found.add(`${table}: ${n}`);
  }
  for (const { t, c } of columns.filter((c) => c.d === 'jsonb')) {
    for (const { v } of await query(`select "${c}"::text v from "${t}" where "${c}" is not null`)) {
      for (const n of hits((v as string).replace(UUID, ''), MAGIC_NEEDLES)) found.add(`${t}.${c}: ${n}`);
    }
  }
  return { found: [...found].sort() };
}

const upgrade = async (app: Endpoint, path: string, headers: Record<string, string>) => {
  const url = `${app.origin.replace('https:', 'wss:')}${path}`;
  const ws = new WebSocket(url, { family: 4, ca: app.ca, headers });
  ws.on('error', () => {});
  const signal = AbortSignal.timeout(5000);
  const status = await Promise.race([
    once(ws, 'open', { signal }).then(() => 101),
    once(ws, 'unexpected-response', { signal }).then(([, res]) => (res as { statusCode: number }).statusCode),
  ]);
  return { status, ws };
};

const DEVICE_SOCKET = '/api/v1/device/thumbnails';
const listDir = async (dir: string) =>
  Promise.all((await readdir(dir)).sort().map(async (f) => `${f}:${(await stat(join(dir, f))).size}`));

async function scenario(hub: Hub, app: Endpoint, tag: 'n' | 'g', expire: (lessonId: string) => Promise<void>) {
  const { nest, dirs } = hub;
  const db = nest.db.db;
  const run = async (text: ReturnType<typeof sql>) =>
    ((await db.execute(text)) as unknown as { rows: Record<string, string>[] }).rows;

  const { orgId, siteId, otherSiteId } = await seedOrg(db, `E06 ${tag}`);
  const roomA = await seedRoom(db, orgId, siteId, '101');
  const roomB = await seedRoom(db, orgId, siteId, '102');
  const user = async (name: string, role: 'teacher' | 'school_admin', site: string, roomIds: string[] = []) => {
    await seedUser(db, orgId, `${tag}-${name}`, [{ role, siteId: site }], { roomIds });
    return { name, cookie: await loginAs(nest, `${tag}-${name}`) };
  };
  const teacherA = await user('teacher-a', 'teacher', siteId, [roomA]);
  const teacherB = await user('teacher-b', 'teacher', siteId, [roomB]);
  const admin = await user('site-admin', 'school_admin', siteId);
  const otherAdmin = await user('other-site-admin', 'school_admin', otherSiteId);
  const pc = async (hostname: string, roomId: string): Promise<Pc> => {
    const key = makeHostKey();
    const id = await seedDevice(db, orgId, siteId, key.publicKey, { roomId, hostname });
    await setCapabilities(db, orgId, id, {
      'classroom.message': { state: 'available' },
      'classroom.files': { state: 'available' },
      'classroom.overlay': { state: 'available' },
    });
    await setHeartbeat(db, id, Date.now());
    return { id, key };
  };
  const a = await pc('pc-a', roomA);
  const b = await pc('pc-b', roomB);

  let last = 0;
  const stamp = () => {
    last = Math.max(last + 1, Date.now());
    return last;
  };
  // Yuklash (DeviceUploadGuard) bo‘sh tana ustida imzolanadi, qolganlari aynan yuborilgan baytlar ustida.
  const signedBody = (c: Call) =>
    c.type === OCTET ? '' : (c.raw ?? (c.json === undefined ? '' : JSON.stringify(c.json)));
  const sign = (
    who: Pc,
    c: Call,
    over: { key?: HostKey; path?: string; body?: string | Buffer; at?: number } = {},
  ): Record<string, string> => {
    const at = over.at ?? stamp();
    return {
      'x-ns-device-id': who.id,
      'x-ns-timestamp': String(at),
      'x-ns-signature': (over.key ?? who.key).sign(
        signingInput(c.method, over.path ?? c.path, at, over.body ?? signedBody(c)),
      ),
    };
  };
  const dev = (who: Pc, c: Call): Auth => ({ sig: sign(who, c) });

  // audit_events, sessiyalar va (imzo hisoblagichi bor) devices’dan tashqari hamma jadval + diskdagi fayllar.
  const tables = TABLES.split(', ').filter((t) => !['audit_events', 'auth_sessions', 'devices'].includes(t));
  const fingerprint = async (withDevices: boolean) => {
    const names = withDevices ? [...tables, 'devices'] : tables;
    const cols = names.map(
      (t) => `(select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) from ${t} x) as ${t}`,
    );
    const [row] = await run(sql.raw(`select ${cols.join(', ')}`));
    return { ...row, files: await listDir(dirs.files), recordings: await listDir(dirs.recordings) };
  };

  const auditOf = async (corr: string) =>
    (
      await run(sql`select action, target_type, result, site_id from audit_events
        where organization_id = ${orgId} and correlation_id = ${corr}`)
    ).map((r) => `${r.action} ${r.target_type} ${r.result}${r.site_id ? ' site' : ''}`);

  const steps: unknown[] = [];
  let n = 0;
  const step = async (
    label: string,
    auth: Auth,
    c: Call,
    expected: [number, string?],
    unchanged = expected[0] >= 400,
  ): Promise<TestResponse> => {
    const corr = `e06-step-${++n}`;
    const name = `${tag === 'n' ? 'NestJS' : 'Go'}: ${label}`;
    const before = unchanged ? await fingerprint(expected[0] === 401) : undefined;
    const res = await app.request(c.method, c.path, {
      cookie: auth.cookie,
      origin: auth.sig ? null : undefined,
      ...(c.raw ? { raw: c.raw } : { body: c.json }),
      headers: {
        ...(c.type ? { 'content-type': c.type } : {}),
        ...(c.key ? { 'idempotency-key': `k-${randomUUID()}` } : {}),
        ...auth.sig,
        'x-correlation-id': corr,
      },
    });
    const audit = await auditOf(corr);
    const status: [number, string?] = res.json?.error ? [res.status, res.json.error.code] : [res.status];
    expect(status, name).toEqual(expected);
    // Faqat panel foydalanuvchisining 403 rad etishi audit qilinadi; qurilma rad etishlari ikkala serverda ham izsiz.
    const denied = audit.filter((r) => / denied( site)?$/.test(r));
    expect(denied.length, `${name} audit`).toBe(res.status === 403 && auth.cookie ? 1 : 0);
    if (unchanged) {
      expect(audit, `${name} audit`).toEqual(denied);
      expect(await fingerprint(res.status === 401), `${name} iz qoldirdi`).toEqual(before);
    }
    steps.push({ label, status: res.status, error: res.json?.error ?? null, audit });
    return res;
  };

  // Panel yo‘li: imzosiz (sessiyasiz) va begona aktorlar rad etiladi, so‘ng ruxsatli aktorlar o‘tadi.
  const human = async (
    label: string,
    c: Call,
    ok: [number, string?],
    owners = [teacherA],
    refused = [teacherB, otherAdmin],
  ) => {
    await step(`${label}: anonymous`, {}, c, [401, 'unauthenticated']);
    for (const who of refused) await step(`${label}: ${who.name}`, who, c, [403, 'scope_denied']);
    const out: TestResponse[] = [];
    for (const who of owners) out.push(await step(`${label}: ${who.name}`, who, c, ok));
    return out[0] as TestResponse;
  };
  // Qurilma yo‘li: imzosiz 401, B xonasi qurilmasi (berilsa) rad etiladi, o‘z qurilmasi o‘tadi.
  const device = async (label: string, c: Call, own: [number, string?], foreign?: [number, string?]) => {
    await step(`${label}: unsigned`, { sig: {} }, c, [401, 'unauthenticated']);
    if (foreign) await step(`${label}: room B device`, dev(b, c), c, foreign);
    return step(`${label}: own device`, dev(a, c), c, own);
  };
  // Noto‘g‘ri imzo turlari; har biri uchun nazorat — chaqiruvchining keyingi to‘g‘ri imzoli qadami.
  const forged = async (label: string, c: Call) => {
    const bad: [string, Record<string, string>][] = [
      ['another device key', sign(a, c, { key: b.key })],
      ['signature of another path', sign(a, c, { path: `${c.path}?x=1` })],
      ['signature of another body', sign(a, c, { body: '{"x":1}' })],
      ['timestamp too old', sign(a, c, { at: Date.now() - 60_000 })],
      ['timestamp in the future', sign(a, c, { at: Date.now() + 60_000 })],
      ['helper signer header', { ...sign(a, c), 'x-ns-signer': 'helper' }],
    ];
    for (const [name, sig] of bad) await step(`${label}: ${name}`, { sig }, c, [401, 'unauthenticated']);
  };
  const post = (path: string, json: unknown = {}, key = false): Call => ({ method: 'POST', path, json, key });
  const get = (path: string): Call => ({ method: 'GET', path });
  const del = (path: string): Call => ({ method: 'DELETE', path });
  const upload = (method: string, path: string, raw: Buffer): Call => ({ method, path, raw, type: OCTET });
  const thumbnail = (raw: Buffer): Call => ({
    method: 'POST',
    path: '/api/v1/device/thumbnails',
    raw,
    type: 'image/jpeg',
  });
  const message = (lessonId: string, extra: object = {}) =>
    post(`/api/v1/lessons/${lessonId}/commands`, { type: 'message.show', payload: { text: 'salom' }, ...extra }, true);

  // 1. Darslar: begona xonada dars boshlab bo‘lmaydi.
  const startA = post(`/api/v1/rooms/${roomA}/lessons`, { recordingAuthorized: true }, true);
  const lessonA: string = (await human('start lesson', startA, [201])).json.id;
  const lessonB: string = (
    await step('start lesson B', teacherB, post(`/api/v1/rooms/${roomB}/lessons`, {}, true), [201])
  ).json.id;
  await device('heartbeat', post('/api/v1/device/heartbeat?recording=visible-lesson'), [200]);
  // Segment vaqti o‘tmishda bo‘lishi uchun dars va yozuv ruxsati ikki soatga orqaga suriladi.
  await run(sql`update lessons set started_at = started_at - interval '2 hours' where id = ${lessonA}`);
  await run(sql`update lesson_devices set joined_at = joined_at - interval '2 hours' where lesson_id = ${lessonA}`);
  await run(
    sql`update lesson_recording_grants set starts_at = starts_at - interval '2 hours' where lesson_id = ${lessonA}`,
  );

  // 2. Buyruqlar.
  const command: string = (await human('issue command', message(lessonA), [202], [teacherA, admin])).json.id;
  await human('read command', get(`/api/v1/commands/${command}`), [200], [teacherA, admin]);

  // 3. Dars fayllari.
  const filesPath = `/api/v1/lessons/${lessonA}/files?name=dars.mp4`;
  const material: string = (await human('share file', upload('POST', filesPath, MP4), [201])).json.id;
  const kept: string = (await step('share file: site admin', admin, upload('POST', filesPath, MP4), [201])).json.id;
  const declare = (name: string) =>
    post('/api/v1/device/files', { lessonId: lessonA, name, size: WEBM.length, sha256: sha(WEBM) });
  const work: string = (await device('declare file', declare('ish.webm'), [201], [403, 'scope_denied'])).json.id;
  const content = (id: string) => upload('PUT', `/api/v1/device/files/${id}/content`, WEBM);
  await device('upload file', content(work), [204], [403, 'scope_denied']);
  await device('download material', get(`/api/v1/device/files/${material}`), [200], [403, 'scope_denied']);
  const chala: string = (await step('declare to discard', dev(a, declare('chala')), declare('chala'), [201])).json.id;
  await device('discard file', del(`/api/v1/device/files/${chala}?lessonId=${lessonA}`), [204], [403, 'scope_denied']);
  // Dars tugagandan keyin yuklashga urinish uchun chala e’lon.
  const late: string = (await step('declare late file', dev(a, declare('kech')), declare('kech'), [201])).json.id;
  if (tag === 'g' && deviceHost) {
    // Haqiqiy .NET mijoz imzosi (CI’da DeviceHost yig‘ilmaydi): `late` e’loni takrorlanadi (yangi qator yaratmaydi);
    // B qurilmasi rad etiladi, A qurilmasi o‘sha yozuvni oladi.
    for (const [who, http] of [
      [b, 403],
      [a, 201],
    ] as const) {
      const profile = await writeProfile(app, { id: who.id, siteId, key: who.key });
      const reply = await hostRequest(profile, 'POST', '/api/v1/device/files', declare('kech').json);
      await rm(profile, { recursive: true, force: true });
      expect(reply.http, 'DeviceHost').toBe(http);
      if (who === a) expect(reply.body.id).toBe(late);
    }
  }
  await human('download file', get(`/api/v1/lesson-files/${material}/content`), [200], [teacherA, admin]).then((r) =>
    expect(r.bytes).toEqual(MP4),
  );
  // Ro‘yxat yo‘li 403 bermaydi: ko‘ra olmaydigan aktorga bo‘sh ro‘yxat qaytadi.
  const list = get(`/api/v1/rooms/${roomA}/lesson-files`);
  await step('list files: anonymous', {}, list, [401, 'unauthenticated']);
  for (const who of [teacherB, otherAdmin]) {
    const res = await step(`list files: ${who.name}`, who, list, [200], true);
    expect(res.json).toEqual({ lessonId: null, files: [] });
  }
  expect((await step('list files: teacher-a', teacherA, list, [200])).json.files.length).toBeGreaterThan(0);
  await human('delete file', del(`/api/v1/lesson-files/${material}`), [204]);

  // 4. Ekran yozuvi: e’lon va yuklash qurilmada, ko‘rish faqat shu sayt adminida.
  const startedAt = new Date(Date.now() - 30 * 60_000).toISOString();
  const segment = (seq: number, raw: Buffer, durationMs = 60_000) =>
    post('/api/v1/device/recordings', {
      lessonId: lessonA,
      captureMode: 'visible-lesson',
      seq,
      startedAt,
      durationMs,
      size: raw.length,
      sha256: sha(raw),
    });
  const first: string = (await device('declare recording', segment(0, WEBM), [201], [403, 'scope_denied'])).json.id;
  const firstPut = upload('PUT', `/api/v1/device/recordings/${first}/content`, WEBM);
  await forged('upload recording', firstPut);
  await device('upload recording', firstPut, [204], [403, 'scope_denied']);
  const second: string = (await step('declare second segment', dev(a, segment(1, MP4)), segment(1, MP4), [201])).json
    .id;
  const range = `from=${encodeURIComponent(new Date(Date.now() - 3_600_000).toISOString())}&to=${encodeURIComponent(new Date().toISOString())}`;
  const notAdmin = [teacherA, teacherB, otherAdmin];
  const viewRecording = get(`/api/v1/recordings/${first}/content`);
  await human('room recordings', get(`/api/v1/rooms/${roomA}/recordings`), [200], [admin], notAdmin);
  await human('device recordings', get(`/api/v1/devices/${a.id}/recordings?${range}`), [200], [admin], notAdmin);
  expect((await human('view recording', viewRecording, [200], [admin], notAdmin)).bytes).toEqual(WEBM);

  // 5. Miniatura (POST va WS) va namoyish.
  const posted = JPEG();
  await device('post frame', thumbnail(posted), [204]);
  const frameA = get(`/api/v1/lessons/${lessonA}/devices/${a.id}/thumbnail`);
  expect((await human('read frame', frameA, [200], [teacherA, admin])).bytes).toEqual(posted);
  const socket = (who: Pc, key?: HostKey) => sign(who, get('/api/v1/device/thumbnails'), { key });
  for (const [name, headers] of [
    ['unsigned', {}],
    ['another device key', socket(a, b.key)],
  ] as const) {
    const refused = await upgrade(app, DEVICE_SOCKET, headers);
    refused.ws.terminate();
    expect(refused.status, `${tag} WS ${name}`).toBe(401);
    steps.push({ label: `WS ${name}`, status: refused.status });
  }
  const accepted = await upgrade(app, DEVICE_SOCKET, socket(a));
  expect(accepted.status, `${tag} WS own device`).toBe(101);
  const streamed = JPEG();
  await delay(450); // hub 400 ms dan tez kelgan kadrni tashlaydi
  accepted.ws.send(streamed);
  await expect
    .poll(async () => (await app.request('GET', frameA.path, { cookie: admin.cookie })).bytes, { timeout: 3000 })
    .toEqual(streamed);
  // Soket ochiq qoladi: dars tugagach hub undan kadr qabul qilmasligi tekshiriladi.

  // Ekranlar oqimi (panel WS’i): jonli kadrlar begona aktorga ochilmaydi. Xona oqimi faqat shu sayt adminida.
  // NestJS upgrade rad etishida x-correlation-id olinmaydi, shuning uchun audit tashkilotning `denied` soni bilan tekshiriladi.
  const deniedRows = async () => {
    const [row] = await run(
      sql`select count(*) as n from audit_events where organization_id = ${orgId} and result = 'denied'`,
    );
    return Number(row?.n);
  };
  const streams = [
    ['room', `/api/v1/rooms/${roomA}/thumbnails/stream`, [teacherA, teacherB, otherAdmin], [admin]],
    ['lesson', `/api/v1/lessons/${lessonA}/thumbnails/stream`, [teacherB, otherAdmin], [teacherA, admin]],
  ] as const;
  for (const [kind, path, refused, allowed] of streams) {
    const cases = [
      [undefined, 401],
      ...refused.map((who) => [who, 403] as const),
      ...allowed.map((who) => [who, 101] as const),
    ] as const;
    for (const [who, expected] of cases) {
      const before = await deniedRows();
      const conn = await upgrade(app, path, { origin: app.origin, ...(who ? { cookie: who.cookie } : {}) });
      conn.ws.terminate();
      const label = `${kind} screen stream: ${who?.name ?? 'anonymous'}`;
      expect(conn.status, `${tag} ${label}`).toBe(expected);
      const audited = (await deniedRows()) - before;
      expect(audited, `${tag} ${label} audit`).toBe(expected === 403 ? 1 : 0);
      steps.push({ label, status: conn.status, audited });
    }
  }

  const show = `/api/v1/lessons/${lessonA}/show`;
  const showId: string = (await human('start show', post(show), [200])).json.showId;
  await device('watch show', get('/api/v1/device/show'), [200], [409, 'conflict']);
  const watchStatus = await device('show status', get('/api/v1/device/show/status'), [200], [409, 'conflict']);
  expect(watchStatus.json).toEqual({ lessonId: lessonA, showId });
  expect(watchStatus.headers.get('cache-control')).toBe('no-store');
  await human('renew show', { method: 'POST', path: `${show}/renew?showId=${showId}` }, [204]);
  await human('stop show', del(`${show}?showId=${showId}`), [204]);

  // 6. Kvitansiya va buyruqlar kanali.
  const pull = get('/api/v1/device/commands');
  await step('pull: unsigned', { sig: {} }, pull, [401, 'unauthenticated']);
  const foreignPull = await step('pull: room B device', dev(b, pull), pull, [200]);
  expect(foreignPull.json.commands).toEqual([]);
  const ownPull = await step('pull: own device', dev(a, pull), pull, [200]);
  expect(ownPull.json.commands.map((c: { commandId: string }) => c.commandId)).toContain(command);
  const receipt = (id: string, status: string) => post(`/api/v1/device/commands/${id}/receipt`, { status });
  const ack = receipt(command, 'acknowledged');
  await forged('receipt', ack);
  await step('receipt: unsigned', { sig: {} }, ack, [401, 'unauthenticated']);
  await step('receipt: room B device', dev(b, ack), ack, [409, 'conflict']);
  const signedAck = dev(a, ack);
  await step('receipt: own device', signedAck, ack, [204]);
  await step('receipt: replayed', signedAck, ack, [401, 'unauthenticated']);
  // Dars tugashida ochiq qoladigan (bekor qilinadigan) buyruq.
  const open: string = (await step('issue second command', teacherA, message(lessonA), [202])).json.id;

  // 7. Masofaviy sessiya (MeshCentral’siz hub: ruxsat darvozasidan o‘tgan so‘rov 409 capability_unavailable oladi).
  const remoteOpen = post(`/api/v1/lessons/${lessonA}/remote-sessions`, { deviceId: a.id, mode: 'view' }, true);
  await human('open remote session', remoteOpen, [409, 'capability_unavailable']);
  const byDevice = post(`/api/v1/devices/${a.id}/remote-sessions`, { mode: 'control' }, true);
  await human('open device session', byDevice, [409, 'capability_unavailable'], [admin], notAdmin);
  const [owner] = await run(sql`select id from users where username = ${`${tag}-teacher-a`}`);
  const [session] = await db
    .insert(remoteSessions)
    .values({
      organizationId: orgId,
      siteId,
      roomId: roomA,
      lessonId: lessonA,
      deviceId: a.id,
      actorUserId: owner?.id as string,
      mode: 'view',
      status: 'active',
      openedAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    .returning();
  const sessionPath = `/api/v1/remote-sessions/${session?.id}`;
  await human('read session', get(sessionPath), [200], [teacherA, admin]);
  await human('renew session', post(`${sessionPath}/renew`), [409, 'conflict']);
  await human('session ticket', post(`${sessionPath}/ticket`), [409, 'conflict']);
  await human('close session', del(sessionPath), [204]);

  // 8. Yordam so‘rovi.
  const raise = post('/api/v1/device/help-request');
  const help: string = (await device('raise help', raise, [200])).json.id;
  const withdraw = del('/api/v1/device/help-request');
  await step('withdraw help: unsigned', { sig: {} }, withdraw, [401, 'unauthenticated']);
  // B qurilmasining bekor qilishi 204, lekin A ning so‘rovi ochiq qoladi.
  await step('withdraw help: room B device', dev(b, withdraw), withdraw, [204], true);
  await human('clear help', del(`/api/v1/help-requests/${help}`), [204]);
  await step('raise help again', dev(a, raise), raise, [200]);
  await step('withdraw help: own device', dev(a, withdraw), withdraw, [204]);
  // 204 o‘zi hech narsani isbotlamaydi: o‘z qurilmasining bekor qilishi so‘rovni haqiqatan yopgan.
  const [pending] = await run(
    sql`select count(*) as n from help_requests where device_id = ${a.id} and cleared_at is null`,
  );
  expect(Number(pending?.n)).toBe(0);

  // 9. B o‘qituvchisi o‘z darsida A xonasi qurilmasini nishonga ololmaydi.
  const frameB = JPEG();
  await step('room B frame', dev(b, thumbnail(frameB)), thumbnail(frameB), [204]);
  const cross = async (label: string, c: (id: string) => Call, refused: [number, string], ok: [number, string?]) => {
    await step(`${label}: room A device`, teacherB, c(a.id), refused);
    return step(`${label}: own device`, teacherB, c(b.id), ok);
  };
  await cross('target command', (id) => message(lessonB, { targetDeviceIds: [id] }), [403, 'scope_denied'], [202]);
  await cross(
    'target session',
    (id) => post(`/api/v1/lessons/${lessonB}/remote-sessions`, { deviceId: id, mode: 'view' }, true),
    [403, 'scope_denied'],
    [409, 'capability_unavailable'],
  );
  await cross(
    'target frame',
    (id) => get(`/api/v1/lessons/${lessonB}/devices/${id}/thumbnail`),
    [403, 'scope_denied'],
    [200],
  );
  await cross(
    'target presenter',
    (id) => post(`/api/v1/lessons/${lessonB}/show`, { deviceId: id }),
    [409, 'conflict'],
    [200],
  );

  // 10. Muddati o‘tgan, lekin hali `active` dars: ishchi yopguncha ikkala server ham amalni qabul qiladi (ma’lum chegara,
  // runbook’da). Qiymatlar qat’iy: xulq o‘zgarsa sinov va runbook birga yangilanadi.
  await run(sql`update lessons set scheduled_end_at = now() - interval '10 minutes' where id = ${lessonA}`);
  // Yozuvda muddat darhol kuchga kiradi: rejalashtirilgan tugashdan oshgan segment rad etiladi.
  const beyond = segment(2, WEBM, 25 * 60_000);
  await step('overdue: recording beyond the end', dev(a, beyond), beyond, [403, 'scope_denied']);
  await delay(450);
  const overdueFrame = thumbnail(JPEG());
  for (const [label, auth, c, expected] of [
    ['command', teacherA, message(lessonA), [202]],
    ['show', teacherA, post(show), [200]],
    ['file share', teacherA, upload('POST', filesPath, MP4), [201]],
    // MeshCentral’siz hub: 409 capability_unavailable — dars va ruxsat tekshiruvlaridan o‘tgan (yopilgan darsda 409 conflict).
    ['remote session', teacherA, remoteOpen, [409, 'capability_unavailable']],
    ['frame', dev(a, overdueFrame), overdueFrame, [204]],
    ['file declare', dev(a, declare('muddat')), declare('muddat'), [201]],
    ['help', dev(a, raise), raise, [200]],
  ] as [string, Auth, Call, [number, string?]][]) {
    await step(`overdue: ${label}`, auth, c, expected);
  }

  // 11. Dars muddati tugab yopilgan (har server o‘z ishchisi bilan).
  await expire(lessonA);
  const [ended] = await run(sql`select status, end_reason from lessons where id = ${lessonA}`);
  expect(ended).toEqual({ status: 'ended', end_reason: 'timeout' });
  const conflict: [number, string] = [409, 'conflict'];
  const denied: [number, string] = [403, 'scope_denied'];
  await step('expired: command', teacherA, message(lessonA), conflict);
  await step('expired: show', teacherA, post(show), conflict);
  await step('expired: file share', teacherA, upload('POST', filesPath, MP4), conflict);
  await step('expired: remote session', teacherA, remoteOpen, conflict);
  await step('expired: frame read', teacherA, frameA, denied);
  await step('expired: command history stays readable', teacherA, get(`/api/v1/commands/${command}`), [200]);
  await step('expired: recording stays viewable', admin, viewRecording, [200]);
  await delay(450);
  const expiredFrame = thumbnail(JPEG());
  await step('expired device: frame', dev(a, expiredFrame), expiredFrame, conflict);
  const closed = await upgrade(app, DEVICE_SOCKET, socket(a));
  closed.ws.terminate();
  expect(closed.status, `${tag} WS expired`).toBe(409);
  // Darsda ochilgan soket: hub a’zolikni 5 s da bir qayta tekshiradi va keyingi kadrda uni yopadi.
  await delay(5000);
  const dropped = once(accepted.ws, 'close', { signal: AbortSignal.timeout(5000) }).then(
    ([code]) => code as number,
    () => 'still open',
  );
  accepted.ws.send(JPEG());
  expect(await dropped, `${tag} open socket after the lesson ended`).toBe(4409);
  for (const [label, c, expected] of [
    ['file declare', declare('tugagan'), denied],
    ['file upload', content(late), denied],
    ['material download', get(`/api/v1/device/files/${kept}`), denied],
    ['file discard', del(`/api/v1/device/files/${late}?lessonId=${lessonA}`), denied],
    ['recording beyond the end', beyond, denied],
    ['receipt', receipt(open, 'succeeded'), conflict],
    ['show', get('/api/v1/device/show'), conflict],
    ['help', raise, conflict],
    // Nazorat: qurilmaning o‘zi haqiqiy (imzo o‘tadi) va dars ichida yozilgan segmentlar kech yuklanadi.
    ['heartbeat', post('/api/v1/device/heartbeat'), [200]],
    ['recording inside the lesson', segment(3, WEBM), [201]],
    ['late segment upload', upload('PUT', `/api/v1/device/recordings/${second}/content`, MP4), [204]],
  ] as [string, Call, [number, string?]][]) {
    await step(`expired device: ${label}`, dev(a, c), c, expected);
  }
  expect((await step('expired device: pull', dev(a, pull), pull, [200])).json.commands).toEqual([]);
  await step('lesson B is still active', teacherB, message(lessonB), [202]);

  // Media hubga haqiqatan yetgan: aks holda bazani tekshirishning ma’nosi yo‘q.
  expect(await readFile(join(dirs.recordings, second))).toEqual(MP4);
  expect(await readFile(join(dirs.files, work))).toEqual(WEBM);
  return { orgId, steps, teacherA, teacherB, command };
}

lessonsMigration.extend({ files: { maxBytes: 2 ** 20 } }).skipIf(!binary)(
  'Go refuses foreign rooms, expired lessons and unsigned requests like Nest and stores no media bytes in the database',
  { timeout: 240_000 },
  async ({ hub }) => {
    const { nest, go } = hub;
    const db = nest.db.db;
    const nestWorld = await scenario(hub, nest, 'n', async () => {
      await nest.get<MaintenanceWorker>(MaintenanceWorker).tick(Date.now());
    });
    const goWorld = await scenario(hub, go, 'g', async (lessonId) => {
      const worker = await hub.startGateway({ HUB_WORKERS_OWNER: 'go' });
      await expect
        .poll(
          async () =>
            (
              (await db.execute(sql`select status from lessons where id = ${lessonId}`)) as unknown as {
                rows: { status: string }[];
              }
            ).rows[0]?.status,
          { timeout: 10_000 },
        )
        .toBe('ended');
      await worker.kill();
    });
    expect(goWorld.steps).toEqual(nestWorld.steps);

    // Hub qayta ishga tushishi audit qatorlarini ko‘paytirmaydi ham, yo‘qotmaydi ham; yangi nusxa audit yozishda davom etadi.
    const auditCount = async () => (await db.select({ id: auditEvents.id }).from(auditEvents)).length;
    const before = await auditCount();
    expect(before).toBeGreaterThan(0);
    await go.kill();
    const restarted = await hub.startGateway();
    expect(await auditCount()).toBe(before);
    const read = `/api/v1/commands/${goWorld.command}`;
    expect((await restarted.request('GET', read, { cookie: goWorld.teacherB.cookie })).status).toBe(403);
    expect(await auditCount()).toBe(before + 1);
    expect((await restarted.request('GET', read, { cookie: goWorld.teacherA.cookie })).status).toBe(200);
    expect(await auditCount()).toBe(before + 1);

    // Bazada media baytlari yo‘q; Go yozgan qatorlar bor (bo‘sh jadvalda topilmaslik hech narsani isbotlamaydi).
    expect((await scan(nest)).found).toEqual([]);
    for (const table of [outbox, auditEvents, events]) {
      expect((await db.select().from(table).where(eq(table.organizationId, goWorld.orgId))).length).toBeGreaterThan(0);
    }
    // Skanerning o‘zi ishlashi: uchala jadvalga media har kodlanishda ataylab yoziladi va har naqsh topilishi shart.
    const annexB = media(START_CODE);
    const planted = {
      text: [MARK, 'ftypisom'],
      ...Object.fromEntries(
        Object.entries({ jpeg: JPEG(), mp4: MP4, annexB }).map(([k, v]) => [
          k,
          [v.toString('hex'), v.toString('base64'), v.toJSON()],
        ]),
      ),
    };
    const organizationId = goWorld.orgId;
    const [seeded] = await db.select().from(events).where(eq(events.organizationId, organizationId)).limit(1);
    const { siteId, roomId } = seeded as typeof events.$inferSelect;
    const at = new Date();
    await db.insert(events).values({ organizationId, siteId, roomId, type: 'e06.canary', data: planted, at });
    await db
      .insert(outbox)
      .values({ organizationId, topic: 'e06.canary', payload: planted, createdAt: at, nextAttemptAt: at });
    await db.insert(auditEvents).values({
      organizationId,
      actorUserId: null,
      action: 'e06.canary',
      result: 'failed',
      correlationId: 'e06-canary',
      details: planted,
    });
    const { found } = await scan(nest);
    for (const [table, column] of [
      ['events', 'data'],
      ['outbox', 'payload'],
      ['audit_events', 'details'],
    ]) {
      expect(found).toEqual(expect.arrayContaining(MAGIC_NEEDLES.map((n) => `${table}.${column}: ${n}`)));
      const mark = found.filter((f) => f.startsWith(`${table}: `)).map((f) => f.slice(`${table}: `.length));
      expect(mark).toEqual(
        expect.arrayContaining([MARK_NEEDLES[0], Buffer.from(MARK).toString('hex'), [...Buffer.from(MARK)].join(',')]),
      );
      expect(MARK_NEEDLES.slice(2, 5).filter((n) => mark.includes(n)).length, `${table} base64`).toBeGreaterThan(0);
    }
  },
);
