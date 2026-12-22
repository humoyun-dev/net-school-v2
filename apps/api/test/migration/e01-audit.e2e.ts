import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { makeCert } from '@netschool/test-support';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { describe, expect, test } from 'vitest';
import { connectPg } from '../../src/db/client.ts';
import { migrateDb } from '../../src/db/migrate.ts';
import { events as eventLog } from '../../src/db/schema.ts';
import { freePort, localHttps } from '../support/app.ts';
import { endLesson, startLesson } from '../support/lesson.ts';
import { binary, classroom, migration } from './go-message-fixture.ts';

// E01 (E–H rejasi, Task 2): auditning 24 bandi Go hubida. Fayl `tests/migration/e01-bands.json` bilan bir xil nomlarni ishlatadi
// (`band NN › ...`): `scripts/migration/e01_audit.py` holatni shu yerdan oladi. Bu Mac'dagi mashq (lab): P1 `yopiq` faqat S1 da.
// Go hubida yo'li hali yo'q bandlar `blocked` bilan YIQILADI, lekin faqat E01_PROBE=1 da (pastga qarang): oddiy yurishda ular
// ro'yxatga kirmaydi. O'tkazilgan (skip) yoki yiqilgan test e01_audit.py da bir xil `ochiq` o'qiladi. Yo'l paydo bo'lgach ham
// `blocked` ssenariy yozilmaguncha yiqiladi, shuning uchun bo'sh joy tasodifan `lab` bo'lib qolmaydi.
const run = migration.skipIf(!binary);
// Hali yozilmagan ssenariylar (Go da yo'li yo'q): faqat E01_PROBE=1 da (e01_audit.py o'rnatadi) ro'yxatga kiradi va yiqiladi.
// Oddiy `vitest run --project migration` (CI) ularni ko'rmaydi: yo'l paydo bo'lganda ham o'tmaydigan test CI ni qizartirmasin.
const probe = process.env.E01_PROBE === '1' ? describe : describe.skip;
const goRoutes = new Set(
  readFileSync(resolve(import.meta.dirname, '../../../../tests/migration/go-routes.txt'), 'utf8').split('\n'),
);

function blocked(name: string, route: string, owner: string) {
  test(name, () => {
    expect(
      goRoutes.has(route),
      `${route} Go hubida yo'q (${owner}); shu bandni C shoxida qayta yurgizing: tests/migration/go-routes.txt`,
    ).toBe(true);
    expect.fail(`${route} Go da bor, lekin '${name}' ssenariysi hali yozilmagan`);
  });
}

const URL_OF = (databaseUrl: string | undefined) => {
  if (!databaseUrl) throw new Error('Ajratilgan PostgreSQL sinov bazasi kerak');
  return databaseUrl;
};

interface RunningHub {
  origin: string;
  request: ReturnType<typeof localHttps>['request'];
  // Go jarayoni stderr qatorlari (tozalash jurnali `recordings purge: ...`).
  log: string[];
  stop(): Promise<void>;
}

