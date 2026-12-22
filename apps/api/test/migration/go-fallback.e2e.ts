import { once } from 'node:events';
import { expect } from 'vitest';
import { WebSocket } from 'ws';
import { OutboxWorker } from '../../src/modules/workers/outbox.worker.ts';
import type { TestApp } from '../support/app.ts';
import { deviceRequest, signingInput } from '../support/device.ts';
import { startLesson } from '../support/lesson.ts';
import { PASSWORD } from '../support/seed.ts';
import { binary, classroom, migration } from './go-message-fixture.ts';
import { parity } from './parity.ts';

// Go old eshik: ko'chirmagan har yo'l NestJS'ga ketadi. Brauzer hub'ning bitta origin'iga ulanadi, shuning uchun
// proksi qilingan so'rovlar NestJS'ning o'z origin'ini yuboradi (testda ikki port).
const fronted = migration.extend({ fallback: true });
const run = fronted.skipIf(!binary);

const asBrowser = (go: Pick<TestApp, 'request'>, nest: Pick<TestApp, 'origin'>): Pick<TestApp, 'request'> => ({
  request: (method, path, init) => go.request(method, path, { origin: nest.origin, ...init }),
});

run('Go forwards unported routes to Nest byte for byte', async ({ hub: { nest, go } }) => {
  const { siteId, admin } = await classroom(nest);
  const origin = nest.origin;
  await parity({ nest, go }, [
    // Task 11 dan keyin qurilmalar va yozilish ham Go'da: proksi namunasi sifatida hali ko'chirilmagan quvvat va siyosat yo'llari.
    {
      name: 'authenticated read',
      method: 'GET',
      path: '/api/v1/power-schedules',
      cookie: admin,
      expectStatus: 200,
    },
    { name: 'read without a session', method: 'GET', path: '/api/v1/power-schedules', expectStatus: 401 },
    { name: 'unknown route', method: 'GET', path: '/api/v1/no-such', expectStatus: 404 },
    {
      name: 'sub-resource',
      method: 'GET',
      path: `/api/v1/policies/baseline?siteId=${siteId}`,
      cookie: admin,
      expectStatus: 200,
    },
    { name: 'mutation without a session', method: 'POST', path: '/api/v1/power-actions', origin, expectStatus: 401 },
    // Tanani Go o'qimaydi: tekshiruvni NestJS o'zi bajaradi.
    {
      name: 'malformed JSON',
      method: 'POST',
      path: '/api/v1/power-actions',
      cookie: admin,
      origin,
      body: '{',
      expectStatus: 400,
    },
    {
      name: 'oversized body',
      method: 'POST',
      path: '/api/v1/power-actions',
      cookie: admin,
      origin,
      body: 'a'.repeat(65_537),
      expectStatus: 413,
    },
    { name: 'mutation without Origin', method: 'POST', path: '/api/v1/power-actions', origin: null, expectStatus: 403 },
  ]);
});

// Login Go'ning o'zida: cookie atributlari Nest'nikidek, Go bergan sessiya proksi qilingan yo'lda ham ishlaydi.
run('a login answered by Go sets the same cookie and works on proxied routes', async ({ hub: { nest, go } }) => {
  await classroom(nest);
  const login = (endpoint: Pick<TestApp, 'request'>) =>
    endpoint.request('POST', '/api/v1/auth/login', { body: { username: 'admin', password: PASSWORD } });
  const direct = await login(nest);
  const viaGo = await login(go);
  expect(viaGo.status).toBe(200);
  // Sessiya ID va muddat har loginda yangi: qolgan hamma atribut bir xil bo'lishi kerak.
  const shape = (res: typeof direct) =>
    res.headers
      .getSetCookie()
      .map((c) => c.replace(/^([^=]+)=[^;]*/, '$1=<sid>').replace(/(Expires)=[^;]*/i, '$1=<date>'));
  expect(shape(viaGo)).toEqual(shape(direct));
  expect(shape(viaGo)).toHaveLength(1);
  expect(shape(viaGo)[0]).toMatch(/^__Host-ns_sid=<sid>; .*HttpOnly/);
  expect(viaGo.json).toEqual(direct.json);
  // Go bergan cookie Nest'ga uzatilgan yo'lda ham, Go'ning o'zi ko'chirgan /me yo'lida ham ishlaydi.
  const cookie = viaGo.headers.getSetCookie()[0]?.split(';')[0] ?? '';
  expect((await asBrowser(go, nest).request('GET', '/api/v1/power-schedules', { cookie })).status).toBe(200);
  expect((await go.request('GET', '/api/v1/me', { cookie })).status).toBe(200);
});

run('events long-poll through Go returns as soon as Nest has an event', async ({ hub: { nest, go } }) => {
  const { room, teacher } = await classroom(nest);
  const { cursor } = (await nest.request('GET', `/api/v1/events?roomId=${room}`, { cookie: teacher })).json;
  const began = Date.now();
  const poll = go.request('GET', `/api/v1/events?roomId=${room}&after=${cursor}&wait=25`, { cookie: teacher });
  await new Promise((r) => setTimeout(r, 500));
  expect((await startLesson(nest, teacher, room)).status).toBe(201);
  // Test Nest'ida fon ishchilari yo'q: xonani uyg'otadigan outbox qatorini qo'lda bajaramiz.
  await nest.get<OutboxWorker>(OutboxWorker).tick(Date.now());
  const res = await poll;
  expect(res.status).toBe(200);
  expect(Date.now() - began).toBeLessThan(10_000);
  expect(res.json.events.length).toBeGreaterThan(0);
});

