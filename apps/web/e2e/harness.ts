import { spawn } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type Browser, chromium } from 'playwright';
import { lessons, meshBindings } from '../../api/src/db/schema.ts';
import { ThumbnailStore } from '../../api/src/modules/thumbnails/thumbnail-store.ts';
import { freePort, startTestApp, type TestApp } from '../../api/test/support/app.ts';
import { setCapabilities, setHeartbeat } from '../../api/test/support/caps.ts';
import { createTestDb } from '../../api/test/support/db.ts';
import {
  type DeviceKey,
  deviceRequest,
  makeDeviceKey,
  seedDevice,
  signingInput,
} from '../../api/test/support/device.ts';
import { FakeMesh } from '../../api/test/support/mesh.ts';
import { setSiteDomain } from '../../api/test/support/power.ts';
import { seedOrg, seedRoom, seedUser } from '../../api/test/support/seed.ts';

export const DIST = join(import.meta.dirname, '..', 'dist');

export interface SeededDevice {
  id: string;
  key: DeviceKey;
  hostname: string;
  nodeId: string;
}

export interface World {
  app: TestApp;
  mesh: FakeMesh;
  browser: Browser;
  orgId: string;
  roomId: string;
  devices: SeededDevice[];
  activeLessonId(): Promise<string>;
  heartbeat(): Promise<void>;
  // Qurilma miniaturasi: Nest rejimida xotira ombori, Go rejimida imzolangan POST /device/thumbnails (oqimni Go beradi).
  putThumbnail(device: SeededDevice, lessonId: string, jpeg: Buffer): Promise<void>;
  // Qurilmalar buyruqlarni oladi va `succeeded` receipt yuboradi (Companion o'rnida).
  ackAll(): Promise<number>;
  close(): Promise<void>;
}

// Chromium faqat test sertifikatining public key'iga ishonadi (TLS tekshiruvi o'chirilmaydi).
export function spki(certPem: string): string {
  const der = createPublicKey(certPem).export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('base64');
}