// Go hubini o'zim ishga tushiraman: fixture arxiv papkasini va stderr ni ochmaydi, band 23/24 esa ikkalasini ham talab qiladi.
async function startGo(databaseUrl: string, env: Record<string, string> = {}): Promise<RunningHub> {
  if (!binary) throw new Error('MIGRATION_GO_HUB kerak');
  const dir = await mkdtemp(join(tmpdir(), 'ns-e01-go-'));
  const tls = await makeCert('localhost');
  await writeFile(join(dir, 'cert.pem'), tls.cert, { mode: 0o600 });
  await writeFile(join(dir, 'key.pem'), tls.key, { mode: 0o600 });
  const port = await freePort();
  const log: string[] = [];
  const child: ChildProcess = spawn(resolve(binary), [], {
    cwd: dir,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      HUB_ADDR: `127.0.0.1:${port}`,
      PUBLIC_ORIGIN: `https://localhost:${port}`,
      DATABASE_URL: databaseUrl,
      ...(process.env.PGSSLMODE ? { PGSSLMODE: process.env.PGSSLMODE } : {}),
      ...(process.env.PGSSLROOTCERT ? { PGSSLROOTCERT: process.env.PGSSLROOTCERT } : {}),
      TLS_CERT_FILE: join(dir, 'cert.pem'),
      TLS_KEY_FILE: join(dir, 'key.pem'),
      ...env,
    },
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => log.push(...chunk.split('\n').filter(Boolean)));
  const closed = new Promise<void>((done) => child.once('close', () => done()));
  const endpoint = localHttps(port, tls.cert);
  const stop = async () => {
    child.kill('SIGKILL');
    await closed;
    await rm(dir, { recursive: true, force: true });
  };
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`Go hub ishga tushmadi: ${log.slice(-3).join(' | ')}`);
    const health = await endpoint
      .request('GET', '/api/v1/healthz', { signal: AbortSignal.timeout(1000) })
      .catch(() => null);
    if (health?.status === 200) break;
    if (Date.now() > deadline) {
      await stop();
      throw new Error('Go hub 10 s ichida tayyor bo‘lmadi');
    }
    await delay(50);
  }
  return { origin: endpoint.origin, request: endpoint.request, log, stop };
}

// Alohida baza (fixture'nikidan boshqa): band 10 uni ulanishdan bosh tortadigan qiladi, Nest pool'i bunga tegmaydi.
async function scratchDb() {
  const admin = process.env.TEST_DATABASE_URL;
  if (!admin) throw new Error('TEST_DATABASE_URL kerak');
  const name = `ns_e01_${randomBytes(6).toString('hex')}`;
  const control = new pg.Client({ connectionString: admin });
  await control.connect();
  await control.query(`create database ${name}`);
  const url = new URL(admin);
  url.pathname = `/${name}`;
  const conn = connectPg(url.toString());
  await migrateDb(conn.db, 'pg');
  await conn.close();
  return {
    url: url.toString(),
    control,
    name,
    async drop() {
      await control.query(`drop database if exists ${name} with (force)`);
      await control.end();
    },
  };
}

// scripts/auto-update/auto-update.mjs `healthy()` bilan bir xil shart (ADR 0032): HTTP 200, application/json, status=ok, db=ok.
const autoUpdateReady = (res: { status: number; headers: Headers; json: { status?: string; db?: string } | null }) =>
  res.status === 200 &&
  /^application\/json(?:;|$)/i.test(res.headers.get('content-type') ?? '') &&
  res.json?.status === 'ok' &&
  res.json?.db === 'ok';

probe('band 02', () => {
  blocked(
    'band 02 › the forced restart second stage of lesson A does not leave the queue after B starts',
    'POST /api/v1/power-actions',
    'C13 power worker, Go MeshCentral port (feat/go-meshcentral)',
  );
});

probe('band 03', () => {
  blocked(
    'band 03 › 50 unanswered devices and 1 healthy one: the second building is served in the second turn',
    'POST /api/v1/power-actions',
    'C13 power worker',
  );
});

// Yuborilgan so'rovlar (javoblar emas): 60 s oynada. Birinchi test to'ldiradi.
let sentInIdleWindow: number[] | undefined;

