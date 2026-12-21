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
const fronted = migration.extend({ messagePrototype: false, fallback: true });
const run = fronted.skipIf(!binary);

const asBrowser = (go: Pick<TestApp, 'request'>, nest: Pick<TestApp, 'origin'>): Pick<TestApp, 'request'> => ({
  request: (method, path, init) => go.request(method, path, { origin: nest.origin, ...init }),
});

run('Go forwards unported routes to Nest byte for byte', async ({ hub: { nest, go } }) => {
  const { siteId, admin } = await classroom(nest);
  const origin = nest.origin;
  await parity({ nest, go }, [
    { name: 'authenticated read', method: 'GET', path: '/api/v1/sites', cookie: admin, expectStatus: 200 },
    { name: 'read without a session', method: 'GET', path: '/api/v1/sites', expectStatus: 401 },
    { name: 'unknown route', method: 'GET', path: '/api/v1/no-such', expectStatus: 404 },
    { name: 'sub-resource', method: 'GET', path: `/api/v1/sites/${siteId}/rooms`, cookie: admin, expectStatus: 200 },
    {
      name: 'wrong credentials',
      method: 'POST',
      path: '/api/v1/auth/login',
      origin,
      body: { username: 'nobody', password: 'x' },
      expectStatus: 401,
    },
    // Tanani Go o'qimaydi: tekshiruvni NestJS o'zi bajaradi.
    { name: 'malformed JSON', method: 'POST', path: '/api/v1/auth/login', origin, body: '{', expectStatus: 400 },
    {
      name: 'oversized body',
      method: 'POST',
      path: '/api/v1/auth/login',
      origin,
      body: 'a'.repeat(65_537),
      expectStatus: 413,
    },
    { name: 'mutation without Origin', method: 'POST', path: '/api/v1/sites', origin: null, expectStatus: 403 },
  ]);
});

run('a login through Go keeps the session cookie and the response intact', async ({ hub: { nest, go } }) => {
  await classroom(nest);
  const login = (endpoint: Pick<TestApp, 'request'>) =>
    endpoint.request('POST', '/api/v1/auth/login', {
      origin: nest.origin,
      body: { username: 'admin', password: PASSWORD },
    });
  const direct = await login(nest);
  const proxied = await login(asBrowser(go, nest));
  expect(proxied.status).toBe(200);
  // Sessiya ID va muddat har loginda yangi: qolgan hamma atribut bir xil bo'lishi kerak.
  const shape = (res: typeof direct) =>
    res.headers
      .getSetCookie()
      .map((c) => c.replace(/^([^=]+)=[^;]*/, '$1=<sid>').replace(/(Expires)=[^;]*/i, '$1=<date>'));
  expect(shape(proxied)).toEqual(shape(direct));
  expect(shape(proxied)).toHaveLength(1);
  expect(shape(proxied)[0]).toMatch(/^__Host-ns_sid=<sid>; .*HttpOnly/);
  expect(proxied.json).toEqual(direct.json);
  // Go bergan cookie Nest'da ham, Go'ning o'zi ko'chirgan /me yo'lida ham ishlaydi.
  const cookie = proxied.headers.getSetCookie()[0]?.split(';')[0] ?? '';
  expect((await asBrowser(go, nest).request('GET', '/api/v1/sites', { cookie })).status).toBe(200);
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
  const beat = await deviceRequest(go, device.key, device.id, 'POST', '/api/v1/device/heartbeat', {}, stamp());
  expect(beat.status).toBe(200);
});

run('Go answers 503 upstream_unavailable with the correlation id when Nest is down', async ({ hub: { nest, go } }) => {
  await nest.close();
  const res = await go.request('GET', '/api/v1/sites', { headers: { 'x-correlation-id': 'nest-down-check' } });
  expect(res.status).toBe(503);
  expect(res.headers.get('x-correlation-id')).toBe('nest-down-check');
  expect(res.json).toEqual({
    error: { code: 'upstream_unavailable', message: 'Upstream service unavailable', correlationId: 'nest-down-check' },
  });
  // Go ko'chirgan yo'llar Nest'siz ishlaydi.
  expect((await go.request('GET', '/api/v1/healthz')).status).toBe(200);
});

run('the login throttle keys on the client address, not Go and not a spoofed header', async ({ hub: { nest, go } }) => {
  const via = asBrowser(go, nest);
  const attempt = (endpoint: Pick<TestApp, 'request'>, headers: Record<string, string> = {}) =>
    endpoint.request('POST', '/api/v1/auth/login', { body: { username: 'nobody', password: 'x' }, headers });
  // Mijoz o'z X-Forwarded-For'ini almashtirib limitdan qocholmaydi: Go uni o'z ko'rgan manzil bilan almashtiradi.
  const statuses: number[] = [];
  for (let i = 0; i < 31; i++) statuses.push((await attempt(via, { 'x-forwarded-for': `198.51.100.${i}` })).status);
  expect(statuses.slice(0, 30).every((s) => s === 401)).toBe(true);
  expect(statuses[30]).toBe(429);
  // Nest ishonchli proksidan kelgan X-Forwarded-For'ni ishlatadi: boshqa mijoz manzili boshqa chelak.
  expect((await attempt(nest, { 'x-forwarded-for': '203.0.113.77' })).status).toBe(401);
  expect((await attempt(nest, { 'x-forwarded-for': '203.0.113.77' })).status).toBe(401);
  // Go orqali kelgan mijoz esa hamon chegarada.
  expect((await attempt(via)).status).toBe(429);
});
