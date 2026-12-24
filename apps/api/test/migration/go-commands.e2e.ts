import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { eq, gt, inArray, sql } from 'drizzle-orm';
import pg from 'pg';
import { expect } from 'vitest';
import {
  auditEvents,
  commandReceipts,
  commands,
  commandTargets,
  events,
  helpRequests,
  idempotencyKeys,
  lessonDevices,
  lessons,
  outbox,
} from '../../src/db/schema.ts';
import type { TestApp } from '../support/app.ts';
import { setCapabilities, setHeartbeat } from '../support/caps.ts';
import { type DeviceKey, deviceRequest, makeDeviceKey, seedDevice } from '../support/device.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { binary, migration } from './go-message-fixture.ts';
import { sockets } from './go-message-sockets.ts';
import { parity } from './parity.ts';

const run = migration.skipIf(!binary);
const key = () => `k-${randomUUID()}`;
const tooLarge = 'a'.repeat(65_537);
const ALL = { 'classroom.message': { state: 'available' }, 'classroom.overlay': { state: 'available' } };
type Case = Parameters<typeof parity>[1][number];
type Endpoint = Pick<TestApp, 'request' | 'origin'>;
type Pc = { id: string; key: DeviceKey };

const get = (name: string, path: string, cookie: string | undefined, expectStatus: number, headers?: Case['headers']) =>
  ({ name, method: 'GET', path, cookie, expectStatus, headers }) satisfies Case;
const send = (
  name: string,
  path: string,
  cookie: string | undefined,
  body: unknown,
  expectStatus: number,
  headers?: Case['headers'],
  origin?: string | null,
) => ({ name, method: 'POST', path, cookie, body, expectStatus, headers, origin }) satisfies Case;

async function pc(
  db: TestApp['db']['db'],
  orgId: string,
  siteId: string,
  roomId: string,
  opts: { caps?: object | null; online?: boolean } = {},
) {
  const deviceKey = makeDeviceKey();
  const id = await seedDevice(db, orgId, siteId, deviceKey.publicKey, { roomId });
  if (opts.caps !== null) await setCapabilities(db, orgId, id, (opts.caps ?? ALL) as Record<string, { state: string }>);
  await setHeartbeat(db, id, opts.online === false ? Date.now() - 31_000 : Date.now());
  return { id, key: deviceKey };
}

// Sinf: xona r1 (o‘qituvchi va hamkasb), r2 (boshqa o‘qituvchi), r3/r4 (o‘qituvchining bo‘sh xonalari), begona tashkilot.
async function classroom(app: TestApp) {
  const db = app.db.db;
  const a = await seedOrg(db, 'A');
  const b = await seedOrg(db, 'B');
  const [r1, r2, r3, r4] = [
    await seedRoom(db, a.orgId, a.siteId, '101'),
    await seedRoom(db, a.orgId, a.siteId, '102'),
    await seedRoom(db, a.orgId, a.siteId, '103'),
    await seedRoom(db, a.orgId, a.siteId, '104'),
  ];
  const teacher = [{ role: 'teacher' as const, siteId: a.siteId }];
  await seedUser(db, a.orgId, 'teacher', teacher, { roomIds: [r1, r3, r4] });
  await seedUser(db, a.orgId, 'peer', teacher, { roomIds: [r1] });
  await seedUser(db, a.orgId, 'other', teacher, { roomIds: [r2] });
  await seedUser(db, a.orgId, 'admin', [{ role: 'school_admin', siteId: null }]);
  await seedUser(db, a.orgId, 'student', [{ role: 'student', siteId: a.siteId }]);
  await seedUser(db, a.orgId, 'reset', teacher, { roomIds: [r1], mustChangePassword: true });
  await seedUser(db, b.orgId, 'foreign', [{ role: 'school_admin', siteId: null }]);
  const cookies = {
    teacher: await loginAs(app, 'teacher'),
    peer: await loginAs(app, 'peer'),
    other: await loginAs(app, 'other'),
    admin: await loginAs(app, 'admin'),
    student: await loginAs(app, 'student'),
    reset: await loginAs(app, 'reset'),
    foreign: await loginAs(app, 'foreign'),
  };
  return { ...a, r1, r2, r3, r4, cookies };
}

const start = async (app: TestApp, cookie: string, room: string) => {
  const res = await app.request('POST', `/api/v1/rooms/${room}/lessons`, {
    cookie,
    body: {},
    headers: { 'idempotency-key': key() },
  });
  expect(res.status).toBe(201);
  return res.json.id as string;
};