describe('band 07', () => {
  run(
    'band 07 › an empty room gets one snapshot, ≤3 completed idle responses, no resync loop, and its first event is not lost',
    async ({ hub }) => {
      // E01_TARGET=nest: shu ssenariyni NestJS'ga qarshi yurgizib, testning o'zi to'g'riligini tekshirish (dalil emas).
      const target = process.env.E01_TARGET === 'nest' ? hub.nest : hub.go;
      const c = await classroom(hub.nest);
      const other = await startLesson(hub.nest, c.admin, c.otherRoom);
      expect(other.status).toBe(201);
      // Saqlash muddati tarixni tozaladi, so'ng boshqa xonada yangi voqea bor: bo'sh xonaning kursori global.
      await hub.nest.db.db.delete(eventLog);
      expect((await endLesson(hub.nest, c.admin, other.json.id)).status).toBe(200);

      const query = (after?: string) =>
        target.request('GET', `/api/v1/events?roomId=${c.room}${after ? `&after=${after}&wait=25` : ''}`, {
          cookie: c.teacher,
        });
      const started = Date.now();
      const responses: { at: number; kind: 'snapshot' | 'resync' | 'empty' | 'events' }[] = [];
      const sent: number[] = [];
      let cursor: string | undefined;
      let received: { type: string }[] = [];
      const client = (async () => {
        for (;;) {
          sent.push(Date.now() - started);
          const res = await query(cursor);
          expect(res.status).toBe(200);
          const kind = !cursor ? 'snapshot' : res.json.resync ? 'resync' : res.json.events.length ? 'events' : 'empty';
          responses.push({ at: Date.now() - started, kind });
          // Mijoz qoidasi: resync bo'lsa to'liq nusxa qayta olinadi (kursorsiz so'rov).
          cursor = kind === 'resync' ? undefined : String(res.json.cursor);
          if (kind === 'events') return res.json.events as { type: string }[];
        }
      })();
      // Bo'sh oynani to'liq 60 s ushlaymiz, so'ng birinchi voqeani yaratamiz.
      await delay(60_000 - (Date.now() - started));
      const idle = [...responses];
      const lesson = await startLesson(hub.nest, c.teacher, c.room);
      expect(lesson.status).toBe(201);
      received = await client;

      expect(
        idle.filter((r) => r.kind === 'snapshot'),
        'bo‘sh xona bitta nusxa oladi',
      ).toHaveLength(1);
      expect(
        idle.filter((r) => r.kind === 'resync'),
        'resync aylanishi yo‘q',
      ).toHaveLength(0);
      expect(idle.length, `60 s da javoblar: ${JSON.stringify(idle)}`).toBeLessThanOrEqual(3);
      expect(received.map((e) => e.type)).toContain('lesson.started');
      sentInIdleWindow = sent.filter((at) => at < 60_000);
    },
    120_000,
  );
});

// Audit so'zi aynan: «60 s da ≤ 3 so'rov». Kutish chegarasi 25 s bo'lgani uchun nusxa va 0/25/50 s dagi uzoq so'rovlar 4 ta yuboriladi,
// shuning uchun bu holat qizil: band `ochiq`, egasi talqinni tasdiqlashi kerak (≤3 request / 60 s vs 25 s wait cap).
probe('band 07 (sent)', () => {
  test('band 07 › the requests SENT in the 60 s idle window are at most 3 (audit wording)', () => {
    expect(sentInIdleWindow, 'band 07 asosiy ssenariysi yurmagan').toBeDefined();
    expect(
      sentInIdleWindow?.length ?? Number.POSITIVE_INFINITY,
      `yuborilgan so'rovlar (ms): ${JSON.stringify(sentInIdleWindow)}`,
    ).toBeLessThanOrEqual(3);
  });
});

