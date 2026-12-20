import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { connect as tlsConnect } from 'node:tls';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { auditEvents, devices, lessonDevices, lessons } from '../src/db/schema.ts';
import { MaintenanceWorker } from '../src/modules/workers/maintenance.worker.ts';
import { OutboxWorker } from '../src/modules/workers/outbox.worker.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { setHeartbeat } from './support/caps.ts';
import { type DeviceKey, deviceRequest, makeDeviceKey, seedDevice } from './support/device.ts';
import { endLesson, startLesson } from './support/lesson.ts';
import { loginAs } from './support/login.ts';
import { seedOrg, seedRoom, seedUser } from './support/seed.ts';

const KEY = 'APItest';
const SECRET = 's'.repeat(40);

// Soxta LiveKit: Twirp chaqiruvlarini yozib oladi va /rtc WebSocket'ini aks ettiradi.
let livekit: Server;
const calls: { path: string; body: unknown; claims: Record<string, unknown> }[] = [];
let failTwirp = false;

let now = 1_800_000_000_000;
let app: TestApp;
let roomId: string;
let teacher: string;
let other: string;
let pc: { id: string; key: DeviceKey };
let lessonId: string;

function claims(token: string): Record<string, unknown> {
  const [header, payload, signature] = token.split('.');
  expect(signature).toBe(createHmac('sha256', SECRET).update(`${header}.${payload}`).digest('base64url'));
  return JSON.parse(Buffer.from(payload ?? '', 'base64url').toString());
}