// Xato bilan tugaydigan buyruqlar, o‘qishlar va saqlangan javob (replay) ikkala serverda bayt-ma-bayt bir xil.
run('Go and Nest answer command issue, reads, validation and denials with identical bytes', async ({ hub }) => {
  const { nest } = hub;
  const db = nest.db.db;
  const c = await classroom(nest);
  const k = c.cookies;
  const stranger = randomUUID();
  const ready = await pc(db, c.orgId, c.siteId, c.r1);
  const offline = await pc(db, c.orgId, c.siteId, c.r1, { online: false });
  const incapable = await pc(db, c.orgId, c.siteId, c.r1, { caps: null });
  const outside = await pc(db, c.orgId, c.siteId, c.r2);
  const lesson = await start(nest, k.teacher, c.r1);
  const ended = await start(nest, k.teacher, c.r3);
  expect(
    (
      await nest.request('POST', `/api/v1/lessons/${ended}/end`, {
        cookie: k.teacher,
        body: {},
        headers: { 'idempotency-key': key() },
      })
    ).status,
  ).toBe(200);
  const empty = await start(nest, k.teacher, c.r4);
  const issuedKey = key();
  const message = { type: 'message.show', payload: { text: 'Salom <&> 😀' }, targetDeviceIds: [ready.id] };
  const issued = await nest.request('POST', `/api/v1/lessons/${lesson}/commands`, {
    cookie: k.teacher,
    body: message,
    headers: { 'idempotency-key': issuedKey },
  });
  expect(issued.status).toBe(202);
  const command: string = issued.json.id;
  const path = `/api/v1/lessons/${lesson}/commands`;
  const idem = (value = key()) => ({ 'idempotency-key': value });
  const lock = { type: 'overlay.lock', payload: {} };
  const cases: Case[] = [
    // POST /lessons/:lessonId/commands — kalit, tana, ruxsat va holat tartibi
    send('issue: no key', path, k.teacher, lock, 400),
    send('issue: bad key', path, k.teacher, lock, 400, idem('short')),
    send('issue: key beats body', path, k.teacher, { type: 'shell' }, 400),
    send('issue: no body', path, k.teacher, undefined, 400, idem()),
    send('issue: array body', path, k.teacher, '[]', 400, idem()),
    send('issue: null body', path, k.teacher, 'null', 400, idem()),
    send('issue: malformed JSON', path, k.teacher, '{', 400, idem()),
    send('issue: oversized', path, k.teacher, tooLarge, 413, idem()),
    send('issue: unknown type', path, k.teacher, { type: 'shell', payload: { command: 'rm' } }, 400, idem()),
    send('issue: hub-only type', path, k.teacher, { type: 'file.deliver', payload: {} }, 400, idem()),
    send('issue: no payload', path, k.teacher, { type: 'overlay.unlock' }, 400, idem()),
    send('issue: null payload', path, k.teacher, { type: 'overlay.unlock', payload: null }, 400, idem()),
    send('issue: extra key', path, k.teacher, { ...lock, extra: 1 }, 400, idem()),
    send('issue: message without text', path, k.teacher, { type: 'message.show', payload: {} }, 400, idem()),
    send('issue: empty text', path, k.teacher, { type: 'message.show', payload: { text: '' } }, 400, idem()),
    send(
      'issue: 501 chars',
      path,
      k.teacher,
      { type: 'message.show', payload: { text: 'x'.repeat(501) } },
      400,
      idem(),
    ),
    send(
      'issue: 501 astral',
      path,
      k.teacher,
      { type: 'message.show', payload: { text: '😀'.repeat(501) } },
      400,
      idem(),
    ),
    send('issue: number text', path, k.teacher, { type: 'message.show', payload: { text: 5 } }, 400, idem()),
    send(
      'issue: extra payload key',
      path,
      k.teacher,
      { type: 'message.show', payload: { text: 'a', x: 1 } },
      400,
      idem(),
    ),
    send(
      'issue: lock 201 chars',
      path,
      k.teacher,
      { type: 'overlay.lock', payload: { message: 'x'.repeat(201) } },
      400,
      idem(),
    ),
    send(
      'issue: lock null message',
      path,
      k.teacher,
      { type: 'overlay.lock', payload: { message: null } },
      400,
      idem(),
    ),
    send('issue: unlock with payload', path, k.teacher, { type: 'overlay.unlock', payload: { x: 1 } }, 400, idem()),
    send('issue: empty targets', path, k.teacher, { ...lock, targetDeviceIds: [] }, 400, idem()),
    send(
      'issue: 201 targets',
      path,
      k.teacher,
      { ...lock, targetDeviceIds: Array.from({ length: 201 }, () => randomUUID()) },
      400,
      idem(),
    ),
    send('issue: duplicate target', path, k.teacher, { ...lock, targetDeviceIds: [ready.id, ready.id] }, 400, idem()),
    send('issue: bad target', path, k.teacher, { ...lock, targetDeviceIds: ['nope'] }, 400, idem()),
    send('issue: number target', path, k.teacher, { ...lock, targetDeviceIds: [5] }, 400, idem()),
    send('issue: null targets', path, k.teacher, { ...lock, targetDeviceIds: null }, 400, idem()),
    send('issue: ttl 9', path, k.teacher, { ...lock, ttlSeconds: 9 }, 400, idem()),
    send('issue: ttl 601', path, k.teacher, { ...lock, ttlSeconds: 601 }, 400, idem()),
    send('issue: ttl 10.5', path, k.teacher, '{"type":"overlay.lock","payload":{},"ttlSeconds":10.5}', 400, idem()),
    send('issue: ttl string', path, k.teacher, { ...lock, ttlSeconds: '10' }, 400, idem()),
    send('issue: ttl null', path, k.teacher, { ...lock, ttlSeconds: null }, 400, idem()),
    send(
      'issue: validation beats scope',
      `/api/v1/lessons/${stranger}/commands`,
      k.student,
      { type: 'x' },
      400,
      idem(),
    ),
    send(
      'issue: 500 astral passes to scope',
      path,
      k.student,
      { type: 'message.show', payload: { text: '😀'.repeat(500) } },
      403,
      idem(),
    ),
    send(
      'issue: ttl 1e1 passes to scope',
      path,
      k.student,
      '{"type":"overlay.lock","payload":{},"ttlSeconds":1e1}',
      403,
      idem(),
    ),
    send('issue: student', path, k.student, lock, 403, idem()),
    send('issue: peer is not the owner', path, k.peer, lock, 403, idem()),
    send('issue: other teacher', path, k.other, lock, 403, idem()),
    send('issue: foreign', path, k.foreign, lock, 403, idem()),
    send('issue: unknown lesson', `/api/v1/lessons/${stranger}/commands`, k.admin, lock, 403, idem()),
    send('issue: malformed lesson', '/api/v1/lessons/nope/commands', k.admin, lock, 403, idem()),
    send(
      'issue: target outside lesson',
      path,
      k.teacher,
      { ...lock, targetDeviceIds: [ready.id, outside.id] },
      403,
      idem(),
    ),
    send(
      'issue: upper-case target',
      path,
      k.teacher,
      { ...lock, targetDeviceIds: [ready.id.toUpperCase()] },
      403,
      idem(),
    ),
    send('issue: no Origin', path, k.teacher, lock, 403, idem(), null),
    send('issue: foreign Origin', path, k.teacher, lock, 403, idem(), 'https://evil.example'),
    send('issue: no cookie', path, undefined, lock, 401, idem()),
    send('issue: password change', path, k.reset, lock, 403, idem()),
    send('issue: ended lesson', `/api/v1/lessons/${ended}/commands`, k.teacher, lock, 409, idem()),
    send(
      'issue: ended lesson unlock',
      `/api/v1/lessons/${ended}/commands`,
      k.teacher,
      { type: 'overlay.unlock', payload: {} },
      409,
      idem(),
    ),
    send('issue: offline target', path, k.teacher, { ...lock, targetDeviceIds: [offline.id] }, 503, idem()),
    send('issue: incapable target', path, k.teacher, { ...lock, targetDeviceIds: [incapable.id] }, 409, idem()),
    send('issue: no members', `/api/v1/lessons/${empty}/commands`, k.teacher, lock, 409, idem()),
    // Nest bo‘sh nishon ro‘yxatini insert qilib drizzle xatosini oladi: ikkala server 500 va hech narsa yozilmaydi.
    send(
      'issue: unlock without members',
      `/api/v1/lessons/${empty}/commands`,
      k.teacher,
      { type: 'overlay.unlock', payload: {} },
      500,
      idem(),
    ),
    send('issue: replay', path, k.teacher, message, 202, idem(issuedKey)),
    send(
      'issue: key reused with another body',
      path,
      k.teacher,
      { ...message, payload: { text: 'Boshqa' } },
      409,
      idem(issuedKey),
    ),
    // GET /commands/:commandId
    get('read: owner', `/api/v1/commands/${command}`, k.teacher, 200),
    get('read: peer', `/api/v1/commands/${command}`, k.peer, 200),
    get('read: admin', `/api/v1/commands/${command}`, k.admin, 200),
    get('read: upper-case id', `/api/v1/commands/${command.toUpperCase()}`, k.teacher, 200),
    get('read: conditional', `/api/v1/commands/${command}`, k.teacher, 304, { 'if-none-match': '*' }),
    get('read: other teacher', `/api/v1/commands/${command}`, k.other, 403),
    get('read: student', `/api/v1/commands/${command}`, k.student, 403),
    get('read: foreign', `/api/v1/commands/${command}`, k.foreign, 403),
    get('read: unknown', `/api/v1/commands/${stranger}`, k.admin, 403),
    get('read: malformed', '/api/v1/commands/not-a-uuid', k.teacher, 403),
    get('read: no cookie', `/api/v1/commands/${command}`, undefined, 401),
    get('read: password change', `/api/v1/commands/${command}`, k.reset, 403),
    // Qurilma yo‘llari: imzosiz so‘rov
    get('pull: no signature', '/api/v1/device/commands', undefined, 401),
    get('pull: cookie is not a signature', '/api/v1/device/commands?wait=5', k.teacher, 401),
    send(
      'receipt: no signature',
      `/api/v1/device/commands/${command}/receipt`,
      undefined,
      { status: 'acknowledged' },
      401,
    ),
    send('receipt: bad JSON before signature', `/api/v1/device/commands/${command}/receipt`, undefined, '{', 400),
  ];
  await parity(hub, cases);

  expect(await db.select({ id: commands.id }).from(commands)).toEqual([{ id: command }]);
  // Har rad etish ikkala serverda bir xil audit yozdi: action, nishon turi/id, sayt va aktor bo‘yicha juft-juft.
  const denied = await db.select().from(auditEvents).where(eq(auditEvents.result, 'denied'));
  const groups = new Map<string, number>();
  for (const a of denied) {
    const shape = JSON.stringify([a.action, a.targetType, a.targetId, a.siteId, a.actorUserId, a.correlationId]);
    groups.set(shape, (groups.get(shape) ?? 0) + 1);
  }
  expect([...groups].filter(([, n]) => n % 2 !== 0)).toEqual([]);
  expect(new Set(denied.map((a) => a.targetType))).toEqual(new Set(['lesson', 'device', 'command']));
  expect(denied.some((a) => a.siteId === null) && denied.some((a) => a.siteId !== null)).toBe(true);
  expect(denied.length).toBeGreaterThanOrEqual(2 * 14);
});