describe('band 10', () => {
  run(
    'band 10 › the Go hub meets the ADR 0032 readiness condition only when API and database are healthy',
    async () => {
      const db = await scratchDb();
      const go = await startGo(db.url);
      try {
        const ready = await go.request('GET', '/api/v1/healthz');
        expect(autoUpdateReady(ready), JSON.stringify(ready.json)).toBe(true);

        // HTML 200 (SPA yoki proksi sahifasi) tayyorlik hisoblanmaydi: Go ildizi healthz emas.
        const root = await go.request('GET', '/');
        expect(autoUpdateReady(root), `ildiz: ${root.status}`).toBe(false);

        // Baza ulanishdan bosh tortadi: JSON 503 yoki db != ok, ikkalasi ham tayyor emas.
        await db.control.query(`alter database ${db.name} with allow_connections false`);
        await db.control.query('select pg_terminate_backend(pid) from pg_stat_activity where datname = $1', [db.name]);
        const down = await go.request('GET', '/api/v1/healthz');
        expect(down.status).toBe(503);
        expect(down.json).toMatchObject({ status: 'degraded', db: 'down' });
        expect(autoUpdateReady(down)).toBe(false);

        // Qaytishdan keyin ham tayyorlik tiklanadi.
        await db.control.query(`alter database ${db.name} with allow_connections true`);
        const deadline = Date.now() + 10_000;
        let back = await go.request('GET', '/api/v1/healthz');
        while (!autoUpdateReady(back) && Date.now() < deadline) {
          await delay(200);
          back = await go.request('GET', '/api/v1/healthz');
        }
        expect(autoUpdateReady(back), JSON.stringify(back.json)).toBe(true);
      } finally {
        await go.stop();
        await db.drop();
      }
    },
    60_000,
  );
});

probe('band 10 (Compose)', () => {
  test('band 10 › the Go hub and PostgreSQL in nsmig-e01 accept only a healthy release and stay ready after the rollback (C17 image)', () => {
    expect(
      existsSync(resolve(import.meta.dirname, '../../../hub-go/Dockerfile')),
      'apps/hub-go/Dockerfile yo‘q (C17 obrazi): Compose mashqi Go obrazisiz yurmaydi (scripts/migration/nsmig-compose.sh tayyor)',
    ).toBe(true);
    expect.fail(
      'Dockerfile bor, lekin nsmig-e01 da sog‘lom va nosog‘lom reliz hamda qaytishdan keyingi tayyorlik ssenariysi yozilmagan',
    );
  });
});

probe('band 11', () => {
  test('band 11 › the Go hub image carries org.opencontainers.image.revision (C17)', () => {
    expect(
      existsSync(resolve(import.meta.dirname, '../../../hub-go/Dockerfile')),
      'apps/hub-go/Dockerfile yo‘q (C17 obrazi); `docker inspect` solishtiruvi shu obrazga qarshi bajariladi',
    ).toBe(true);
    expect.fail('Dockerfile bor, lekin revision yorlig‘i va `docker inspect` solishtiruvi hali yozilmagan');
  });
});

probe('band 13', () => {
  blocked(
    'band 13 › a Windows x64 rollout leaves the active Linux and the paused macOS rollouts untouched',
    'POST /api/v1/software/actions',
    'C13 self-update',
  );
});

probe('band 14', () => {
  blocked(
    'band 14 › the mixed OS/arch preview count equals the created targets',
    'POST /api/v1/software/actions/preview',
    'C13 self-update',
  );
});

describe('band 23', () => {
  run(
    'band 23 › recordings disabled, archive mounted: the expired file and row are purged and the last purge time is logged',
    async ({ hub }) => {
      const c = await classroom(hub.nest);
      const device = (await c.enroll('e01-pc-23')).id;
      const archive = await mkdtemp(join(tmpdir(), 'ns-e01-archive-'));
      await writeFile(join(archive, '.netschool-archive'), '');
      const row = async (age: string) => {
        const id = randomUUID();
        await writeFile(join(archive, id), 'x');
        await hub.nest.db.db.execute(sql`insert into lesson_recordings (id, organization_id, site_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
          values (${id}, ${c.orgId}, ${c.siteId}, ${device}, ${Math.floor(Math.random() * 1e9)}, now() - ${age}::interval, 1000, 1, 'sha', 'ready', now() - ${age}::interval)`);
        return id;
      };
      const expired = await row('8 days');
      const fresh = await row('1 day');
      const rows = async () =>
        (
          (await hub.nest.db.db.execute(sql`select id from lesson_recordings`)) as unknown as { rows: { id: string }[] }
        ).rows.map((r) => r.id);
      // RECORDINGS_ENABLED berilmaydi: yozish o'chiq, tozalash baribir ishlaydi.
      const go = await startGo(URL_OF(hub.nest.db.databaseUrl), { HUB_WORKERS_OWNER: 'go', RECORDINGS_DIR: archive });
      try {
        await expect.poll(rows, { timeout: 15_000, interval: 100 }).toEqual([fresh]);
        expect(existsSync(join(archive, expired)), 'muddati o‘tgan fayl o‘chdi').toBe(false);
        expect(existsSync(join(archive, fresh)), 'muddati o‘tmagan fayl qoladi').toBe(true);
        await expect
          .poll(() => go.log.find((l) => l.includes('checkedAt=')) ?? '', { timeout: 5_000, interval: 50 })
          .toMatch(/checkedAt=\d{4}-\d{2}-\d{2}T[\d:.]+Z removed=1 orphans=0/);
      } finally {
        await go.stop();
        await rm(archive, { recursive: true, force: true });
      }
    },
    60_000,
  );
});

