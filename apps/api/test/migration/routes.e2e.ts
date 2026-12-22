import { readFile } from 'node:fs/promises';
import { HttpAdapterHost } from '@nestjs/core';
import { expect, test } from 'vitest';
import { startTestApp } from '../support/app.ts';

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
