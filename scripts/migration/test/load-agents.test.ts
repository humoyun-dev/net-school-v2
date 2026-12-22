// Yuk generatori jonli hubga tushib qolmasin (--lab-hub va ichki manzil, load-seed.mjs bilan bir xil qoida) va yo'qolgan
// qurilmani yashirmasin. Claim va run yo'llarining o'zi apps/api/test/migration/f03-gateways.e2e.ts da haqiqiy hubda sinaladi.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, test } from 'vitest';
import { WebSocketServer } from 'ws';

const script = resolve(import.meta.dirname, '../load-agents.mjs');
const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
const target = ['--ca', '/nonexistent-ca.pem', '--fleet', '/nonexistent-fleet.jsonl'];

test('refuses to start without --lab-hub, on a public host or without TLS', () => {
  for (const [args, reason] of [
    [['run', '--origin', 'https://10.0.0.5:8443'], /ishlatilishi/],
    [['run', '--lab-hub', '--origin', 'https://hub.example.com'], /ichki manzil emas/],
    [['claim', '--lab-hub', '--origin', 'http://127.0.0.1:8443'], /https/],
  ] as const) {
    const result = run(...args, ...target);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(reason);
  }
});

test.each(['socket', 'heartbeat'])(
  'a device that loses its %s stops counting as online and the run exits 1',
  async (lost) => {
    const dir = mkdtempSync(join(tmpdir(), 'ns-load-'));
    const [cert, key, fleet] = [join(dir, 'cert.pem'), join(dir, 'key.pem'), join(dir, 'fleet.jsonl')];
    const request = 'req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=127.0.0.1';
    execFileSync(
      'openssl',
      [...request.split(' '), '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
      {
        stdio: 'ignore',
      },
    );
    const device = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'der' });
    writeFileSync(fleet, `${JSON.stringify({ id: randomUUID(), key: device.toString('base64url') })}\n`);

    // Soxta hub: avval heartbeat 200 va soket ochiladi; keyin soket uziladi (qayta ulanish rad etiladi) yoki heartbeat 503.
    let gone = false;
    const hub = createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (_, res) => {
      res.statusCode = gone && lost === 'heartbeat' ? 503 : 200;
      res.end('{}');
    });
    const sockets = new WebSocketServer({ noServer: true });
    hub.on('upgrade', (req, socket, head) => {
      if (gone) return socket.destroy();
      sockets.handleUpgrade(req, socket, head, () => {});
    });
    hub.listen(0, '127.0.0.1');
    await once(hub, 'listening');
    const origin = `https://127.0.0.1:${(hub.address() as AddressInfo).port}`;
    const args = ['run', '--lab-hub', '--origin', origin, '--ca', cert, '--fleet', fleet, '--heartbeat-ms', '100'];
    const child = spawn(process.execPath, [script, ...args, '--frames', join(dir, 'frames.csv')], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines: string[] = [];
    const reader = createInterface({ input: child.stdout }).on('line', (line) => lines.push(line));
    try {
      await once(reader, 'line');
      expect(lines).toEqual(['ready {"devices":1}']);
      gone = true;
      if (lost === 'socket') for (const socket of sockets.clients) socket.terminate();
      await new Promise((done) => setTimeout(done, 1000));
      child.kill('SIGINT');
      const [code] = await once(child, 'close');
      expect(JSON.parse(lines.at(-1) as string)).toMatchObject({ devices: 1, online: 0, ready: true });
      expect(code).toBe(1);
    } finally {
      child.kill('SIGKILL');
      hub.closeAllConnections();
      hub.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30_000,
);
