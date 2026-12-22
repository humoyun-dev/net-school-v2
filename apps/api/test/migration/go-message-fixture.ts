import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { makeCert } from '@netschool/test-support';
import { expect, test } from 'vitest';
import { freePort, localHttps, startTestApp, type TestApp } from '../support/app.ts';
import { createTestDb } from '../support/db.ts';
import { deviceRequest, makeDeviceKey } from '../support/device.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';

// Panel e2e (apps/web) test-support paketini o'zi ko'ra olmaydi.
export { makeCert };

export type Gateway = ReturnType<typeof localHttps> & { kill(): Promise<void>; pid: number | undefined };
type Hub = {
  nest: TestApp;
  go: Gateway;
  // Ikkala server ko'radigan arxiv papkalari (belgi fayli bilan ulangan hajm).
  dirs: { files: string; recordings: string };
  // Shlyuzlarning ishchi katalogi va TLS juftligi: o'z ingress konfiguratsiyasini yozadigan sinov uchun.
  dir: string;
  tls: { cert: string; key: string };
  // extraEnv: shu nusxaga qo'shimcha o'zgaruvchilar (masalan, ishchilarni keyinroq yoqish uchun HUB_WORKERS_OWNER).
  // fixedPort: qayta ishga tushirilgan shlyuz eski manzilida ko'tarilishi uchun.
  startGateway(extraEnv?: Record<string, string>, fixedPort?: number): Promise<Gateway>;
  startIngress(backup: Gateway, executable: string): Promise<Gateway>;
  // HTTP rejimli ingress (TLS ochiladi): thumbnail yo'llari doim `pinned` shlyuzga, qolgani ikkalasiga navbat bilan.
  startPinnedIngress(pinned: Gateway, other: Gateway, executable: string): Promise<Gateway>;
};

// port berilmasa bo'sh port olinadi (panel e2e Go portini Nest'dan oldin bilishi kerak: PUBLIC_ORIGIN).
export async function startEndpoint(
  ca: string,
  stops: (() => Promise<void>)[],
  launch: (port: number) => ChildProcess | Promise<ChildProcess>,
  givenPort?: number,
): Promise<Gateway> {
  const port = givenPort ?? (await freePort());
  const endpoint = localHttps(port, ca);
  const child = await launch(port);
  let spawnError: Error | undefined;
  child.once('error', (error) => {
    spawnError = error;
  });
  const closed = new Promise<void>((done) => child.once('close', () => done()));
  const stop = async (signal: NodeJS.Signals) => {
    child.kill(signal);
    const force = setTimeout(() => child.kill('SIGKILL'), 2000);
    try {
      await closed;
    } finally {
      clearTimeout(force);
    }
  };
  stops.push(() => stop('SIGTERM'));
  const deadline = Date.now() + 8000;
  for (;;) {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null || child.signalCode) throw new Error('Sinov jarayoni ishga tushmadi');
    const health = await endpoint
      .request('GET', '/api/v1/healthz', { signal: AbortSignal.timeout(1000) })
      .catch(() => undefined);
    if (health?.status === 200) break;
    if (Date.now() > deadline) throw new Error('Sinov manzilidan HTTPS javobi kelmadi');
    await delay(50);
  }
  return { ...endpoint, kill: () => stop('SIGKILL'), pid: child.pid };
}

export const binary = process.env.MIGRATION_GO_HUB;
// `go build ./cmd/netschool-admin`.
export const adminBinary = process.env.MIGRATION_GO_ADMIN;

export function requireLocalGoLoad() {
  if (!binary) throw new Error('MIGRATION_GO_HUB sinov binariga ishora qilishi kerak');
  const db = URL.parse(process.env.TEST_DATABASE_URL ?? '');
  // Yuk sinovida ulanish parametrlaridan foydalanib boshqa hostga o‘tib ketmaslik kerak.
  if (
    !db ||
    !['postgres:', 'postgresql:'].includes(db.protocol) ||
    !['127.0.0.1', '[::1]', 'localhost'].includes(db.hostname) ||
    [...db.searchParams].some(([k, v]) => k !== 'sslmode' || !['disable', 'require', 'verify-full'].includes(v))
  ) {
    throw new Error('TEST_DATABASE_URL mahalliy sinov PostgreSQL manzili bo‘lishi kerak');
  }
}

export type MediaConfig = { url: string; apiKey: string; apiSecret: string };

