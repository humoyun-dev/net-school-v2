import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { heartbeatResponseSchema } from '@netschool/contracts';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { enroll } from '../../../companion/src/core/enroll.ts';
import { HubClient } from '../../../companion/src/core/hub-client.ts';
import { RequestSigner } from '../../../companion/src/core/identity.ts';
import { loadEnrollment } from '../../../companion/src/core/machine-store.ts';
import { devices } from '../../src/db/schema.ts';
import { startTestApp } from '../support/app.ts';
import { binary, classroom, migration } from './go-message-fixture.ts';
import { probe } from './probe.ts';

test('native teacher follows a Companion from enrollment through heartbeat and room reassignment', async ({
  onTestFinished,
}) => {
  let now = Date.now();
  const app = await startTestApp({ now: () => now });
  onTestFinished(() => app.close());
  const root = await mkdtemp(join(tmpdir(), 'ns-room-roster-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const { siteId, admin, room, otherRoom, teacher, otherTeacher } = await classroom(app);
  const roster = (roomId: string, cookie: string) => ({ path: `/api/v1/rooms/${roomId}/devices`, cookie });
  const original = roster(room, teacher);
  const moved = roster(otherRoom, otherTeacher);
  const empty = { http: 200, body: { devices: [] } };
  const token = await app.request('POST', '/api/v1/enrollments', { cookie: admin, body: { siteId, roomId: room } });
  expect(token.status).toBe(201);
  const dir = join(root, 'machine');
  const hostname = 'roster-companion-01';
  const { deviceId } = await enroll({
    hubOrigin: app.origin,
    ca: app.ca,
    dir,
    token: token.json.token,
    hostname,
    facts: { platform: 'linux', arch: 'x64', sessionType: 'x11', screenAccess: 'unknown' },
  });
  const stored = loadEnrollment(dir);
  if (!stored) throw new Error('Qurilma profili saqlanmadi.');
  const pc = new HubClient({
    origin: stored.config.hubOrigin,
    ca: stored.ca,
    signer: new RequestSigner(stored.identity, () => now),
  });
  onTestFinished(() => pc.close());
  const device = { id: deviceId, roomId: room, siteId, hostname, agent: 'unbound', capabilities: { os: 'linux' } };
  const [claimed, second] = await probe(app, 'dotnet', 'roster-claim', [original, moved]);
  expect(claimed).toMatchObject({
    http: 200,
    body: { devices: [{ ...device, companion: { presence: 'never', lastHeartbeatAt: null } }] },
  });
  expect(second).toEqual(empty);

  await pc.json('POST', '/api/v1/device/heartbeat', {}, heartbeatResponseSchema);
  const lastHeartbeatAt = new Date(now).toISOString();
  const [online] = await probe(app, 'dotnet', 'roster-heartbeat', [original]);
  expect(online).toMatchObject({
    http: 200,
    body: { devices: [{ ...device, companion: { presence: 'online', lastHeartbeatAt } }] },
  });

  now += 30_000;
  const assigned = await app.request('PUT', `/api/v1/devices/${deviceId}/room`, {
    cookie: admin,
    body: { roomId: otherRoom },
  });
  expect(assigned.status).toBe(200);
  const [oldRoom, newRoom, denied] = await probe(app, 'dotnet', 'roster-moved', [
    original,
    moved,
    roster(otherRoom, teacher),
  ]);
  expect(oldRoom).toEqual(empty);
  expect(newRoom).toMatchObject({
    http: 200,
    body: { devices: [{ ...device, roomId: otherRoom, companion: { presence: 'stale', lastHeartbeatAt } }] },
  });
  expect(denied).toMatchObject({ http: 403, body: { error: { code: 'scope_denied' } } });
});

// Xuddi shu oqim faqat Go hub orqali: token, claim, heartbeat, ro'yxat va xonaga ko'chirish (Task 11). Go binari haqiqiy
// soatda ishlaydi, shuning uchun "stale" holat heartbeat vaqtini bazada 30 s orqaga surish bilan olinadi.
migration.skipIf(!binary)(
  'native teacher follows a Companion through the Go hub from enrollment through heartbeat and room reassignment',
  async ({ hub, onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), 'ns-room-roster-go-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const { siteId, admin, room, otherRoom, teacher, otherTeacher } = await classroom(hub.nest);
    const go = hub.go;
    const roster = async (roomId: string, cookie: string) => {
      const res = await go.request('GET', `/api/v1/rooms/${roomId}/devices`, { cookie });
      return { http: res.status, body: res.json };
    };
    const empty = { http: 200, body: { devices: [] } };
    const token = await go.request('POST', '/api/v1/enrollments', { cookie: admin, body: { siteId, roomId: room } });
    expect(token.status).toBe(201);
    const dir = join(root, 'machine');
    const hostname = 'roster-companion-go';
    const { deviceId } = await enroll({
      hubOrigin: go.origin,
      ca: go.ca,
      dir,
      token: token.json.token,
      hostname,
      facts: { platform: 'linux', arch: 'x64', sessionType: 'x11', screenAccess: 'unknown' },
    });
    const stored = loadEnrollment(dir);
    if (!stored) throw new Error('Qurilma profili saqlanmadi.');
    const pc = new HubClient({
      origin: stored.config.hubOrigin,
      ca: stored.ca,
      signer: new RequestSigner(stored.identity),
    });
    onTestFinished(() => pc.close());
    const device = { id: deviceId, roomId: room, siteId, hostname, agent: 'unbound', capabilities: { os: 'linux' } };
    expect(await roster(room, teacher)).toMatchObject({
      http: 200,
      body: { devices: [{ ...device, companion: { presence: 'never', lastHeartbeatAt: null } }] },
    });
    expect(await roster(otherRoom, otherTeacher)).toEqual(empty);

    await pc.json('POST', '/api/v1/device/heartbeat', {}, heartbeatResponseSchema);
    const [beat] = await hub.nest.db.db.select().from(devices).where(eq(devices.id, deviceId));
    expect(await roster(room, teacher)).toMatchObject({
      http: 200,
      body: {
        devices: [
          { ...device, companion: { presence: 'online', lastHeartbeatAt: beat?.lastHeartbeatAt?.toISOString() } },
        ],
      },
    });

    const aged = new Date(Date.now() - 30_000);
    await hub.nest.db.db.update(devices).set({ lastHeartbeatAt: aged }).where(eq(devices.id, deviceId));
    const assigned = await go.request('PUT', `/api/v1/devices/${deviceId}/room`, {
      cookie: admin,
      body: { roomId: otherRoom },
    });
    expect(assigned.status).toBe(200);
    expect(assigned.json).toMatchObject({ ...device, roomId: otherRoom, companion: { presence: 'stale' } });
    expect(await roster(room, teacher)).toEqual(empty);
    expect(await roster(otherRoom, otherTeacher)).toMatchObject({
      http: 200,
      body: {
        devices: [
          { ...device, roomId: otherRoom, companion: { presence: 'stale', lastHeartbeatAt: aged.toISOString() } },
        ],
      },
    });
    expect(await roster(otherRoom, teacher)).toMatchObject({ http: 403, body: { error: { code: 'scope_denied' } } });
  },
);
