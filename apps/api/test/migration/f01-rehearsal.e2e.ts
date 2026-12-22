// F01 mashqi (lab): lokal Go hubda 30 ta agent bir to'liq dars o'tkazadi, keyin hisobot yig'uvchilari yuradi.
// Agentlar — go-message-sockets.ts dagi imzolangan WSS mijozlari (haqiqiy DeviceHost D shoxida). Natija `lab`: hech qachon `passed` emas.
// Kerak: MIGRATION_GO_HUB, TEST_DATABASE_URL, MIGRATION_CLASSROOM_PROBE (tests/migration/classroom_probe.go dan yig'ilgan binar), python3, psql.
import { execFile, spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { expect } from 'vitest';
import { commandTargets, lessonDevices } from '../../src/db/schema.ts';
import { setCapabilities } from '../support/caps.ts';
import { type DeviceKey, makeDeviceKey, seedDevice } from '../support/device.ts';
import { idem } from '../support/lesson.ts';
import { loginAs } from '../support/login.ts';
import { PASSWORD, seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { lab, startAgents } from './f-agents.ts';
import { binary } from './go-message-fixture.ts';
import { pgEnv } from './pg-env.ts';

const run = promisify(execFile);
const probe = process.env.MIGRATION_CLASSROOM_PROBE;
const root = resolve(import.meta.dirname, '../../../..');
const script = (name: string) => join(root, 'scripts/migration', name);
const available = (command: string) => spawnSync(command, ['--version'], { stdio: 'ignore' }).status === 0;
const absent = [
  [!binary, 'MIGRATION_GO_HUB'],
  [!process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL'],
  [!probe, 'MIGRATION_CLASSROOM_PROBE'],
  [!available('psql'), 'psql'],
  [!available('python3'), 'python3'],
]
  .filter(([missing]) => missing)
  .map(([, name]) => name);
if (absent.length) console.warn(`f01-rehearsal o'tkazib yuborildi, yetishmaydi: ${absent.join(', ')}`);
const agents = 30;
const messages = 20;

lab.skipIf(absent.length > 0)(
  '30 agents run one full lesson and the report counts every message',
  { timeout: 150_000 },
  async ({ hub: { nest, go } }) => {
    const dir = await mkdtemp(join(tmpdir(), 'ns-f01-'));
    const stops: (() => Promise<void> | void)[] = [];
    try {
      const databaseUrl = nest.db.databaseUrl;
      if (!databaseUrl) throw new Error('Ajratilgan PostgreSQL sinov bazasi kerak');
      const env = pgEnv(databaseUrl);
      const db = nest.db.db;
      const { orgId, siteId } = await seedOrg(db);
      const roomId = await seedRoom(db, orgId, siteId, 'F01-30');
      await seedUser(db, orgId, 'f01-teacher', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
      const pcs: { id: string; key: DeviceKey }[] = [];
      for (let seat = 1; seat <= agents; seat++) {
        const key = makeDeviceKey();
        const id = await seedDevice(db, orgId, siteId, key.publicKey, { roomId, hostname: `f01-pc-${seat}` });
        await setCapabilities(db, orgId, id, { 'classroom.message': { state: 'available' } });
        pcs.push({ id, key });
      }

      const fleet = startAgents(go, pcs, 2000);
      stops.push(() => fleet.stop());
      await fleet.start();
      const { asDevice, answered } = fleet;

      // Dars davomida heartbeat jurnali yoziladi (oynadan oldin boshlanadi, keyin tugaydi).
      const log = join(dir, 'heartbeats.csv');
      const recorder = spawn(
        'python3',
        [script('reconnect_watch.py'), 'record', '--all', '--interval', '1', '--out', log],
        {
          env,
          stdio: ['ignore', 'inherit', 'inherit'],
        },
      );
      const recorderClosed = new Promise<number | null>((done) => recorder.once('close', done));
      stops.push(() => void recorder.kill('SIGKILL'));
      await delay(1500);

      await fleet.connect();

      const from = new Date().toISOString();
      const { stdout } = await new Promise<{ stdout: string }>((resolveRun, reject) => {
        const child = execFile(probe as string, ['fanout'], { timeout: 120_000, maxBuffer: 1 << 20 }, (error, out) =>
          error ? reject(error) : resolveRun({ stdout: out }),
        );
        child.stdin?.end(
          JSON.stringify({
            origin: go.origin,
            ca: go.ca,
            messages,
            intervalMs: 150,
            text: 'F01 mashq',
            endLessons: false,
            rooms: [{ roomId, username: 'f01-teacher', password: PASSWORD }],
          }),
        );
      });
      const sends = join(dir, 'sends.csv');
      await writeFile(sends, stdout);
      const rows = stdout.trim().split('\n');
      expect(rows[0]).toBe('command_id,room_id,sent_at_ms,http202_ms');
      expect(rows.length - 1).toBe(messages);

      // Dars: namoyish ruxsati, yordam, tugatish.
      const teacher = await loginAs(nest, 'f01-teacher');
      const [lesson] = await db.select({ id: lessonDevices.lessonId }).from(lessonDevices).limit(1);
      expect(lesson).toBeDefined();
      const lessonId = lesson?.id ?? '';
      const show = await go.request('POST', `/api/v1/lessons/${lessonId}/show`, {
        cookie: teacher,
        body: {},
        headers: idem(),
      });
      expect(show.status).toBe(200);
      const stop = await go.request('DELETE', `/api/v1/lessons/${lessonId}/show?showId=${show.json.showId}`, {
        cookie: teacher,
      });
      expect(stop.status).toBe(204);
      const first = pcs[0] as (typeof pcs)[number];
      expect((await asDevice(first, 'POST', '/api/v1/device/help-request', {})).status).toBe(200);
      expect((await asDevice(first, 'DELETE', '/api/v1/device/help-request')).status).toBe(204);

      // Hamma kvitansiya kelguncha kutamiz, keyin dars tugaydi.
      await expect.poll(() => answered.size, { timeout: 60_000, interval: 200 }).toBe(agents * messages);
      const end = await go.request('POST', `/api/v1/lessons/${lessonId}/end`, {
        cookie: teacher,
        body: {},
        headers: idem(),
      });
      expect(end.status).toBe(200);
      await delay(500);
      const to = new Date().toISOString();
      await delay(1500);
      recorder.kill('SIGTERM');
      expect(await recorderClosed).toBe(0);

      const report = join(dir, 'report.csv');
      const csv = await run(
        'psql',
        ['-X', '-q', '--csv', '-v', `from=${from}`, '-v', `to=${to}`, '-f', script('campus-report.sql')],
        { env },
      );
      await writeFile(report, csv.stdout);
      expect(await db.select().from(commandTargets)).toHaveLength(agents * messages);

      const clock = join(dir, 'chrony.json');
      // Faqat `lab` mashqi: hub, drayver va agentlar bitta mashinada, soat ayni bir soat (farq 0 qurilish bo'yicha).
      // Haqiqiy dalilda bu fayl clock_collect.py merge'dan keladi, qo'lda yozilmaydi.
      await writeFile(clock, JSON.stringify({ maxOffsetMs: 0, hosts: ['rehearsal-single-host'] }));
      const out = join(dir, 'f01.json');
      const result = await run(
        'python3',
        [
          script('campus_report.py'),
          report,
          '--heartbeats',
          log,
          '--sends',
          sends,
          '--scope',
          'room',
          '--clock',
          clock,
          '--environment',
          'lab',
          '--protocol',
          'results/2026-12-21-f01-rehearsal-manual.md',
          '--out',
          out,
          '--hub',
          '0.0.1',
          '--student',
          '0.0.1',
          '--teacher',
          '0.0.1',
        ],
        { env: { ...env, NETSCHOOL_LAB_EVIDENCE: dir } },
      );
      expect(result.stdout).toContain('f01.json');
      const evidence = JSON.parse(await readFile(out, 'utf8')) as {
        environment: string;
        steps: {
          id: string;
          status: string;
          value: number;
          expected: number;
          observed: number;
          details: { devices?: number; rooms?: Record<string, unknown> };
        }[];
      };
      expect(evidence.environment).toBe('lab');
      const step = (id: string) => evidence.steps.find((s) => s.id === id);
      // Lab: hammasi partial (hech qachon passed). Har qadam 30 qurilma x 20 xabar = 600 nishon bo'yicha.
      expect(evidence.steps.map((s) => s.status)).toEqual(['partial', 'partial', 'partial', 'partial']);
      for (const id of ['K10', 'K11', 'K12']) {
        expect(step(id)).toMatchObject({ value: 0, expected: agents * messages, observed: agents * messages });
      }
      expect(step('K10')?.details.devices).toBe(agents);
      expect(step('K10')?.details).toMatchObject({ missingTargets: 0, offlineButAnswered: [], offlineAtIssue: 0 });
      expect(step('K02')).toMatchObject({ expected: agents * messages, observed: agents * messages });
      expect(step('K02')?.details.rooms?.[roomId]).toMatchObject({
        n: agents * messages,
        unanswered: 0,
        offlineAtIssue: 0,
      });
      const rooms = await readFile(join(dir, 'f01-rooms.csv'), 'utf8');
      expect(rooms.split('\n')[1]).toContain(roomId);
    } finally {
      for (const stop of stops.reverse()) await stop();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