export const migration = test.extend<{
  fallback: boolean;
  // true: fon ishchilari Go'da (ikkala serverga HUB_WORKERS_OWNER=go, Nest ishchilari yoqilgan, lekin ishga tushmaydi).
  workersGo: boolean;
  // LiveKit sozlamasi: ikkala serverga bir xil beriladi (Nest config.media, Go LIVEKIT_*). undefined — ekran uzatish o'chiq.
  media: MediaConfig | undefined;
  // RECORDINGS_ENABLED=true (ikkala serverda).
  recordings: boolean;
  // Dars fayllari (FILES_DIR, ikkala serverda bir papka); false — o'chiq.
  files: false | { maxBytes?: number; quotaBytes?: number };
  // Dastur paketlari ombori (PACKAGES_DIR, ikkala serverda bir papka); false — o'chiq.
  software: false | { publishers: string[]; maxBytes: number; updateKey: string };
  // Do'kondagi NetSchool extension ID'lari (ikkala serverda bir xil).
  extensionIds: { chrome: string | null; edge: string | null } | undefined;
  // HUB_EVENTS_POLL_MS (Go /events kutish paytidagi zaxira o'qish oralig'i); undefined — standart (1 s).
  eventsPoll: number | undefined;
  // Panel fayllari (WEB_DIST_DIR, ikkala serverda bir papka) va CSP frame-src uchun GATEWAY_PUBLIC_ORIGIN; undefined — panel yo'q.
  web: { dir: string; gatewayOrigin?: string } | undefined;
  hub: Hub;
}>({
  workersGo: false,
  media: undefined,
  recordings: false,
  files: false,
  software: false,
  extensionIds: undefined,
  eventsPoll: undefined,
  web: undefined,
  // true: Go ko'chirmagan yo'llarni shu Nest'ga uzatadi (HUB_NEST_UPSTREAM) va Go manzilini X-Forwarded-For uchun ishonchli deb biladi.
  fallback: false,
  hub: async ({ fallback, workersGo, media, recordings, files, software, extensionIds, eventsPoll, web }, use) => {
    if (!binary || !process.env.TEST_DATABASE_URL) throw new Error('MIGRATION_GO_HUB va TEST_DATABASE_URL kerak');
    const db = await createTestDb();
    try {
      const databaseUrl = db.databaseUrl;
      if (!databaseUrl) throw new Error('Ajratilgan PostgreSQL sinov bazasi kerak');
      const tls = await makeCert('localhost');
      // Go hubi har doim vaqtinchalik arxiv papkasi bilan ishlaydi: maintenance tozalashi hech qachon standart yo'lga tegmaydi.
      const recordingsDir = await mkdtemp(join(tmpdir(), 'ns-go-recordings-'));
      // Ulangan hajm belgisi: bo'sh arxiv + qatorlar bo'lsa Go tozalash ENOENT ni "o'chgan" deb o'qimaydi (README), sinov hajmi esa ulangan.
      await writeFile(join(recordingsDir, '.netschool-archive'), '');
      const filesDir = await mkdtemp(join(tmpdir(), 'ns-go-files-'));
      await writeFile(join(filesDir, '.netschool-archive'), '');
      const packagesDir = await mkdtemp(join(tmpdir(), 'ns-go-packages-'));
      const fileLimits = {
        maxBytes: files ? (files.maxBytes ?? 2 ** 20) : 0,
        quotaBytes: files ? (files.quotaBytes ?? 2 ** 28) : 0,
      };
      const nest = await startTestApp({
        db,
        tls,
        ...(fallback ? { trustedProxies: ['127.0.0.1'] } : {}),
        ...(workersGo ? { workers: true, workersOwner: 'go' as const } : {}),
        ...(media ? { media } : {}),
        ...(extensionIds ? { extensionIds } : {}),
        ...(web ? { webDistDir: web.dir, ...(web.gatewayOrigin ? { gatewayOrigin: web.gatewayOrigin } : {}) } : {}),
        ...(files ? { files: { dir: filesDir, ...fileLimits, retentionDays: 30 } } : {}),
        ...(software ? { software: { dir: packagesDir, ...software } } : {}),
        ...(recordings
          ? {
              recordings: {
                dir: recordingsDir,
                captureEnabled: true,
                retentionDays: 7,
                quotaBytes: 2 ** 40,
                maxSegmentBytes: 2 ** 25,
              },
            }
          : {}),
      });
      // Nest'ni o'chirib sinaydigan testlar uchun: teardown'dagi ikkinchi close zararsiz.
      const closeNest = nest.close;
      let closed: Promise<void> | undefined;
      nest.close = () => {
        closed ??= closeNest();
        return closed;
      };
      try {
        const dir = await mkdtemp(join(tmpdir(), 'ns-go-message-'));
        const stops: (() => Promise<void>)[] = [];
        try {
          const cert = join(dir, 'cert.pem');
          const key = join(dir, 'key.pem');
          await writeFile(cert, tls.cert, { mode: 0o600 });
          await writeFile(key, tls.key, { mode: 0o600 });
          const startGateway = (extraEnv: Record<string, string> = {}, fixedPort?: number) => {
            const launch = (port: number) =>
              spawn(resolve(binary), [], {
                cwd: dir,
                stdio: ['ignore', 'ignore', 'inherit'],
                env: {
                  HUB_ADDR: `127.0.0.1:${port}`,
                  // localHttps har so‘rovga o‘z manzilini Origin qilib qo‘yadi.
                  PUBLIC_ORIGIN: `https://localhost:${port}`,
                  ...(workersGo ? { HUB_WORKERS_OWNER: 'go' } : {}),
                  DATABASE_URL: databaseUrl,
                  ...(process.env.PGSSLMODE ? { PGSSLMODE: process.env.PGSSLMODE } : {}),
                  ...(process.env.PGSSLROOTCERT ? { PGSSLROOTCERT: process.env.PGSSLROOTCERT } : {}),
                  TLS_CERT_FILE: cert,
                  TLS_KEY_FILE: key,
                  ...(fallback ? { HUB_NEST_UPSTREAM: nest.origin, HUB_NEST_CA: cert } : {}),
                  ...(media
                    ? { LIVEKIT_URL: media.url, LIVEKIT_API_KEY: media.apiKey, LIVEKIT_API_SECRET: media.apiSecret }
                    : {}),
                  RECORDINGS_DIR: recordingsDir,
                  ...(files
                    ? {
                        FILES_DIR: filesDir,
                        FILES_MAX_BYTES: String(fileLimits.maxBytes),
                        FILES_QUOTA_BYTES: String(fileLimits.quotaBytes),
                      }
                    : {}),
                  ...(software
                    ? {
                        PACKAGES_DIR: packagesDir,
                        SOFTWARE_MAX_BYTES: String(software.maxBytes),
                        SOFTWARE_PUBLISHERS: software.publishers.join(','),
                        UPDATE_PUBLIC_KEY: software.updateKey,
                      }
                    : {}),
                  ...(extensionIds?.chrome ? { NETSCHOOL_EXTENSION_ID_CHROME: extensionIds.chrome } : {}),
                  ...(extensionIds?.edge ? { NETSCHOOL_EXTENSION_ID_EDGE: extensionIds.edge } : {}),
                  ...(web
                    ? {
                        WEB_DIST_DIR: web.dir,
                        ...(web.gatewayOrigin ? { GATEWAY_PUBLIC_ORIGIN: web.gatewayOrigin } : {}),
                      }
                    : {}),
                  ...(recordings ? { RECORDINGS_ENABLED: 'true' } : {}),
                  ...(eventsPoll ? { HUB_EVENTS_POLL_MS: String(eventsPoll) } : {}),
                  ...extraEnv,
                },
              });
            return startEndpoint(tls.cert, stops, launch, fixedPort);
          };
          const go = await startGateway();
          const startIngress = (backup: Gateway, executable: string) =>
            startEndpoint(tls.cert, stops, (port) => {
              const proxy = spawn(executable, ['-db', '-f', '/dev/stdin'], {
                cwd: dir,
                stdio: ['pipe', 'ignore', 'inherit'],
                env: { PATH: process.env.PATH },
              });
              proxy.stdin.on('error', () => {}); // Ishga tushish xatosini startEndpoint qaytaradi.
              proxy.stdin.end(`global
  maxconn 64
defaults
  mode tcp
  timeout connect 300ms
  retries 1
  timeout client 30s
  timeout server 30s
listen classroom
  option httpchk GET /api/v1/healthz
  http-check expect status 200
  bind 127.0.0.1:${port}
  default-server check inter 200ms fall 1 rise 1 check-ssl verify required ca-file cert.pem verifyhost localhost
  server primary 127.0.0.1:${new URL(go.origin).port}
  server backup 127.0.0.1:${new URL(backup.origin).port} backup
`);
              return proxy;
            });
          const startPinnedIngress = (pinned: Gateway, other: Gateway, executable: string) =>
            startEndpoint(tls.cert, stops, async (port) => {
              await writeFile(join(dir, 'bundle.pem'), `${tls.cert}\n${tls.key}`, { mode: 0o600 });
              const upstream = (name: string, gateway: Gateway) =>
                `server ${name} 127.0.0.1:${new URL(gateway.origin).port} ssl verify required ca-file cert.pem verifyhost localhost sni str(localhost)`;
              const proxy = spawn(executable, ['-db', '-f', '/dev/stdin'], {
                cwd: dir,
                stdio: ['pipe', 'ignore', 'inherit'],
                env: { PATH: process.env.PATH },
              });
              proxy.stdin.on('error', () => {});
              proxy.stdin.end(`global
  maxconn 64
defaults
  mode http
  timeout connect 300ms
  timeout client 30s
  timeout server 30s
  timeout tunnel 1h
frontend classroom
  bind 127.0.0.1:${port} ssl crt bundle.pem alpn http/1.1
  acl pinned_path path_reg ^/api/v1/(device/thumbnails|lessons/[^/]+/(thumbnails/stream|devices/[^/]+/thumbnail)|rooms/[^/]+/thumbnails/stream)/?$
  use_backend pinned if pinned_path
  default_backend shared
backend pinned
  ${upstream('pinned', pinned)}
backend shared
  balance roundrobin
  ${upstream('a', pinned)}
  ${upstream('b', other)}
`);
              return proxy;
            });
          await use({
            nest,
            go,
            dir,
            tls,
            dirs: { files: filesDir, recordings: recordingsDir },
            startGateway,
            startIngress,
            startPinnedIngress,
          });
        } finally {
          await Promise.all(stops.map((stop) => stop()));
          await rm(dir, { recursive: true, force: true });
        }
      } finally {
        await nest.close();
        await rm(recordingsDir, { recursive: true, force: true });
        await rm(filesDir, { recursive: true, force: true });
        await rm(packagesDir, { recursive: true, force: true });
      }
    } finally {
      await db.close();
    }
  },
});

