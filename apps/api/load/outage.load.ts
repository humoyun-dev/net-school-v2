// F05: shlyuz, baza va media server uzilishidan keyin mijozlar qaytishi. Faqat lab; jonli muhitda ishga tushirilmaydi.
//   OUTAGE=gateway|db|media pnpm vitest run --project load apps/api/load/outage.load.ts
// Kerak: TEST_DATABASE_URL (shu sinovga ajratilgan PG), MIGRATION_GO_HUB.
//   gateway, db: MIGRATION_HAPROXY, MIGRATION_DEVICE_HOST (.NET sinov agenti), MIGRATION_CLASSROOM_PROBE, python3, psql.
//   db: OUTAGE_DB_CONTAINER (TEST_DATABASE_URL turgan PG konteyneri; pauza qilinadi).
//   media: OUTAGE_LIVEKIT_CONTAINER (o'chirib yoqiladi), OUTAGE_LIVEKIT_PORT (127.0.0.1 dagi signal porti),
//     OUTAGE_LIVEKIT_KEY, OUTAGE_LIVEKIT_SECRET; Playwright Chromium.
// Ixtiyoriy: OUTAGE_AGENTS (300), OUTAGE_SECONDS (30), OUTAGE_DIR (lab dalili katalogi; standart yangi vaqtinchalik).
import { execFile, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { binary, migration, requireLocalGoLoad } from '../test/migration/go-message-fixture.ts';
import { pgEnv } from '../test/migration/pg-env.ts';
import { freePort, localHttps, type TestApp } from '../test/support/app.ts';
import { deviceRequest, makeDeviceKey, seedDevice } from '../test/support/device.ts';
import { idem, startLesson } from '../test/support/lesson.ts';
import { loginAs } from '../test/support/login.ts';
import { PASSWORD, seedOrg, seedRoom, seedUser } from '../test/support/seed.ts';

const ROOT = resolve(import.meta.dirname, '../../..');
const mode = process.env.OUTAGE;
const outageSeconds = Number(process.env.OUTAGE_SECONDS ?? 30);
const agentCount = Number(process.env.OUTAGE_AGENTS ?? 300);
const ROOM_SIZE = 30;
if (mode !== undefined) {
  if (!['gateway', 'db', 'media'].includes(mode)) throw new Error('OUTAGE=gateway|db|media');
  if (!Number.isInteger(agentCount) || agentCount < 1) throw new Error('OUTAGE_AGENTS musbat butun son');
  // reconnect_watch.py `healthz` belgisi kamida 15 s ko'rilgan uzilishni talab qiladi: zaxira bilan 20 s.
  if (!(outageSeconds >= 20)) throw new Error('OUTAGE_SECONDS kamida 20');
  requireLocalGoLoad();
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} kerak`);
  return value;
}

// Faqat aytilgan lab konteyneri: nom aniq berilgan bo'lishi shart, jonli hub (`netschool-*`) hech qachon emas.
export function labContainer(told: string | undefined, actual: string): string {
  const name = actual.replace(/^\//, '');
  if (!told) throw new Error('lab konteyneri aytilmagan');
  if ([told, name].some((n) => /^netschool[-_]/i.test(n)))
    throw new Error(`netschool konteyneri to'xtatilmaydi: ${name}`);
  if (name !== told) throw new Error(`${told} boshqa konteynerni ko'rsatdi: ${name}`);
  return name;
}

const docker = async (...args: string[]) => (await promisify(execFile)('docker', args)).stdout.trim();

// Konteyner nomi tekshiriladi va sinov haqiqatan shu konteynerga ulangani (e'lon qilingan port) solishtiriladi.
async function targetContainer(told: string | undefined, port: string): Promise<string> {
  if (!told) throw new Error('lab konteyneri aytilmagan');
  const [actual = '', ports = '{}'] = (
    await docker('inspect', '--format', '{{.Name}}|{{json .NetworkSettings.Ports}}', told)
  ).split('|');
  const name = labContainer(told, actual);
  const published = Object.values(JSON.parse(ports) as Record<string, { HostPort: string }[] | null>).flatMap(
    (bindings) => (bindings ?? []).map((binding) => binding.HostPort),
  );
  if (!published.includes(port))
    throw new Error(`${name} ${port}-portni e'lon qilmagan: sinov boshqa servisga ulangan`);
  return name;
}