// Qurilma so‘rovlari har serverga alohida vaqt belgisi bilan boradi: imzolangan javoblar shu yerda solishtiriladi.
run('Go and Nest answer signed device pulls and receipts alike', async ({ hub }) => {
  const db = hub.nest.db.db;
  const c = await classroom(hub.nest);
  const d = await pc(db, c.orgId, c.siteId, c.r1);
  await start(hub.nest, c.cookies.teacher, c.r1);
  let ts = Date.now();
  const signed = (endpoint: Endpoint, method: string, path: string, body?: unknown) => {
    ts = Math.max(ts + 1, Date.now());
    return deviceRequest(endpoint, d.key, d.id, method, path, body, ts);
  };
  const stranger = randomUUID();
  for (const [name, method, path, body] of [
    ['wait 26', 'GET', '/api/v1/device/commands?wait=26'],
    ['wait -1', 'GET', '/api/v1/device/commands?wait=-1'],
    ['wait 1.5', 'GET', '/api/v1/device/commands?wait=1.5'],
    ['wait text', 'GET', '/api/v1/device/commands?wait=abc'],
    ['wait repeated', 'GET', '/api/v1/device/commands?wait=0&wait=0'],
    ['wait empty', 'GET', '/api/v1/device/commands?wait='],
    ['wait hex zero', 'GET', '/api/v1/device/commands?wait=0x0'],
    ['wait[] is another key', 'GET', '/api/v1/device/commands?wait[]=99'],
    ['nothing queued', 'GET', '/api/v1/device/commands'],
    ['receipt: unknown command', 'POST', `/api/v1/device/commands/${stranger}/receipt`, { status: 'succeeded' }],
    ['receipt: malformed id', 'POST', '/api/v1/device/commands/nope/receipt', { status: 'succeeded' }],
    ['receipt: bad status', 'POST', `/api/v1/device/commands/${stranger}/receipt`, { status: 'done' }],
    ['receipt: failed without reason', 'POST', `/api/v1/device/commands/${stranger}/receipt`, { status: 'failed' }],
    [
      'receipt: reason on success',
      'POST',
      `/api/v1/device/commands/${stranger}/receipt`,
      { status: 'succeeded', reason: 'error' },
    ],
    ['receipt: no body', 'POST', `/api/v1/device/commands/${stranger}/receipt`],
  ] as const) {
    const [fromNest, fromGo] = [await signed(hub.nest, method, path, body), await signed(hub.go, method, path, body)];
    // Xato konvertidagi correlationId har so‘rovda tasodifiy: ETag faqat muvaffaqiyatli javobda solishtiriladi.
    const view = (r: typeof fromNest) => [
      r.status,
      r.bytes.toString().replace(/"correlationId":"[^"]*"/, '"correlationId":"x"'),
      r.status === 200 ? r.headers.get('etag') : null,
      r.headers.get('content-type'),
    ];
    expect(view(fromGo), name).toEqual(view(fromNest));
  }
});

// biome-ignore lint/suspicious/noExplicitAny: test javoblarini erkin o'qish uchun
type Reply = { status: number; headers: Headers; bytes: Buffer; json: any };
const UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const TIME_RE = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g;

