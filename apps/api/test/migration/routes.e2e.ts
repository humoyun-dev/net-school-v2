import { readFile } from 'node:fs/promises';
import { HttpAdapterHost } from '@nestjs/core';
import { expect, test } from 'vitest';
import { startTestApp, type TestApp, type TestResponse } from '../support/app.ts';
import { deviceRequest } from '../support/device.ts';
import { loginAs } from '../support/login.ts';
import { binary, classroom, migration } from './go-message-fixture.ts';

const routeList = async (name: string) =>
  (await readFile(new URL(`../../../../tests/migration/${name}`, import.meta.url), 'utf8')).trimEnd().split('\n');

// Ikki yo‘nalish: v1 ro‘yxatidagi yo‘l NestJS’da bor, NestJS’dagi yo‘l esa `go-routes.txt` da (Go tomoni: routes_test.go).
// `GET /api/v1/device/show/status` pilotdan keyin qo‘shilgan, lekin go ⊂ v1 tekshiruvi uchun v1 ro‘yxatida turadi.
// WS upgrade yo‘llari Express router’ida yo‘q, bu yerda ko‘rinmaydi.
test('NestJS registers every pilot v1 route and has no route that the Go hub list lacks', async () => {
  const required = await routeList('v1-routes.txt');
  const app = await startTestApp();
  try {
    // Nest ishga tushgach Express ro‘yxatida middleware va aniq marshrutlar birga turadi.
    type Layer = { route?: { path: string; methods: Record<string, boolean> } };
    const adapter = app.get<HttpAdapterHost>(HttpAdapterHost).httpAdapter;
    const { router } = adapter.getInstance<{ router: { stack: Layer[] } }>();
    const routes = router.stack.flatMap(({ route }) => {
      if (!route?.path.startsWith('/api/v1/')) return [];
      return Object.keys(route.methods)
        .filter((method) => route.methods[method])
        .map((method) => `${method.toUpperCase()} ${route.path}`);
    });
    expect(new Set(routes).size).toBe(routes.length);
    const registered = new Set(routes);
    expect(required.filter((route) => !registered.has(route))).toEqual([]);
    const ported = new Set(await routeList('go-routes.txt'));
    expect([...registered].filter((route) => !ported.has(route))).toEqual([]);
  } finally {
    await app.close();
  }
});

type Endpoint = Pick<TestApp, 'request'>;
const NOWHERE = '00000000-0000-4000-8000-000000000000';
const isoTime = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g;
const view = (res: TestResponse) => ({
  status: res.status,
  contentType: res.headers.get('content-type'),
  cacheControl: res.headers.get('cache-control'),
  // Javobdagi "hozir" vaqti ikki serverda bir millisekundga tushmaydi: faqat shu qiymatlar niqoblanadi.
  body: res.bytes.toString('latin1').replace(isoTime, '<time>'),
  etag: isoTime.test(res.bytes.toString('latin1')) ? '<time>' : res.headers.get('etag'),
});

// TestRouteCoverage'ning Go varianti (C08): proksisiz (fallback: false) Go hub har v1 amaliga NestJS bilan bir xil javob
// beradi. Har amal sessiyasiz, Origin'siz, admin, o'qituvchi va (qurilma yo'llarida) imzoli qurilma nomidan yuboriladi;
// ID'lar mavjud emas va tana bo'sh, ya'ni bu darvoza, tekshiruv va rad javoblarini solishtiradi. Muvaffaqiyatli
// ssenariylar go-*.e2e.ts fayllarida.
migration.skipIf(!binary)('the Go hub answers every v1 operation like NestJS without a fallback', async ({ hub }) => {
  const { nest, go } = hub;
  const required = await routeList('v1-routes.txt');
  expect(required).toHaveLength(141);
  expect((await routeList('go-routes.txt')).toSorted()).toEqual(required.toSorted());
  const { admin, teacher, enroll, stamp } = await classroom(nest);
  const device = await enroll('sweep');
  const differences: string[] = [];
  let compared = 0;
  for (const line of required) {
    const [method = '', pattern = ''] = line.split(' ');
    const path = pattern.replace(':sha256', 'a'.repeat(64)).replace(/:[A-Za-z]+/g, NOWHERE);
    const body = ['POST', 'PUT', 'PATCH'].includes(method) ? {} : undefined;
    const logout = path === '/api/v1/auth/logout';
    // Bir xil correlation ID: xato konverti baytlari ham solishtiriladi.
    const fixed = (endpoint: Endpoint): Endpoint => ({
      request: (m, p, init) =>
        endpoint.request(m, p, { ...init, headers: { ...init?.headers, 'x-correlation-id': 'route-sweep' } }),
    });
    const send = (cookie?: string, origin?: null) => (endpoint: Endpoint) =>
      fixed(endpoint).request(method, path, { cookie, origin, body });
    const as = async (username: string, cookie: string) => {
      // Chiqish sessiyani yopadi: har serverga alohida sessiya.
      if (!logout) return [send(cookie), send(cookie)] as const;
      return [send(await loginAs(nest, username)), send(await loginAs(nest, username))] as const;
    };
    const identities: [
      name: string,
      pair: readonly [(e: Endpoint) => Promise<TestResponse>, (e: Endpoint) => Promise<TestResponse>],
    ][] = [
      ['anonymous', [send(), send()]],
      ['school_admin', await as('admin', admin)],
      ['teacher', await as('teacher', teacher)],
    ];
    if (method !== 'GET') identities.push(['no origin', [send(admin, null), send(admin, null)]]);
    if (path.startsWith('/api/v1/device/')) {
      const signed = (endpoint: Endpoint) =>
        deviceRequest(fixed(endpoint), device.key, device.id, method, path, body, stamp());
      identities.push(['signed device', [signed, signed]]);
    }
    for (const [name, [toNest, toGo]] of identities) {
      const expected = view(await toNest(nest));
      const actual = view(await toGo(go));
      compared++;
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        differences.push(`${line} [${name}]\n  nest ${JSON.stringify(expected)}\n  go   ${JSON.stringify(actual)}`);
      }
    }
  }
  console.info(
    `route sweep: ${required.length} operations, ${compared} comparisons, ${differences.length} differences`,
  );
  expect(differences.join('\n')).toBe('');
});