// Dalildagi versiya: aynan ishlatilgan fayl xeshi.
const digest = async (path: string) =>
  `sha256-${createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
    .slice(0, 12)}`;

// HAProxy runtime API `show stat`: frontendning jami ulanish va so'rov hisoblagichlari.
async function haproxyStats(port: number) {
  const text = await new Promise<string>((done, fail) => {
    const socket = connect(port, '127.0.0.1');
    let data = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write('show stat\n'));
    socket.on('data', (chunk) => {
      data += chunk;
    });
    socket.on('end', () => done(data));
    socket.on('error', fail);
  });
  const [header = '', ...rows] = text.trim().split('\n');
  const names = header.replace(/^# /, '').split(',');
  const front = rows.map((row) => row.split(',')).find((row) => row[1] === 'FRONTEND');
  const value = (key: string) => Number(front?.[names.indexOf(key)] || Number.NaN);
  return { at: Date.now(), connections: value('stot'), requests: value('req_tot') };
}

type Stats = Awaited<ReturnType<typeof haproxyStats>>;

const perSecond = (from: Stats, to: Stats) => {
  const seconds = (to.at - from.at) / 1000;
  return {
    connectionsPerS: Math.round((to.connections - from.connections) / seconds),
    requestsPerS: Math.round((to.requests - from.requests) / seconds),
  };
};

async function until(what: string, ms: number, ready: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + ms;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error(`vaqtida bo'lmadi: ${what}`);
    await delay(100);
  }
}

// Natija faylga ham yoziladi: o'tgan sinovning konsol chiqishini reporter yashirishi mumkin.
async function report(path: string, summary: object) {
  console.log(`F05 ${JSON.stringify(summary)}`);
  await writeFile(path, `${JSON.stringify(summary, null, 2)}\n`, { flag: 'wx' });
}

// Xonalar, har biriga o'qituvchi va `perRoom` tadan qurilma (bazaga to'g'ridan-to'g'ri).
async function campus<K>(nest: TestApp, count: number, perRoom: number, makeKey: () => K & { publicKey: string }) {
  const db = nest.db.db;
  const { orgId, siteId } = await seedOrg(db);
  const rooms: { roomId: string; username: string; devices: { id: string; key: K & { publicKey: string } }[] }[] = [];
  for (let i = 0; i < count; i++) {
    if (i % perRoom === 0) {
      const username = `f05-t${rooms.length}`;
      const roomId = await seedRoom(db, orgId, siteId, `F05-${rooms.length}`);
      await seedUser(db, orgId, username, [{ role: 'teacher', siteId }], { roomIds: [roomId] });
      rooms.push({ roomId, username, devices: [] });
    }
    const room = rooms.at(-1);
    if (!room) throw new Error('xona yo‘q');
    const key = makeKey();
    const id = await seedDevice(db, orgId, siteId, key.publicKey, { roomId: room.roomId, hostname: `f05-pc-${i}` });
    room.devices.push({ id, key });
  }
  return { siteId, rooms };
}

async function openLesson(api: Pick<TestApp, 'request'>, nest: TestApp, room: { roomId: string; username: string }) {
  const cookie = await loginAs(nest, room.username);
  const lesson = await startLesson(api as TestApp, cookie, room.roomId);
  expect(lesson.status, `dars ${room.username}`).toBe(201);
  return { cookie, lessonId: lesson.json.id as string };
}

test('F05: faqat aytilgan, netschool bo‘lmagan konteyner to‘xtatiladi', () => {
  expect(labContainer('f05-pg', '/f05-pg')).toBe('f05-pg');
  // Aytilmagan konteyner, jonli hub konteyneri va boshqa konteynerga ishora (ID) rad etiladi.
  expect(() => labContainer(undefined, '/f05-pg')).toThrow(/aytilmagan/);
  expect(() => labContainer('netschool-postgres-1', '/netschool-postgres-1')).toThrow(/netschool/);
  expect(() => labContainer('netschool_api', '/netschool_api')).toThrow(/netschool/);
  expect(() => labContainer('3f2a9c', '/netschool-api-1')).toThrow(/netschool/);
  expect(() => labContainer('f05-pg', '/boshqa-pg')).toThrow(/boshqa/);
});