// Ikkala ssenariy bir xil tartibda yuradi: id va seq birinchi uchragan tartibida raqamlanadi.
class Names {
  readonly #map = new Map<string, string>();
  readonly #seq = new Map<string, string>();
  set(id: string, name: string) {
    this.#map.set(id.toLowerCase(), name);
  }
  register(id: string, kind: string) {
    if (!this.#map.has(id))
      this.#map.set(id, `${kind}${[...this.#map.values()].filter((v) => v.startsWith(kind)).length + 1}`);
  }
  seq(value: string | number) {
    const v = String(value);
    if (!this.#seq.has(v)) this.#seq.set(v, `SEQ${this.#seq.size + 1}`);
    return this.#seq.get(v) as string;
  }
  text(value: unknown): string {
    const out = typeof value === 'string' ? value : JSON.stringify(value);
    return (
      out
        .replace(/"(sequence|overlaySeq)":"?(\d+)"?/g, (_, k: string, n: string) => `"${k}":"${this.seq(n)}"`)
        .replace(UUID_RE, (id) => this.#map.get(id.toLowerCase()) ?? 'ID?')
        .replace(TIME_RE, 'TS')
        .replace(/scenario-(nest|go)/g, 'CORRELATION')
        // Qurilma id'lari tasodifiy: UUID tartibidagi ro'yxatlar nom bo'yicha saralanadi (tartibning o'zi `record` da tekshiriladi).
        .replace(
          /"deviceIds":\[([^\]]*)\]/g,
          (_, items: string) => `"deviceIds":[${items.split(',').sort().join(',')}]`,
        )
        .replace(
          /"targets":\[(\{[^\]]*\})\]/g,
          (_, items: string) =>
            `"targets":[${items
              .split('},{')
              .map((x) => x.replace(/^\{|\}$/g, ''))
              .sort()
              .map((x) => `{${x}}`)
              .join(',')}]`,
        )
    );
  }
}

// Bir xil buyruq ssenariysi NestJS yoki Go orqali: javoblar (maydon tartibi bilan) va bazadagi oqibatlar solishtiriladi.
async function scenario(
  who: 'nest' | 'go',
  hub: { nest: TestApp; go: Endpoint },
  c: Awaited<ReturnType<typeof classroom>>,
) {
  const endpoint = hub[who];
  const db = hub.nest.db.db;
  const names = new Names();
  const correlationId = `scenario-${who}`;
  const steps: { name: string; status: number; cacheControl: string | null; body: string }[] = [];
  const room = await seedRoom(db, c.orgId, c.siteId, `ssenariy-${who}`);
  for (const username of ['teacher', 'peer']) {
    const [row] = (
      (await db.execute(sql`select id from users where username = ${username}`)) as unknown as {
        rows: { id: string }[];
      }
    ).rows;
    await db.execute(
      sql`insert into room_memberships (organization_id, room_id, user_id) values (${c.orgId}, ${room}, ${row?.id})`,
    );
    names.set(row?.id as string, username.toUpperCase());
  }
  const devicesOf: Record<string, Pc> = {
    D1: await pc(db, c.orgId, c.siteId, room),
    D2: await pc(db, c.orgId, c.siteId, room, { caps: { 'classroom.message': { state: 'available' } } }),
    D3: await pc(db, c.orgId, c.siteId, room, { online: false }),
    D4: await pc(db, c.orgId, c.siteId, room, { caps: { 'classroom.overlay': { state: 'requires_permission' } } }),
  };
  for (const [label, d] of Object.entries(devicesOf)) names.set(d.id, label);
  names.set(room, 'ROOM');
  names.set(c.orgId, 'ORG');
  names.set(c.siteId, 'SITE');
  const [mark] = await db.select({ id: outbox.id }).from(outbox).orderBy(sql`id desc`).limit(1);

  const record = (name: string, res: Reply) => {
    const text = res.bytes.toString('utf8');
    for (const list of [res.json?.deviceIds, res.json?.targets?.map((x: { deviceId: string }) => x.deviceId)]) {
      if (Array.isArray(list)) expect(list, `${name}: UUID tartibida`).toEqual([...list].sort());
    }
    for (const id of text.match(UUID_RE) ?? []) names.register(id.toLowerCase(), 'COMMAND');
    steps.push({ name, status: res.status, cacheControl: res.headers.get('cache-control'), body: names.text(text) });
    return res;
  };
  const call = async (
    name: string,
    method: string,
    path: string,
    cookie: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    record(
      name,
      (await endpoint.request(method, path, {
        cookie,
        body,
        headers: { 'x-correlation-id': correlationId, ...headers },
      })) as Reply,
    );
  let ts = Date.now();
  const asDevice = async (name: string, label: string, method: string, path: string, body?: unknown) => {
    ts = Math.max(ts + 1, Date.now());
    const d = devicesOf[label] as Pc;
    return record(name, (await deviceRequest(endpoint, d.key, d.id, method, path, body, ts)) as Reply);
  };
  const idem = (k: string) => ({ 'idempotency-key': `${k}-${who}-0000` });
  const t = c.cookies.teacher;

  const started = await call('start', 'POST', `/api/v1/rooms/${room}/lessons`, t, {}, idem('start'));
  const lesson: string = started.json.id;
  names.set(lesson, 'LESSON');
  const issue = `/api/v1/lessons/${lesson}/commands`;
  const msg = { type: 'message.show', payload: { text: 'Salom <&> \u2028 😀' } };
  const m = await call('message all', 'POST', issue, t, msg, idem('m'));
  await call('message replay', 'POST', issue, t, msg, idem('m'));
  await call('message replay with another body', 'POST', issue, t, { ...msg, payload: { text: 'x' } }, idem('m'));
  const lock = {
    type: 'overlay.lock',
    payload: { message: 'Diqqat' },
    targetDeviceIds: [devicesOf.D1?.id, devicesOf.D2?.id].sort(),
    ttlSeconds: 30,
  };
  const l = await call('lock subset', 'POST', issue, t, lock, idem('l'));
  const u = await call('unlock all', 'POST', issue, t, { type: 'overlay.unlock', payload: {} }, idem('u'));
  await call('read message as peer', 'GET', `/api/v1/commands/${m.json.id}`, c.cookies.peer);
  await call('read lock', 'GET', `/api/v1/commands/${l.json.id}`, t);
  await asDevice('D1 pull', 'D1', 'GET', '/api/v1/device/commands?wait=0');
  await asDevice('D1 pull again', 'D1', 'GET', '/api/v1/device/commands?wait=0');
  const receipt = (id: string) => `/api/v1/device/commands/${id}/receipt`;
  await asDevice('D1 ack message', 'D1', 'POST', receipt(m.json.id), { status: 'acknowledged' });
  await asDevice('D1 ack message again', 'D1', 'POST', receipt(m.json.id), { status: 'acknowledged' });
  await asDevice('D1 message done', 'D1', 'POST', receipt(m.json.id), { status: 'succeeded' });
  await asDevice('D1 message failed after done', 'D1', 'POST', receipt(m.json.id), {
    status: 'failed',
    reason: 'error',
  });
  await asDevice('D1 lock failed', 'D1', 'POST', receipt(l.json.id), {
    status: 'failed',
    reason: 'permission_required',
  });
  await asDevice('D1 unlock done', 'D1', 'POST', receipt(u.json.id), { status: 'succeeded' });
  await asDevice('D1 pull after receipts', 'D1', 'GET', '/api/v1/device/commands?wait=0');
  await asDevice('D2 pull', 'D2', 'GET', '/api/v1/device/commands');
  await asDevice('D3 pull', 'D3', 'GET', '/api/v1/device/commands');
  await asDevice('D4 receipt on failed target', 'D4', 'POST', receipt(m.json.id), { status: 'succeeded' });
  await asDevice('D2 receipt on another target', 'D2', 'POST', receipt(l.json.id), { status: 'acknowledged' });
  await call('read message after receipts', 'GET', `/api/v1/commands/${m.json.id}`, t);
  await call('end', 'POST', `/api/v1/lessons/${lesson}/end`, t, {}, idem('end'));
  await asDevice('D2 receipt after end', 'D2', 'POST', receipt(m.json.id), { status: 'succeeded' });
  await asDevice('D3 pull after end', 'D3', 'GET', '/api/v1/device/commands');
  await call('read unlock after end', 'GET', `/api/v1/commands/${u.json.id}`, t);
  await call('message after end', 'POST', issue, t, msg, idem('late'));

  const drop = <T extends Record<string, unknown>>(rows: T[], ...keys: string[]) =>
    rows.map((row) => names.text(Object.fromEntries(Object.entries(row).filter(([k]) => !keys.includes(k))))).sort();
  const commandRows = await db.select().from(commands).where(eq(commands.lessonId, lesson));
  const ids = commandRows.map((r) => r.id);
  return {
    steps,
    shot: {
      commands: drop(commandRows, 'seq', 'issuedAt', 'expiresAt'),
      expiry: commandRows.map((r) => (r.expiresAt.getTime() - r.issuedAt.getTime()) / 1000).sort(),
      targets: drop(
        await db.select().from(commandTargets).where(inArray(commandTargets.commandId, ids)),
        'updatedAt',
        'sentAt',
        'acknowledgedAt',
        'finishedAt',
      ),
      receipts: drop(
        await db.select().from(commandReceipts).where(inArray(commandReceipts.commandId, ids)),
        'id',
        'receivedAt',
      ),
      overlay: drop(
        await db.select().from(lessonDevices).where(eq(lessonDevices.lessonId, lesson)),
        'joinedAt',
        'releasedAt',
      ),
      events: drop(await db.select().from(events).where(eq(events.roomId, room)), 'seq', 'at'),
      outbox: drop(
        await db
          .select()
          .from(outbox)
          .where(gt(outbox.id, mark?.id ?? 0)),
        'id',
        'createdAt',
        'nextAttemptAt',
      ).filter((r) => !r.includes('ID?')),
      audit: drop(
        await db.select().from(auditEvents).where(eq(auditEvents.correlationId, correlationId)),
        'id',
        'at',
        'correlationId',
      ),
      keys: (
        await db
          .select()
          .from(idempotencyKeys)
          .where(sql`${idempotencyKeys.key} like ${`%-${who}-0000`}`)
      )
        .map((r) => [r.scope.replace(UUID_RE, 'ID'), r.responseStatus])
        .sort(),
    },
  };
}

run('Go and Nest leave the same responses and database effects through a command lifecycle', async ({ hub }) => {
  const c = await classroom(hub.nest);
  const nest = await scenario('nest', hub, c);
  const go = await scenario('go', hub, c);
  expect(go.steps.map((s) => s.name)).toEqual(nest.steps.map((s) => s.name));
  for (const [i, step] of nest.steps.entries()) expect(go.steps[i], step.name).toEqual(step);
  expect(go.shot).toEqual(nest.shot);
  // O‘zimiz ham kutganimizni tekshiramiz (ikkala server bir xil xato qilmasin).
  const statuses = Object.fromEntries(nest.steps.map((s) => [s.name, s.status]));
  expect(statuses).toMatchObject({
    'message all': 202,
    'message replay': 202,
    'message replay with another body': 409,
    'lock subset': 202,
    'D1 pull': 200,
    'D1 message failed after done': 409,
    'D1 unlock done': 204,
    'D4 receipt on failed target': 409,
    'D2 receipt on another target': 409,
    'D2 receipt after end': 409,
    'message after end': 409,
  });
  const pulled = nest.steps.find((s) => s.name === 'D1 pull')?.body ?? '';
  expect(pulled.match(/"commandId"/g)).toHaveLength(3);
  expect(nest.shot.expiry).toEqual([30, 60, 60]);
  expect(nest.shot.receipts.length).toBeGreaterThanOrEqual(4);
  expect(nest.shot.events.length).toBeGreaterThanOrEqual(10);
  expect(nest.shot.outbox.length).toBeGreaterThanOrEqual(10);
});

// C04: takroriy so‘rov bir marta bajariladi — bir xil kalit bilan parallel uchta POST bitta buyruq va bir xil javob beradi.
run('three concurrent POSTs with one Idempotency-Key create one command on both servers', async ({ hub }) => {
  const db = hub.nest.db.db;
  const c = await classroom(hub.nest);
  await pc(db, c.orgId, c.siteId, c.r1);
  const lesson = await start(hub.nest, c.cookies.teacher, c.r1);
  const body = { type: 'message.show', payload: { text: 'Bir marta' } };
  const shapes = async (endpoint: Endpoint) => {
    const k = key();
    const replies = await Promise.all(
      [1, 2, 3].map(() =>
        endpoint.request('POST', `/api/v1/lessons/${lesson}/commands`, {
          cookie: c.cookies.teacher,
          body,
          headers: { 'idempotency-key': k },
        }),
      ),
    );
    const ids = new Set(replies.map((r) => r.json.id));
    expect(ids.size).toBe(1);
    expect(replies.map((r) => r.status)).toEqual([202, 202, 202]);
    for (const r of replies) expect(r.json).toEqual(replies[0]?.json);
    const [id] = ids;
    expect(await db.select({ id: commands.id }).from(commands).where(eq(commands.id, id))).toHaveLength(1);
    const names = new Names();
    names.set(id, 'COMMAND');
    return replies.map((r) => names.text(r.bytes.toString())).sort();
  };
  const [fromNest, fromGo] = [await shapes(hub.nest), await shapes(hub.go)];
  expect(fromGo).toEqual(fromNest);
  // G‘olib javobi Nest view tartibida, qolgan ikkitasi jsonb’dan o‘qilgan nusxa.
  expect(new Set(fromGo).size).toBe(2);
  expect(await db.select({ id: commands.id }).from(commands)).toHaveLength(2);
});

// C04: bekor qilingan tranzaksiya xabar yubormaydi — outbox qatori ham, ishchini uyg‘otadigan ishora ham yo‘q.
run('a rolled back command leaves no outbox row and no outbox signal', async ({ hub }) => {
  const db = hub.nest.db.db;
  const c = await classroom(hub.nest);
  await pc(db, c.orgId, c.siteId, c.r1);
  const lesson = await start(hub.nest, c.cookies.teacher, c.r1);
  const listener = new pg.Client({ connectionString: hub.nest.db.databaseUrl });
  await listener.connect();
  const seen: string[] = [];
  let flushed = 0;
  listener.on('notification', ({ channel }) => {
    if (channel === 'ns_outbox') seen.push(channel);
    if (channel === 'ns_test_flush') flushed++;
  });
  await listener.query('LISTEN ns_outbox; LISTEN ns_test_flush');
  const flush = async () => {
    const before = flushed;
    await db.execute(sql`select pg_notify('ns_test_flush', '')`);
    await expect.poll(() => flushed).toBe(before + 1);
  };
  try {
    await flush();
    const [mark] = await db.select({ id: sql<number>`coalesce(max(${outbox.id}), 0)::int` }).from(outbox);
    seen.length = 0;
    // Audit — tranzaksiyadagi oxirgi yozuv: outbox qatorlari undan oldin yozilgan, rollback ularni ham olib ketadi.
    await db.execute(
      sql`alter table audit_events add constraint fixture_block_issue check (action <> 'command.issue') not valid`,
    );
    const k = key();
    const body = { type: 'overlay.lock', payload: {} };
    const post = () =>
      hub.go.request('POST', `/api/v1/lessons/${lesson}/commands`, {
        cookie: c.cookies.teacher,
        body,
        headers: { 'idempotency-key': k },
      });
    try {
      const failed = await post();
      expect(failed.status).toBe(500);
      expect(failed.json.error.code).toBe('internal');
    } finally {
      await db.execute(sql`alter table audit_events drop constraint fixture_block_issue`);
    }
    await flush();
    expect(seen).toEqual([]);
    expect(
      await db
        .select()
        .from(outbox)
        .where(gt(outbox.id, mark?.id ?? 0)),
    ).toEqual([]);
    expect(await db.select().from(commands)).toEqual([]);
    expect(await db.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, k))).toEqual([]);
    // Kalit saqlanmagan: qayta urinish bajariladi va commit bitta ishora beradi.
    const retried = await post();
    expect(retried.status).toBe(202);
    await flush();
    expect(seen).toEqual(['ns_outbox']);
    expect(
      (
        await db
          .select()
          .from(outbox)
          .where(gt(outbox.id, mark?.id ?? 0))
      )
        .map((r) => r.topic)
        .sort(),
    ).toEqual(['notify.devices', 'notify.rooms']);
  } finally {
    await listener.end();
  }
});

