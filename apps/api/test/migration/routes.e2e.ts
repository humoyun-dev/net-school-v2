import { readFile } from 'node:fs/promises';
import { HttpAdapterHost } from '@nestjs/core';
import { expect, test } from 'vitest';
import { startTestApp } from '../support/app.ts';

test('the hub registers every HTTP method and path from the pilot v1 contract', async () => {
  const file = new URL('../../../../tests/migration/v1-routes.txt', import.meta.url);
  const required = (await readFile(file, 'utf8')).trimEnd().split('\n');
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
  } finally {
    await app.close();
  }
});
