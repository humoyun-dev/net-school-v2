import { request as httpsRequest } from 'node:https';
import { createServer } from 'node:net';
import type { INestApplication, Type } from '@nestjs/common';
import { makeCert, type TestCert } from '@netschool/test-support';
import { createApp } from '../../src/app.ts';
import type { ApiConfig, CampusConfig } from '../../src/config/config.ts';
import type { DeviceManagementFactory } from '../../src/modules/devices/mesh.ts';
import type { MeshAgentSource } from '../../src/modules/devices/mesh-agent-source.ts';
import type { MeshLink } from '../../src/modules/health/health.controller.ts';
import type { RemoteUpstream } from '../../src/modules/remote-sessions/remote-gateway.ts';
import { createTestDb, type TestDb } from './db.ts';

export interface TestResponse {
  status: number;
  headers: Headers;
  // biome-ignore lint/suspicious/noExplicitAny: test javoblarini erkin o'qish uchun
  json: any;
  // Xom javob tanasi (ikkilik javoblar, masalan JPEG, uchun).
  bytes: Buffer;
}

export interface TestApp {
  origin: string;
  db: TestDb;
  ca: string;
  request(
    method: string,
    path: string,
    // raw — ikkilik tana (paket yuklash); body bilan birga berilmaydi.
    init?: {
      body?: unknown;
      raw?: Buffer;
      cookie?: string;
      headers?: Record<string, string>;
      origin?: string | null;
      signal?: AbortSignal;
    },
  ): Promise<TestResponse>;
  // Nest provider'iga to'g'ridan-to'g'ri kirish (workerlar, notifier).
  get<T>(token: unknown): T;
  // `force`: ochiq (keep-alive) ulanishlar ham uziladi, aks holda hub qurilmalar bilan band bo'lsa yopilmaydi (hub uzilishini taqlid qilish).
  close(opts?: { force?: boolean }): Promise<void>;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() =>
        address && typeof address === 'object' ? resolve(address.port) : reject(new Error('no port')),
      );
    });
  });
}