beforeAll(async () => {
  livekit = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      const token = String(req.headers.authorization).replace('Bearer ', '');
      calls.push({ path: req.url ?? '', body: JSON.parse(raw || '{}'), claims: claims(token) });
      res.writeHead(failTwirp ? 500 : 200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  const wss = new WebSocketServer({ server: livekit });
  wss.on('connection', (ws, req) =>
    ws.on('message', (m) => {
      if (String(m) === 'headers') {
        ws.send(
          JSON.stringify({
            bearer: req.headers.authorization === 'Bearer one.two.three',
            cookie: !!req.headers.cookie,
            path: req.url,
          }),
        );
      } else {
        ws.send(`${req.url} ${m}`);
      }
    }),
  );
  await new Promise<void>((resolve) => livekit.listen(0, '127.0.0.1', resolve));
  const { port } = livekit.address() as { port: number };
  app = await startTestApp({
    now: () => now,
    media: { url: `http://127.0.0.1:${port}`, apiKey: KEY, apiSecret: SECRET },
  });
});
beforeEach(async () => {
  now += 3_600_000;
  calls.length = 0;
  failTwirp = false;
  await app.db.reset();
  const { orgId, siteId } = await seedOrg(app.db.db);
  roomId = await seedRoom(app.db.db, orgId, siteId, '101');
  await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
  await seedUser(app.db.db, orgId, 'teacher2', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
  teacher = await loginAs(app, 'teacher1');
  other = await loginAs(app, 'teacher2');
  const key = makeDeviceKey();
  pc = { id: await seedDevice(app.db.db, orgId, siteId, key.publicKey, { roomId }), key };
  lessonId = (await startLesson(app, teacher, roomId)).json.id;
});
afterAll(async () => {
  await app?.close();
  livekit?.close();
});

const show = (cookie = teacher) => app.request('POST', `/api/v1/lessons/${lessonId}/show`, { cookie, body: {} });
const stop = (showId: string, cookie = teacher) =>
  app.request('DELETE', `/api/v1/lessons/${lessonId}/show?showId=${showId}`, { cookie });
const asDevice = (method: string, path: string, body?: unknown) => {
  now += 1;
  return deviceRequest(app, pc.key, pc.id, method, path, body, now);
};
const heartbeat = async () => (await asDevice('POST', '/api/v1/device/heartbeat', {})).json.lesson;
const drain = () => app.get<OutboxWorker>(OutboxWorker).tick(now);
const renew = (showId: string) =>
  app.request('POST', `/api/v1/lessons/${lessonId}/show/renew?showId=${showId}`, { cookie: teacher, body: {} });
// Har ko'rsatuvning o'z xonasi: nomi token ichida.
const roomOf = (token: string) => (claims(token).video as { room: string }).room;

describe('teacher show', () => {
  const statusPath = '/api/v1/device/show/status';
  const watchPath = (showId: string) => `/api/v1/device/show?showId=${showId}`;

  test('native watch status does not issue a grant or change presence and pins the requested show', async () => {
    expect((await app.request('GET', statusPath, { cookie: teacher })).status).toBe(401);
    expect((await asDevice('GET', statusPath)).status).toBe(409);
    const first = (await show()).json.showId;
    const status = await asDevice('GET', statusPath);
    expect(status.status).toBe(200);
    expect(status.headers.get('cache-control')).toBe('no-store');
    expect(status.json).toEqual({ lessonId, showId: first });
    const [row] = await app.db.db.select().from(devices).where(eq(devices.id, pc.id));
    expect(row?.lastHeartbeatAt).toBeNull();
    const grant = await asDevice('GET', watchPath(first));
    expect(grant.json.role).toBe('watch');
    expect(claims(grant.json.token).video).toMatchObject({ room: first, canPublish: false, canSubscribe: true });
    const second = (await show()).json.showId;
    expect((await asDevice('GET', watchPath(first))).status).toBe(409);
    expect((await asDevice('GET', watchPath('invalid'))).status).toBe(400);
    expect((await asDevice('GET', statusPath)).json).toEqual({ lessonId, showId: second });
    now += 30_001;
    expect((await asDevice('GET', statusPath)).status).toBe(409);
    expect((await asDevice('GET', watchPath(second))).status).toBe(409);
  });

  test('an overlay lock, a device outside the lesson, and release each close the native watch path', async () => {
    const id = (await show()).json.showId;
    const { orgId, siteId } = await seedOrg(app.db.db, 'Maktab 2');
    const otherKey = makeDeviceKey();
    const outside = await seedDevice(app.db.db, orgId, siteId, otherKey.publicKey);
    for (const path of [statusPath, watchPath(id)]) {
      expect((await deviceRequest(app, otherKey, outside, 'GET', path, undefined, ++now)).status).toBe(409);
    }
    await app.db.db.update(lessonDevices).set({ overlayLocked: true }).where(eq(lessonDevices.deviceId, pc.id));
    expect((await asDevice('GET', statusPath)).status).toBe(409);
    expect((await asDevice('GET', watchPath(id))).status).toBe(409);
    await app.db.db
      .update(lessonDevices)
      .set({ overlayLocked: false, releasedAt: new Date(now) })
      .where(eq(lessonDevices.deviceId, pc.id));
    expect((await asDevice('GET', statusPath)).status).toBe(409);
    expect((await asDevice('GET', watchPath(id))).status).toBe(409);
  });

  test('the panel learns whether media is configured', async () => {
    expect((await app.request('GET', '/api/v1/media', { cookie: teacher })).json).toEqual({ enabled: true });
  });

  test('the owner starts it: the room is created and the token may only publish the screen', async () => {
    const res = await show();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.json.url).toBe(app.origin.replace('https:', 'wss:'));
    expect(claims(res.json.token)).toMatchObject({
      iss: KEY,
      video: {
        room: roomOf(res.json.token),
        roomJoin: true,
        canPublish: true,
        canSubscribe: false,
        canPublishData: false,
        canPublishSources: ['screen_share', 'screen_share_audio'],
      },
    });
    expect(calls.map((c) => c.path)).toEqual(['/twirp/livekit.RoomService/CreateRoom']);
    expect(calls[0]?.body).toMatchObject({ name: roomOf(res.json.token) });
    expect(roomOf(res.json.token)).not.toBe(lessonId);
    expect(await app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'lesson.show_start'))).toHaveLength(
      1,
    );
  });

  test('computers of the lesson see it and get a watch-only token', async () => {
    expect((await heartbeat()).show).toBeNull();
    expect((await asDevice('GET', '/api/v1/device/show')).status).toBe(409);
    const room = roomOf((await show()).json.token);
    expect((await heartbeat()).show).toBe(room);
    const res = await asDevice('GET', '/api/v1/device/show');
    expect(claims(res.json.token)).toMatchObject({
      sub: pc.id,
      video: { room, roomJoin: true, canPublish: false, canSubscribe: true, canPublishData: false, hidden: true },
    });
  });

  test('only the lesson owner starts or stops it', async () => {
    expect((await show(other)).status).toBe(403);
    const room = roomOf((await show()).json.token);
    expect((await stop(room, other)).status).toBe(403);
    expect((await heartbeat()).show).toBe(room);
  });

  test('stopping removes the room so that old tokens are useless', async () => {
    const room = roomOf((await show()).json.token);
    calls.length = 0;
    expect((await stop(room)).status).toBe(204);
    expect((await heartbeat()).show).toBeNull();
    await drain();
    expect(calls).toMatchObject([
      { path: '/twirp/livekit.RoomService/DeleteRoom', body: { room }, claims: { video: { roomCreate: true } } },
    ]);
  });

  test('ending the lesson removes the room, retrying until the media server answers', async () => {
    await show();
    calls.length = 0;
    failTwirp = true;
    expect((await endLesson(app, teacher, lessonId)).status).toBe(200);
    await drain();
    failTwirp = false;
    now += 3_600_000;
    await drain();
    expect(calls.filter((c) => c.path.endsWith('DeleteRoom')).length).toBeGreaterThanOrEqual(2);
  });

  test('a media server that is down fails the start and shows nothing', async () => {
    failTwirp = true;
    expect((await show()).status).toBe(503);
    expect((await heartbeat()).show).toBeNull();
  });

  // Tez qayta boshlash: kompyuter yangi ko'rsatuvni eskisidan farqlay olishi kerak, kechikkan o'chirish yangisiga
  // tegmasligi kerak.
  test('a restarted show gets a new room', async () => {
    const first = roomOf((await show()).json.token);
    await stop(first);
    const second = roomOf((await show()).json.token);
    expect(second).not.toBe(first);
    calls.length = 0;
    await drain();
    expect(calls.map((c) => c.body)).toEqual([{ room: first }]);
  });

  test('late renew and stop from the replaced show leave the new show and lease intact', async () => {
    const first = (await show()).json.showId;
    const second = (await show()).json.showId;
    expect(first).not.toBe(second);
    now += 20_000;
    expect((await renew(first)).status).toBe(409);
    expect((await stop(first)).status).toBe(204);
    for (const [method, suffix] of [
      ['DELETE', ''],
      ['POST', '/renew'],
    ] as const) {
      expect(
        (await app.request(method, `/api/v1/lessons/${lessonId}/show${suffix}`, { cookie: teacher, body: {} })).status,
      ).toBe(400);
    }
    expect((await heartbeat()).show).toBe(second);
    await drain();
    expect(calls.filter((c) => c.path.endsWith('DeleteRoom')).map((c) => c.body)).toEqual([{ room: first }]);
    now += 11_000;
    expect((await heartbeat()).show).toBeNull();
  });

  // O'qituvchi tabni yopsa yoki aloqasi uzilsa ko'rsatuv o'zi tugaydi: o'quvchi ekrani qotib qolmaydi.
  test('a show the teacher stops renewing ends by itself', async () => {
    const room = roomOf((await show()).json.token);
    now += 20_000;
    expect((await renew(room)).status).toBe(204);
    now += 20_000;
    expect((await heartbeat()).show).toBe(room);
    now += 11_000;
    expect((await heartbeat()).show).toBeNull();
    expect((await asDevice('GET', '/api/v1/device/show')).status).toBe(409);
    calls.length = 0;
    await app.get<MaintenanceWorker>(MaintenanceWorker).tick(now);
    await drain();
    expect(calls.map((c) => c.body)).toEqual([{ room }]);
    expect((await renew(room)).status).toBe(409);
  });

  const signal = (path: string) => `${app.origin.replace('https:', 'wss:')}${path}`;

  test('the signalling socket is passed through to the media server', async () => {
    const ws = new WebSocket(signal('/rtc?access_token=abc'), { ca: app.ca, headers: { cookie: teacher } });
    const reply = await new Promise<string>((resolve, reject) => {
      ws.on('open', () => ws.send('salom'));
      ws.on('message', (m) => resolve(String(m)));
      ws.on('error', reject);
    });
    ws.close();
    expect(reply).toBe('/rtc?access_token=abc salom');
  });

  test('forwards the native SDK bearer header on /rtc without a session cookie or URL token', async () => {
    const ws = new WebSocket(signal('/rtc?protocol=15'), {
      ca: app.ca,
      headers: { authorization: 'Bearer one.two.three', cookie: teacher },
    });
    try {
      const reply = await new Promise<string>((resolve, reject) => {
        ws.once('open', () => ws.send('headers'));
        ws.once('message', (data) => resolve(String(data)));
        ws.once('error', reject);
      });
      expect(JSON.parse(reply)).toEqual({ bearer: true, cookie: false, path: '/rtc?protocol=15' });
    } finally {
      ws.close();
    }
  });

  test.each([
    ['/rtc', 'Basic abc'],
    ['/rtc', 'Bearer '],
    ['/rtc?access_token=other', 'Bearer one.two.three'],
  ])('rejects incomplete or conflicting credentials at %s', async (path, authorization) => {
    const ws = new WebSocket(signal(path), { ca: app.ca, headers: { authorization } });
    const status = await new Promise<number>((resolve, reject) => {
      ws.once('unexpected-response', (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      ws.once('open', () => {
        ws.close();
        reject(new Error('Kutilmagan media ulanishi'));
      });
      ws.once('error', reject);
    });
    expect(status).toBe(400);
  });

  // Proxy faqat signalizatsiya WebSocket'i: media serverning boshqa HTTP yo'llariga (Twirp) tunnel emas.
  test('nothing else reaches the media server through it', async () => {
    const noToken = new WebSocket(signal('/rtc'), { ca: app.ca });
    const status = await new Promise<number>((resolve) => {
      noToken.on('unexpected-response', (_r, res) => resolve(res.statusCode ?? 0));
      noToken.on('error', () => resolve(0));
    });
    expect(status).toBe(400);
    calls.length = 0;
    const url = new URL(app.origin);
    const socket = tlsConnect({ host: '127.0.0.1', port: Number(url.port), servername: 'localhost', ca: app.ca });
    await new Promise<void>((resolve) => socket.once('secureConnect', () => resolve()));
    // Upgrade'siz so'rov ortidan quvurga qo'yilgan Twirp chaqiruvi.
    socket.write(
      'GET /rtc?access_token=x HTTP/1.1\r\nHost: localhost\r\nUpgrade: h2c\r\nConnection: Upgrade\r\n\r\n' +
        'POST /twirp/livekit.RoomService/ListRooms HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\n\r\n{}',
    );
    socket.resume();
    await new Promise((r) => setTimeout(r, 500));
    socket.destroy();
    expect(calls).toEqual([]);
  });
});

describe('without a media server', () => {
  test('there is no show and no signalling route', async () => {
    const plain = await startTestApp();
    try {
      const { orgId, siteId } = await seedOrg(plain.db.db);
      await seedUser(plain.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }]);
      const cookie = await loginAs(plain, 'teacher1');
      expect((await plain.request('GET', '/api/v1/media', { cookie })).json).toEqual({ enabled: false });
      const ws = new WebSocket(`${plain.origin.replace('https:', 'wss:')}/rtc`, { ca: plain.ca });
      const status = await new Promise<number>((resolve) => {
        ws.on('unexpected-response', (_r, res) => resolve(res.statusCode ?? 0));
        ws.on('error', () => resolve(0));
      });
      expect(status).toBe(404);
    } finally {
      await plain.close();
    }
  });
});

