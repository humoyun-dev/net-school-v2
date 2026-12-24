import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { THUMBNAIL_MAX_BYTES } from '@netschool/domain';
import { and, count, eq, gt, ne, sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import {
  auditEvents,
  controlLeases,
  events as eventLog,
  helpRequests,
  outbox,
  remoteSessions,
  users,
} from '../../src/db/schema.ts';
import type { TestApp } from '../support/app.ts';
import { type DeviceKey, deviceRequest, signingInput } from '../support/device.ts';
import { endLesson, issueCommand, startLesson } from '../support/lesson.ts';
import { binary, classroom, type MediaConfig, migration } from './go-message-fixture.ts';
import { parity } from './parity.ts';

type Endpoint = Pick<TestApp, 'origin' | 'ca' | 'request'>;

const THUMBNAILS = '/api/v1/device/thumbnails';
const jpeg = (tag: number, size = 32) => {
  const frame = Buffer.alloc(size, tag);
  frame.set([0xff, 0xd8, 0xff]);
  return frame;
};

// Soxta LiveKit: /rtc WebSocket upgrade'ini qabul qiladi, kelgan sarlavhalarni yozadi va xabarni qaytaradi.
interface FakeRtc {
  seen: { url: string; cookie: string | undefined; authorization: string | undefined }[];
  config: MediaConfig;
}

const withRtc = migration
  .extend<{ rtc: FakeRtc }>({
    // biome-ignore lint/correctness/noEmptyPattern: vitest fixture imzosi birinchi argumentda destrukturizatsiya talab qiladi
    rtc: async ({}, use) => {
      const seen: FakeRtc['seen'] = [];
      const server = createServer();
      const wss = new WebSocketServer({ noServer: true });
      server.on('upgrade', (req, socket, head) => {
        seen.push({ url: req.url ?? '', cookie: req.headers.cookie, authorization: req.headers.authorization });
        if (req.url?.startsWith('/rtc/reject')) {
          socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        // 'end': LiveKit xona o'chirilganda (DeleteRoom) signal soketini o'zi yopadi.
        wss.handleUpgrade(req, socket, head, (ws) =>
          ws.on('message', (data) => (String(data) === 'end' ? ws.close(1000) : ws.send(`echo:${data}`))),
        );
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      await use({ seen, config: { url: `http://127.0.0.1:${port}`, apiKey: 'APItest', apiSecret: 's'.repeat(40) } });
      for (const client of wss.clients) client.terminate();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  })
  .extend({
    workersGo: true,
    media: async ({ rtc }, use) => {
      await use(rtc.config);
    },
  });

const noPoll = withRtc.extend({ eventsPoll: 600_000 });

// Imzolangan JPEG POST: imzo aynan yuborilgan baytlar ustida.
function postFrame(
  app: Endpoint,
  key: DeviceKey,
  deviceId: string,
  body: Buffer,
  stamp: () => number,
  contentType = 'image/jpeg',
) {
  const ts = stamp();
  return app.request('POST', THUMBNAILS, {
    raw: body,
    origin: null,
    headers: {
      'content-type': contentType,
      'x-ns-device-id': deviceId,
      'x-ns-timestamp': String(ts),
      'x-ns-signature': key.sign(signingInput('POST', THUMBNAILS, ts, body)),
    },
  });
}

function connect(app: Endpoint, path: string, headers: Record<string, string>) {
  const url = new URL(path, app.origin);
  url.protocol = 'wss:';
  const ws = new WebSocket(url, { family: 4, ca: app.ca, handshakeTimeout: 4000, perMessageDeflate: false, headers });
  const frames: Buffer[] = [];
  ws.on('message', (data) => frames.push(data as Buffer));
  ws.on('error', () => {});
  return { ws, frames };
}

// Ulanish ochilsa 'open', rad etilsa serverning holat kodi.
async function outcome(app: Endpoint, path: string, headers: Record<string, string>) {
  const { ws } = connect(app, path, headers);
  try {
    await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
    return 'open';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    ws.terminate();
  }
}

function signedDevice(key: DeviceKey, deviceId: string, stamp: () => number): Record<string, string> {
  const ts = stamp();
  return {
    'x-ns-device-id': deviceId,
    'x-ns-timestamp': String(ts),
    'x-ns-signature': key.sign(signingInput('GET', THUMBNAILS, ts, '')),
  };
}

withRtc.skipIf(!binary)(
  'Go and Nest answer GET /events, GET /media and the frame read route with identical bytes',
  async ({ hub }) => {
    const { nest, go } = hub;
    const c = await classroom(nest);
    const device = await c.enroll('pc-events');
    const quiet = await c.enroll('pc-quiet');
    const lesson = await startLesson(nest, c.teacher, c.room);
    expect(lesson.status).toBe(201);
    const message = await issueCommand(nest, c.teacher, lesson.json.id, {
      type: 'message.show',
      payload: { text: 'salom <&>' },
    });
    expect(message.status).toBe(202);
    await issueCommand(nest, c.teacher, lesson.json.id, { type: 'overlay.lock', payload: {} });

    // Snapshot'da bo'sh bo'lmagan remoteSessions va helpRequests baytlari ham Nest bilan bir xil bo'lsin:
    // lease'li va lease'siz ochiq sessiya, yopilgani (kirmaydi), ochiq va yopilgan yordam so'rovi (yopilgani kirmaydi).
    const db = nest.db.db;
    const [admin] = await db.select({ id: users.id }).from(users).where(eq(users.username, 'admin'));
    const scope = { organizationId: c.orgId, siteId: c.siteId, roomId: c.room, lessonId: lesson.json.id };
    const at = (ms: number) => new Date(Date.parse('2026-12-01T09:00:00.000Z') + ms);
    // Muddati o'tgan seansni fon ishchisi yopadi va snapshot ikki so'rov orasida o'zgarib qolardi.
    const later = new Date(Date.now() + 3_600_000);
    await db.insert(helpRequests).values([
      { ...scope, deviceId: device.id, raisedAt: at(123) },
      { ...scope, deviceId: quiet.id, raisedAt: at(0), clearedAt: at(500), clearReason: 'teacher' },
    ]);
    const [leased, bare] = await db
      .insert(remoteSessions)
      .values([
        {
          ...scope,
          deviceId: device.id,
          actorUserId: admin?.id as string,
          mode: 'control',
          status: 'active',
          openedAt: at(10),
          expiresAt: later,
        },
        {
          ...scope,
          deviceId: quiet.id,
          actorUserId: admin?.id as string,
          mode: 'view',
          status: 'opening',
          openedAt: at(20),
          expiresAt: later,
        },
      ])
      .returning({ id: remoteSessions.id });
    await db.insert(remoteSessions).values({
      ...scope,
      deviceId: quiet.id,
      actorUserId: admin?.id as string,
      mode: 'view',
      status: 'closed',
      openedAt: at(5),
      expiresAt: later,
      closedAt: at(30),
      closeReason: 'teacher',
    });
    await db.insert(controlLeases).values({
      deviceId: device.id,
      organizationId: c.orgId,
      sessionId: leased?.id as string,
      fencing: sql`nextval('control_fencing_seq')`,
      acquiredAt: at(10),
      expiresAt: later,
    });
    expect(bare?.id).toBeTruthy();

    const snapshot = await nest.request('GET', `/api/v1/events?roomId=${c.room}`, { cookie: c.teacher });
    expect(snapshot.status).toBe(200);
    const cursor: string = snapshot.json.cursor;
    expect(
      snapshot.json.snapshot.remoteSessions.map((r: { mode: string; lease: unknown }) => [r.mode, r.lease !== null]),
    ).toEqual([
      ['control', true],
      ['view', false],
    ]);
    expect(snapshot.json.snapshot.helpRequests).toHaveLength(1);
    const room = `roomId=${c.room}`;
    const events = (path: string, cookie: string | undefined, expectStatus: number, name = path) => ({
      name,
      method: 'GET',
      path: `/api/v1/events?${path}`,
      cookie,
      expectStatus,
    });
    await parity(hub, [
      events(room, c.teacher, 200, 'snapshot'),
      events(room, c.admin, 200, 'snapshot (admin)'),
      events(`roomId=${c.otherRoom}`, c.admin, 200, 'snapshot of an empty room'),
      events(`${room}&after=0`, c.teacher, 200, 'every event of the room'),
      events(`${room}&after=0&wait=0`, c.teacher, 200, 'wait=0'),
      events(`${room}&after=007`, c.teacher, 200, 'leading zeros'),
      events(`${room}&after=${cursor}`, c.teacher, 200, 'at the cursor'),
      events(`${room}&after=${cursor}&wait=1`, c.teacher, 200, 'long poll that times out'),
      events(`${room}&after=${Number(cursor) - 1}`, c.teacher, 200, 'one before the cursor'),
      events(`${room}&after=999999999999999999`, c.teacher, 200, 'after beyond every seq'),
      events('', c.teacher, 400, 'no roomId'),
      events(`${room}&roomId=${c.room}`, c.teacher, 400, 'repeated roomId'),
      events(`${room}&after=abc`, c.teacher, 400, 'after is not a number'),
      events(`${room}&after=1234567890123456789`, c.teacher, 400, 'after has 19 digits'),
      events(`${room}&after=1&after=2`, c.teacher, 400, 'repeated after'),
      events(`${room}&wait=26`, c.teacher, 400, 'wait over 25'),
      events(`${room}&wait=1.5`, c.teacher, 400, 'wait is not whole'),
      events(`${room}&wait=%205`, c.teacher, 200, 'wait with a space'),
      events(`roomId=${c.otherRoom}`, c.teacher, 403, 'teacher of another room'),
      events('roomId=not-a-uuid', c.teacher, 403, 'not a uuid'),
      events(`roomId=${crypto.randomUUID()}`, c.teacher, 403, 'unknown room'),
      events(room, undefined, 401, 'no session'),
      events(room, 'not-a-cookie', 401, 'bad cookie'),
    ]);
    const denied = await db
      .select({ n: count() })
      .from(auditEvents)
      .where(and(eq(auditEvents.action, 'lesson.read'), eq(auditEvents.result, 'denied')));
    expect(denied).toEqual([{ n: 6 }]);
    await parity(hub, [
      { name: 'media (enabled)', method: 'GET', path: '/api/v1/media', cookie: c.teacher, expectStatus: 200 },
      { name: 'media without a session', method: 'GET', path: '/api/v1/media', expectStatus: 401 },
    ]);

    // Oxirgi kadr: har server o'z xotirasidagisini beradi (kadr jarayonga xos), shuning uchun ikkalasiga yuboramiz.
    let last = Date.now();
    const stamp = () => {
      last = Math.max(last + 1, Date.now());
      return last;
    };
    const frame = jpeg(7, 48);
    for (const app of [nest, go]) expect((await postFrame(app, device.key, device.id, frame, stamp)).status).toBe(204);
    const read = (
      id: string,
      cookie: string | undefined,
      expectStatus: number,
      name: string,
      lessonId = lesson.json.id,
    ) => ({
      name,
      method: 'GET',
      path: `/api/v1/lessons/${lessonId}/devices/${id}/thumbnail`,
      cookie,
      expectStatus,
    });
    await parity(hub, [
      read(device.id, c.teacher, 200, 'latest frame'),
      read(device.id, c.admin, 200, 'latest frame (admin)'),
      read(quiet.id, c.teacher, 404, 'a member without a frame'),
      read(device.id, c.otherTeacher, 403, 'teacher of another room'),
      read(crypto.randomUUID(), c.teacher, 403, 'not a member'),
      read('not-a-uuid', c.teacher, 403, 'device id is not a uuid'),
      read(device.id, c.teacher, 403, 'unknown lesson', crypto.randomUUID()),
      read(device.id, undefined, 401, 'no session'),
    ]);
    const headers = async (app: Endpoint) => {
      const res = await app.request('GET', `/api/v1/lessons/${lesson.json.id}/devices/${device.id}/thumbnail`, {
        cookie: c.teacher,
      });
      return {
        seq: res.headers.get('x-ns-frame-seq'),
        at: res.headers.get('x-ns-frame-at'),
        length: res.headers.get('content-length'),
      };
    };
    const [fromNest, fromGo] = [await headers(nest), await headers(go)];
    expect(fromGo.seq).toBe(fromNest.seq);
    expect(fromGo.length).toBe(fromNest.length);
    expect(fromGo.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(fromNest.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  },
);

migration.skipIf(!binary)('Go and Nest answer GET /media the same when screen sharing is off', async ({ hub }) => {
  const c = await classroom(hub.nest);
  await parity(hub, [
    { name: 'media (disabled)', method: 'GET', path: '/api/v1/media', cookie: c.teacher, expectStatus: 200 },
  ]);
  expect((await hub.go.request('GET', '/api/v1/media', { cookie: c.teacher })).json).toEqual({ enabled: false });
});

withRtc.skipIf(!binary)(
  'thumbnail ingest, stream and POST behave the same on Go and Nest and never write a frame to the database',
  async ({ hub }) => {
    const { nest, go } = hub;
    const c = await classroom(nest);
    const device = await c.enroll('pc-thumbs');
    const lesson = await startLesson(nest, c.teacher, c.room);
    expect(lesson.status).toBe(201);
    const lessonId: string = lesson.json.id;
    const ended = await startLesson(nest, c.otherTeacher, c.otherRoom);
    expect(ended.status).toBe(201);
    expect((await endLesson(nest, c.otherTeacher, ended.json.id)).status).toBe(200);
    const stamp = c.stamp;

    const streamHeaders = (app: Endpoint, user: string | null, origin: string | null = app.origin) => ({
      ...(user ? { cookie: user } : {}),
      ...(origin ? { origin } : {}),
    });
    const lessonStream = `/api/v1/lessons/${lessonId}/thumbnails/stream`;
    const roomStream = `/api/v1/rooms/${c.room}/thumbnails/stream`;
    for (const app of [nest, go]) {
      const name = app === nest ? 'NestJS' : 'Go';
      const results = [
        ['no origin', await outcome(app, lessonStream, streamHeaders(app, c.teacher, null))],
        ['foreign origin', await outcome(app, lessonStream, streamHeaders(app, c.teacher, 'https://evil.example'))],
        ['no session', await outcome(app, lessonStream, streamHeaders(app, null))],
        ['other room', await outcome(app, lessonStream, streamHeaders(app, c.otherTeacher))],
        ['bad lesson id', await outcome(app, '/api/v1/lessons/nope/thumbnails/stream', streamHeaders(app, c.teacher))],
        [
          'unknown room',
          await outcome(app, `/api/v1/rooms/${crypto.randomUUID()}/thumbnails/stream`, streamHeaders(app, c.admin)),
        ],
        ['teacher on a room stream', await outcome(app, roomStream, streamHeaders(app, c.teacher))],
        ['admin on a room stream', await outcome(app, roomStream, streamHeaders(app, c.admin))],
        [
          'ended lesson',
          await outcome(app, `/api/v1/lessons/${ended.json.id}/thumbnails/stream`, streamHeaders(app, c.admin)),
        ],
      ];
      expect(results, name).toEqual([
        ['no origin', 'Unexpected server response: 403'],
        ['foreign origin', 'Unexpected server response: 403'],
        ['no session', 'Unexpected server response: 401'],
        ['other room', 'Unexpected server response: 403'],
        ['bad lesson id', 'Unexpected server response: 403'],
        ['unknown room', 'Unexpected server response: 403'],
        ['teacher on a room stream', 'Unexpected server response: 403'],
        ['admin on a room stream', 'open'],
        ['ended lesson', 'Unexpected server response: 409'],
      ]);
    }

    // Ingest: imzo (401), doira (409), keyin qabul.
    const badSignature = { ...signedDevice(device.key, device.id, stamp), 'x-ns-signature': 'x' };
    for (const app of [nest, go]) {
      expect(await outcome(app, THUMBNAILS, badSignature), app.origin).toBe('Unexpected server response: 401');
    }

    // Bir xil kadrlar ikkala serverning ingest va oqimidan o'tadi; oqim 16 bayt qurilma UUID + JPEG yuboradi.
    const idBytes = Buffer.from(device.id.replaceAll('-', ''), 'hex');
    const before = await rows(nest);
    for (const app of [nest, go]) {
      const viewer = connect(app, lessonStream, { cookie: c.teacher, origin: app.origin });
      await once(viewer.ws, 'open', { signal: AbortSignal.timeout(5000) });
      const ingest = connect(app, THUMBNAILS, signedDevice(device.key, device.id, stamp));
      await once(ingest.ws, 'open', { signal: AbortSignal.timeout(5000) });
      // WS orqali kelgan kadr ham marker bilan: pastda uchala jadvalda uchramasligi tekshiriladi.
      const wsFrame = Buffer.concat([jpeg(1, 16), Buffer.from('NSFRAMEMARKER')]);
      ingest.ws.send(wsFrame, { binary: true });
      await expect.poll(() => viewer.frames.length, { timeout: 4000, interval: 20 }).toBe(1);
      expect(viewer.frames[0]).toEqual(Buffer.concat([idBytes, wsFrame]));
      // Matn xabari: 1003 bilan yopiladi.
      const closed = once(ingest.ws, 'close', { signal: AbortSignal.timeout(4000) });
      ingest.ws.send('hello');
      expect((await closed)[0], app.origin).toBe(1003);
      // Viewer'ga yozish: 1003 server push only.
      const viewerClosed = once(viewer.ws, 'close', { signal: AbortSignal.timeout(4000) });
      viewer.ws.send('hello');
      expect((await viewerClosed)[0], app.origin).toBe(1003);
      await delay(450);
    }

    // POST: holatlar ikkala serverda bir xil.
    const marker = Buffer.concat([jpeg(9, 16), Buffer.from('NSFRAMEMARKER')]);
    const statuses = async (app: Endpoint) => {
      const out: number[] = [];
      out.push((await postFrame(app, device.key, device.id, marker, stamp)).status);
      out.push((await postFrame(app, device.key, device.id, jpeg(2), stamp)).status); // 400 ms ichida
      await delay(450);
      out.push((await postFrame(app, device.key, device.id, Buffer.from('not a jpeg at all'), stamp)).status);
      out.push((await postFrame(app, device.key, device.id, jpeg(2), stamp, 'application/octet-stream')).status);
      out.push((await postFrame(app, device.key, device.id, jpeg(2, THUMBNAIL_MAX_BYTES + 1), stamp)).status);
      out.push((await postFrame(app, device.key, device.id, jpeg(2, 16), stamp)).status);
      await delay(450);
      const unsigned = await app.request('POST', THUMBNAILS, {
        raw: jpeg(3),
        origin: null,
        headers: { 'content-type': 'image/jpeg' },
      });
      out.push(unsigned.status);
      return out;
    };
    const fromGo = await statuses(go);
    expect(fromGo).toEqual([204, 429, 400, 401, 413, 204, 401]);
    expect(await statuses(nest)).toEqual(fromGo);

    // Kadr DB'ga, outbox'ga va auditga tushmaydi (ikkala serverdagi oqim va POST'dan keyin).
    expect(await rows(nest)).toEqual(before);
    const db = nest.db.db;
    const like = (column: unknown) => sql`${column}::text like '%NSFRAMEMARKER%'`;
    expect([
      (await db.select({ n: count() }).from(auditEvents).where(like(auditEvents.details)))[0]?.n,
      (await db.select({ n: count() }).from(outbox).where(like(outbox.payload)))[0]?.n,
      (await db.select({ n: count() }).from(eventLog).where(like(eventLog.data)))[0]?.n,
    ]).toEqual([0, 0, 0]);
  },
);

async function rows(app: TestApp) {
  const db = app.db.db;
  return [
    (await db.select({ n: count() }).from(auditEvents).where(ne(auditEvents.result, 'denied')))[0]?.n,
    (await db.select({ n: count() }).from(outbox))[0]?.n,
    (await db.select({ n: count() }).from(eventLog))[0]?.n,
  ];
}

withRtc.skipIf(!binary)(
  'the /rtc signal proxy forwards only token-bearing WebSocket upgrades and strips the panel cookie',
  async ({ hub, rtc }) => {
    const { nest, go } = hub;
    const c = await classroom(nest);
    const token = 'aaa.bbb.ccc';
    for (const app of [nest, go]) {
      rtc.seen.length = 0;
      const { ws } = connect(app, `/rtc/v1?access_token=${token}&protocol=15`, { cookie: c.teacher });
      await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
      const reply = once(ws, 'message');
      ws.send('ping');
      expect(String((await reply)[0])).toBe('echo:ping');
      // LiveKit yopgan signal soketi brauzer tomonida ham yopiladi (dars tugashi → media.close → DeleteRoom).
      const closed = once(ws, 'close', { signal: AbortSignal.timeout(5000) });
      ws.send('end');
      await closed;
      expect(rtc.seen, app.origin).toEqual([
        { url: `/rtc/v1?access_token=${token}&protocol=15`, cookie: undefined, authorization: undefined },
      ]);

      const bearer = connect(app, '/rtc', { authorization: `Bearer ${token}` });
      await once(bearer.ws, 'open', { signal: AbortSignal.timeout(5000) });
      bearer.ws.terminate();

      const refusals = {
        noToken: await outcome(app, '/rtc/v1', {}),
        twoTokens: await outcome(app, '/rtc/v1?access_token=a&access_token=b', {}),
        mismatch: await outcome(app, '/rtc/v1?access_token=x.y.z', { authorization: `Bearer ${token}` }),
        upstream401: await outcome(app, `/rtc/reject?access_token=${token}`, {}),
      };
      expect(refusals, app.origin).toEqual({
        noToken: 'Unexpected server response: 400',
        twoTokens: 'Unexpected server response: 400',
        mismatch: 'Unexpected server response: 400',
        upstream401: 'Unexpected server response: 401',
      });
      // Oddiy (upgrade'siz) GET: signal proksisi emas, Express/Go 404.
      const plain = await app.request('GET', `/rtc/v1?access_token=${token}`, {});
      expect(plain.status, app.origin).toBe(404);
    }
  },
);

// C05: ikki Go shlyuzi, 30 obunachi, bitta shlyuz o'ldiriladi; `after` bilan qayta ulanganda tartib raqamlari uzluksiz.
// HUB_EVENTS_POLL_MS katta: faqat PostgreSQL ishorasi (outbox -> ns_notify_rooms -> LISTEN) kutuvchilarni uyg'otadi.
noPoll.skipIf(!binary)(
  'events fan out to two Go gateways and survive losing one with no gap in the sequence',
  async ({ hub }) => {
    const { nest, go } = hub;
    const peer = await hub.startGateway();
    expect(peer.origin).not.toBe(go.origin);
    const c = await classroom(nest);
    await c.enroll('pc-fanout');
    const lesson = await startLesson(nest, c.teacher, c.room);
    expect(lesson.status).toBe(201);
    const lessonId: string = lesson.json.id;
    const start = await peer.request('GET', `/api/v1/events?roomId=${c.room}`, { cookie: c.teacher });
    expect(start.status).toBe(200);
    const first: string = start.json.cursor;

    // Ishora yo'li: peer'da kutayotgan so'rov Nest yozgan voqea bilan uyg'onadi (Go ishchisi notify.rooms'ni bajaradi).
    const woken = peer.request('GET', `/api/v1/events?roomId=${c.room}&after=${first}&wait=25`, { cookie: c.teacher });
    await delay(300);
    const sent = Date.now();
    expect(
      (await issueCommand(nest, c.teacher, lessonId, { type: 'message.show', payload: { text: "uyg'ot" } })).status,
    ).toBe(202);
    const wake = await woken;
    expect(wake.json.events.map((e: { type: string }) => e.type)).toEqual(['command.created']);
    expect(Date.now() - sent).toBeLessThan(3000);
    const cursor0: string = wake.json.cursor;

    type Subscriber = { gateways: Endpoint[]; seqs: string[]; after: string; reconnects: number };
    const stop = new AbortController();
    const subscribers: Subscriber[] = Array.from({ length: 30 }, (_, i) => ({
      gateways: i % 2 === 0 ? [go, peer] : [peer, go],
      seqs: [],
      after: cursor0,
      reconnects: 0,
    }));
    const loops = subscribers.map(async (s) => {
      while (!stop.signal.aborted) {
        try {
          const res = await s.gateways[0]?.request('GET', `/api/v1/events?roomId=${c.room}&after=${s.after}&wait=25`, {
            cookie: c.teacher,
            signal: stop.signal,
          });
          if (res?.status !== 200 || res.json.resync) throw new Error(`HTTP ${res?.status}`);
          for (const e of res.json.events) s.seqs.push(e.seq);
          s.after = res.json.cursor;
        } catch {
          if (stop.signal.aborted) return;
          // Shlyuz o'ldi: boshqasiga `after` bilan qayta ulanadi.
          s.gateways.reverse();
          s.reconnects++;
          await delay(50);
        }
      }
    });

    const total = 24;
    for (let i = 0; i < total; i++) {
      if (i === total / 2) await go.kill();
      expect(
        (await issueCommand(nest, c.teacher, lessonId, { type: 'message.show', payload: { text: `m${i}` } })).status,
      ).toBe(202);
      await delay(60);
    }
    const expected = (
      await nest.db.db
        .select({ seq: eventLog.seq })
        .from(eventLog)
        .where(and(eq(eventLog.roomId, c.room), gt(eventLog.seq, Number(cursor0))))
        .orderBy(eventLog.seq)
    ).map((r) => String(r.seq));
    expect(expected.length).toBe(total);
    await expect
      .poll(() => subscribers.every((s) => s.seqs.length >= expected.length), { timeout: 30_000, interval: 100 })
      .toBe(true);
    stop.abort();
    await Promise.allSettled(loops);

    for (const s of subscribers) expect(s.seqs).toEqual(expected);
    // Uzilgan shlyuzdagi obunachilar qayta ulangan; omon qolgan shlyuzdagilar uzilmagan.
    expect(subscribers.filter((s) => s.reconnects > 0).length).toBeGreaterThanOrEqual(15);
    expect(subscribers[1]?.reconnects).toBe(0);
  },
);

// Darssiz qurilma faqat admin xona oqimini kuzatayotganda rasm yuboradi. Kuzatuv metama'lumoti umumiy `thumbnail_watches`
// jadvalida: oqim A shlyuzda, heartbeat B shlyuzda bo'lsa ham yo'riqnoma keladi (heartbeat mahkamlanmaydi). Oqim yopilsa qator
// o'chadi; shlyuz o'lsa qator `watched_until` gacha qoladi va undan keyin heartbeat yo'riqnoma bermaydi. Nest o'z (bo'sh)
// kuzatuvini o'qiydi.
migration.skipIf(!binary)(
  'Go heartbeat on any gateway tells a device outside a lesson to send thumbnails while an admin watches its room',
  async ({ hub }) => {
    const c = await classroom(hub.nest);
    const db = hub.nest.db.db;
    const device = await c.enroll('pc-watched');
    const b = await hub.startGateway();
    const beat = async (app: Endpoint) => {
      const res = await deviceRequest(app, device.key, device.id, 'POST', '/api/v1/device/heartbeat', {}, c.stamp());
      expect(res.status).toBe(200);
      return res.json;
    };
    const directive = { intervalMs: 1000, maxWidth: 480 };
    const watchRow = async () =>
      (
        (await db.execute(
          sql`select extract(epoch from watched_until - now())::float as left from thumbnail_watches where device_id = ${device.id}`,
        )) as unknown as { rows: { left: number }[] }
      ).rows[0];
    const view = () =>
      connect(hub.go, `/api/v1/rooms/${c.room}/thumbnails/stream`, { cookie: c.admin, origin: hub.go.origin });
    expect((await beat(b)).thumbnails).toBeUndefined();
    const viewer = view();
    await once(viewer.ws, 'open', { signal: AbortSignal.timeout(5000) });
    await expect.poll(async () => (await beat(b)).thumbnails, { timeout: 5000, interval: 50 }).toEqual(directive);
    // Qator ~75 s yashaydi (qayta tekshiruv 30 s). Muddat hub soatida, qoldiq baza soatida: ular bir necha ms farq qiladi.
    expect((await watchRow())?.left).toBeGreaterThan(60);
    expect((await watchRow())?.left).toBeLessThan(76);
    expect((await beat(hub.go)).thumbnails).toEqual(directive);
    expect((await beat(hub.nest)).thumbnails).toBeUndefined();
    // Darsda yo'riqnoma `lesson.thumbnails` da, yuqori darajada emas.
    const lesson = await startLesson(hub.nest, c.teacher, c.room);
    expect(lesson.status).toBe(201);
    const inLesson = await beat(b);
    expect([inLesson.thumbnails, inLesson.lesson.thumbnails]).toEqual([undefined, directive]);
    expect((await endLesson(hub.nest, c.teacher, lesson.json.id)).status).toBe(200);
    // Oqim yopildi: qator o'chadi, B dagi heartbeat yo'riqnoma bermaydi.
    viewer.ws.close();
    await expect.poll(async () => (await beat(b)).thumbnails, { timeout: 5000, interval: 50 }).toBeUndefined();
    expect(await watchRow()).toBeUndefined();
    // A shlyuz o'ldi (qatorni o'chira olmaydi): muddat tugaguncha yo'riqnoma qoladi, keyin to'xtaydi.
    const again = view();
    await once(again.ws, 'open', { signal: AbortSignal.timeout(5000) });
    await expect.poll(async () => (await beat(b)).thumbnails, { timeout: 5000, interval: 50 }).toEqual(directive);
    await hub.go.kill();
    expect((await beat(b)).thumbnails).toEqual(directive);
    await db.execute(
      sql`update thumbnail_watches set watched_until = now() - interval '1 second' where device_id = ${device.id}`,
    );
    expect((await beat(b)).thumbnails).toBeUndefined();
  },
);
// Dars tugashi: miniatura oqimi 4410 bilan yopiladi (apps/hub-go/thumbnails/thumbnails_pg_test.go), /rtc: `media.close` LiveKit xonasini
// o‘chiradi (go-workers.e2e.ts, DeleteRoom), LiveKit yopgan soketni proksi brauzerda ham yopadi (yuqoridagi /rtc sinovi), masofaviy sessiyalarning shlyuz soketlari esa
// tests/contracts/go-meshcentral.contract.ts da ('ending the lesson closes viewer sockets within two seconds and deletes the principal').

// Kadr do'koni va kuzatuv jarayonga xos: thumbnail yo'llari ingress'da bitta shlyuzga mahkamlanadi (infra/compose/README.md).
// Ingress qolgan yo'llarni navbat bilan ikkala shlyuzga beradi, shuning uchun qurilma va o'qituvchi har safar bir shlyuzga tushishi shart.
migration.skipIf(!binary || !process.env.MIGRATION_HAPROXY)(
  'the ingress routes every thumbnail path to the pinned gateway so a viewer on the other port still sees the frames',
  async ({ hub }) => {
    const haproxy = process.env.MIGRATION_HAPROXY as string;
    const other = await hub.startGateway();
    const ingress = await hub.startPinnedIngress(hub.go, other, haproxy);
    const c = await classroom(hub.nest);
    const device = await c.enroll('pc-pinned');
    const lesson = await startLesson(hub.nest, c.teacher, c.room);
    expect(lesson.status).toBe(201);
    const stream = `/api/v1/lessons/${lesson.json.id}/thumbnails/stream`;
    // Stream Origin'i shlyuzning PUBLIC_ORIGIN'i bo'lishi shart (ingress shu nomni tashqariga beradi).
    const viewerHeaders = { cookie: c.teacher, origin: hub.go.origin };
    for (let round = 0; round < 4; round++) {
      const viewer = connect(ingress, stream, viewerHeaders);
      await once(viewer.ws, 'open', { signal: AbortSignal.timeout(5000) });
      const ingest = connect(ingress, THUMBNAILS, signedDevice(device.key, device.id, c.stamp));
      await once(ingest.ws, 'open', { signal: AbortSignal.timeout(5000) });
      ingest.ws.send(jpeg(round + 1, 24), { binary: true });
      // Ulanganda oldingi davrdagi oxirgi kadr ham keladi: kutilgan kadr (har davrda boshqa) kelishini kutamiz.
      await expect
        .poll(() => viewer.frames.some((f) => f.subarray(16).equals(jpeg(round + 1, 24))), {
          timeout: 4000,
          interval: 20,
        })
        .toBe(true);
      viewer.ws.terminate();
      ingest.ws.terminate();
      await delay(450);
    }
    // Oxirgi kadr o'qish yo'li ham pinned shlyuzdan javob beradi.
    const read = `/api/v1/lessons/${lesson.json.id}/devices/${device.id}/thumbnail`;
    for (let i = 0; i < 4; i++) expect((await ingress.request('GET', read, { cookie: c.teacher })).status).toBe(200);
    // Mahkamlashsiz xato: qurilma boshqa shlyuzga ulansa, pinned shlyuzdagi o'qituvchi kadrni ko'rmaydi.
    const viewer = connect(hub.go, stream, viewerHeaders);
    await once(viewer.ws, 'open', { signal: AbortSignal.timeout(5000) });
    const stray = connect(other, THUMBNAILS, signedDevice(device.key, device.id, c.stamp));
    await once(stray.ws, 'open', { signal: AbortSignal.timeout(5000) });
    stray.ws.send(jpeg(9, 24), { binary: true });
    await delay(1500);
    expect(viewer.frames.filter((f) => f.subarray(16).equals(jpeg(9, 24)))).toEqual([]);
    viewer.ws.terminate();
    stray.ws.terminate();
  },
);