// Long-poll: kutuvchi boshqa Go nusxasida turgan bo‘lsa ham commit ishorasi bilan uyg‘onadi; hubning 10 soniyalik
// taymautlari 25 soniyagacha kutishni kesmaydi.
run(
  'a long-poll on one Go hub wakes on a command issued through another and outlives the 10 s timeouts',
  async ({ hub }) => {
    const db = hub.nest.db.db;
    const c = await classroom(hub.nest);
    const d = await pc(db, c.orgId, c.siteId, c.r1);
    const lesson = await start(hub.nest, c.cookies.teacher, c.r1);
    const second = await hub.startGateway();
    let ts = Date.now();
    const pull = (endpoint: Endpoint, wait: number) => {
      ts = Math.max(ts + 1, Date.now());
      return deviceRequest(endpoint, d.key, d.id, 'GET', `/api/v1/device/commands?wait=${wait}`, undefined, ts);
    };
    const waiting = pull(hub.go, 15);
    await delay(300);
    const issued = await second.request('POST', `/api/v1/lessons/${lesson}/commands`, {
      cookie: c.cookies.teacher,
      body: { type: 'overlay.lock', payload: {} },
      headers: { 'idempotency-key': key() },
    });
    expect(issued.status).toBe(202);
    const started = Date.now();
    const res = await waiting;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(res.json.commands.map((x: { commandId: string }) => x.commandId)).toEqual([issued.json.id]);
    // Ack: navbat bo‘sh, kutish 10 soniyadan uzoq va bo‘sh javob bilan tugaydi.
    ts = Math.max(ts + 1, Date.now());
    const ack = await deviceRequest(
      hub.go,
      d.key,
      d.id,
      'POST',
      `/api/v1/device/commands/${issued.json.id}/receipt`,
      { status: 'succeeded' },
      ts,
    );
    expect(ack.status).toBe(204);
    // Kechikkan ishora (NOTIFY yoki LISTEN qayta ulanishi) kutuvchini bir marta erta, bo‘sh javob bilan uyg‘otishi mumkin:
    // kompyuter darhol qayta so‘raydi, shuning uchun sinov ham.
    let waited = 0;
    for (let i = 0; i < 3 && waited < 10_900; i++) {
      const idle = Date.now();
      const empty = await pull(second, 11);
      expect([empty.status, empty.json]).toEqual([200, { commands: [] }]);
      waited = Date.now() - idle;
    }
    expect(waited).toBeGreaterThanOrEqual(10_900);
  },
  30_000,
);

