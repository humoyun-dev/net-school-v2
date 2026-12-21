// Faqat test-interop.sh --nest ichida: PGlite, ichki LiveKit va ikkita sintetik sidecar.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { WebSocket } from 'ws';
import { accessToken } from '../../src/modules/media/livekit.ts';
import { OutboxWorker } from '../../src/modules/workers/outbox.worker.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { deviceRequest, makeDeviceKey, seedDevice } from '../support/device.ts';
import { startLesson } from '../support/lesson.ts';
import { cookieFrom, PASSWORD, seedOrg, seedRoom, seedUser } from '../support/seed.ts';

async function* brokerFrames(stream: Readable) {
  let pending = Buffer.alloc(0);
  for await (const chunk of stream) {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 4) {
      const length = pending.readUInt32BE();
      assert.ok(length > 0 && length <= 16_384, 'Broker bloki yaroqsiz');
      if (pending.length < length + 4) break;
      yield pending.subarray(4, length + 4);
      pending = pending.subarray(length + 4);
    }
  }
  assert.equal(pending.length, 0, 'Broker bloki kesilgan');
}

async function makeWatcher(app: TestApp, profile: string, orgId: string, siteId: string, roomId: string) {
  const pair = generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const deviceId = await seedDevice(app.db.db, orgId, siteId, publicKey, { roomId, hostname: 'native-watch' });
  const config = { deviceId, publicKey, siteId, enrolledAt: new Date().toISOString(), hubOrigin: app.origin };
  await writeFile(`${profile}/device.json`, JSON.stringify(config), { mode: 0o600 });
  await writeFile(`${profile}/device.key`, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  await writeFile(`${profile}/hub-ca.pem`, app.ca, { mode: 0o600 });
}

async function run() {
  if (process.env.B02_TEST_NEST !== '1' || process.env.TEST_DATABASE_URL) throw new Error('Ajratilgan fixture kerak');
  const media = {
    url: 'http://b02-sfu:7880',
    apiKey: 'b02test',
    apiSecret: (await readFile('/dev/shm/b02-secret', 'utf8')).trim(),
  };
  const app = await startTestApp({ media });
  const profile = await mkdtemp('/dev/shm/nest-watch-');
  try {
    const { orgId, siteId } = await seedOrg(app.db.db);
    const roomId = await seedRoom(app.db.db, orgId, siteId, 'B02');
    await seedUser(app.db.db, orgId, 'teacher', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
    const login = await app.request('POST', '/api/v1/auth/login', {
      body: { username: 'teacher', password: PASSWORD },
    });
    assert.equal(login.status, 200);
    const cookie = cookieFrom(login.headers.get('set-cookie'));
    const key = makeDeviceKey();
    const device = await seedDevice(app.db.db, orgId, siteId, key.publicKey, { roomId });
    await makeWatcher(app, profile, orgId, siteId, roomId);
    const lesson = await startLesson(app, cookie, roomId);
    assert.equal(lesson.status, 201);
    const path = `/api/v1/lessons/${lesson.json.id}/show`;
    const start = await app.request('POST', path, { cookie, body: {} });
    assert.equal(start.status, 200);
    const { showId, ...publisher } = start.json;
    assert.equal(publisher.role, 'publish');
    assert.equal((await app.request('GET', '/api/v1/device/show')).status, 401);
    const now = Date.now();
    const beat = await deviceRequest(app, key, device, 'POST', '/api/v1/device/heartbeat', {}, now);
    assert.equal(beat.status, 200);
    assert.equal(beat.json.lesson.show, showId);
    const watch = await deviceRequest(app, key, device, 'GET', '/api/v1/device/show', undefined, now + 1);
    assert.equal(watch.status, 200);
    assert.equal(watch.json.role, 'watch');

    // Sintaksisi to‘g‘ri, boshqa vaqtinchalik kalit bilan imzolangan token SFU tomonidan rad qilinadi.
    const invalid = accessToken({ ...media, apiSecret: randomUUID() }, 'watch', { roomJoin: true, room: showId }, now);
    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`${publisher.url}/rtc`, {
        ca: app.ca,
        headers: { authorization: `Bearer ${invalid}` },
        handshakeTimeout: 5000,
      });
      ws.on('error', () => reject(new Error('TLS yoki WebSocket ulanish xatosi')));
      ws.once('open', () => {
        ws.terminate();
        reject(new Error('Yaroqsiz token qabul qilindi'));
      });
      ws.once('unexpected-response', (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
    });
    assert.equal(status, 401);
    await writeFile('/dev/shm/nest-ca.pem', app.ca, { mode: 0o600 });
    const config = { origin: app.origin, fps: 15 };
    const broker = spawn('/tmp/b02-watch-tests', ['-test.run=^TestNestWatchBroker$'], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, B02_TEST_WATCH_PROFILE: profile },
    });
    const exited = once(broker, 'exit').catch(() => [-1]);
    const deadline = setTimeout(() => broker.kill('SIGKILL'), 40_000);
    try {
      const frames = brokerFrames(broker.stdout);
      const first = await frames.next();
      assert.ok(!first.done, 'Broker tomosha ruxsatini bermadi');
      const { token, ...route } = JSON.parse(first.value.toString('utf8'));
      assert.deepEqual(route, { ...config, url: publisher.url, room: showId, role: 'watch' });
      assert.ok(typeof token === 'string' && token.length > 0);
      const data = { publish: { ...publisher, ...config, room: showId }, watch: { ...route, token } };
      await new Promise<void>((resolve, reject) => {
        const child = spawn('/tmp/b02-tests', ['-test.run=^TestNestMedia$', '-test.v', '-test.timeout=40s'], {
          stdio: ['pipe', 'inherit', 'inherit'],
        });
        child.once('error', reject);
        child.once('close', (code) => (code === 0 ? resolve() : reject(new Error('Go media sinovi o‘tmadi'))));
        child.stdin.on('error', reject);
        child.stdin.end(JSON.stringify(data));
      });
      const active = await frames.next();
      assert.ok(!active.done && active.value.equals(Buffer.from('active')), 'Dars qayta tasdiqlanmadi');
      assert.equal((await app.request('DELETE', `${path}?showId=${showId}`, { cookie })).status, 204);
      for await (const pending of frames) assert.ok(pending.equals(Buffer.from('active')));
      assert.equal((await exited)[0], 1, 'Dars yakunida broker ruxsatni yopishi kerak');
    } finally {
      clearTimeout(deadline);
      broker.stdin.end();
      broker.kill();
      await exited;
    }
    await app.get<OutboxWorker>(OutboxWorker).tick(Date.now());
    assert.equal((await deviceRequest(app, key, device, 'GET', '/api/v1/device/show')).status, 409);

    // D04: o'quvchi taqdimoti. O'qituvchi faqat ko'radi, taqdimotchi qurilma parametrsiz yo'ldan `publish` ruxsatini oladi (holat yo'li
    // taqdimotda 409). Taqdimotchining sintetik nashrini o'qituvchi obunachisi haqiqiy SFU orqali oladi.
    const presented = await app.request('POST', path, { cookie, body: { deviceId: device } });
    assert.equal(presented.status, 200);
    const { showId: presentId, ...teacherView } = presented.json;
    assert.equal(teacherView.role, 'watch');
    // Imzo vaqti har so'rovda o'sib boradi.
    let tick = Date.now() + 1;
    await deviceRequest(app, key, device, 'POST', '/api/v1/device/heartbeat', {}, tick++);
    assert.equal(
      (await deviceRequest(app, key, device, 'GET', '/api/v1/device/show/status', undefined, tick++)).status,
      409,
    );
    assert.equal(
      (await deviceRequest(app, key, device, 'GET', `/api/v1/device/show?showId=${presentId}`, undefined, tick++))
        .status,
      409,
    );
    const presenter = await deviceRequest(app, key, device, 'GET', '/api/v1/device/show', undefined, tick++);
    assert.equal(presenter.status, 200);
    assert.equal(presenter.json.role, 'publish');
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/tmp/b02-tests', ['-test.run=^TestNestMedia$', '-test.v', '-test.timeout=40s'], {
        stdio: ['pipe', 'inherit', 'inherit'],
      });
      child.once('error', reject);
      child.once('close', (code) =>
        code === 0 ? resolve() : reject(new Error('Taqdimot: Go media sinovi o\u2018tmadi')),
      );
      child.stdin.on('error', reject);
      child.stdin.end(
        JSON.stringify({
          publish: { ...presenter.json, ...config, room: presentId },
          watch: { ...teacherView, ...config, room: presentId },
        }),
      );
    });
    assert.equal((await app.request('DELETE', `${path}?showId=${presentId}`, { cookie })).status, 204);
    console.log('Nest: o\u2018quvchi taqdimoti (publish) o\u2018qituvchi obunachisiga yetdi.');
    console.log('Nest: o‘qituvchi namoyishi, imzolangan qurilma, /rtc (yaroqsiz imzo 401), to‘xtatish tekshirildi.');
  } finally {
    await app.close();
    await rm(profile, { force: true, recursive: true });
  }
}

await run();