// Go serveri 10 s o'qish/yozish taymauti bilan ishlaydi: uzoq long-poll uni kesmasligi kerak.
run('an idle long-poll outlives the Go server timeouts', async ({ hub: { nest, go } }) => {
  const { room, teacher } = await classroom(nest);
  const { cursor } = (await nest.request('GET', `/api/v1/events?roomId=${room}`, { cookie: teacher })).json;
  const began = Date.now();
  const res = await go.request('GET', `/api/v1/events?roomId=${room}&after=${cursor}&wait=12`, { cookie: teacher });
  expect(res.status).toBe(200);
  expect(res.json.events).toEqual([]);
  expect(Date.now() - began).toBeGreaterThanOrEqual(11_500);
});

run('a thumbnail WebSocket upgrade reaches Nest and works both ways', async ({ hub: { nest, go } }) => {
  const { room, teacher, enroll, stamp } = await classroom(nest);
  const device = await enroll('fallback-ws');
  expect((await startLesson(nest, teacher, room)).status).toBe(201);
  const url = new URL('/api/v1/device/thumbnails', go.origin);
  url.protocol = 'wss:';
  const connect = (id: string, key: typeof device.key) => {
    const at = stamp();
    return new WebSocket(url, {
      family: 4,
      ca: go.ca,
      handshakeTimeout: 3000,
      headers: {
        'x-ns-device-id': id,
        'x-ns-timestamp': String(at),
        'x-ns-signature': key.sign(signingInput('GET', url.pathname, at, '')),
      },
    });
  };
  // Imzo noto'g'ri: rad etishni Nest beradi (Go bu yo'lni bilmaydi).
  const wrong = connect(device.id, (await enroll('fallback-other')).key);
  const [refusal] = await Promise.all([once(wrong, 'error'), new Promise((r) => wrong.once('close', r))]);
  expect(String(refusal[0])).toContain('401');

  const ws = connect(device.id, device.key);
  await once(ws, 'open', { signal: AbortSignal.timeout(4000) });
  // Matnli kadr: Nest 1003 bilan yopadi, ya'ni kadr ham oldinga, yopish ham orqaga o'tdi.
  ws.send('matn');
  const [code, reason] = await once(ws, 'close', { signal: AbortSignal.timeout(4000) });
  expect([code, String(reason)]).toEqual([1003, 'binary only']);
});

run('a device request signed for the public path verifies through Go', async ({ hub: { nest, go } }) => {
  const { enroll, stamp } = await classroom(nest);
  const device = await enroll('fallback-signed');
  // Heartbeat Task 11 dan beri Go'da: imzo proksidan o'tishi hali ko'chirilmagan qurilma yo'lida tekshiriladi.
  const policy = await deviceRequest(go, device.key, device.id, 'GET', '/api/v1/device/policy', undefined, stamp());
  expect(policy.status).toBe(200);
  // Go'da MeshCentral yo'q va egasi nest: GET /device/mesh-agent Nest'ga uzatiladi, MeshCentral'siz Nest 409 qaytaradi.
  const agent = await deviceRequest(
    go,
    device.key,
    device.id,
    'GET',
    '/api/v1/device/mesh-agent?arch=x64',
    undefined,
    stamp(),
  );
  expect([agent.status, agent.json.error.code]).toEqual([409, 'capability_unavailable']);
});

run('Go answers 503 upstream_unavailable with the correlation id when Nest is down', async ({ hub: { nest, go } }) => {
  await nest.close();
  const res = await go.request('GET', '/api/v1/power-schedules', {
    headers: { 'x-correlation-id': 'nest-down-check' },
  });
  expect(res.status).toBe(503);
  expect(res.headers.get('x-correlation-id')).toBe('nest-down-check');
  expect(res.json).toEqual({
    error: { code: 'upstream_unavailable', message: 'Upstream service unavailable', correlationId: 'nest-down-check' },
  });
  // Go ko'chirgan yo'llar Nest'siz ishlaydi.
  expect((await go.request('GET', '/api/v1/healthz')).status).toBe(200);
});

// Go old eshik: login cheklovi soket manzili bo'yicha. Mijoz X-Forwarded-For'ni almashtirib limitdan qochib bo'lmaydi
// va Go'ning hisoblagichi Nest'nikidan alohida (Nest endi loginni ko'rmaydi).
run('the Go login throttle keys on the socket peer and ignores X-Forwarded-For', async ({ hub: { nest, go } }) => {
  const attempt = (endpoint: Pick<TestApp, 'request'>, headers: Record<string, string> = {}) =>
    endpoint.request('POST', '/api/v1/auth/login', { body: { username: 'nobody', password: 'x' }, headers });
  const statuses: number[] = [];
  for (let i = 0; i < 31; i++) statuses.push((await attempt(go, { 'x-forwarded-for': `198.51.100.${i}` })).status);
  expect(statuses.slice(0, 30).every((s) => s === 401)).toBe(true);
  expect(statuses[30]).toBe(429);
  expect((await attempt(go, { 'x-forwarded-for': '203.0.113.77' })).status).toBe(429);
  // Nest'ning o'z hisoblagichi bunga tegmaydi.
  expect((await attempt(nest)).status).toBe(401);
});
