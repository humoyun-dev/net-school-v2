import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import cases from '../../../tests/migration/healthz.json' with { type: 'json' };
import { centralLink } from '../src/db/schema.ts';
import { startTestApp, type TestApp } from './support/app.ts';

let app: TestApp;

beforeAll(async () => {
  app = await startTestApp();
});

afterAll(async () => {
  await app?.close();
});

async function expectHealth(hub: TestApp, name: keyof typeof cases) {
  const res = await hub.request('GET', '/api/v1/healthz');
  expect(res.headers.get('content-type')).toMatch(/^application\/json\b/i);
  expect({ http: res.status, body: res.json }).toEqual(cases[name]);
}

test('response echoes a valid correlation id and replaces an invalid one', async () => {
  const valid = await app.request('GET', '/api/v1/healthz', { headers: { 'x-correlation-id': 'abc-12345' } });
  expect(valid.headers.get('x-correlation-id')).toBe('abc-12345');

  const invalid = await app.request('GET', '/api/v1/healthz', { headers: { 'x-correlation-id': 'bad id!' } });
  const replaced = invalid.headers.get('x-correlation-id');
  expect(replaced).not.toBe('bad id!');
  expect(replaced).toMatch(/^[0-9a-f-]{36}$/);
});

test('a JSON body over 64 KB is rejected with 413', async () => {
  const res = await app.request('POST', '/api/v1/auth/login', {
    body: { username: 'a'.repeat(70_000), password: 'x' },
  });
  expect(res.status).toBe(413);
  expect(res.json.error.code).toBe('validation_failed');
});

test('healthz reports the database state', async () => {
  await expectHealth(app, 'standalone');
  const broken = await startTestApp();
  try {
    await broken.db.close();
    await expectHealth(broken, 'dbDown');
  } finally {
    await broken.close();
  }
});

test('health reports mesh state', async () => {
  const link = { connected: true };
  const meshed = await startTestApp({ mesh: link });
  try {
    await expectHealth(meshed, 'meshUp');
    link.connected = false;
    await expectHealth(meshed, 'meshDown');
  } finally {
    await meshed.close();
  }
});

test('campus health uses the last sync until the 180-second boundary', async () => {
  let now = 1_800_000_000_000;
  const campus = await startTestApp({
    campus: { centralUrl: app.origin, centralCa: app.ca, keyFile: '' },
    now: () => now,
  });
  try {
    await expectHealth(campus, 'campusStale');
    await campus.db.db.insert(centralLink).values({ hubId: randomUUID(), joinedAt: new Date(now) });
    await expectHealth(campus, 'campusStale');
    await campus.db.db.update(centralLink).set({ lastSyncAt: new Date(now) });
    now += 180_000;
    await expectHealth(campus, 'campusFresh');
    now++;
    await expectHealth(campus, 'campusStale');
    await campus.db.close();
    await expectHealth(campus, 'campusDbDown');
  } finally {
    await campus.close();
  }
});
