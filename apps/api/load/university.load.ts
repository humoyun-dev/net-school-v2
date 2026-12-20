// P2f sintetik yuk sinovi: universitet miqyosi (bitta hub, 3000 kompyuter yozuvi, haqiqiy PostgreSQL). Qurilmalar
// ulanmaydi — o'lchanadigan narsa ommaviy amallarning server vaqti va natijalar bir vaqtda kelgandagi kechikish.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { meshBindings } from '../src/db/schema.ts';
import { startTestApp, type TestApp } from '../test/support/app.ts';
import { type DeviceKey, helperRequest, makeDeviceKey, seedDevice } from '../test/support/device.ts';
import { idem } from '../test/support/lesson.ts';
import { loginAs } from '../test/support/login.ts';
import { FakeMesh } from '../test/support/mesh.ts';
import { setSiteDomain } from '../test/support/power.ts';
import { seedOrg, seedUser } from '../test/support/seed.ts';

const COMPUTERS = 3000;
const BATCH = 500;
const p95 = (values: number[]) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1] ?? Number.NaN;
const timed = async <T>(fn: () => Promise<T>): Promise<[number, T]> => {
  const start = performance.now();
  const out = await fn();
  return [Math.round(performance.now() - start), out];
};

describe.skipIf(!process.env.TEST_DATABASE_URL)('university scale (synthetic)', () => {
  let app: TestApp;
  const dir = mkdtempSync(join(tmpdir(), 'ns-load-packages-'));
  const mesh = new FakeMesh();

  beforeAll(async () => {
    app = await startTestApp({
      deviceManagement: mesh.factory,
      software: { dir, maxBytes: 100_000, publishers: ['ab'.repeat(20)] },
    });
  });
  afterAll(async () => {
    await app?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test(`${COMPUTERS} computers: rollout and mass power action`, async () => {
    const { orgId, siteId } = await seedOrg(app.db.db);
    await setSiteDomain(app.db.db, siteId, '');
    const bossId = await seedUser(app.db.db, orgId, 'boss', [{ role: 'school_admin', siteId: null }]);
    const boss = await loginAs(app, 'boss');
    const pcs: { id: string; key: DeviceKey }[] = [];
    for (let i = 0; i < COMPUTERS; i++) {
      const key = makeDeviceKey();
      const id = await seedDevice(app.db.db, orgId, siteId, makeDeviceKey().publicKey, {
        hostname: `pc-${i}`,
        helperKey: key,
      });
      const nodeId = `node-${i}`;
      mesh.nodes.set(nodeId, { domain: '', name: `pc-${i}`, online: true });
      await app.db.db.insert(meshBindings).values({
        deviceId: id,
        organizationId: orgId,
        siteId,
        meshInstanceId: 'local',
        meshDomainId: '',
        meshNodeId: nodeId,
        boundBy: bossId,
      });
      pcs.push({ id, key });
    }
    const call = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
      app.request(method, `/api/v1${path}`, { cookie: boss, body, headers });

    const msi = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(1000)]);
    const pkg = (
      await app.request('POST', '/api/v1/software/packages?name=a&version=1&fileName=a.msi', {
        cookie: boss,
        raw: msi,
      })
    ).json;
    const body = { type: 'install', packageId: pkg.id, scope: { kind: 'organization' }, batchSize: BATCH };
    const [previewMs] = await timed(() => call('POST', '/software/actions/preview', body));
    const [createMs, created] = await timed(() =>
      call('POST', '/software/actions', { ...body, confirmDeviceCount: COMPUTERS }, idem()),
    );
    expect(created.status).toBe(202);

    // Birinchi partiyadagi hamma natija bir vaqtda; shu paytda boshqa kompyuterlarning lock-state so'rovlari.
    const helper = (d: { id: string; key: DeviceKey }, method: string, path: string, payload?: unknown) =>
      helperRequest(app, d.key, d.id, method, `/api/v1/device/helper${path}`, payload);
    const first = [];
    for (const d of pcs) {
      if (first.length === BATCH) break;
      if ((await helper(d, 'GET', '/software-action')).json.action) first.push(d);
    }
    const reports = first.map((d) =>
      timed(() => helper(d, 'PUT', `/software-action/${created.json.id}/result`, { outcome: 'done' })),
    );
    const polls = pcs.slice(-50).map((d) => timed(() => helper(d, 'GET', '/lock-state')));
    const reported = await Promise.all(reports);
    const polled = await Promise.all(polls);
    expect(reported.every(([, r]) => r.status === 204)).toBe(true);
    const [listMs] = await timed(() => call('GET', '/software/actions'));
    const [detailMs] = await timed(() => call('GET', `/software/actions/${created.json.id}`));

    const power = { type: 'reboot', scope: { kind: 'organization' } };
    const [powerPreviewMs, powerPreview] = await timed(() => call('POST', '/power-actions/preview', power));
    const [powerCreateMs, powered] = await timed(() =>
      call(
        'POST',
        '/power-actions',
        { ...power, confirmDeviceCount: COMPUTERS, previewToken: powerPreview.json.previewToken },
        idem(),
      ),
    );
    expect(powered.status).toBeLessThan(300);

    const result = {
      computers: COMPUTERS,
      rolloutPreviewMs: previewMs,
      rolloutCreateMs: createMs,
      simultaneousReports: BATCH,
      reportP95ms: p95(reported.map(([ms]) => ms)),
      lockStateP95DuringReportsMs: p95(polled.map(([ms]) => ms)),
      actionListMs: listMs,
      actionDetailMs: detailMs,
      powerPreviewMs,
      powerCreateMs,
    };
    process.stdout.write(`LOAD ${JSON.stringify(result)}\n`);
    // Rollout dars bloklashini sezilarli sekinlashtirmasin (eski qulflash bilan bu ~4.8 s edi).
    expect(result.lockStateP95DuringReportsMs).toBeLessThan(2_000);
    // Helper so'rov chegarasi 10 s.
    expect(result.reportP95ms).toBeLessThan(10_000);
  }, 600_000);
});