// Companion `saveEnrollment` baytlari. shortcut: `feat/dotnet-clients` dagi `writeProfile` nusxasi; oqimlar birlashgach o'sha import qilinadi.
function hostKey() {
  const pair = generateKeyPairSync('ed25519');
  return {
    publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    pem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

// .NET sinov agenti (`run --agents N`): har agentning oxirgi hub holati yig'iladi.
function fleet(executable: string, profiles: string, state: string, count: number) {
  const child = spawn(executable, ['run', '--agents', String(count), '--profile', profiles, '--state', state], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const hub = new Map<number, string>();
  let failed: Error | undefined;
  child.once('error', (error) => {
    failed = error;
  });
  child.stdin.on('error', () => {});
  const closed = new Promise<void>((done) => child.once('close', () => done()));
  createInterface({ input: child.stdout }).on('line', (text) => {
    const line = JSON.parse(text) as { type: string; hub?: string; agent: number };
    if (line.type === 'status' && line.hub) hub.set(line.agent, line.hub);
  });
  return {
    online: () => {
      if (failed) throw failed;
      if (child.exitCode !== null) throw new Error(`sinov agenti tugadi: ${child.exitCode}`);
      return [...hub.values()].filter((value) => value === 'online').length;
    },
    async stop() {
      child.stdin.write('quit\n');
      const force = setTimeout(() => child.kill('SIGKILL'), 15_000);
      await closed;
      clearTimeout(force);
    },
  };
}

migration.skipIf(mode !== 'gateway' && mode !== 'db')(
  'F05: shlyuz yoki baza uzilishidan keyin agentlar qaytishi',
  { timeout: 900_000 },
  async ({ hub }) => {
    const haproxy = env('MIGRATION_HAPROXY');
    const deviceHost = env('MIGRATION_DEVICE_HOST');
    const probe = env('MIGRATION_CLASSROOM_PROBE');
    const databaseUrl = hub.nest.db.databaseUrl;
    if (!databaseUrl) throw new Error('PostgreSQL sinov bazasi kerak');
    // Tayyorgarlikdan oldin: noto'g'ri konteyner bo'lsa hech narsa boshlanmaydi.
    const target =
      mode === 'db' ? await targetContainer(process.env.OUTAGE_DB_CONTAINER, new URL(databaseUrl).port) : undefined;

    // Topologiya: ikki Go shlyuzi (fon ishchilari Go'da) va oldida run.sh shabloni bilan HAProxy.
    await hub.go.kill();
    const ingressPort = await freePort();
    const statsPort = await freePort();
    const api = localHttps(ingressPort, hub.tls.cert);
    const gatewayEnv = { PUBLIC_ORIGIN: api.origin, TRUSTED_PROXY_ADDRESSES: '127.0.0.1', HUB_WORKERS_OWNER: 'go' };
    const ports = [await freePort(), await freePort()];
    const startAll = () => Promise.all(ports.map((port) => hub.startGateway(gatewayEnv, port)));
    let gateways = await startAll();
    const servers = ports.map((port, i) => `  server gw${i + 1} 127.0.0.1:${port}`);
    const template = await readFile(join(ROOT, 'scripts/migration/gateways/haproxy.cfg.tmpl'), 'utf8');
    const config = template
      .replaceAll('@MAXCONN@', '10000')
      .replaceAll('@HOST@', 'localhost')
      .replaceAll('@BIND@', `127.0.0.1:${ingressPort}`)
      .replace('@PINNED@', `${servers[0]}\n${servers[1]} backup`)
      .replace('@SERVERS@', servers.join('\n'))
      .replace(/^global$/m, `global\n  stats socket ipv4@127.0.0.1:${statsPort} level operator`);
    await writeFile(join(hub.dir, 'haproxy.cfg'), config);
    await writeFile(join(hub.dir, 'ca.pem'), hub.tls.cert);
    await writeFile(join(hub.dir, 'bundle.pem'), `${hub.tls.cert}\n${hub.tls.key}`, { mode: 0o600 });

    const work = await mkdtemp(join(tmpdir(), 'ns-f05-'));
    const out = process.env.OUTAGE_DIR ?? (await mkdtemp(join(tmpdir(), 'ns-f05-evidence-')));
    const proxy = spawn(haproxy, ['-db', '-f', 'haproxy.cfg'], {
      cwd: hub.dir,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    let agents: ReturnType<typeof fleet> | undefined;
    let watch: ReturnType<typeof spawn> | undefined;
    let paused = false;
    try {
      await until('ingress healthz', 20_000, async () => {
        const health = await api
          .request('GET', '/api/v1/healthz', { signal: AbortSignal.timeout(1000) })
          .catch(() => undefined);
        return health?.status === 200;
      });

      const { siteId, rooms } = await campus(hub.nest, agentCount, ROOM_SIZE, hostKey);
      const profiles = join(work, 'profiles');
      for (const [i, device] of rooms.flatMap((room) => room.devices).entries()) {
        const dir = join(profiles, String(i));
        await mkdir(dir, { recursive: true });
        const profile = {
          hubOrigin: api.origin,
          deviceId: device.id,
          siteId,
          publicKey: device.key.publicKey,
          enrolledAt: new Date().toISOString(),
        };
        await writeFile(join(dir, 'device.json'), JSON.stringify(profile));
        await writeFile(join(dir, 'device.key'), device.key.pem, { mode: 0o600 });
        await writeFile(join(dir, 'hub-ca.pem'), hub.tls.cert);
      }
      for (const room of rooms) await openLesson(api, hub.nest, room);

      agents = fleet(deviceHost, profiles, join(work, 'state'), agentCount);
      await until(`${agentCount} agent online`, 180_000, () => agents?.online() === agentCount);

      const roomsFile = join(work, 'rooms.txt');
      const caFile = join(work, 'ca.pem');
      const clockFile = join(work, 'clock.json');
      await writeFile(roomsFile, `${rooms.map((room) => room.roomId).join('\n')}\n`);
      await writeFile(caFile, hub.tls.cert);
      // Baza soati va shu mashina soati farqi (yuqori chegara: farq + yarim so'rov vaqti).
      const sent = Date.now();
      const clock = await hub.nest.db.db.execute(sql`select extract(epoch from clock_timestamp()) * 1000 as ms`);
      const received = Date.now();
      const dbMs = Number((clock as unknown as { rows: { ms: string }[] }).rows[0]?.ms);
      const skewMs = Math.ceil(Math.abs(dbMs - (sent + received) / 2) + (received - sent) / 2);
      await writeFile(clockFile, JSON.stringify({ maxOffsetMs: skewMs, hosts: ['f05-single-host-rehearsal'] }));

      const evidence = join(out, `f05-${mode}-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}.json`);
      const conditions = {
        agents: agentCount,
        rooms: rooms.length,
        gateways: ports.length,
        heartbeatS: 10,
        outage: mode,
      };
      const versions = {
        hub: await digest(binary ?? ''),
        // .NET kodi apphost yonidagi DLL da; bitta faylli yig'ma bo'lsa faylning o'zi.
        student: await digest(`${deviceHost}.dll`).catch(() => digest(deviceHost)),
        teacher: await digest(probe),
      };
      const stats0 = await haproxyStats(statsPort);
      watch = spawn(
        'python3',
        [
          ...['-I', join(ROOT, 'scripts/migration/reconnect_watch.py'), 'watch', '--rooms', roomsFile],
          ...['--mark', `healthz:${api.origin}`, '--ca', caFile, '--timeout', '60', '--scope', 'campus'],
          ...['--probe', probe, '--clock', clockFile, '--environment', 'lab'],
          ...['--protocol', 'results/2026-12-22-f05-manual.md', '--conditions', JSON.stringify(conditions)],
          ...['--hub', versions.hub, '--student', versions.student, '--teacher', versions.teacher, '--out', evidence],
        ],
        { env: { ...pgEnv(databaseUrl), NETSCHOOL_LAB_EVIDENCE: out }, stdio: ['pipe', 'pipe', 'inherit'] },
      );
      let printed = '';
      let exit: number | null | undefined;
      watch.stdout?.on('data', (chunk) => {
        printed += chunk;
      });
      watch.once('close', (code) => {
        exit = code;
      });
      watch.stdin?.end(
        JSON.stringify({
          origin: api.origin,
          rooms: rooms.map(({ roomId, username }) => ({ roomId, username, password: PASSWORD })),
        }),
      );
      await until('TAYYOR', 300_000, () => {
        if (exit !== undefined) throw new Error(`reconnect_watch TAYYOR dan oldin tugadi (kod ${exit}): ${printed}`);
        return printed.includes('TAYYOR');
      });

      const before = await haproxyStats(statsPort);
      if (target) {
        paused = true;
        await docker('pause', target);
      } else await Promise.all(gateways.map((gateway) => gateway.kill()));
      await delay(outageSeconds * 1000);
      const during = await haproxyStats(statsPort);
      const restoreAt = Date.now();
      if (target) {
        await docker('unpause', target);
        paused = false;
      } else gateways = await startAll();

      await until('reconnect_watch tugashi', 180_000, () => exit !== undefined);
      console.log(printed.trim());
      expect(exit, 'o‘lchov yaroqsiz (kod 2)').not.toBe(2);
      const [step] = JSON.parse(await readFile(evidence, 'utf8')).steps;
      const summary = {
        outage: mode,
        outageSeconds,
        agents: step.expected,
        returnedBy5s: step.details.returnedBy5s,
        remainingAt5s: step.expected - step.details.returnedBy5s,
        returnedBy60s: step.observed,
        remainingAt60s: step.expected - step.observed,
        p95S: step.value,
        maxS: step.details.maxS,
        noHeartbeat: step.details.noHeartbeat,
        noProbeAck: step.details.noProbeAck,
        // Tiklash buyrug'idan birinchi 200 gacha (belgi oxirgi muvaffaqiyatsiz so'rov boshida, shuning uchun konservativ).
        restoreToMarkS: (Date.parse(step.details.restoredAt) - restoreAt) / 1000,
        healthy: perSecond(stats0, before),
        duringOutage: perSecond(before, during),
        clockSkewBoundMs: skewMs,
        evidence,
      };
      await report(evidence.replace(/\.json$/, '-summary.json'), summary);
      expect(step.expected).toBe(agentCount);
      expect(summary.remainingAt60s).toBe(0);
    } finally {
      if (paused && target) await docker('unpause', target);
      watch?.kill('SIGKILL');
      await agents?.stop();
      proxy.kill('SIGTERM');
      await rm(work, { recursive: true, force: true });
    }
  },
);

// Brauzerdagi qism: bitta nashriyotchi (o'qituvchi ekrani o'rnida canvas) va N tomoshabin. Tomoshabin "qaytgan" deb faqat
// belgidan keyin dekodlangan kadrlar soni o'sganda hisoblanadi (ulanish holati yetarli emas).
const VIEWERS_PAGE = `
const { Room, RoomEvent } = window.LivekitClient;
const options = { rtcConfig: { iceServers: [] } };
let publisher, viewers = [], mark = Infinity;
window.f05 = {
  async publish(url, token) {
    await publisher?.disconnect();
    publisher = new Room();
    await publisher.connect(url, token, options);
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    let n = 0;
    const timer = setInterval(() => { context.fillStyle = n++ % 2 ? '#000' : '#fff'; context.fillRect(0, 0, 300, 150); }, 200);
    publisher.once(RoomEvent.Disconnected, () => clearInterval(timer));
    await publisher.localParticipant.publishTrack(canvas.captureStream(5).getVideoTracks()[0], { source: 'screen_share', simulcast: false });
  },
  async watch(url, tokens) {
    await Promise.all(viewers.map((viewer) => viewer.room.disconnect()));
    viewers = tokens.map(() => ({ room: new Room(), decoded: new Map(), first: 0 }));
    await Promise.allSettled(viewers.map(async (viewer, i) => {
      viewer.room.on(RoomEvent.TrackSubscribed, (track) => { viewer.track = track; track.attach(); });
      await viewer.room.connect(url, tokens[i], options);
    }));
  },
  mark() { mark = Date.now(); for (const viewer of viewers) viewer.first = 0; },
  report: () => ({ mark, first: viewers.map((viewer) => viewer.first), states: viewers.map((viewer) => viewer.room.state) }),
};
setInterval(async () => {
  for (const viewer of viewers) {
    if (!viewer.track) continue;
    const report = await viewer.track.getRTCStatsReport();
    let decoded;
    report?.forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'video') decoded = s.framesDecoded; });
    // Hisobotda yozuv yo'q: asos o'zgarmaydi, aks holda keyingi safar eski son yangi kadr bo'lib o'qiladi.
    if (decoded === undefined) continue;
    const before = viewer.decoded.get(viewer.track.sid) ?? 0;
    viewer.decoded.set(viewer.track.sid, decoded);
    if (decoded > before && !viewer.first && Date.now() >= mark) viewer.first = Date.now();
  }
}, 250);
`;

type ViewerReport = { mark: number; first: number[]; states: string[] };
type Page = import('playwright').Page;
type F05Window = {
  f05: {
    publish(url: string, token: string): Promise<void>;
    watch(url: string, tokens: string[]): Promise<void>;
    mark(): void;
    report(): ViewerReport;
  };
};

// `evaluate` tanasi brauzerda bajariladi: u yerda `globalThis` sahifaning `window` i.
async function viewersBack(page: Page, seconds: number) {
  const read = () => page.evaluate(() => (globalThis as unknown as F05Window).f05.report());
  const deadline = Date.now() + seconds * 1000;
  let report = await read();
  while (report.first.some((at) => !at) && Date.now() < deadline) {
    await delay(250);
    report = await read();
  }
  const within = (s: number) => report.first.filter((at) => at && at - report.mark <= s * 1000).length;
  const states: Record<string, number> = {};
  for (const state of report.states) states[state] = (states[state] ?? 0) + 1;
  return {
    viewers: report.first.length,
    returnedBy5s: within(5),
    remainingAt5s: report.first.length - within(5),
    returnedBy60s: within(60),
    remainingAt60s: report.first.length - within(60),
    states,
  };
}

const media =
  mode === 'media'
    ? {
        url: `http://127.0.0.1:${env('OUTAGE_LIVEKIT_PORT')}`,
        apiKey: env('OUTAGE_LIVEKIT_KEY'),
        apiSecret: env('OUTAGE_LIVEKIT_SECRET'),
      }
    : undefined;

migration.extend({ media }).skipIf(mode !== 'media')(
  'F05: media server o‘chirib yoqilgandan keyin tomoshabinlar qaytishi',
  { timeout: 600_000 },
  async ({ hub }) => {
    const port = env('OUTAGE_LIVEKIT_PORT');
    const target = await targetContainer(process.env.OUTAGE_LIVEKIT_CONTAINER, port);
    const out = process.env.OUTAGE_DIR ?? (await mkdtemp(join(tmpdir(), 'ns-f05-evidence-')));
    const api = hub.go;
    // shortcut: brauzer hubning `/rtc` proksisi o'rniga SFU'ga to'g'ridan-to'g'ri ulanadi (lab CA'sini Chromium'ga kiritmaslik uchun;
    // TLS tekshiruvi o'chirilmaydi). Proksi orqali yo'l S2 da haqiqiy mijoz bilan tekshiriladi.
    const sfu = `ws://127.0.0.1:${port}`;
    const { rooms } = await campus(hub.nest, ROOM_SIZE, ROOM_SIZE, makeDeviceKey);
    const [room] = rooms;
    if (!room) throw new Error('xona yo‘q');
    const { cookie, lessonId } = await openLesson(api, hub.nest, room);
    let last = 0;
    const device = (
      id: string,
      key: ReturnType<typeof makeDeviceKey>,
      method: string,
      path: string,
      body?: unknown,
    ) => {
      last = Math.max(last + 1, Date.now());
      return deviceRequest(api, key, id, method, path, body, last);
    };
    let showId = '';
    const show = async () => {
      const started = await api.request('POST', `/api/v1/lessons/${lessonId}/show`, {
        cookie,
        body: {},
        headers: idem(),
      });
      expect(started.status, 'ko‘rsatuv boshlandi').toBe(200);
      showId = started.json.showId;
      return started.json.token as string;
    };
    const viewerTokens = async () => {
      const tokens: string[] = [];
      for (const { id, key } of room.devices) {
        const access = await device(id, key, 'GET', '/api/v1/device/show');
        expect(access.status, 'tomosha tokeni').toBe(200);
        tokens.push(access.json.token);
      }
      return tokens;
    };

    const { chromium } = await import('playwright');
    const browser = await chromium.launch({
      args: ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns'],
    });
    let renew: NodeJS.Timeout | undefined;
    let down = false;
    try {
      const page = await browser.newPage();
      await page.addScriptTag({ path: join(ROOT, 'apps/web/node_modules/livekit-client/dist/livekit-client.umd.js') });
      await page.addScriptTag({ content: VIEWERS_PAGE });
      const publish = async (token: string) => {
        await page.evaluate(([url, t]) => (globalThis as unknown as F05Window).f05.publish(url, t), [
          sfu,
          token,
        ] as const);
        const tokens = await viewerTokens();
        await page.evaluate(([url, t]) => (globalThis as unknown as F05Window).f05.watch(url, t), [
          sfu,
          tokens,
        ] as const);
      };
      const mark = () => page.evaluate(() => (globalThis as unknown as F05Window).f05.mark());

      const teacherToken = await show();
      renew = setInterval(() => {
        void api.request('POST', `/api/v1/lessons/${lessonId}/show/renew?showId=${showId}`, { cookie }).catch(() => {});
      }, 10_000);
      await mark();
      await publish(teacherToken);
      const baseline = await viewersBack(page, 30);
      expect(baseline.returnedBy60s, 'uzilishdan oldin hamma tomoshabinda video').toBe(ROOM_SIZE);
      // Nazorat: kuzatuvchi mavjud ulanishda ham yangi kadrni ko'radi. Aks holda keyingi "0 qaytdi" hech narsani isbotlamaydi.
      await mark();
      expect((await viewersBack(page, 10)).returnedBy5s, 'kuzatuvchi nazorati').toBe(ROOM_SIZE);

      // Tugun o'chadi (SIGKILL: quvvat uzilishi kabi). Pauza yaramaydi: u xonalarni xotirada saqlab qoladi.
      down = true;
      await docker('kill', target);
      const heartbeats = { sent: 0, failed: 0 };
      const outageEnd = Date.now() + outageSeconds * 1000;
      while (Date.now() < outageEnd) {
        for (const { id, key } of room.devices) {
          const beat = await device(id, key, 'POST', '/api/v1/device/heartbeat', {});
          heartbeats.sent++;
          if (beat.status !== 200) heartbeats.failed++;
        }
        await delay(Math.max(0, Math.min(5000, outageEnd - Date.now())));
      }
      const restoreAt = Date.now();
      await docker('start', target);
      down = false;
      await until('SFU javobi', 30_000, async () =>
        fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) }).then(
          (res) => res.ok,
          () => false,
        ),
      );
      const restartS = (Date.now() - restoreAt) / 1000;
      await mark();
      const unaided = await viewersBack(page, 60);

      // O'qituvchi ko'rsatuvni qayta boshlaydi; tomoshabinlar yangi token oladi. Companion bunga keyingi heartbeat'ni
      // (10 s gacha) qo'shadi.
      await mark();
      await publish(await show());
      const restarted = await viewersBack(page, 60);

      const summary = {
        outage: mode,
        outageSeconds,
        restartS,
        heartbeatsDuringOutage: heartbeats,
        withoutTeacherAction: unaided,
        afterTeacherRestartsShow: restarted,
      };
      await report(join(out, `f05-media-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}.json`), summary);
      expect(heartbeats.failed).toBe(0);
      expect(restarted.remainingAt60s).toBe(0);
    } finally {
      if (down) await docker('start', target);
      clearInterval(renew);
      await browser.close();
    }
  },
);
