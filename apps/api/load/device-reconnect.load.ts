// D05 (Task 10): hub qayta ishga tushganda .NET agentlar holatni qancha vaqtda tiklaydi. Faqat mahalliy sinov:
//   D05_AGENTS=30|300 MIGRATION_DEVICE_HOST=<device-host> TEST_DATABASE_URL=... pnpm exec vitest run --project load apps/api/load/device-reconnect.load.ts
// Nest hub (haqiqiy HTTPS, haqiqiy DB) to'xtatiladi, `D05_OUTAGE_MS` (standart 4000) kutiladi va xuddi shu portda qayta ochiladi.
// Har agent uchun: hub qaytgandan beri birinchi muvaffaqiyatli heartbeat va birinchi MUVAFFAQIYATLI poll gacha vaqt (DeviceHost `--agents N`).
// Poll vaqti `ok` qatorining `began` i (muvaffaqiyatli so'rov boshlangan payt): bo'sh long-poll javobi `wait` (2 s) dan keyin keladi.
// `D05_DUMP=<fayl>`: xost qatorlari va o'lchov xulosasi shu faylga yoziladi (vitest o'tgan testning console chiqishini ko'rsatmaydi).
// Mezon: 30 qurilmali xona uchun p95 <= 2 s. Boshqa o'lchamlar faqat yoziladi (3000 qurilma F03 da).
import { type ChildProcess, spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { makeCert } from '@netschool/test-support';
import { expect, test } from 'vitest';
import { deviceHost, makeHostKey, writeProfile } from '../test/migration/device-host.ts';
import { classroom } from '../test/migration/go-message-fixture.ts';
import { startTestApp } from '../test/support/app.ts';
import { createTestDb } from '../test/support/db.ts';
import { seedDevice } from '../test/support/device.ts';
import { startLesson } from '../test/support/lesson.ts';

const requested = process.env.D05_AGENTS;
const outageMs = Number(process.env.D05_OUTAGE_MS ?? 4000);
// Standart 1 s (tez sinov). Ishlab chiqarishdagi 10 s bilan qisqa uzilishda poll yoyilishi (`PollFailureSpread`, 3 s) to'liq ko'rinadi.
const heartbeatMs = process.env.D05_HEARTBEAT_MS ?? '1000';
if (requested !== undefined && !/^[1-9][0-9]*$/.test(requested))
  throw new Error('D05_AGENTS musbat butun son bo‘lishi kerak');

type Line = {
  type: string;
  agent: number;
  at: number;
  hub?: string;
  lastSeenAt?: number | null;
  lessonId?: string | null;
  event?: string;
  began?: number;
};

function percentile(sorted: number[], p: number) {
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? null;
}

test.skipIf(requested === undefined || !deviceHost)(
  'D05: hub qayta ishga tushganda agentlar heartbeat va poll ni tiklaydi',
  async () => {
    const size = Number(requested);
    const db = await createTestDb();
    const root = await mkdtemp(join(tmpdir(), 'ns-d05-'));
    let host: ChildProcess | undefined;
    let app = await (async () => {
      const tls = await makeCert('localhost');
      return { tls, nest: await startTestApp({ db, tls }) };
    })();
    try {
      const port = Number(new URL(app.nest.origin).port);
      const { orgId, siteId, room, teacher } = await classroom(app.nest);
      for (let i = 0; i < size; i++) {
        const key = makeHostKey();
        const id = await seedDevice(app.nest.db.db, orgId, siteId, key.publicKey, {
          roomId: room,
          hostname: `d05-${i}`,
        });
        await writeProfile(app.nest, { id, siteId, key }, join(root, 'profiles', String(i)));
      }
      const lesson = await startLesson(app.nest, teacher, room);
      expect(lesson.status).toBe(201);
      const lessonId: string = lesson.json.id;

      // `--agents N`: profil va holat `<root>/<i>`; heartbeat `D05_HEARTBEAT_MS` (1 s: uzilish tez seziladi), poll 2 s.
      const child = spawn(
        deviceHost as string,
        [
          'run',
          '--agents',
          String(size),
          '--profile',
          join(root, 'profiles'),
          '--state',
          join(root, 'state'),
          '--heartbeat-ms',
          heartbeatMs,
          '--poll-wait',
          '2',
          '--capability-ms',
          '5000',
        ],
        { stdio: ['pipe', 'pipe', 'inherit'] },
      );
      host = child;
      child.stdin?.on('error', () => {});
      const lines: Line[] = [];
      createInterface({ input: child.stdout as NodeJS.ReadableStream }).on('line', (text) => {
        if (process.env.D05_DUMP) appendFileSync(process.env.D05_DUMP, `${text}\n`);
        try {
          lines.push(JSON.parse(text));
        } catch {
          // `--agents` rejimida faqat JSON qator chiqadi
        }
      });
      const every = (predicate: (line: Line) => boolean) => {
        const seen = new Set(lines.filter(predicate).map((l) => l.agent));
        return seen.size === size;
      };
      const note = (m: string) => {
        console.log(`D05 ${m} (${lines.length} qator)`);
        if (process.env.D05_DUMP) appendFileSync(process.env.D05_DUMP, `NOTE ${m} ${Date.now()}\n`);
      };
      const until = async (check: () => boolean, what: string, ms = 60_000) => {
        const deadline = Date.now() + ms;
        while (!check()) {
          if (child.exitCode !== null) throw new Error(`xost tugadi: ${what}`);
          if (Date.now() > deadline) throw new Error(`vaqtida bajarilmadi: ${what}`);
          await delay(50);
        }
      };
      note('xost ishga tushdi');
      await until(
        () => every((l) => l.type === 'status' && l.hub === 'online' && l.lessonId === lessonId),
        'hamma agent online va darsda',
      );
      note('hamma online');
      await until(() => every((l) => l.type === 'poll' && l.event === 'ok'), 'hamma agent poll qila boshladi');
      note('hamma poll qiladi');

      // Uzilish: hub yopiladi (jarayon ichidagi Nest), keyin shu portda qayta ochiladi.
      note('hub yopilmoqda');
      await app.nest.close({ force: true });
      note('hub yopildi');
      await delay(outageMs);
      app = { tls: app.tls, nest: await startTestApp({ db, tls: app.tls, port }) };
      const up = Date.now();
      note('hub qaytdi');
      const restored = (agent: number) => {
        const heartbeat = lines.find(
          (l) => l.agent === agent && l.type === 'status' && l.hub === 'online' && (l.lastSeenAt ?? 0) >= up,
        );
        const poll =
          heartbeat &&
          lines.find((l) => l.agent === agent && l.type === 'poll' && l.event === 'ok' && (l.began ?? 0) >= up);
        return heartbeat && poll ? { heartbeat: heartbeat.at - up, poll: (poll.began as number) - up } : null;
      };
      await until(
        () => Array.from({ length: size }, (_, i) => restored(i)).every(Boolean),
        'hamma agent heartbeat va poll ni tikladi',
        60_000,
      );
      const results = Array.from({ length: size }, (_, i) => restored(i) as { heartbeat: number; poll: number });
      const both = results.map((r) => Math.max(r.heartbeat, r.poll)).sort((a, b) => a - b);
      const heartbeats = results.map((r) => r.heartbeat).sort((a, b) => a - b);
      const summary = {
        agents: size,
        outageMs,
        heartbeatMs: Number(heartbeatMs),
        heartbeatP95Ms: percentile(heartbeats, 0.95),
        heartbeatMaxMs: percentile(heartbeats, 1),
        heartbeatAndPollP50Ms: percentile(both, 0.5),
        heartbeatAndPollP95Ms: percentile(both, 0.95),
        heartbeatAndPollMaxMs: percentile(both, 1),
      };
      note(`xulosa ${JSON.stringify(summary)}`);
      // Mezon 30 qurilmali xona uchun; kattaroq o'lchamlar faqat yoziladi.
      if (size <= 30) expect(summary.heartbeatAndPollP95Ms).toBeLessThanOrEqual(2000);
    } finally {
      if (host && host.exitCode === null) {
        host.stdin?.write('quit\n');
        await new Promise<void>((resolve) => {
          const force = setTimeout(() => {
            host?.kill('SIGKILL');
            resolve();
          }, 10_000);
          host?.once('close', () => {
            clearTimeout(force);
            resolve();
          });
        });
      }
      await app.nest.close().catch(() => {});
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