// Taqdim etuvchi o'quvchi: o'qituvchi tanlagan kompyuter faqat uzatadi, sinfdoshlar va o'qituvchi faqat ko'radi.
// O'quvchidan hech nima so'ralmaydi (egasining 2026-12-08 qarori).
describe('student presentation', () => {
  let mate: { id: string; key: DeviceKey };
  let orgId: string;
  let siteId: string;
  beforeEach(async () => {
    const [lesson] = await app.db.db.select().from(lessons).where(eq(lessons.id, lessonId));
    ({ organizationId: orgId, siteId } = lesson as { organizationId: string; siteId: string });
    await endLesson(app, teacher, lessonId);
    const key = makeDeviceKey();
    mate = { id: await seedDevice(app.db.db, orgId, siteId, key.publicKey, { roomId }), key };
    await setHeartbeat(app.db.db, pc.id, now);
    await setHeartbeat(app.db.db, mate.id, now);
    lessonId = (await startLesson(app, teacher, roomId)).json.id;
  });

  const present = (deviceId: string, cookie = teacher) =>
    app.request('POST', `/api/v1/lessons/${lessonId}/show`, { cookie, body: { deviceId } });
  const watchAs = (d: { id: string; key: DeviceKey }) => {
    now += 1;
    return deviceRequest(app, d.key, d.id, 'GET', '/api/v1/device/show', undefined, now);
  };

  test('the chosen computer publishes its screen only; the others and the teacher only watch', async () => {
    const res = await present(pc.id);
    expect(res.status).toBe(200);
    for (const d of [pc, mate]) {
      for (const path of ['/api/v1/device/show/status', `/api/v1/device/show?showId=${res.json.showId}`]) {
        expect((await deviceRequest(app, d.key, d.id, 'GET', path, undefined, ++now)).status).toBe(409);
      }
    }
    expect(res.json.role).toBe('watch');
    const room = roomOf(res.json.token);
    expect(claims(res.json.token).video).toMatchObject({ canPublish: false, canSubscribe: true });

    const presenter = (await watchAs(pc)).json;
    expect(presenter.role).toBe('publish');
    expect(claims(presenter.token).video).toMatchObject({
      room,
      canPublish: true,
      canSubscribe: false,
      canPublishData: false,
      canPublishSources: ['screen_share'],
    });
    // Sinfdoshlar taqdim etuvchining qurilma id'sini ko'rmaydi.
    expect(claims(presenter.token).sub).not.toBe(pc.id);
    const watcher = (await watchAs(mate)).json;
    expect(watcher.role).toBe('watch');
    expect(claims(watcher.token).video).toMatchObject({ room, canPublish: false, canSubscribe: true });
    const [row] = await app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'lesson.show_start'));
    expect(row?.details).toEqual({ deviceId: pc.id });
  });

  test('only a computer of this lesson that is online, and only by the lesson owner', async () => {
    const key = makeDeviceKey();
    const outside = await seedDevice(app.db.db, orgId, siteId, key.publicKey, {});
    expect((await present(outside)).json.error.reason).toBe('not_in_lesson');
    expect((await present(pc.id, other)).status).toBe(403);
    await setHeartbeat(app.db.db, pc.id, now - 600_000);
    expect((await present(pc.id)).status).toBe(503);
  });

  test('showing the teacher screen again replaces the presenter', async () => {
    await present(pc.id);
    const mine = await show();
    expect(mine.json.role).toBe('publish');
    expect((await watchAs(pc)).json.role).toBe('watch');
  });

  test('ends when the presenting computer goes away', async () => {
    const room = (await present(pc.id)).json.showId;
    now += 20_000;
    await renew(room);
    await setHeartbeat(app.db.db, pc.id, now - 100_000);
    await app.get<MaintenanceWorker>(MaintenanceWorker).tick(now);
    expect((await watchAs(mate)).status).toBe(409);
  });
});
