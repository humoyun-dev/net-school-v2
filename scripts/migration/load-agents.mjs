// F03 yuk generatori (alohida yuk mashinasida): seed.json tokenlarini claim qiladi va N virtual qurilma bo'lib ishlaydi.
// Har qurilma: o'z kaliti, bitta keep-alive HTTPS ulanishi, heartbeat, `/device/messages/ws` soketi va har yangi xabarga
// acknowledged + succeeded kvitansiyasi. Kadr kelgan vaqt `--frames` ga yoziladi (campus_report.py --frames).
// Haqiqiy .NET mijozi emas: faqat xabar yo'li va heartbeat yuki; long-poll, miniatura va yozuv yo'q.
//   node load-agents.mjs claim --lab-hub --origin https://hub:8443 --ca ca.pem --seed seed.json --fleet ~/fleet.jsonl \
//     [--part 1/2] [--limit N] [--per-minute 28]
//   node load-agents.mjs run --lab-hub --origin … --ca … --fleet ~/fleet.jsonl --frames frames.csv [--heartbeat-ms 10000] [--ramp 100]
// fleet.jsonl da qurilma maxfiy kalitlari bor: 0600, repodan tashqarida. `run` SIGTERM/SIGINT gacha ishlaydi, `ready` qatori
// hamma qurilma onlayn bo'lganda chiqadi.
import { createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream, readFileSync } from 'node:fs';
import { appendFile, readFile } from 'node:fs/promises';
import { Agent, request } from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import { isLabHost, outsideRepo, SCHEMA } from './load-seed.mjs';

const SOCKET_PATH = '/api/v1/device/messages/ws';
const CAPABILITIES = {
  protocolVersion: 1,
  os: 'linux',
  architecture: 'x64',
  desktopSession: 'x11',
  capabilities: { 'classroom.message': { state: 'available' } },
};

function send(url, { body, ...options }) {
  return new Promise((resolve, reject) => {
    const req = request(url, { ...options, method: 'POST', timeout: 30_000 }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`${url}: 30 s`)));
    req.on('error', reject);
    req.end(body);
  });
}

const json = (body) => ({ 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });

