import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { heartbeatResponseSchema } from '@netschool/contracts';
import { expect, test } from 'vitest';
import { enroll } from '../../../companion/src/core/enroll.ts';
import { HubClient } from '../../../companion/src/core/hub-client.ts';
import { RequestSigner } from '../../../companion/src/core/identity.ts';
import { loadEnrollment } from '../../../companion/src/core/machine-store.ts';
import { startTestApp } from '../support/app.ts';
import { classroom } from './go-message-fixture.ts';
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