// Avval B01 xabar marshrutlarisiz Go edi; endi marshrutlar doim yoqilgan, nom eski sinovlar uchun qoldirilgan.
export const profileMigration = migration;

export async function classroom(app: TestApp) {
  const { orgId, siteId } = await seedOrg(app.db.db);
  const room = await seedRoom(app.db.db, orgId, siteId, '101');
  const otherRoom = await seedRoom(app.db.db, orgId, siteId, '102');
  await seedUser(app.db.db, orgId, 'admin', [{ role: 'school_admin', siteId }]);
  await seedUser(app.db.db, orgId, 'teacher', [{ role: 'teacher', siteId }], { roomIds: [room] });
  await seedUser(app.db.db, orgId, 'other', [{ role: 'teacher', siteId }], { roomIds: [otherRoom] });
  const admin = await loginAs(app, 'admin');
  const teacher = await loginAs(app, 'teacher');
  const otherTeacher = await loginAs(app, 'other');

  let last = 0;
  const stamp = () => {
    last = Math.max(last + 1, Date.now());
    return last;
  };
  const enroll = async (hostname: string, roomId = room) => {
    const token = await app.request('POST', '/api/v1/enrollments', { cookie: admin, body: { siteId, roomId } });
    expect(token.status).toBe(201);
    const key = makeDeviceKey();
    const helper = makeDeviceKey();
    const claim = await app.request('POST', '/api/v1/enrollments/claim', {
      origin: null,
      body: {
        hostname,
        token: token.json.token,
        publicKey: key.publicKey,
        proof: key.sign(`NSCLAIM1\n${token.json.token}\n${key.publicKey}`),
        helperPublicKey: helper.publicKey,
        helperProof: helper.sign(`NSCLAIM1\n${token.json.token}\n${helper.publicKey}`),
        capabilities: {
          protocolVersion: 1,
          os: 'linux',
          architecture: 'x64',
          desktopSession: 'x11',
          capabilities: { 'classroom.message': { state: 'available' }, 'classroom.overlay': { state: 'available' } },
        },
      },
    });
    expect(claim.status).toBe(201);
    const id: string = claim.json.deviceId;
    expect((await deviceRequest(app, key, id, 'POST', '/api/v1/device/heartbeat', {}, stamp())).status).toBe(200);
    return { key, helper, id };
  };
  return { orgId, siteId, admin, room, otherRoom, teacher, otherTeacher, enroll, stamp };
}

export const receiptPath = (commandId: string) => `/api/v1/device/commands/${commandId}/receipt`;