// Review Focus 1 (C04): ikki Go nusxasi va HUB_WORKERS_OWNER=go bilan ishlayotgan Nest bitta outbox qatorini bir marta
// yetkazadi. Qulfni bitta jarayon ushlaydi, u o‘lsa ikkinchisi davom etadi.
migration.extend({ workersGo: true }).skipIf(!binary)(
  'two Go hubs and Nest with HUB_WORKERS_OWNER=go deliver each outbox row exactly once',
  async ({ hub }) => {
    const db = hub.nest.db.db;
    const { orgId } = await seedOrg(db);
    const listener = new pg.Client({ connectionString: hub.nest.db.databaseUrl });
    await listener.connect();
    const seen: string[] = [];
    listener.on('notification', ({ channel, payload }) => {
      if (channel === 'ns_notify_devices') seen.push(payload ?? '');
    });
    await listener.query('LISTEN ns_notify_devices');
    // Qulf egalari (backend pid) shu bazada: pg_locks klaster bo‘yicha umumiy.
    const holderPids = async () =>
      (
        (await db.execute(sql`select pid from pg_locks where locktype = 'advisory' and granted and objsubid = 1
          and database = (select oid from pg_database where datname = current_database())
          and objid::bigint = (hashtext('netschool.worker.outbox')::bigint & 4294967295)
          and classid::bigint = ((hashtext('netschool.worker.outbox')::bigint >> 32) & 4294967295)`)) as unknown as {
          rows: { pid: number }[];
        }
      ).rows.map((r) => r.pid);
    const deliver = async (count: number) => {
      const ids: string[] = Array.from({ length: count }, () => randomUUID());
      const rows = await db
        .insert(outbox)
        .values(
          ids.map((id) => ({
            organizationId: orgId,
            topic: 'notify.devices',
            payload: { deviceIds: [id] },
            createdAt: new Date(),
            nextAttemptAt: new Date(),
          })),
        )
        .returning({ id: outbox.id });
      const rowIds = rows.map((r) => r.id);
      await expect
        .poll(
          async () =>
            (await db.select().from(outbox).where(inArray(outbox.id, rowIds))).every((r) => r.processedAt !== null),
          { timeout: 5000 },
        )
        .toBe(true);
      await expect.poll(() => ids.every((id) => seen.includes(id)), { timeout: 2000 }).toBe(true);
      const processed = await db.select().from(outbox).where(inArray(outbox.id, rowIds));
      expect(processed.map((r) => r.attempts)).toEqual(rowIds.map(() => 1));
      return ids;
    };
    try {
      // Birinchi Go qulfni oladi, ikkinchisi keyin ishga tushadi va zaxirada turadi.
      await expect.poll(async () => (await holderPids()).length, { timeout: 5000 }).toBe(1);
      const [firstHolder] = await holderPids();
      const second = await hub.startGateway();
      const parked = await db
        .insert(outbox)
        .values(
          ['media.close', 'remote.revoke'].map((topic) => ({
            organizationId: orgId,
            topic,
            payload: { roomName: 'x', sessionId: randomUUID() },
            createdAt: new Date(),
            nextAttemptAt: new Date(),
          })),
        )
        .returning({ id: outbox.id });
      const first = await deliver(60);
      expect(await holderPids()).toEqual([firstHolder]);
      await hub.go.kill();
      // Ega o‘ldirildi: qulfni boshqa backend (ikkinchi Go) oladi.
      await expect
        .poll(
          async () => {
            const pids = await holderPids();
            return pids.length === 1 && pids[0] !== firstHolder;
          },
          { timeout: 5000 },
        )
        .toBe(true);
      const after = await deliver(20);
      // Har qator bitta ishora: ikkinchi yetkazish yo‘q.
      await delay(500);
      expect(seen.filter((id) => first.includes(id) || after.includes(id)).sort()).toEqual([...first, ...after].sort());
      expect(await second.request('GET', '/api/v1/healthz')).toMatchObject({ status: 200 });
      // media.close Go’da bajariladi (media o‘chiq: no‘l amal); MeshCentral’siz Go remote.revoke’ni olmaydi (NestJS egasi uchun qoladi).
      expect(
        (
          await db
            .select()
            .from(outbox)
            .where(
              inArray(
                outbox.id,
                parked.map((r) => r.id),
              ),
            )
            .orderBy(outbox.id)
        ).map((r) => [r.topic, r.attempts, r.processedAt]),
      ).toEqual([
        ['media.close', 1, expect.any(Date)],
        ['remote.revoke', 0, null],
      ]);
    } finally {
      await listener.end();
    }
  },
);

// Muddat o‘tgan dars buyrug‘i hech qachon yetkazilmaydi (ikkala server).
run('an expired command is never delivered', async ({ hub }) => {
  const db = hub.nest.db.db;
  const c = await classroom(hub.nest);
  const d = await pc(db, c.orgId, c.siteId, c.r1);
  const lesson = await start(hub.nest, c.cookies.teacher, c.r1);
  const issued = await hub.go.request('POST', `/api/v1/lessons/${lesson}/commands`, {
    cookie: c.cookies.teacher,
    body: { type: 'overlay.lock', payload: {}, ttlSeconds: 10 },
    headers: { 'idempotency-key': key() },
  });
  expect(issued.status).toBe(202);
  await db
    .update(commands)
    .set({ expiresAt: new Date(Date.now() - 1) })
    .where(eq(commands.id, issued.json.id));
  let ts = Date.now();
  for (const endpoint of [hub.nest, hub.go]) {
    ts = Math.max(ts + 1, Date.now());
    const res = await deviceRequest(endpoint, d.key, d.id, 'GET', '/api/v1/device/commands', undefined, ts);
    expect(res.json).toEqual({ commands: [] });
  }
  expect((await db.select().from(lessons).where(eq(lessons.id, lesson)))[0]?.status).toBe('active');
});

