import { eq } from 'drizzle-orm';
import { expect } from 'vitest';
import { controlLeases, meshBindings, remoteSessions, sites } from '../../src/db/schema.ts';
import { deviceRequest, makeDeviceKey, seedDevice } from '../support/device.ts';
import { idem, startLesson } from '../support/lesson.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { binary, migration } from './go-message-fixture.ts';
import { parity } from './parity.ts';

// C06: remote-sessions va mesh-binding yo‘llari MeshCentral’siz hubda (ikkala server ham MeshCentral’siz) bayt-ma-bayt bir xil.
// Haqiqiy MeshCentral bilan ochish, control_busy, device_offline va shlyuz: tests/contracts/go-meshcentral.contract.ts.
migration.skipIf(!binary)(
  'Go and Nest answer remote-session and mesh-binding routes with identical bytes without MeshCentral',
  async ({ hub }) => {
    const { nest, go } = hub;
    const db = nest.db.db;
    const { orgId, siteId, otherSiteId } = await seedOrg(db);
    const roomId = await seedRoom(db, orgId, siteId, '101');
    const teacherId = await seedUser(db, orgId, 'teacher', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
    const adminId = await seedUser(db, orgId, 'admin', [{ role: 'school_admin', siteId: null }]);
    await seedUser(db, orgId, 'other', [{ role: 'teacher', siteId }]);
    const teacher = await loginAs(nest, 'teacher');
    const admin = await loginAs(nest, 'admin');
    const other = await loginAs(nest, 'other');
    const key = makeDeviceKey();
    const deviceId = await seedDevice(db, orgId, siteId, key.publicKey, { roomId, hostname: 'pc-01' });
    const lesson = (await startLesson(nest, teacher, roomId)).json as { id: string };
    await db.update(sites).set({ meshDomainId: 'dom-a' }).where(eq(sites.id, siteId));
    const at = new Date(Date.UTC(2026, 11, 21, 8, 0, 0, 123));
    const [view] = await db
      .insert(remoteSessions)
      .values({
        organizationId: orgId,
        siteId,
        roomId,
        lessonId: lesson.id,
        deviceId,
        actorUserId: teacherId,
        mode: 'control',
        status: 'active',
        openedAt: at,
        expiresAt: new Date(Date.now() + 3_600_000),
      })
      .returning();
    if (!view) throw new Error('session');
    await db.insert(controlLeases).values({
      deviceId,
      organizationId: orgId,
      sessionId: view.id,
      fencing: 7,
      acquiredAt: at,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    const s = `/api/v1/remote-sessions/${view.id}`;
    const fixed = { 'idempotency-key': 'k-parity-remote-1' };

    await parity(hub, [
      {
        name: 'mesh-nodes unconfigured',
        method: 'GET',
        path: `/api/v1/sites/${siteId}/mesh-nodes`,
        cookie: admin,
        expectStatus: 409,
      },
      {
        name: 'mesh-nodes teacher',
        method: 'GET',
        path: `/api/v1/sites/${siteId}/mesh-nodes`,
        cookie: teacher,
        expectStatus: 403,
      },
      {
        name: 'mesh-nodes bad id',
        method: 'GET',
        path: '/api/v1/sites/nope/mesh-nodes',
        cookie: admin,
        expectStatus: 403,
      },
      {
        name: 'mesh-domain invalid',
        method: 'PUT',
        path: `/api/v1/sites/${siteId}/mesh-domain`,
        cookie: admin,
        body: { meshDomainId: 'A' },
        expectStatus: 400,
      },
      {
        name: 'mesh-domain extra',
        method: 'PUT',
        path: `/api/v1/sites/${siteId}/mesh-domain`,
        cookie: admin,
        body: { meshDomainId: 'a', x: 1 },
        expectStatus: 400,
      },
      {
        name: 'mesh-domain same',
        method: 'PUT',
        path: `/api/v1/sites/${siteId}/mesh-domain`,
        cookie: admin,
        body: { meshDomainId: 'dom-a' },
        expectStatus: 200,
      },
      {
        name: 'mesh-domain taken',
        method: 'PUT',
        path: `/api/v1/sites/${otherSiteId}/mesh-domain`,
        cookie: admin,
        body: { meshDomainId: 'dom-a' },
        expectStatus: 409,
      },
      {
        name: 'mesh-domain teacher',
        method: 'PUT',
        path: `/api/v1/sites/${siteId}/mesh-domain`,
        cookie: teacher,
        body: { meshDomainId: 'dom-b' },
        expectStatus: 403,
      },
      {
        name: 'bind unconfigured',
        method: 'PUT',
        path: `/api/v1/devices/${deviceId}/mesh-binding`,
        cookie: admin,
        body: { meshNodeId: 'n1' },
        expectStatus: 409,
      },
      {
        name: 'bind invalid',
        method: 'PUT',
        path: `/api/v1/devices/${deviceId}/mesh-binding`,
        cookie: admin,
        body: { meshNodeId: 'a/b' },
        expectStatus: 400,
      },
      {
        name: 'bind teacher',
        method: 'PUT',
        path: `/api/v1/devices/${deviceId}/mesh-binding`,
        cookie: other,
        body: { meshNodeId: 'n1' },
        expectStatus: 403,
      },
      {
        name: 'unbind not bound',
        method: 'DELETE',
        path: `/api/v1/devices/${deviceId}/mesh-binding`,
        cookie: admin,
        expectStatus: 409,
      },
      {
        name: 'open no key',
        method: 'POST',
        path: `/api/v1/lessons/${lesson.id}/remote-sessions`,
        cookie: teacher,
        body: { deviceId, mode: 'view' },
        expectStatus: 400,
      },
      {
        name: 'open bad body',
        method: 'POST',
        path: `/api/v1/lessons/${lesson.id}/remote-sessions`,
        cookie: teacher,
        headers: fixed,
        body: { deviceId, mode: 'edit' },
        expectStatus: 400,
      },
      {
        name: 'open unconfigured',
        method: 'POST',
        path: `/api/v1/lessons/${lesson.id}/remote-sessions`,
        cookie: teacher,
        headers: fixed,
        body: { deviceId, mode: 'view' },
        expectStatus: 409,
      },
      {
        name: 'open foreign lesson',
        method: 'POST',
        path: `/api/v1/lessons/${lesson.id}/remote-sessions`,
        cookie: other,
        headers: fixed,
        body: { deviceId, mode: 'view' },
        expectStatus: 403,
      },
      {
        name: 'open device admin',
        method: 'POST',
        path: `/api/v1/devices/${deviceId}/remote-sessions`,
        cookie: admin,
        headers: fixed,
        body: { mode: 'control' },
        expectStatus: 409,
      },
      {
        name: 'open device teacher',
        method: 'POST',
        path: `/api/v1/devices/${deviceId}/remote-sessions`,
        cookie: teacher,
        headers: fixed,
        body: { mode: 'view' },
        expectStatus: 403,
      },
      { name: 'get owner', method: 'GET', path: s, cookie: teacher, expectStatus: 200 },
      { name: 'get admin', method: 'GET', path: s, cookie: admin, expectStatus: 200 },
      { name: 'get other', method: 'GET', path: s, cookie: other, expectStatus: 403 },
      { name: 'get bad id', method: 'GET', path: '/api/v1/remote-sessions/nope', cookie: teacher, expectStatus: 403 },
      { name: 'ticket gateway off', method: 'POST', path: `${s}/ticket`, cookie: teacher, expectStatus: 409 },
      { name: 'ticket admin', method: 'POST', path: `${s}/ticket`, cookie: admin, expectStatus: 403 },
      { name: 'renew no fencing', method: 'POST', path: `${s}/renew`, cookie: teacher, body: {}, expectStatus: 400 },
      {
        name: 'renew bad fencing',
        method: 'POST',
        path: `${s}/renew`,
        cookie: teacher,
        body: { fencing: 7 },
        expectStatus: 400,
      },
      {
        name: 'renew gateway off',
        method: 'POST',
        path: `${s}/renew`,
        cookie: teacher,
        body: { fencing: '7' },
        expectStatus: 409,
      },
      { name: 'renew no body', method: 'POST', path: `${s}/renew`, cookie: teacher, expectStatus: 400 },
    ]);

    // Setup PC avto-bog‘lashi: MeshCentral’siz 409 capability_unavailable (imzo har serverga alohida).
    let stamp = Date.now();
    for (const server of [nest, go]) {
      const res = await deviceRequest(server, key, deviceId, 'POST', '/api/v1/device/mesh-binding/auto', {}, ++stamp);
      expect([res.status, (res.json as { error: { code: string } }).error.code]).toEqual([
        409,
        'capability_unavailable',
      ]);
      // MeshAgent o‘rnatuvchisi ham: go-fallback’da bu yo‘l Nest’ga uzatiladi, Go’ning o‘z javobi shu yerda tekshiriladi.
      const path = '/api/v1/device/mesh-agent?arch=x64';
      const agent = await deviceRequest(server, key, deviceId, 'GET', path, undefined, ++stamp);
      expect([agent.status, (agent.json as { error: { code: string } }).error.code]).toEqual([
        409,
        'capability_unavailable',
      ]);
    }
    expect(await db.select().from(meshBindings)).toEqual([]);

    // Yopish: Go yopadi, takroriy yopish (Nest ham) o‘zgartirmaydi; ikkala server ayni yopiq ko‘rinishni beradi.
    expect((await go.request('DELETE', s, { cookie: teacher, headers: idem() })).status).toBe(204);
    expect((await nest.request('DELETE', s, { cookie: teacher })).status).toBe(204);
    const [closed] = await db.select().from(remoteSessions).where(eq(remoteSessions.id, view.id));
    expect(closed).toMatchObject({ status: 'closed', closeReason: 'teacher', closedBy: teacherId });
    expect(await db.select().from(controlLeases)).toEqual([]);
    await parity(hub, [{ name: 'get closed', method: 'GET', path: s, cookie: admin, expectStatus: 200 }]);
    void adminId;
  },
);