describe('band 24', () => {
  // Root egasi chmod 000 papkaga ham yoza oladi: ssenariy ma'nosini yo'qotadi.
  const unprivileged = process.getuid?.() !== 0;
  (unprivileged ? run : migration.skip)(
    'band 24 › an unreadable archive keeps the row in deleting with count 0; after recovery and a Go restart file and row go, count 1',
    async ({ hub }) => {
      const c = await classroom(hub.nest);
      const device = (await c.enroll('e01-pc-24')).id;
      const archive = await mkdtemp(join(tmpdir(), 'ns-e01-archive-'));
      await writeFile(join(archive, '.netschool-archive'), '');
      const id = randomUUID();
      await writeFile(join(archive, id), 'video');
      await hub.nest.db.db.execute(sql`insert into lesson_recordings (id, organization_id, site_id, device_id, seq, started_at, duration_ms, size, sha256, status, created_at)
        values (${id}, ${c.orgId}, ${c.siteId}, ${device}, 1, now() - interval '8 days', 1000, 5, 'sha', 'ready', now() - interval '8 days')`);
      const status = async () =>
        (
          (await hub.nest.db.db.execute(sql`select status from lesson_recordings where id = ${id}`)) as unknown as {
            rows: { status: string }[];
          }
        ).rows.map((r) => r.status);
      const databaseUrl = URL_OF(hub.nest.db.databaseUrl);
      const env = { HUB_WORKERS_OWNER: 'go', RECORDINGS_DIR: archive };
      const purges = (go: RunningHub) => go.log.filter((l) => l.includes('checkedAt='));
      let go: RunningHub | undefined;
      try {
        await chmod(archive, 0o000);
        go = await startGo(databaseUrl, env);
        // Niyat commit qilinadi (deleting), fayl esa o'chmaydi.
        await expect.poll(status, { timeout: 15_000, interval: 100 }).toEqual(['deleting']);
        await expect
          .poll(() => (go as RunningHub).log.some((l) => l.includes('tick xatosi')), { timeout: 15_000, interval: 100 })
          .toBe(true);
        // Hisob 0: o'tish yakunlanmadi, `checkedAt` (oxirgi tozalash vaqti) yozilmadi.
        expect(purges(go), `uzilish paytida hisob yozilmasligi kerak: ${go.log}`).toEqual([]);
        await go.stop();
        go = undefined;
        // Arxiv qaytdi, Go qayta ishga tushdi: fayl va qator ketadi, hisob 1.
        await chmod(archive, 0o700);
        expect(existsSync(join(archive, id)), 'fayl uzilish paytida saqlangan').toBe(true);
        go = await startGo(databaseUrl, env);
        await expect.poll(status, { timeout: 15_000, interval: 100 }).toEqual([]);
        expect(existsSync(join(archive, id))).toBe(false);
        await expect
          .poll(() => purges(go as RunningHub).at(-1) ?? '', { timeout: 5_000, interval: 50 })
          .toContain('removed=1');
      } finally {
        await go?.stop();
        await chmod(archive, 0o700).catch(() => {});
        await rm(archive, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