// Xona chegarasi: buyruq berilgandan keyin boshqa xonaga ko‘chirilgan kompyuter (Nest PUT /devices/:id/room) Go long-poll’i
// va WSS orqali hech narsa olmaydi. Poyga sinovlari: Issue a’zolikni FOR NO KEY UPDATE bilan qulflaydi, shuning uchun ko‘chirish qaysi
// tartibda kelmasin, ko‘chgan qurilmada ochiq nishon qolmaydi («Boshqa xonaga yuborilgan buyruqlar 0 ta»).
// mover: ko'chirish yoki retire qaysi server orqali (Task 11 dan boshlab Go ham `#leaveLesson` sweep'ini bajaradi).
async function moveFixture(
  hub: { nest: TestApp; go: Endpoint & Pick<TestApp, 'ca'> },
  mover: 'nest' | 'go' = 'nest',
  how: 'move' | 'retire' = 'move',
) {
  const db = hub.nest.db.db;
  const c = await classroom(hub.nest);
  const moved = await pc(db, c.orgId, c.siteId, c.r1);
  const stays = await pc(db, c.orgId, c.siteId, c.r1);
  const lesson = await start(hub.nest, c.cookies.teacher, c.r1);
  let ts = Date.now();
  const stamp = () => {
    ts = Math.max(ts + 1, Date.now());
    return ts;
  };
  const issue = () =>
    hub.go.request('POST', `/api/v1/lessons/${lesson}/commands`, {
      cookie: c.cookies.teacher,
      body: { type: 'message.show', payload: { text: 'Faqat 101' } },
      headers: { 'idempotency-key': key() },
    });
  const move = () =>
    how === 'move'
      ? hub[mover].request('PUT', `/api/v1/devices/${moved.id}/room`, {
          cookie: c.cookies.admin,
          body: { roomId: c.r2 },
        })
      : hub[mover].request('DELETE', `/api/v1/devices/${moved.id}`, { cookie: c.cookies.admin });
  const targetsOf = async (deviceId: string) =>
    (await db.select().from(commandTargets).where(eq(commandTargets.deviceId, deviceId))).map((t) => t.status);
  // Ko‘chgan qurilma: long-poll bo‘sh, WSS kadr bermaydi.
  const nothingDelivered = async () => {
    // Retire qilingan qurilma imzosi rad etiladi: yetkazish ham yo'q.
    if (how === 'retire') {
      expect(
        (await deviceRequest(hub.go, moved.key, moved.id, 'GET', '/api/v1/device/commands', undefined, stamp())).status,
      ).toBe(401);
      return;
    }
    const pulled = await deviceRequest(
      hub.go,
      moved.key,
      moved.id,
      'GET',
      '/api/v1/device/commands',
      undefined,
      stamp(),
    );
    expect(pulled.json).toEqual({ commands: [] });
    const clients = sockets(hub.go, stamp);
    try {
      const socket = await clients.connect(moved);
      await delay(1000);
      expect(socket.frames).toEqual([]);
    } finally {
      clients.close();
    }
  };
  // Sinov bazasidagi to‘siq: berilgan triggerda `key` advisory qulfida kutadi, test ushlab turadi.
  const gate = async (
    table: 'command_targets' | 'lesson_devices',
    when: 'BEFORE INSERT' | 'AFTER UPDATE',
    lockKey: number,
  ) => {
    await db.execute(
      sql.raw(`CREATE FUNCTION gate_${lockKey}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(${lockKey}, 1); RETURN NULL; END $$`),
    );
    await db.execute(
      sql.raw(
        `CREATE TRIGGER gate_${lockKey} ${when} ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION gate_${lockKey}()`,
      ),
    );
    const holder = new pg.Client({ connectionString: hub.nest.db.databaseUrl });
    await holder.connect();
    await holder.query(`BEGIN; SELECT pg_advisory_xact_lock(${lockKey}, 1)`);
    const waiting = async () =>
      (
        (await db.execute(
          sql.raw(`select count(*)::int as n from pg_locks where locktype = 'advisory' and classid = ${lockKey}
            and objid = 1 and not granted`),
        )) as unknown as { rows: { n: number }[] }
      ).rows[0]?.n;
    return {
      reached: () => expect.poll(waiting, { timeout: 5000, interval: 20 }).toBe(1),
      release: async () => {
        await holder.query('COMMIT');
        await holder.end();
        await db.execute(sql.raw(`DROP TRIGGER gate_${lockKey} ON ${table}`));
      },
    };
  };
  // Shu bazada qator yoki advisory qulfida kutayotgan backend’lar soni n ga yetguncha (vaqtga tayanmasdan).
  const lockWaiters = (n: number) =>
    expect
      .poll(
        async () =>
          (
            (await db.execute(
              sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
            )) as unknown as { rows: { n: number }[] }
          ).rows[0]?.n,
        { timeout: 5000, interval: 20 },
      )
      .toBe(n);
  return { c, moved, stays, lesson, issue, move, targetsOf, nothingDelivered, gate, lockWaiters, db };
}

run('a device moved to another room after an issue receives nothing through Go', async ({ hub }) => {
  const f = await moveFixture(hub);
  const issued = await f.issue();
  expect(issued.status).toBe(202);
  expect((await f.move()).status).toBe(200);
  expect(await f.targetsOf(f.moved.id)).toEqual(['cancelled']);
  expect(await f.targetsOf(f.stays.id)).toEqual(['pending']);
  await f.nothingDelivered();
});

run('a move racing an issue that already read the lesson members cancels the new target', async ({ hub }) => {
  const f = await moveFixture(hub);
  // Issue a’zolarni o‘qib, nishonlarni yozishdan oldin to‘xtaydi; ko‘chirish shu orada keladi.
  const g = await f.gate('command_targets', 'BEFORE INSERT', 7431902);
  const issuing = f.issue();
  await g.reached();
  const moving = f.move();
  // Ko‘chirish UPDATE lesson_devices da Issue’ning qator qulfini kutadi (aks holda bekor qilinadigan nishon topmay commit bo‘lardi):
  // ikki kutuvchi — to‘siqdagi Issue va qulfdagi ko‘chirish.
  await f.lockWaiters(2);
  await g.release();
  const [issued, moved] = await Promise.all([issuing, moving]);
  expect([issued.status, moved.status]).toEqual([202, 200]);
  expect(await f.targetsOf(f.moved.id)).toEqual(['cancelled']);
  expect(await f.targetsOf(f.stays.id)).toEqual(['pending']);
  await f.nothingDelivered();
});

run('an issue racing an uncommitted move does not target the departing device', async ({ hub }) => {
  const f = await moveFixture(hub);
  // Ko‘chirish a’zolikni yopib, commit’dan oldin to‘xtaydi; Issue shu orada a’zolarni o‘qiydi.
  const g = await f.gate('lesson_devices', 'AFTER UPDATE', 7431903);
  const moving = f.move();
  await g.reached();
  const issuing = f.issue();
  // Issue ko‘chirish qulflagan a’zolik qatorida kutadi: to‘siqdagi ko‘chirish va qulfdagi Issue.
  await f.lockWaiters(2);
  await g.release();
  const [moved, issued] = await Promise.all([moving, issuing]);
  expect([moved.status, issued.status]).toEqual([200, 202]);
  // Issue chiqqan qatorni qayta tekshiradi: ko‘chgan qurilma uchun nishon umuman yozilmaydi.
  expect(await f.targetsOf(f.moved.id)).toEqual([]);
  expect(await f.targetsOf(f.stays.id)).toEqual(['pending']);
  await f.nothingDelivered();
});

// Ko‘chirish va retire faqat Go orqali (Nest ishtirokisiz): Go `#leaveLesson` sweep’i Go Issue bilan qaysi tartibda kelmasin,
// ketgan qurilmada ochiq nishon qolmaydi va deadlock yo‘q (lock tartibi devices/admin.go izohida).
for (const how of ['move', 'retire'] as const) {
  run(
    `a ${how} through Go racing a Go issue that already read the lesson members cancels the new target`,
    async ({ hub }) => {
      const f = await moveFixture(hub, 'go', how);
      const g = await f.gate('command_targets', 'BEFORE INSERT', 7431905);
      const issuing = f.issue();
      await g.reached();
      const moving = f.move();
      await f.lockWaiters(2);
      await g.release();
      const [issued, moved] = await Promise.all([issuing, moving]);
      expect([issued.status, moved.status]).toEqual([202, how === 'move' ? 200 : 204]);
      expect(await f.targetsOf(f.moved.id)).toEqual(['cancelled']);
      expect(await f.targetsOf(f.stays.id)).toEqual(['pending']);
      await f.nothingDelivered();
    },
  );

  run(`a Go issue racing an uncommitted ${how} through Go does not target the departing device`, async ({ hub }) => {
    const f = await moveFixture(hub, 'go', how);
    const g = await f.gate('lesson_devices', 'AFTER UPDATE', 7431906);
    const moving = f.move();
    await g.reached();
    const issuing = f.issue();
    await f.lockWaiters(2);
    await g.release();
    const [moved, issued] = await Promise.all([moving, issuing]);
    expect([moved.status, issued.status]).toEqual([how === 'move' ? 200 : 204, 202]);
    expect(await f.targetsOf(f.moved.id)).toEqual([]);
    expect(await f.targetsOf(f.stays.id)).toEqual(['pending']);
    await f.nothingDelivered();
  });
}

