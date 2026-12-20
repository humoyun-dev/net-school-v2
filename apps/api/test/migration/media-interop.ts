// Faqat test-interop.sh --nest ichida: PGlite, ichki LiveKit va ikkita sintetik sidecar.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { WebSocket } from 'ws';
import { accessToken } from '../../src/modules/media/livekit.ts';
import { OutboxWorker } from '../../src/modules/workers/outbox.worker.ts';
import { startTestApp } from '../support/app.ts';
import { deviceRequest, makeDeviceKey, seedDevice } from '../support/device.ts';
import { startLesson } from '../support/lesson.ts';
import { cookieFrom, PASSWORD, seedOrg, seedRoom, seedUser } from '../support/seed.ts';

async function run() {
  if (process.env.B02_TEST_NEST !== '1' || process.env.TEST_DATABASE_URL) throw new Error('Ajratilgan fixture kerak');
  const media = {
    url: 'http://b02-sfu:7880',
    apiKey: 'b02test',
    apiSecret: (await readFile('/dev/shm/b02-secret', 'utf8')).trim(),
  };
  const app = await startTestApp({ media });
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
    const data = {
      publish: { ...publisher, ...config, room: showId },
      watch: { ...watch.json, ...config, room: beat.json.lesson.show },
    };
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/tmp/b02-tests', ['-test.run=^TestNestMedia$', '-test.v', '-test.timeout=40s'], {
        stdio: ['pipe', 'inherit', 'inherit'],
      });
      child.once('error', reject);
      child.once('close', (code) => (code === 0 ? resolve() : reject(new Error('Go media sinovi o‘tmadi'))));
      child.stdin.on('error', reject);
      child.stdin.end(JSON.stringify(data));
    });
    assert.equal((await app.request('DELETE', `${path}?showId=${showId}`, { cookie })).status, 204);
    await app.get<OutboxWorker>(OutboxWorker).tick(Date.now());
    assert.equal((await deviceRequest(app, key, device, 'GET', '/api/v1/device/show')).status, 409);
    console.log('Nest: o‘qituvchi namoyishi, imzolangan qurilma, /rtc (yaroqsiz imzo 401), to‘xtatish tekshirildi.');
  } finally {
    await app.close();
  }
}

await run();
