import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { makeCert } from '@netschool/test-support';
import { sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { freePort } from '../support/app.ts';
import { seedDevice } from '../support/device.ts';
import { issueCommand, startLesson } from '../support/lesson.ts';
import { deviceHost, makeHostKey, runHost, writeProfile } from './device-host.ts';
import { binary, classroom, migration } from './go-message-fixture.ts';

// E01 (E–H rejasi, Task 2): .NET DeviceHost va Go hub, bandlar 05, 06 va 18. Mac'dagi mashq (lab): P2 bandlari `ochiq`/`lab`.
// Band 18: MIGRATION_DEVICE_HOST (D relizining `build-device-host.sh` natijasi) yoki MIGRATION_GO_HUB bo'lmasa test o'tkazib yuboriladi
// (e01_audit.py buni `ochiq` o'qiydi va sababini yozadi). Bandlar 05 va 06 faqat E01_PROBE=1 da ro'yxatga kiradi va yiqiladi.
const run = migration;
const goRoutes = new Set(
  readFileSync(resolve(import.meta.dirname, '../../../../tests/migration/go-routes.txt'), 'utf8').split('\n'),
);

function blocked(name: string, route: string, owner: string) {
  test(name, () => {
    expect(
      goRoutes.has(route),
      `${route} Go hubida yo'q (${owner}); shu bandni C shoxida qayta yurgizing: tests/migration/go-routes.txt`,
    ).toBe(true);
    expect(deviceHost, 'MIGRATION_DEVICE_HOST kerak').toBeTruthy();
    expect.fail(`${route} Go da bor, lekin '${name}' ssenariysi hali yozilmagan`);
  });
}

// Yo'qotuvchi proksi: qurilma va Go hub orasida TLS'ni o'zi tugatadi (qurilma profilidagi CA — proksining sertifikati),
// hubga esa hub CA'si bilan hostname tekshiruvi bilan ulanadi. `blocking` bo'lsa yakuniy kvitansiya hubga yetmay ulanish uziladi.
async function lossyProxy(upstream: { origin: string; ca: string }) {
  const tls = await makeCert('localhost');
  const port = await freePort();
  const target = new URL(upstream.origin);
  const stats = { finals: 0, dropped: 0, forwarded: 0 };
  let blocking = true;
  const server = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const final =
        req.method === 'POST' &&
        /^\/api\/v1\/device\/commands\/[^/]+\/receipt$/.test(req.url ?? '') &&
        /"status"\s*:\s*"(succeeded|failed)"/.test(body.toString());
      if (final) {
        stats.finals++;
        if (blocking) {
          stats.dropped++;
          req.socket.destroy();
          return;
        }
        stats.forwarded++;
      }
      const up = httpsRequest(
        new URL(req.url ?? '/', upstream.origin),
        { method: req.method, headers: { ...req.headers, host: target.host }, ca: upstream.ca },
        (reply) => {
          res.writeHead(reply.statusCode ?? 502, reply.headers);
          reply.pipe(res);
        },
      );
      up.on('error', () => res.destroy());
      res.on('close', () => up.destroy());
      up.end(body);
    });
  });
  await new Promise<void>((done) => server.listen(port, '127.0.0.1', done));
  return {
    origin: `https://localhost:${port}`,
    ca: tls.cert,
    stats,
    unblock: () => {
      blocking = false;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

const probe = process.env.E01_PROBE === '1' ? describe : describe.skip;
const FAST = ['--heartbeat-ms', '1000', '--poll-wait', '2', '--capability-ms', '1000'];

probe('band 05', () => {
  blocked(
    'band 05 › two cuts and a lost reply leave one file and one audit row; a cancelled upload frees its place',
    'POST /api/v1/device/files',
    'C12 go-content, D11',
  );
});

probe('band 06', () => {
  blocked(
    'band 06 › a cut after the headers is retried and the file is stored once',
    'GET /api/v1/device/files/:fileId',
    'C12 go-content, D11',
  );
});

describe('band 18', () => {
  run.skipIf(!binary || !deviceHost)(
    'band 18 › three lost final receipts, host reopens, the fourth succeeds, the message shows once',
    async ({ hub }) => {
      const nest = hub.nest;
      const c = await classroom(nest);
      const key = makeHostKey();
      const id = await seedDevice(nest.db.db, c.orgId, c.siteId, key.publicKey, { roomId: c.room });
      const proxy = await lossyProxy(hub.go);
      const profile = await writeProfile(proxy, { id, siteId: c.siteId, key });
      const state = await mkdtemp(join(tmpdir(), 'ns-e01-device-state-'));
      const hosts: ReturnType<typeof runHost>[] = [];
      const start = () => {
        const host = runHost(profile, state, FAST);
        hosts.push(host);
        return host;
      };
      try {
        const first = start();
        await first.waitFor((l) => l.type === 'status' && l.hub === 'online', 'online holat');
        const lesson = await startLesson(nest, c.teacher, c.room);
        expect(lesson.status).toBe(201);
        // Hub qurilma imkoniyatini bilishi kerak: xost o'zi PUT qiladi.
        const capable = async () =>
          JSON.stringify(
            (await hub.go.request('GET', `/api/v1/sites/${c.siteId}/devices`, { cookie: c.admin })).json,
          ).includes('classroom.message');
        await expect.poll(capable, { timeout: 20_000, interval: 200 }).toBe(true);
        const issued = await issueCommand(nest, c.teacher, lesson.json.id, {
          type: 'message.show',
          payload: { text: 'Salom' },
          targetDeviceIds: [id],
        });
        expect(issued.status).toBe(202);
        const commandId: string = issued.json.id;
        const status = async () =>
          (await hub.go.request('GET', `/api/v1/commands/${commandId}`, { cookie: c.teacher })).json.targets[0].status;
        await first.waitFor((l) => l.type === 'message' && l.commandId === commandId, 'xabar chizish');
        expect(first.lines.filter((l) => l.type === 'message' && l.commandId === commandId)).toHaveLength(1);
        await expect.poll(status, { timeout: 20_000, interval: 100 }).toBe('acknowledged');

        first.send(`rendered ${commandId}`);
        // Uchta urinish ham hubga yetmaydi.
        await expect.poll(() => proxy.stats.dropped, { timeout: 20_000, interval: 10 }).toBeGreaterThanOrEqual(3);
        expect(await status(), 'yakuniy kvitansiya yetmadi').toBe('acknowledged');
        first.kill();

        proxy.unblock();
        const again = start();
        await again.waitFor((l) => l.type === 'status' && l.hub === 'online', 'qayta ochilgandan keyin online');
        await expect.poll(status, { timeout: 30_000, interval: 100 }).toBe('succeeded');
        await delay(2_000);

        expect(proxy.stats.forwarded, 'hubga bitta yakuniy kvitansiya yetdi').toBe(1);
        expect(
          again.lines.filter((l) => l.type === 'message'),
          'xabar qayta ko‘rsatilmadi',
        ).toEqual([]);
        const rows = (await nest.db.db.execute(
          sql`select status from command_receipts where command_id = ${commandId} and status = 'succeeded'`,
        )) as unknown as { rows: unknown[] };
        expect(rows.rows, 'hubda bitta succeeded').toHaveLength(1);
        expect(await again.quit()).toBe(0);
      } finally {
        for (const host of hosts) host.kill();
        await proxy.close();
      }
    },
    90_000,
  );
});