// Bir darsda bir vaqtda ikki overlay buyrug‘i (ikki marta bosish yoki o‘qituvchi + admin, har biri o‘z kaliti bilan):
// a’zolik qulfi ularni navbatga qo‘yadi, deadlock (40P01 → 500) yo‘q, overlay holati keyingi seq bo‘yicha.
run('concurrent overlay commands in one lesson both succeed without a deadlock', async ({ hub }) => {
  const f = await moveFixture(hub);
  // To‘siq har raundda qayta ushlanadi: buyruq INSERT’i oldidan advisory qulfda kutadi. Shared: ochilgach ikkala Issue birga
  // o‘tadi (to‘siqning o‘zi ularni navbatga qo‘ymaydi), navbatni faqat a’zolik qulfi beradi.
  await f.db.execute(
    sql.raw(`CREATE FUNCTION gate_7431904() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock_shared(7431904, 1); RETURN NULL; END $$`),
  );
  await f.db.execute(
    sql.raw(`CREATE TRIGGER gate_7431904 BEFORE INSERT ON commands FOR EACH STATEMENT EXECUTE FUNCTION gate_7431904()`),
  );
  const holder = new pg.Client({ connectionString: hub.nest.db.databaseUrl });
  await holder.connect();
  try {
    for (let round = 0; round < 20; round++) {
      const types = round % 2 === 0 ? ['overlay.lock', 'overlay.lock'] : ['overlay.lock', 'overlay.unlock'];
      await holder.query('BEGIN; SELECT pg_advisory_xact_lock(7431904, 1)');
      const replies = types.map((type, i) =>
        hub.go.request('POST', `/api/v1/lessons/${f.lesson}/commands`, {
          cookie: i === 0 ? f.c.cookies.teacher : f.c.cookies.admin,
          body: { type, payload: {} },
          headers: { 'idempotency-key': key() },
        }),
      );
      // Ikkalasi ham yo‘lda: biri to‘siqda, ikkinchisi birinchining a’zolik qulfida (avval ikkalasi to‘siqda turardi).
      await f.lockWaiters(2);
      await holder.query('COMMIT');
      const done = await Promise.all(replies);
      expect(
        done.map((r) => r.status),
        `raund ${round}`,
      ).toEqual([202, 202]);
      const issued = done.map((r, i) => ({ type: types[i], seq: Number(r.json.sequence) }));
      const last = issued.reduce((a, b) => (b.seq > a.seq ? b : a));
      const overlay = await f.db
        .select({ locked: lessonDevices.overlayLocked, seq: lessonDevices.overlaySeq })
        .from(lessonDevices)
        .where(eq(lessonDevices.lessonId, f.lesson));
      expect(overlay, `raund ${round}`).toEqual(
        overlay.map(() => ({ locked: last.type === 'overlay.lock', seq: last.seq })),
      );
    }
    expect(await f.db.select({ id: commands.id }).from(commands).where(eq(commands.lessonId, f.lesson))).toHaveLength(
      40,
    );
  } finally {
    await holder.end();
    await f.db.execute(sql.raw('DROP TRIGGER gate_7431904 ON commands'));
  }
});

// Go ko'chirish (ochiq yordam so'rovi bilan) va o'sha qurilmaning long-poll'i bir vaqtda. Sinov xona lock'ini ushlab,
// ikkala tranzaksiyani uning navbatiga qo'yadi (FIFO). Uch holat:
//   0. nishon oldindan bor, long-poll navbatda birinchi: u nishonni yetkazadi, ko'chirish keyin bekor qiladi (Nest kabi).
//   1. nishon oldindan bor, ko'chirish birinchi: long-poll imzosi devices qatorida kutadi, nishon bekor (Nest kabi).
//   2. long-poll kutib turibdi, ko'chirish xona lock'ini kutayotganda yangi nishon paydo bo'ladi va long-poll uyg'onadi: u
//      nishon qatorini ushlab xona lock'ini kutadi. Eski tartibda (xona lock'i → command_targets) ko'chirish shu qatorda kutib
//      sikl (40P01 → 500) bo'lardi; endi ko'chirish nishonlarni xona lock'idan oldin bekor qiladi (devices → lesson_devices →
//      command_targets → yordam/sessiya → xona). Yangi qator SQL bilan yoziladi (haqiqiy Issue a'zolik qulfida kutadi), shuning
//      uchun u ko'chirishdan keyin yetkaziladi.
run(
  'a Go move with an open help request never deadlocks with the device long-poll',
  { timeout: 180_000 },
  async ({ hub }) => {
    const db = hub.nest.db.db;
    const c = await classroom(hub.nest);
    const lesson = await start(hub.nest, c.cookies.teacher, c.r1);
    const [teacher] = (
      (await db.execute(sql`select id from users where username = 'teacher'`)) as unknown as { rows: { id: string }[] }
    ).rows;
    let ts = Date.now();
    const stamp = () => {
      ts = Math.max(ts + 1, Date.now());
      return ts;
    };
    const waiters = (n: number) =>
      expect
        .poll(
          async () =>
            (
              (await db.execute(
                sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
              )) as unknown as { rows: { n: number }[] }
            ).rows[0]?.n,
          { timeout: 5000, interval: 10 },
        )
        .toBe(n);
    const target = async (deviceId: string) => {
      const [cmd] = (
        (await db.execute(sql`insert into commands (organization_id, site_id, lesson_id, issued_by, type, payload, issued_at, expires_at)
        values (${c.orgId}, ${c.siteId}, ${lesson}, ${teacher?.id}, 'message.show', '{"text":"Salom"}', now(), now() + interval '5 minutes')
        returning id`)) as unknown as { rows: { id: string }[] }
      ).rows;
      await db.insert(commandTargets).values({
        commandId: cmd?.id as string,
        deviceId,
        organizationId: c.orgId,
        status: 'pending',
        updatedAt: new Date(),
      });
    };
    for (let round = 0; round < 21; round++) {
      const mode = round % 3;
      const d = await pc(db, c.orgId, c.siteId, c.r1);
      await db.insert(lessonDevices).values({
        lessonId: lesson,
        deviceId: d.id,
        organizationId: c.orgId,
        siteId: c.siteId,
        joinedAt: new Date(),
      });
      await db.insert(helpRequests).values({
        organizationId: c.orgId,
        siteId: c.siteId,
        roomId: c.r1,
        lessonId: lesson,
        deviceId: d.id,
        raisedAt: new Date(),
      });
      if (mode !== 2) await target(d.id);
      const take = (wait: number) =>
        deviceRequest(hub.go, d.key, d.id, 'GET', `/api/v1/device/commands?wait=${wait}`, undefined, stamp());
      const move = () =>
        hub.go.request('PUT', `/api/v1/devices/${d.id}/room`, { cookie: c.cookies.admin, body: { roomId: c.r2 } });
      // Holat 2: long-poll navbat bo'sh ekanini ko'rib kutishga o'tadi (imzo shu yerda, keyingi o'qish imzosiz).
      const sleeping = mode === 2 ? take(25) : undefined;
      if (sleeping) await delay(500);
      const holder = new pg.Client({ connectionString: hub.nest.db.databaseUrl });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock(7310001, hashtext($1))', [c.r1]);
        let taking: ReturnType<typeof take>;
        let moving: ReturnType<typeof move>;
        if (mode === 0) {
          taking = take(0);
          await waiters(1);
          moving = move();
        } else {
          moving = move();
          await waiters(1);
          if (sleeping) await target(d.id);
          taking = sleeping ?? take(0);
        }
        await waiters(2);
        await holder.query('COMMIT');
        const [taken, moved] = await Promise.all([taking, moving]);
        expect([taken.status, moved.status], `raund ${round}`).toEqual([200, 200]);
        const [row] = await db.select().from(commandTargets).where(eq(commandTargets.deviceId, d.id));
        expect(row?.status, `raund ${round}`).toBe(mode === 2 ? 'sent' : 'cancelled');
        expect(taken.json.commands, `raund ${round}`).toHaveLength(mode === 1 ? 0 : 1);
      } finally {
        await holder.end();
      }
      const [help] = await db.select().from(helpRequests).where(eq(helpRequests.deviceId, d.id));
      expect(help?.clearReason, `raund ${round}`).toBe('device_left');
    }
  },
);
