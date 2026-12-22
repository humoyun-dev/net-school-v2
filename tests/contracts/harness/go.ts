import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import type { UpstreamDeviceRef } from '@netschool/domain';
import { makeCert, type TestCert } from '@netschool/test-support';
import WebSocket, { WebSocketServer } from 'ws';
import { localHttps } from '../../../apps/api/test/support/app.ts';
import { Browser, type RealCredentials, spkiSha256Base64 } from './gateway.ts';
import { freePort, type MeshCentralInstance } from './meshcentral.ts';

// Sinovdagi Go hub binari (lab: go-build.sh <worktree>; CI: go build ./cmd/hub). Berilmasa Go holatlari o‘tkazib yuboriladi.
export const goBinary = process.env.MIGRATION_GO_HUB;
// MeshCentral sinov drayveri bor binar: `go build -tags contract -o … ./cmd/hub` (ishlab chiqarish binarida bu rejim yo‘q).
export const goContractBinary = process.env.MIGRATION_GO_CONTRACT;
// `go build ./cmd/netschool-admin`.
export const goAdminBinary = process.env.MIGRATION_GO_ADMIN;

export interface GoReply {
  ok: boolean;
  // biome-ignore lint/suspicious/noExplicitAny: Go JSON javobi erkin o‘qiladi
  result?: any;
  code?: string;
  detail?: unknown;
  message?: string;
}

// `hub meshcentral-contract`: Go adapterini stdin/stdout JSON qatorlari bilan boshqaradi (cmd/hub/contract.go).
export class GoAdapter {
  readonly #child: ChildProcess;
  readonly #pending = new Map<number, (r: GoReply) => void>();
  readonly #streams = new Map<number, (event: unknown) => void>();
  #seq = 0;

  constructor(binary: string) {
    this.#child = spawn(resolve(binary), ['meshcentral-contract'], { stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = createInterface({ input: this.#child.stdout as NodeJS.ReadableStream });
    lines.on('line', (line) => {
      const msg = JSON.parse(line) as GoReply & { id: number; event?: unknown };
      if (msg.event !== undefined) this.#streams.get(msg.id)?.(msg.event);
      else this.#pending.get(msg.id)?.(msg);
    });
  }

  call(op: string, args: Record<string, unknown> = {}, onEvent?: (event: unknown) => void): Promise<GoReply> {
    const id = ++this.#seq;
    if (onEvent) this.#streams.set(id, onEvent);
    return new Promise((done) => {
      this.#pending.set(id, (r) => {
        this.#pending.delete(id);
        done(r);
      });
      this.#child.stdin?.write(`${JSON.stringify({ id, op, ...args })}\n`);
    });
  }

  async close(): Promise<void> {
    this.#child.stdin?.end();
    if (this.#child.exitCode === null) await new Promise((r) => this.#child.once('exit', r));
  }
}

// Haqiqiy MeshCentral oldidagi TLS proksi: Go hub (adapter va shlyuz) shu manzilga ulanadi. Yagona o‘zgarish — `nodes`
// javobida `online` to‘plamidagi node’lar agent ulangan (`conn: 1`, `pwr: 1`) bo‘lib ko‘rinadi: real agent yo‘q
// (TS harness’ning withSeededAgents o‘rnida). Qolgan HTTP va WS baytlari o‘zgarishsiz uzatiladi.
export interface MeshProxy {
  url: string; // wss://localhost:<port>/control.ashx
  ca: string;
  online: Set<string>;
  close(): Promise<void>;
}

// Go hub alohida jarayon: uning MeshCentral'ga yuborgan buyruqlari faqat proksida ko'rinadi (e2e `spyOnMesh`).
export const meshListeners = new Set<(msg: { action: string } & Record<string, unknown>) => void>();
function observe(text: string): void {
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return; // relay kadrlari JSON emas
  }
  const action = (msg as { action?: unknown } | null)?.action;
  if (typeof action !== 'string') return;
  for (const listener of meshListeners) listener(msg as { action: string } & Record<string, unknown>);
}