export async function startTestApp(
  opts: {
    now?: () => number;
    tls?: TestCert;
    controllers?: Type[];
    db?: TestDb;
    deviceManagement?: DeviceManagementFactory | null;
    // Soxta MeshAgent o'rnatuvchisi; berilmasa (undefined) config.mesh'dan, null — o'chiq.
    meshAgents?: MeshAgentSource | null;
    // Soxta remote upstream; berilmasa gateway o'chiq. Gateway listener'ini test o'zi ochadi (listen).
    remote?: RemoteUpstream | null;
    // Soxta MeshCentral ulanish holati (healthz); berilmasa `mesh: disabled`.
    mesh?: MeshLink | null;
    // Fon workerlari (haqiqiy taymer bilan); berilmasa o'chiq — testlar tick'ni qo'lda chaqiradi.
    workers?: boolean;
    // Panel fayllari katalogi (WEB_DIST_DIR); berilmasa SPA berilmaydi.
    webDistDir?: string;
    extensionIds?: { chrome: string | null; edge: string | null };
    // P2g: paketlar katalogi; berilmasa katalog o'chiq.
    software?: { dir: string; maxBytes: number; publishers: string[]; updateKey?: string };
    // P2a: media server (LiveKit); berilmasa o'chiq.
    media?: { url: string; apiKey: string; apiSecret: string };
    // P2b: dars fayllari; berilmasa o'chiq.
    files?: { dir: string; maxBytes: number; quotaBytes: number; retentionDays: number };
    // Ekran yozuvi segmentlari; berilmasa o'chiq.
    recordings?: NonNullable<ApiConfig['recordings']>;
    // Gateway public origin'i (CSP frame-src); remote berilmasa ham config'ga yoziladi.
    gatewayOrigin?: string;
    // P3c: kampus hub'i (markaz manzili, CA pin, kalit fayli); berilmasa standalone.
    campus?: CampusConfig;
    // Go hub old eshik bo'lganda: shu soket manzillaridan kelgan X-Forwarded-For ishoniladi.
    trustedProxies?: string[];
    workersOwner?: 'nest' | 'go';
    // Brauzer boshqa origin (Go old eshik) orqali ulansa, Origin tekshiruvi shu qiymatga teng bo'lishi kerak.
    publicOrigin?: string;
    // Qayta ishga tushirish sinovlari: qurilma profilida hub manzili qotirilgan, shuning uchun yangi nusxa shu portda ochiladi.
    port?: number;
  } = {},
): Promise<TestApp> {
  const db = opts.db ?? (await createTestDb());
  const cert = opts.tls ?? (await makeCert('localhost'));
  const port = opts.port ?? (await freePort());
  const origin = `https://localhost:${port}`;
  const remote = opts.remote ?? null;
  const app: INestApplication = await createApp(
    {
      port,
      host: '127.0.0.1',
      publicOrigin: opts.publicOrigin ?? origin,
      tls: cert,
      databaseUrl: 'unused',
      // Gateway upstream endpoint'i config.mesh'dan olinadi; soxta upstream bilan unga hech qachon ulanilmaydi.
      mesh: remote
        ? { url: 'wss://127.0.0.1:9/control.ashx', username: 'unused', password: 'unused', ca: cert.cert }
        : null,
      meshInstanceId: 'local',
      gateway: remote
        ? { port: 0, publicOrigin: opts.gatewayOrigin ?? 'https://localhost:8444' }
        : opts.gatewayOrigin
          ? { port: 0, publicOrigin: opts.gatewayOrigin }
          : null,
      webDistDir: opts.webDistDir ?? null,
      extensionIds: opts.extensionIds ?? { chrome: null, edge: null },
      software: opts.software ?? null,
      files: opts.files ?? null,
      recordings: opts.recordings ?? null,
      media: opts.media ?? null,
      campus: opts.campus ?? null,
      trustedProxies: opts.trustedProxies,
      workersOwner: opts.workersOwner,
    },
    {
      db: db.db,
      now: opts.now,
      controllers: opts.controllers,
      deviceManagement: opts.deviceManagement ?? null,
      meshAgents: opts.meshAgents,
      remote,
      mesh: opts.mesh ?? null,
      workers: opts.workers ?? false,
      logger: false,
    },
  );
  await app.listen(port, '127.0.0.1');

  return {
    db,
    ...localHttps(port, cert.cert),
    get<T>(token: unknown): T {
      return app.get(token as never, { strict: false }) as T;
    },
    async close(closeOpts) {
      const closing = app.close();
      // Nest avval hook'larni ishlatib, so'ng tinglovchini yopadi: shu vaqt ichida qurilmalar yangi ulanish ochishi mumkin, shuning uchun takroran uziladi.
      const sweep = closeOpts?.force ? setInterval(() => app.getHttpServer().closeAllConnections(), 20) : undefined;
      try {
        await closing;
      } finally {
        clearInterval(sweep);
      }
      // Tashqaridan berilgan DB'ni chaqiruvchi yopadi.
      if (!opts.db) await db.close().catch(() => {});
    },
  };
}

export function localHttps(port: number, ca: string): Pick<TestApp, 'origin' | 'ca' | 'request'> {
  const origin = `https://localhost:${port}`;
  return {
    origin,
    ca,
    request(method, path, init = {}) {
      const body = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
      const headers: Record<string, string> = { ...init.headers };
      if (body !== undefined && !('content-type' in headers))
        headers['content-type'] = init.raw ? 'application/octet-stream' : 'application/json';
      if (init.raw) headers['content-length'] = String(init.raw.length);
      if (init.cookie) headers.cookie = init.cookie;
      // Brauzer o'zgartiruvchi so'rovlarda Origin yuboradi; null — Origin'siz so'rov.
      if (init.origin !== null && !('origin' in headers)) headers.origin = init.origin ?? origin;
      return new Promise((resolve, reject) => {
        const req = httpsRequest(
          { host: '127.0.0.1', port, servername: 'localhost', ca, method, path, headers, signal: init.signal },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              const bytes = Buffer.concat(chunks);
              const text = bytes.toString('utf8');
              const h = new Headers();
              for (const [k, v] of Object.entries(res.headers)) {
                if (Array.isArray(v)) for (const item of v) h.append(k, item);
                else if (v !== undefined) h.set(k, v);
              }
              let json: unknown;
              try {
                json = text ? JSON.parse(text) : undefined;
              } catch {
                json = undefined;
              }
              resolve({ status: res.statusCode ?? 0, headers: h, json, bytes });
            });
          },
        );
        req.on('error', reject);
        req.end(body);
      });
    },
  };
}
