import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { makeCert } from '@netschool/test-support';
import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { freePort, localHttps, startTestApp, type TestApp } from '../support/app.ts';
import { createTestDb } from '../support/db.ts';
import { deviceRequest, makeDeviceKey } from '../support/device.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';

type Hub = { nest: TestApp; go: ReturnType<typeof localHttps> };

export const binary = process.env.MIGRATION_GO_HUB;
export const migration = test.extend<{ hub: Hub }>({
  // Vitest fixture bog‘liqliklarini birinchi argumentdan o‘qiydi.
  // biome-ignore lint/correctness/noEmptyPattern: Vitest API
  hub: async ({}, use) => {
    if (!binary || !process.env.TEST_DATABASE_URL) throw new Error('MIGRATION_GO_HUB va TEST_DATABASE_URL kerak');
    const db = await createTestDb();
    try {
      if (!db.databaseUrl) throw new Error('Ajratilgan PostgreSQL sinov bazasi kerak');
      const notify = await readFile(new URL('../../../hub-go/prototype/message-notify.sql', import.meta.url), 'utf8');
      await db.db.execute(sql.raw(notify));
      const tls = await makeCert('localhost');
      const nest = await startTestApp({ db, tls });
      try {
        const dir = await mkdtemp(join(tmpdir(), 'ns-go-message-'));
        try {
          const cert = join(dir, 'cert.pem');
          const key = join(dir, 'key.pem');
          await writeFile(cert, tls.cert, { mode: 0o600 });
          await writeFile(key, tls.key, { mode: 0o600 });
          const port = await freePort();
          const go = localHttps(port, tls.cert);
          const child = spawn(resolve(binary), [], {
            cwd: dir,
            stdio: ['ignore', 'ignore', 'inherit'],
            env: {
              HUB_ADDR: `127.0.0.1:${port}`,
              HUB_MESSAGE_PROTOTYPE: '1',
              DATABASE_URL: db.databaseUrl,
              ...(process.env.PGSSLMODE ? { PGSSLMODE: process.env.PGSSLMODE } : {}),
              TLS_CERT_FILE: cert,
              TLS_KEY_FILE: key,
            },
          });
          let spawnError: Error | undefined;
          child.once('error', (error) => {
            spawnError = error;
          });
          const closed = new Promise<void>((done) => child.once('close', () => done()));
          try {
            const deadline = Date.now() + 8000;
            for (;;) {
              if (spawnError) throw spawnError;
              if (child.exitCode !== null || child.signalCode) throw new Error('Go hub ishga tushmadi');
              const health = await go
                .request('GET', '/api/v1/healthz', { signal: AbortSignal.timeout(1000) })
                .catch(() => undefined);
              if (health?.status === 200) break;
              if (Date.now() > deadline) throw new Error('Go hub PG17 bilan HTTPS orqali javob bermadi');
              await delay(50);
            }
            await use({ nest, go });
          } finally {
            child.kill();
            const force = setTimeout(() => child.kill('SIGKILL'), 2000);
            try {
              await closed;
            } finally {
              clearTimeout(force);
            }
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      } finally {
        await nest.close();
      }
    } finally {
      await db.close();
    }
  },
});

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
  return { orgId, room, otherRoom, teacher, otherTeacher, enroll, stamp };
}

export const receiptPath = (commandId: string) => `/api/v1/device/commands/${commandId}/receipt`;