export function readFleet(path) {
  try {
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

// Token bir martalik: har muvaffaqiyatli claim darhol faylga qo'shiladi, qayta yurish qolganidan davom etadi.
export async function claim({ origin, ca, seedFile, fleetFile, part = '1/1', limit = Infinity, perMinute = 28 }) {
  const seed = JSON.parse(await readFile(seedFile, 'utf8'));
  if (seed.schema !== SCHEMA || seed.origin !== origin) throw new Error(`--seed ${SCHEMA} emas yoki boshqa hub uchun`);
  const [index, parts] = part.split('/').map(Number);
  if (!(Number.isInteger(parts) && index >= 1 && index <= parts)) throw new Error('--part k/n (1 <= k <= n)');
  const fleet = await outsideRepo(fleetFile);
  const done = new Set(readFleet(fleet).map((device) => device.enrollmentId));
  const pending = seed.rooms
    .flatMap((room) => room.enrollments)
    .filter((enrollment, i) => i % parts === index - 1 && !done.has(enrollment.id))
    .slice(0, Math.max(0, limit - done.size));
  let claimed = done.size;
  let failed = 0;
  for (const { id, token } of pending) {
    const keys = [generateKeyPairSync('ed25519'), generateKeyPairSync('ed25519')];
    const [publicKey, helperPublicKey] = keys.map((pair) =>
      pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    );
    const prove = (pair, key) =>
      sign(null, Buffer.from(`NSCLAIM1\n${token}\n${key}`), pair.privateKey).toString('base64url');
    const body = JSON.stringify({
      hostname: `load-${id.replaceAll('-', '').slice(-12)}`,
      token,
      publicKey,
      proof: prove(keys[0], publicKey),
      helperPublicKey,
      helperProof: prove(keys[1], helperPublicKey),
      capabilities: CAPABILITIES,
    });
    let res;
    for (;;) {
      res = await send(new URL('/api/v1/enrollments/claim', origin), { ca, headers: json(body), body });
      if (res.status !== 429) break;
      await delay(61_000); // hub IP bo'yicha daqiqasiga 30 claim qabul qiladi
    }
    if (res.status === 201) {
      const key = keys[0].privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url');
      const line = { id: JSON.parse(res.text).deviceId, enrollmentId: id, key };
      await appendFile(fleet, `${JSON.stringify(line)}\n`, { mode: 0o600 });
      claimed++;
    } else {
      failed++;
      console.error(`claim: enrollment ${id}: HTTP ${res.status}`); // token hech qachon yozilmaydi
    }
    await delay(60_000 / perMinute);
  }
  return { claimed, failed };
}

function startDevice(device, { origin, ca, heartbeatMs, stats, frames, signal }) {
  const key = createPrivateKey({ key: Buffer.from(device.key, 'base64url'), format: 'der', type: 'pkcs8' });
  const agent = new Agent({ keepAlive: true, maxSockets: 1, ca });
  let last = 0;
  const signed = (method, path, body) => {
    last = Math.max(Date.now(), last + 1);
    const hash = createHash('sha256').update(body).digest('hex');
    return {
      'x-ns-device-id': device.id,
      'x-ns-timestamp': String(last),
      'x-ns-signature': sign(null, Buffer.from(`NSDEV1\n${method}\n${path}\n${last}\n${hash}`), key).toString(
        'base64url',
      ),
    };
  };
  // Hub qurilmaning imzo vaqti o'sib borishini talab qiladi: POST lar va WSS ulanishi bitta navbatda.
  let queue = Promise.resolve();
  const serial = (task) => {
    queue = queue.catch(() => {}).then(task);
    return queue;
  };
  const post = (path, value) =>
    serial(() => {
      const body = JSON.stringify(value);
      return send(new URL(path, origin), { agent, headers: { ...signed('POST', path, body), ...json(body) }, body });
    });
  // Xatolar turi va HTTP holati bo'yicha sanaladi ("receipt:409"): sababsiz son tahlil qilib bo'lmaydi.
  const note = (what, status) => {
    const name = `${what}:${status ?? 'tarmoq'}`;
    stats.errors[name] = (stats.errors[name] ?? 0) + 1;
  };
  let beaten = false;
  let opened = false;
  let counted = false;
  // `online` hozirgi holat: soket yoki heartbeat yo'qolsa qurilma sanoqdan chiqadi.
  const mark = () => {
    if (counted === (beaten && opened)) return;
    counted = !counted;
    stats.online += counted ? 1 : -1;
  };
  const beat = async () => {
    const res = await post('/api/v1/device/heartbeat', {}).catch(() => undefined);
    if (res?.status === 200) {
      beaten = true;
      mark();
    } else if (!signal.aborted) {
      beaten = false;
      mark();
      stats.heartbeatFailures++;
      note('heartbeat', res?.status);
    }
  };
  // Haqiqiy mijoz kabi: tarmoq xatosi va 5xx da qayta yuboradi.
  const receipt = async (commandId, status) => {
    for (let attempt = 0; attempt < 4 && !signal.aborted; attempt++) {
      const res = await post(`/api/v1/device/commands/${commandId}/receipt`, { status }).catch(() => undefined);
      if (res?.status === 204) {
        stats.receipts++;
        return true;
      }
      // 409: nishon qaysi holatda yopilgani (cancelled, expired …) sababni ko'rsatadi.
      const state = res?.status === 409 ? ` ${/already (\w+)/.exec(res.text)?.[1]}` : '';
      if (!signal.aborted) note('receipt', res && `${res.status}${state}`);
      if (res && res.status < 500) break;
      await delay(1000 * 2 ** attempt);
    }
    if (!signal.aborted) stats.receiptFailures++;
    return false;
  };
  const handled = new Set();
  const url = new URL(SOCKET_PATH, origin);
  url.protocol = 'wss:';
  let socket;
  let retry;
  let backoff = 500;
  const connect = () =>
    serial(
      () =>
        new Promise((done) => {
          // Navbat ulanish ochilguncha (yoki yopilguncha) keyingi imzolangan so'rovni ushlab turadi.
          if (signal.aborted) return done();
          socket = new WebSocket(url, {
            ca,
            headers: signed('GET', SOCKET_PATH, ''),
            perMessageDeflate: false,
            handshakeTimeout: 15_000,
            maxPayload: 16_384,
          });
          socket.on('open', () => {
            done();
            backoff = 500;
            opened = true;
            mark();
          });
          socket.on('message', (bytes) => {
            const at = Date.now();
            const { commandId } = JSON.parse(bytes.toString());
            frames.write(`${commandId},${device.id},${at}\n`);
            stats.frames++;
            if (handled.has(commandId)) return; // qayta yetkazish: mijoz qayta bajarmaydi
            handled.add(commandId);
            void receipt(commandId, 'acknowledged')
              .then((ok) => ok && receipt(commandId, 'succeeded'))
              .then((ok) => ok || handled.delete(commandId));
          });
          socket.on('error', (error) => note('socket', /response: (\d+)/.exec(error.message)?.[1])); // `close` baribir keladi
          socket.on('close', (code) => {
            done();
            if (signal.aborted) return;
            stats.reconnects++;
            stats.closes[code] = (stats.closes[code] ?? 0) + 1;
            opened = false;
            mark();
            retry = setTimeout(connect, backoff * (0.5 + Math.random()));
            backoff = Math.min(backoff * 2, 10_000);
          });
        }),
    );
  // Heartbeat fazasi tasodifiy: hamma qurilma bir millisoniyada urmaydi.
  let timer = setTimeout(() => {
    void beat();
    timer = setInterval(() => void beat(), heartbeatMs);
  }, Math.random() * heartbeatMs);
  void beat();
  connect();
  return () => {
    clearTimeout(timer);
    clearTimeout(retry);
    socket?.terminate();
    agent.destroy();
  };
}

export async function run({ origin, ca, fleetFile, framesFile, heartbeatMs = 10_000, ramp = 100, signal }) {
  const devices = readFleet(fleetFile);
  if (!devices.length) throw new Error(`${fleetFile}: qurilma yo'q (avval claim)`);
  const frames = createWriteStream(await outsideRepo(framesFile), { flags: 'wx' });
  await once(frames, 'open');
  frames.write('command_id,device_id,received_at_ms\n');
  const stats = {
    devices: devices.length,
    online: 0,
    frames: 0,
    receipts: 0,
    receiptFailures: 0,
    heartbeatFailures: 0,
    reconnects: 0,
    errors: {},
    closes: {}, // WebSocket yopilish kodi -> soni (1006: server yopish kadrisiz uzdi)
  };
  const stops = [];
  const status = setInterval(() => console.error(`load-agents: ${JSON.stringify(stats)}`), 10_000);
  let announced = false;
  const ready = setInterval(() => {
    if (announced || stats.online < devices.length) return;
    announced = true;
    console.log(`ready ${JSON.stringify({ devices: stats.online })}`);
  }, 200);
  for (const [i, device] of devices.entries()) {
    if (signal.aborted) break;
    stops.push(startDevice(device, { origin, ca, heartbeatMs, stats, frames, signal }));
    if ((i + 1) % ramp === 0) await delay(1000);
  }
  if (!signal.aborted) await once(signal, 'abort');
  clearInterval(status);
  clearInterval(ready);
  for (const stop of stops) stop();
  await new Promise((done) => frames.end(done));
  return { ...stats, ready: announced };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const { values } = parseArgs({
    args,
    options: Object.fromEntries(
      ['origin', 'ca', 'seed', 'fleet', 'frames', 'part', 'limit', 'per-minute', 'heartbeat-ms', 'ramp']
        .map((name) => [name, { type: 'string' }])
        .concat([
          ['lab-hub', { type: 'boolean' }],
          ['allow-nonlocal', { type: 'boolean' }],
        ]),
    ),
  });
  // load-seed.mjs dagi qoida: jonli hubga tushib qolmaslik uchun.
  if (!['claim', 'run'].includes(command) || !values['lab-hub'] || !values.origin || !values.ca || !values.fleet)
    throw new Error(
      'ishlatilishi: load-agents.mjs claim|run --lab-hub --origin https://… --ca ca.pem --fleet <fayl> …',
    );
  const url = new URL(values.origin);
  if (url.protocol !== 'https:' || url.origin !== values.origin)
    throw new Error("--origin https://<host>[:port] bo'lsin");
  if (!isLabHost(url.hostname) && !values['allow-nonlocal'])
    throw new Error(`${url.hostname} ichki manzil emas: rostdan LAB hub bo'lsa --allow-nonlocal`);
  const number = (name) => {
    if (values[name] === undefined) return undefined;
    const value = Number(values[name]);
    if (!(value > 0)) throw new Error(`--${name} musbat son bo'lsin`);
    return value;
  };
  const common = { origin: values.origin, ca: readFileSync(values.ca, 'utf8'), fleetFile: values.fleet };
  if (command === 'claim') {
    if (!values.seed) throw new Error('claim uchun --seed kerak');
    const result = await claim({
      ...common,
      seedFile: values.seed,
      part: values.part,
      limit: number('limit'),
      perMinute: number('per-minute'),
    });
    console.log(`claim: ${result.claimed} qurilma, ${result.failed} xato`);
    process.exitCode = result.failed ? 1 : 0;
    return;
  }
  if (!values.frames) throw new Error('run uchun --frames kerak');
  const stop = new AbortController();
  for (const name of ['SIGTERM', 'SIGINT']) process.once(name, () => stop.abort());
  const stats = await run({
    ...common,
    framesFile: values.frames,
    heartbeatMs: number('heartbeat-ms'),
    ramp: number('ramp'),
    signal: stop.signal,
  });
  console.log(JSON.stringify(stats));
  // To'xtatish paytida bitta qurilma ham yo'q bo'lsa yurish yaroqsiz (runbook F03, 8-qadam shu kodni tekshiradi).
  process.exitCode = stats.ready && stats.online === stats.devices ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`load-agents: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 2;
  });
}
