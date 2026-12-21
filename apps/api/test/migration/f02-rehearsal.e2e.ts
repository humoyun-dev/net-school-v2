// F02 mashqi (lab): lokal Go hubda 300 (yoki F02_ROOMS x 30) imzolangan WSS agenti, bitta yuk bosqichi.
// Oqim: load-seed.mjs (bino, xonalar, o'qituvchilar, enrollment tokenlari) -> bitta token haqiqiy claim -> agentlar -> `fanout` ->
// sample_host.py (hub jarayoni `ps:<pid>` va `pg`) + reconnect_watch.py -> campus_report.py + sample_host.py summarize.
// Natija `lab`: hamma qadam `partial`. Fayllar repodan tashqarida: F02_EVIDENCE_DIR, standart ~/.netschool/migration-lab/evidence/f02.
// Vaqt chegaralari agentlar soniga qarab o'sadi (120 s + 0.25 s x agent; F02_POLL_TIMEOUT_MS, F02_FANOUT_TIMEOUT_MS, F02_TEST_TIMEOUT_MS bilan almashtiriladi).
// Agentlar go-message-sockets.ts dagi mijozlar: haqiqiy DeviceHost D shoxida (build-device-host.sh bu shoxda yo'q).
// Claim hubda IP bo'yicha 30/daqiqa: faqat bitta token claim qilinadi, qolgan qurilmalar bazaga yoziladi (jismoniy yurishda DeviceHost
// tokenlarni daqiqasiga <= 28 tadan claim qiladi, runbook F02).
// Kerak: MIGRATION_GO_HUB, TEST_DATABASE_URL, MIGRATION_CLASSROOM_PROBE, python3, psql, lsof.
import { execFile, spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { expect } from 'vitest';
// @ts-expect-error load-seed.mjs tip e'lon qilmaydi
import { seed, writeSeed } from '../../../../scripts/migration/load-seed.mjs';
// @ts-expect-error hub-client.mjs tip e'lon qilmaydi
import { connectHub } from '../../../../scripts/poc/hub-client.mjs';
import { setCapabilities } from '../support/caps.ts';
import { type DeviceKey, makeDeviceKey, seedDevice } from '../support/device.ts';
import { PASSWORD, seedOrg, seedUser } from '../support/seed.ts';
import { lab, startAgents } from './f-agents.ts';
import { binary } from './go-message-fixture.ts';
import { pgEnv } from './pg-env.ts';

const run = promisify(execFile);
const probe = process.env.MIGRATION_CLASSROOM_PROBE;
const root = resolve(import.meta.dirname, '../../../..');
const script = (name: string) => join(root, 'scripts/migration', name);
const available = (command: string, flag = '--version') => spawnSync(command, [flag], { stdio: 'ignore' }).status === 0;
const absent = [
  [!binary, 'MIGRATION_GO_HUB'],
  [!process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL'],
  [!probe, 'MIGRATION_CLASSROOM_PROBE'],
  [!available('psql'), 'psql'],
  [!available('python3'), 'python3'],
  [!available('lsof', '-v'), 'lsof'],
]
  .filter(([missing]) => missing)
  .map(([, name]) => name);
if (absent.length) console.warn(`f02-rehearsal o'tkazib yuborildi, yetishmaydi: ${absent.join(', ')}`);
const rooms = Number(process.env.F02_ROOMS ?? 10);
const perRoom = 30;
const messages = 20;
const hold = Number(process.env.F02_HOLD_MS ?? 5000);
// Haqiqiy heartbeat oralig'i 10 s (2 s da 1 000 qurilma lab agentini o'zi to'ldirib, imzo vaqtlari orqada qoladi).
const heartbeatMs = Number(process.env.F02_HEARTBEAT_MS ?? 10_000);
const agentCount = rooms * perRoom;
const pollTimeout = Number(process.env.F02_POLL_TIMEOUT_MS ?? 120_000 + 250 * agentCount);
const fanoutTimeout = Number(process.env.F02_FANOUT_TIMEOUT_MS ?? 120_000 + 250 * agentCount);
const testTimeout = Number(process.env.F02_TEST_TIMEOUT_MS ?? 300_000 + 1000 * agentCount);
const TEACHER_PASSWORD = 'Yuk-sinov-parol-2026';

lab.skipIf(absent.length > 0)(
  `${rooms * perRoom} agents hold one load stage and the collectors report it`,
  { timeout: testTimeout },
  async ({ hub: { nest, go } }) => {
    const dir = await mkdtemp(join(tmpdir(), 'ns-f02-'));
    const evidenceDir = process.env.F02_EVIDENCE_DIR ?? join(homedir(), '.netschool/migration-lab/evidence/f02');
    await mkdir(evidenceDir, { recursive: true });
    const stops: (() => Promise<void> | void)[] = [];
    try {
      const databaseUrl = nest.db.databaseUrl;
      if (!databaseUrl) throw new Error('Ajratilgan PostgreSQL sinov bazasi kerak');
      const env = pgEnv(databaseUrl);
      const db = nest.db.db;
      const { orgId } = await seedOrg(db);
      await seedUser(db, orgId, 'admin1', [{ role: 'school_admin', siteId: null }]);

      // 1. Tashqi hubni to'ldirish (admin API Go orqali, Go ko'chirmagan yo'llar Nest'ga uzatiladi).
      const admin = await connectHub({ origin: go.origin, ca: go.ca, username: 'admin1', password: PASSWORD });
      const manifest = await seed(admin, {
        prefix: 'f02',
        rooms,
        pcsPerRoom: perRoom,
        teacherPassword: TEACHER_PASSWORD,
      });
      const seedFile = await writeSeed(join(dir, 'seed.json'), manifest);
      expect(JSON.parse(await readFile(seedFile, 'utf8')).rooms).toHaveLength(rooms);
      const siteId: string = manifest.site.id;

      // 2. Agentlar: har xonaning birinchi tokeni emas, faqat bittasi haqiqiy claim; qolganlari bazada.
      const agents: { id: string; key: DeviceKey }[] = [];
      const token = manifest.rooms[0].enrollments[0].token as string;
      const key = makeDeviceKey();
      const helper = makeDeviceKey();
      const claim = await go.request('POST', '/api/v1/enrollments/claim', {
        origin: null,
        body: {
          hostname: 'f02-claimed-1',
          token,
          publicKey: key.publicKey,
          proof: key.sign(`NSCLAIM1\n${token}\n${key.publicKey}`),
          helperPublicKey: helper.publicKey,
          helperProof: helper.sign(`NSCLAIM1\n${token}\n${helper.publicKey}`),
          capabilities: {
            protocolVersion: 1,
            os: 'linux',
            architecture: 'x64',
            desktopSession: 'x11',
            capabilities: { 'classroom.message': { state: 'available' } },
          },
        },
      });
      expect(claim.status).toBe(201);
      agents.push({ id: claim.json.deviceId, key });
      for (const [index, room] of (manifest.rooms as { id: string }[]).entries()) {
        for (let seat = index === 0 ? 2 : 1; seat <= perRoom; seat++) {
          const deviceKey = makeDeviceKey();
          const id = await seedDevice(db, orgId, siteId, deviceKey.publicKey, {
            roomId: room.id,
            hostname: `f02-pc-${index + 1}-${seat}`,
          });
          await setCapabilities(db, orgId, id, { 'classroom.message': { state: 'available' } });
          agents.push({ id, key: deviceKey });
        }
      }
      expect(agents).toHaveLength(rooms * perRoom);
      const fleet = startAgents(go, agents, heartbeatMs);
      stops.push(() => fleet.stop());
      await fleet.start();
      await fleet.connect();

      // 3. Yig'uvchilar (dars oynasidan oldin boshlanadi, keyin tugaydi).
      const spawnRecorder = (args: string[], file: string) => {
        const child = spawn('python3', [script(file), ...args], { env, stdio: ['ignore', 'inherit', 'inherit'] });
        const closed = new Promise<number | null>((done) => child.once('close', done));
        stops.push(() => void child.kill('SIGKILL'));
        return { child, closed };
      };
      const heartbeats = join(dir, 'heartbeats.csv');
      const hostCsv = join(dir, 'host.csv');
      const pgCsv = join(dir, 'pg.csv');
      const { stdout: listening } = await run('lsof', ['-ti', `tcp:${new URL(go.origin).port}`, '-sTCP:LISTEN']);
      const hubPid = listening.trim().split('\n')[0];
      const recorders = [
        spawnRecorder(['record', '--all', '--interval', '1', '--out', heartbeats], 'reconnect_watch.py'),
        spawnRecorder(
          ['record', '--source', `ps:${hubPid}`, '--interval', '1', '--host', 'hub-lab', '--out', hostCsv],
          'sample_host.py',
        ),
        spawnRecorder(
          ['record', '--source', 'pg', '--interval', '1', '--host', 'pg-lab', '--out', pgCsv],
          'sample_host.py',
        ),
      ];
      await delay(3000);

      // 4. Yuk bosqichi: har xonada `messages` xabar bir vaqtda, hamma kvitansiya kelguncha kutiladi.
      const from = new Date().toISOString();
      const { stdout } = await new Promise<{ stdout: string }>((resolveRun, reject) => {
        const child = execFile(
          probe as string,
          ['fanout'],
          { timeout: fanoutTimeout, maxBuffer: 1 << 24 },
          (error, out) => (error ? reject(error) : resolveRun({ stdout: out })),
        );
        child.stdin?.end(
          JSON.stringify({
            origin: go.origin,
            ca: go.ca,
            messages,
            intervalMs: 150,
            text: 'F02 mashq',
            endLessons: false,
            rooms: (manifest.rooms as { id: string; teacher: { username: string } }[]).map((room) => ({
              roomId: room.id,
              username: room.teacher.username,
              password: TEACHER_PASSWORD,
            })),
          }),
        );
      });
      const sends = join(dir, 'sends.csv');
      await writeFile(sends, stdout);
      expect(stdout.trim().split('\n').length - 1).toBe(rooms * messages);
      await expect
        .poll(() => fleet.answered.size, { timeout: pollTimeout, interval: 250 })
        .toBe(agents.length * messages);
      await delay(hold);
      const to = new Date().toISOString();
      await delay(2500);
      for (const recorder of recorders) recorder.child.kill('SIGTERM');
      expect(await Promise.all(recorders.map((r) => r.closed))).toEqual([0, 0, 0]);
      fleet.stop();

      // 5. Hisobotlar.
      const report = join(dir, 'report.csv');
      const csv = await run(
        'psql',
        ['-X', '-q', '--csv', '-v', `from=${from}`, '-v', `to=${to}`, '-f', script('campus-report.sql')],
        { env, maxBuffer: 1 << 28 },
      );
      await writeFile(report, csv.stdout);
      // Lab: hub, drayver va agentlar bitta mashinada (bitta soat). Mac'da chronyc yo'q, shuning uchun `clock_collect.py` ga
      // chrony formatidagi chiqishni o'z buyrug'imiz beramiz; fayl rol va host yorlig'lari bilan merge qilinadi.
      // Haqiqiy dalilda `chronyc tracking` har hostda alohida yuritiladi (runbook).
      const chrony = `python3 -c "print('Leap status     : Normal\\nSystem time     : 0.000000000 seconds fast of NTP time\\nLast offset     : +0.000000000 seconds')"`;
      const clockParts = [
        ['rehearsal-hub-start', 'hub'],
        ['rehearsal-driver-start', 'driver'],
      ] as const;
      for (const [host, role] of clockParts) {
        await run('python3', [
          script('clock_collect.py'),
          'collect',
          '--host',
          host,
          '--role',
          role,
          '--command',
          chrony,
          '--out',
          join(dir, `${host}.json`),
        ]);
      }
      const clock = join(dir, 'chrony.json');
      await run('python3', [
        script('clock_collect.py'),
        'merge',
        ...clockParts.map(([host]) => join(dir, `${host}.json`)),
        '--out',
        clock,
      ]);
      const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
      const common = [
        '--environment',
        'lab',
        '--protocol',
        'results/2026-12-21-f02-rehearsal-manual.md',
        '--hub',
        '0.0.1',
        '--student',
        '0.0.1',
        '--teacher',
        '0.0.1',
        '--clock',
        clock,
      ];
      const pyEnv = { ...env, NETSCHOOL_LAB_EVIDENCE: evidenceDir };
      const campusOut = join(evidenceDir, `f02-${agents.length}-${stamp}-campus.json`);
      await run(
        'python3',
        [
          script('campus_report.py'),
          report,
          '--heartbeats',
          heartbeats,
          '--sends',
          sends,
          '--scope',
          'room',
          '--out',
          campusOut,
          ...common,
        ],
        { env: pyEnv },
      );
      const hostOut = join(evidenceDir, `f02-${agents.length}-${stamp}-host.json`);
      await run(
        'python3',
        [
          script('sample_host.py'),
          'summarize',
          hostCsv,
          pgCsv,
          '--server',
          'hub-lab',
          '--conditions',
          JSON.stringify({ rehearsal: `${agents.length} agent, ${rooms} xona` }),
          '--out',
          hostOut,
          ...common,
        ],
        { env: pyEnv },
      );

      type Server = {
        name: string;
        central: boolean;
        basis: string;
        samples: number;
        cpuP95: number;
        busyCoresMax: number;
        memMax: number;
      };
      type Pg = { outboxDepthMax: number; outboxOldestAgeMaxS: number; maskedSessionsMax: number };
      type Step = {
        id: string;
        status: string;
        value: number;
        details: { servers: Server[]; pg: Pg };
      };
      const read = async (file: string) =>
        JSON.parse(await readFile(file, 'utf8')) as { environment: string; steps: Step[] };
      const campus = await read(campusOut);
      const host = await read(hostOut);
      expect(campus.environment).toBe('lab');
      expect([...campus.steps, ...host.steps].map((s) => s.status)).toEqual(Array(6).fill('partial'));
      const total = agents.length * messages;
      for (const id of ['K10', 'K11', 'K12']) {
        expect(campus.steps.find((s) => s.id === id)).toMatchObject({ value: 0, expected: total, observed: total });
      }
      const k08 = host.steps.find((s) => s.id === 'K08') as Step;
      const server = k08.details.servers[0] as Server;
      expect(server).toMatchObject({ name: 'hub-lab', central: true, basis: 'process' });
      expect(server.samples).toBeGreaterThan(5);
      expect(k08.details.pg.outboxDepthMax).toBeGreaterThanOrEqual(0);
      expect(k08.details.pg.maskedSessionsMax).toBe(0);
      console.log(
        `F02 mashq ${agents.length} agent: hub CPU p95 ${server.cpuP95} %, band yadro maks ${server.busyCoresMax}, RSS-RAM maks ${server.memMax} %, ` +
          `outbox chuqurlik maks ${k08.details.pg.outboxDepthMax}, eng eski yosh maks ${k08.details.pg.outboxOldestAgeMaxS} s, ` +
          `K02 p95 ${campus.steps.find((s) => s.id === 'K02')?.value} ms, dalil: ${evidenceDir}`,
      );
    } finally {
      for (const stop of stops.reverse()) await stop();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