export async function startMeshProxy(mc: MeshCentralInstance): Promise<MeshProxy> {
  const tls = await makeCert('localhost');
  const target = new URL(mc.url);
  const origin = `https://${target.host}`;
  const online = new Set<string>();
  const server = createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    const up = httpsRequest(
      {
        host: target.hostname,
        port: target.port,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: target.host },
        ca: mc.ca,
        servername: target.hostname,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    up.on('error', () => res.destroy());
    req.pipe(up);
  });
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  const sockets = new Set<WebSocket>();
  const patch = (data: WebSocket.RawData, isBinary: boolean): WebSocket.RawData | string => {
    if (isBinary) return data;
    try {
      const msg = JSON.parse(String(data));
      if (msg?.action !== 'nodes' || typeof msg.nodes !== 'object') return data;
      for (const nodes of Object.values(msg.nodes as Record<string, { _id: string; conn?: number; pwr?: number }[]>)) {
        for (const node of nodes) {
          if (online.has(node._id.replace(/^node\/[^/]*\//, ''))) Object.assign(node, { conn: 1, pwr: 1 });
        }
      }
      return JSON.stringify(msg);
    } catch {
      return data;
    }
  };
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (
        typeof v !== 'string' ||
        ['host', 'connection', 'upgrade', 'origin'].includes(k) ||
        k.startsWith('sec-websocket-')
      )
        continue;
      headers[k] = v;
    }
    const upstream = new WebSocket(`wss://${target.host}${req.url}`, {
      ca: mc.ca,
      headers,
      origin,
      perMessageDeflate: false,
    });
    upstream.on('error', () => socket.destroy());
    upstream.once('unexpected-response', () => socket.destroy());
    upstream.once('open', () =>
      wss.handleUpgrade(req, socket, head, (client) => {
        sockets.add(client).add(upstream);
        client.on('message', (data, isBinary) => {
          if (!isBinary) observe(String(data));
          upstream.send(data, { binary: isBinary });
        });
        upstream.on('message', (data, isBinary) => client.send(patch(data, isBinary), { binary: isBinary }));
        client.on('close', () => upstream.terminate());
        upstream.on('close', (code) => client.close(code >= 1000 && code < 1005 ? code : 1000));
        client.on('error', () => upstream.terminate());
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `wss://localhost:${port}/control.ashx`,
    ca: tls.cert,
    online,
    async close() {
      for (const s of sockets) s.terminate();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

export interface GoHub {
  api: ReturnType<typeof localHttps>;
  gatewayOrigin: string;
  ca: string;
  browser(): Browser;
  // stderr satrlari (adapter xato kodlari log’da).
  logs: string[];
  kill(): Promise<void>;
  // SIGTERM bilan to'xtatadi (tartibli yopilish); fayllar qoladi, `start` shu portlarda qayta ishga tushiradi.
  halt(): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

// Go hub MeshCentral (proksi orqali) va shlyuz bilan, HUB_WORKERS_OWNER=go (remote.revoke va reconciler Go’da).
export async function startGoHub(
  binary: string,
  opts: {
    databaseUrl: string;
    meshUrl: string;
    meshCa: string;
    username: string;
    password: string;
    // Berilmasa yangi sertifikat va bo'sh portlar.
    listen?: { tls: TestCert; port: number; gatewayPort: number };
  },
): Promise<GoHub> {
  const tls = opts.listen?.tls ?? (await makeCert('localhost'));
  const dir = await mkdtemp(join(tmpdir(), 'ns-go-mesh-'));
  const cert = join(dir, 'cert.pem');
  const key = join(dir, 'key.pem');
  await writeFile(cert, tls.cert, { mode: 0o600 });
  await writeFile(key, tls.key, { mode: 0o600 });
  const port = opts.listen?.port ?? (await freePort());
  const gatewayPort = opts.listen?.gatewayPort ?? (await freePort());
  const gatewayOrigin = `https://localhost:${gatewayPort}`;
  const api = localHttps(port, tls.cert);
  const logs: string[] = [];
  let child: ChildProcess | undefined;
  const start = async () => {
    const proc = spawn(resolve(binary), [], {
      cwd: dir,
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        HUB_ADDR: `127.0.0.1:${port}`,
        PUBLIC_ORIGIN: api.origin,
        DATABASE_URL: opts.databaseUrl,
        ...(process.env.PGSSLMODE ? { PGSSLMODE: process.env.PGSSLMODE } : {}),
        ...(process.env.PGSSLROOTCERT ? { PGSSLROOTCERT: process.env.PGSSLROOTCERT } : {}),
        TLS_CERT_FILE: cert,
        TLS_KEY_FILE: key,
        HUB_WORKERS_OWNER: 'go',
        MESHCENTRAL_URL: opts.meshUrl,
        MESHCENTRAL_USERNAME: opts.username,
        MESHCENTRAL_PASSWORD: opts.password,
        MESHCENTRAL_CA: opts.meshCa,
        GATEWAY_PUBLIC_ORIGIN: gatewayOrigin,
        GATEWAY_PORT: String(gatewayPort),
      },
    });
    child = proc;
    createInterface({ input: proc.stderr as NodeJS.ReadableStream }).on('line', (line) => logs.push(line));
    const deadline = Date.now() + 15_000;
    for (;;) {
      if (proc.exitCode !== null) throw new Error(`Go hub chiqdi:\n${logs.join('\n')}`);
      const health = await api.request('GET', '/api/v1/healthz').catch(() => undefined);
      if (health?.status === 200 && (health.json as { mesh?: string }).mesh === 'ok') return;
      if (Date.now() > deadline) throw new Error(`Go hub MeshCentral’ga ulanmadi:\n${logs.join('\n')}`);
      await delay(100);
    }
  };
  const stopWith = async (signal: NodeJS.Signals) => {
    const proc = child;
    if (!proc || proc.exitCode !== null) return;
    const exited = new Promise((r) => proc.once('exit', r));
    proc.kill(signal);
    await exited;
  };
  await start();
  return {
    api,
    gatewayOrigin,
    ca: tls.cert,
    browser: () => new Browser(gatewayPort, tls.cert),
    logs,
    kill: () => stopWith('SIGKILL'),
    halt: () => stopWith('SIGTERM'),
    start,
    async stop() {
      await stopWith('SIGTERM');
      await rm(dir, { recursive: true, force: true });
    },
  };
}

// Go shlyuzi `hub meshcentral-contract` ichida (harness/gateway.ts startGatewayStack o‘rnida): real kredensiallar faqat sinov
// solishtiruvi uchun drayverda yozib olinadi.
export interface GoGatewayStack {
  gatewayOrigin: string;
  ca: string;
  spki: string;
  tls: { key: string; cert: string };
  events: Record<string, unknown>[];
  open(sessionId: string, device: UpstreamDeviceRef, mode: 'view' | 'control'): Promise<{ ticket: string }>;
  close(sessionId: string): Promise<GoReply>;
  clock(offsetMs: number): Promise<void>;
  attach(sessionId: string, ip: string): Promise<GoReply>;
  credentialsOf(sessionId: string): Promise<RealCredentials>;
  browser(): Browser;
  stop(): Promise<void>;
}

export async function startGoGatewayStack(
  go: GoAdapter,
  client: string,
  mc: MeshCentralInstance,
  opts: { frameAncestor?: string } = {},
): Promise<GoGatewayStack> {
  const tls = await makeCert('localhost');
  const events: Record<string, unknown>[] = [];
  const started = await go.call(
    'gatewayStart',
    {
      client,
      Cert: tls.cert,
      Key: tls.key,
      Origin: `https://${new URL(mc.url).host}`,
      FrameAncestor: opts.frameAncestor ?? '',
    },
    (e) => events.push(e as Record<string, unknown>),
  );
  if (!started.ok) throw new Error(started.message);
  const port: number = started.result.port;
  const must = (r: GoReply) => {
    if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
    return r.result;
  };
  return {
    gatewayOrigin: `https://localhost:${port}`,
    ca: tls.cert,
    spki: spkiSha256Base64(tls.cert),
    tls,
    events,
    open: async (sessionId, device, mode) =>
      must(
        await go.call('gatewayOpen', {
          session: sessionId,
          mode,
          upstream: { InstanceID: device.meshInstanceId, DomainID: device.meshDomainId, NodeID: device.meshNodeId },
        }),
      ),
    close: (sessionId) => go.call('gatewayClose', { session: sessionId }),
    clock: async (offsetMs) => {
      must(await go.call('gatewayClock', { OffsetMs: offsetMs }));
    },
    attach: (sessionId, ip) => go.call('viewerAttach', { session: sessionId, IP: ip }),
    credentialsOf: async (sessionId) => must(await go.call('gatewayCredentials', { session: sessionId })),
    browser: () => new Browser(port, tls.cert),
    stop: async () => {
      must(await go.call('gatewayStop'));
    },
  };
}