// E2E_HUB=go: brauzer Go hub'ga ulanadi (panelni Go beradi), ko'chirilmagan yo'llar (quvvat, dasturlar, mesh) ortidagi
// NestJS'ga uzatiladi (HUB_NEST_UPSTREAM). Nest panel papkasisiz ishga tushadi: Go panelni berolmasa test yiqiladi.
async function startApp(options: Parameters<typeof startTestApp>[0] & object): Promise<TestApp> {
  if (process.env.E2E_HUB !== 'go') return startTestApp({ ...options, webDistDir: DIST });
  const binary = process.env.MIGRATION_GO_HUB;
  if (!binary || !process.env.TEST_DATABASE_URL)
    throw new Error('E2E_HUB=go uchun MIGRATION_GO_HUB va TEST_DATABASE_URL kerak');
  const { makeCert, startEndpoint } = await import('../../api/test/migration/go-message-fixture.ts');
  const db = await createTestDb();
  if (!db.databaseUrl) throw new Error('E2E_HUB=go ajratilgan PostgreSQL bazasini talab qiladi');
  const tls = await makeCert('localhost');
  const port = await freePort();
  const origin = `https://localhost:${port}`;
  const nest = await startTestApp({ ...options, db, tls, publicOrigin: origin, trustedProxies: ['127.0.0.1'] });
  const dir = mkdtempSync(join(tmpdir(), 'ns-web-e2e-go-'));
  const stops: (() => Promise<void>)[] = [];
  const cert = join(dir, 'cert.pem');
  const key = join(dir, 'key.pem');
  writeFileSync(cert, tls.cert, { mode: 0o600 });
  writeFileSync(key, tls.key, { mode: 0o600 });
  const go = await startEndpoint(
    tls.cert,
    stops,
    (p) =>
      spawn(resolve(binary), [], {
        cwd: dir,
        stdio: ['ignore', 'ignore', 'inherit'],
        env: {
          HUB_ADDR: `127.0.0.1:${p}`,
          PUBLIC_ORIGIN: origin,
          DATABASE_URL: db.databaseUrl,
          ...(process.env.PGSSLMODE ? { PGSSLMODE: process.env.PGSSLMODE } : {}),
          ...(process.env.PGSSLROOTCERT ? { PGSSLROOTCERT: process.env.PGSSLROOTCERT } : {}),
          TLS_CERT_FILE: cert,
          TLS_KEY_FILE: key,
          HUB_NEST_UPSTREAM: nest.origin,
          HUB_NEST_CA: cert,
          WEB_DIST_DIR: DIST,
          RECORDINGS_DIR: join(dir, 'recordings'),
        },
      }),
    port,
  );
  return {
    ...nest,
    origin: go.origin,
    request: go.request,
    close: async () => {
      await Promise.all(stops.map((stop) => stop()));
      await nest.close();
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function startWorld(): Promise<World> {
  if (!existsSync(join(DIST, 'index.html')))
    throw new Error("apps/web/dist yo'q: avval `pnpm --filter @netschool/web build`");
  const mesh = new FakeMesh();
  const app = await startApp({
    software: { dir: mkdtempSync(join(tmpdir(), 'ns-web-e2e-')), maxBytes: 1_000_000, publishers: ['ab'.repeat(20)] },
    deviceManagement: mesh.factory,
    mesh: { connected: true },
    workers: true,
  });
  const { orgId, siteId } = await seedOrg(app.db.db);
  await setSiteDomain(app.db.db, siteId, '');
  const roomId = await seedRoom(app.db.db, orgId, siteId, '101');
  const adminId = await seedUser(app.db.db, orgId, 'admin1', [{ role: 'school_admin', siteId: null }]);
  await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
  const devices: SeededDevice[] = [];
  for (const hostname of ['pc-01', 'pc-02']) {
    const key = makeDeviceKey();
    const id = await seedDevice(app.db.db, orgId, siteId, key.publicKey, {
      roomId,
      hostname,
      helperKey: hostname === 'pc-01' ? makeDeviceKey() : undefined,
    });
    await setCapabilities(app.db.db, orgId, id, {
      'classroom.message': { state: 'available' },
      'classroom.overlay': { state: 'available' },
      'classroom.thumbnails': { state: 'available' },
    });
    const nodeId = `node-${hostname}`;
    mesh.nodes.set(nodeId, { domain: '', name: hostname, online: true });
    await app.db.db.insert(meshBindings).values({
      deviceId: id,
      organizationId: orgId,
      siteId,
      meshInstanceId: 'local',
      meshDomainId: '',
      meshNodeId: nodeId,
      boundBy: adminId,
    });
    devices.push({ id, key, hostname, nodeId });
  }
  const heartbeat = async () => {
    for (const d of devices) await setHeartbeat(app.db.db, d.id, Date.now());
  };
  await heartbeat();
  const browser = await chromium.launch({
    headless: true,
    args: [`--ignore-certificate-errors-spki-list=${spki(app.ca)}`],
  });
  return {
    app,
    mesh,
    browser,
    orgId,
    roomId,
    devices,
    heartbeat,
    async putThumbnail(device, lessonId, jpeg) {
      if (process.env.E2E_HUB !== 'go') {
        app.get<ThumbnailStore>(ThumbnailStore).put(device.id, lessonId, jpeg);
        return;
      }
      const path = '/api/v1/device/thumbnails';
      const ts = Date.now();
      const res = await app.request('POST', path, {
        raw: jpeg,
        origin: null,
        headers: {
          'content-type': 'image/jpeg',
          'x-ns-device-id': device.id,
          'x-ns-timestamp': String(ts),
          'x-ns-signature': device.key.sign(signingInput('POST', path, ts, jpeg)),
        },
      });
      if (res.status !== 204) throw new Error(`thumbnail POST ${res.status}`);
    },
    // Tugmani bosish bilan dars yozuvi orasida poyga bor (qurilma kartochkalari dars boshlanmasdan ham ko'rinadi): kutiladi.
    async activeLessonId() {
      for (const deadline = Date.now() + 10_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 100))) {
        const row = (await app.db.db.select().from(lessons)).find((l) => l.status === 'active');
        if (row) return row.id;
      }
      throw new Error('no active lesson');
    },
    async ackAll() {
      let n = 0;
      for (const d of devices) {
        const res = await deviceRequest(app, d.key, d.id, 'GET', '/api/v1/device/commands?wait=0');
        for (const c of (res.json?.commands ?? []) as { commandId: string }[]) {
          const path = `/api/v1/device/commands/${c.commandId}/receipt`;
          await deviceRequest(app, d.key, d.id, 'POST', path, { status: 'acknowledged' });
          await deviceRequest(app, d.key, d.id, 'POST', path, { status: 'succeeded' });
          n += 1;
        }
      }
      return n;
    },
    async close() {
      await browser.close().catch(() => {});
      await app.close();
    },
  };
}
