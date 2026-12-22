// F03 smoke va lab mashqi: `gateways/run.sh N` (N Go shlyuzi + HAProxy, Nest'siz) va `load-agents.mjs` yuk generatori.
// Oqim: bitta baza -> load-seed.mjs -> load-agents claim (30 token) -> har topologiyada (1, 2, 4): agentlar onlayn, sessiyalar N shlyuzga
// bo'lingan, K02 (bitta xona, hamma ulangan) va K03 (hamma xona) `fanout`, profile-capture.sh, campus_report.py (--frames bo'linishi).
// Standart F03_ROOMS=1: smoke (har topologiyada 30 agent). Mashq: F03_ROOMS=10 (300) yoki 20 (600); F03_TOPOLOGIES=1,2,4; F03_MESSAGES.
// Natija `lab`: hamma qadam `partial`, fayllar repodan tashqarida (F03_EVIDENCE_DIR, standart ~/.netschool/migration-lab/evidence/f03).
// Bitta mashinadagi mashq 3 000 lik natijani hech narsa demaydi: u faqat asbobning ishlashini tekshiradi (runbook F03).
// Kerak: MIGRATION_GO_HUB, MIGRATION_HAPROXY, MIGRATION_CLASSROOM_PROBE, TEST_DATABASE_URL, python3, psql, curl.
import { type ChildProcess, execFile, spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { makeCert } from '@netschool/test-support';
import { type SQL, sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
// @ts-expect-error load-seed.mjs tip e'lon qilmaydi
import { seed, writeSeed } from '../../../../scripts/migration/load-seed.mjs';
// @ts-expect-error hub-client.mjs tip e'lon qilmaydi
import { connectHub } from '../../../../scripts/poc/hub-client.mjs';
import { freePort } from '../support/app.ts';
import { setCapabilities } from '../support/caps.ts';
import { createTestDb } from '../support/db.ts';
import { seedDevice } from '../support/device.ts';
import { PASSWORD, seedOrg, seedUser } from '../support/seed.ts';
import { pgEnv } from './pg-env.ts';

const run = promisify(execFile);
const hubBinary = process.env.MIGRATION_GO_HUB;
const haproxy = process.env.MIGRATION_HAPROXY;
const probe = process.env.MIGRATION_CLASSROOM_PROBE;
const root = resolve(import.meta.dirname, '../../../..');
const script = (name: string) => join(root, 'scripts/migration', name);
const available = (command: string) => spawnSync(command, ['--version'], { stdio: 'ignore' }).status === 0;
const absent = [
  [!hubBinary, 'MIGRATION_GO_HUB'],
  [!haproxy, 'MIGRATION_HAPROXY'],
  [!probe, 'MIGRATION_CLASSROOM_PROBE'],
  [!process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL'],
  [!available('psql'), 'psql'],
  [!available('python3'), 'python3'],
  [!available('curl'), 'curl'],
]
  .filter(([missing]) => missing)
  .map(([, name]) => name);
if (absent.length) console.warn(`f03-gateways o'tkazib yuborildi, yetishmaydi: ${absent.join(', ')}`);

const rooms = Number(process.env.F03_ROOMS ?? 1);
const topologies = (process.env.F03_TOPOLOGIES ?? '1,2,4').split(',').map(Number);
const messages = Number(process.env.F03_MESSAGES ?? 3);
const perRoom = 30;
const agentCount = rooms * perRoom;
const TEACHER_PASSWORD = 'Yuk-sinov-parol-2026';

// Bolani ishga tushiradi va stdout'da `marker` bilan boshlangan qatorni kutadi; oldingi qatorlar qaytadi.
async function startUntil(child: ChildProcess, marker: string, timeoutMs: number) {
  const lines: string[] = [];
  const closed = new Promise<number | null>((done) => child.once('close', done));
  await new Promise<void>((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`«${marker}» ${timeoutMs} ms da kelmadi`)), timeoutMs);
    createInterface({ input: child.stdout as NodeJS.ReadableStream }).on('line', (line) => {
      lines.push(line);
      if (line.startsWith(marker)) {
        clearTimeout(timer);
        done();
      }
    });
    void closed.then((code) => {
      clearTimeout(timer);
      fail(new Error(`jarayon «${marker}» dan oldin ${code} bilan tugadi: ${lines.join(' | ')}`));
    });
  });
  const stop = async () => {
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 10_000);
    const code = await closed;
    clearTimeout(force);
    return code;
  };
  return { lines, stop };
}

test.skipIf(absent.length > 0)(
  `${agentCount} agents come online and get every message behind ${topologies.join(', ')} gateways`,
  { timeout: 300_000 + topologies.length * (90_000 + 400 * agentCount * Math.max(1, messages / 5)) },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ns-f03-'));
    const evidenceDir = process.env.F03_EVIDENCE_DIR ?? join(homedir(), '.netschool/migration-lab/evidence/f03');
    await mkdir(evidenceDir, { recursive: true });
    const database = await createTestDb();
    const stops: (() => Promise<unknown> | unknown)[] = [];
    try {
      const databaseUrl = database.databaseUrl;
      if (!databaseUrl) throw new Error('Ajratilgan PostgreSQL sinov bazasi kerak');
      const env = pgEnv(databaseUrl);
      const db = database.db;
      const psql = async (statement: string) =>
        (await run('psql', ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', statement], { env })).stdout.trim();
      const { orgId } = await seedOrg(db);
      await seedUser(db, orgId, 'admin1', [{ role: 'school_admin', siteId: null }]);

      const tls = await makeCert('localhost');
      const cert = join(dir, 'cert.pem');
      const key = join(dir, 'key.pem');
      await writeFile(cert, tls.cert, { mode: 0o600 });
      await writeFile(key, tls.key, { mode: 0o600 });
      const port = await freePort();
      // run.sh ketma-ket portlar oladi (base..base+N-1); freePort qo'shni raqam beradi va oraliqlar kesishardi.
      const gatewayBase = 20_000 + Math.floor(Math.random() * 20_000);
      const pprofBase = gatewayBase + 100;
      const origin = `https://localhost:${port}`;

      const startIngress = async (gateways: number) => {
        const child = spawn(script('gateways/run.sh'), [String(gateways)], {
          stdio: ['ignore', 'pipe', 'inherit'],
          env: {
            PATH: process.env.PATH,
            HUB_BINARY: hubBinary,
            HAPROXY: haproxy,
            DATABASE_URL: databaseUrl,
            ...(process.env.PGSSLMODE ? { PGSSLMODE: process.env.PGSSLMODE } : {}),
            ...(process.env.PGSSLROOTCERT ? { PGSSLROOTCERT: process.env.PGSSLROOTCERT } : {}),
            TLS_CERT_FILE: cert,
            TLS_KEY_FILE: key,
            TLS_CA_FILE: cert,
            PUBLIC_ORIGIN: origin,
            GATEWAY_BASE_PORT: String(gatewayBase),
            GATEWAY_PPROF_BASE_PORT: String(pprofBase),
            RECORDINGS_DIR: join(dir, 'recordings'),
          },
        });
        stops.push(() => void child.kill('SIGTERM'));
        const ingress = await startUntil(child, 'tayyor', 30_000);
        const pids = ingress.lines.flatMap((line) => {
          const found = line.match(/^(gateway (\d+)|haproxy) pid=(\d+)/);
          return found ? [{ name: found[2] ? `gw-${found[2]}` : 'haproxy', pid: found[3] as string }] : [];
        });
        expect(pids.map((p) => p.name)).toEqual([
          ...Array.from({ length: gateways }, (_, i) => `gw-${i + 1}`),
          'haproxy',
        ]);
        return { ...ingress, pids };
      };
      const agentsScript = (args: string[]) =>
        spawn(process.execPath, [script('load-agents.mjs'), ...args, '--lab-hub', '--origin', origin, '--ca', cert], {
          stdio: ['ignore', 'pipe', 'inherit'],
        });

      // 1. Bir marta: seed (admin API ingress orqali) va haqiqiy claim; qolgan xonalar bazaga yoziladi.
      const fleetFile = join(dir, 'fleet.jsonl');
      const first = await startIngress(topologies[0] as number);
      const admin = await connectHub({ origin, ca: tls.cert, username: 'admin1', password: PASSWORD });
      const manifest = await seed(admin, {
        prefix: 'f03',
        rooms,
        pcsPerRoom: perRoom,
        teacherPassword: TEACHER_PASSWORD,
      });
      const seedFile = await writeSeed(join(dir, 'seed.json'), manifest);
      const claimed = agentsScript(['claim', '--seed', seedFile, '--fleet', fleetFile, '--limit', String(perRoom)]);
      const claimDone = await startUntil(claimed, 'claim:', 180_000);
      expect(claimDone.lines.at(-1)).toBe(`claim: ${perRoom} qurilma, 0 xato`);
      for (const [index, room] of (manifest.rooms as { id: string }[]).entries()) {
        if (index === 0) continue;
        for (let seat = 1; seat <= perRoom; seat++) {
          const pair = generateKeyPairSync('ed25519');
          const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
          const id = await seedDevice(db, orgId, manifest.site.id, publicKey, {
            roomId: room.id,
            hostname: `f03-pc-${index + 1}-${seat}`,
          });
          await setCapabilities(db, orgId, id, { 'classroom.message': { state: 'available' } });
          const pkcs8 = pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url');
          await appendFile(fleetFile, `${JSON.stringify({ id, enrollmentId: randomUUID(), key: pkcs8 })}\n`);
        }
      }
      const fleetIds = (await readFile(fleetFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => (JSON.parse(line) as { id: string }).id);
      expect(new Set(fleetIds).size).toBe(agentCount);
      const inFleet = sql.join(
        fleetIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      );
      await first.stop();

      // 2. Lab soati: hub, drayver va agentlar bitta mashinada. Haqiqiy dalilda har hostda `chronyc tracking` (runbook).
      const chrony = `python3 -c "print('Leap status     : Normal\\nSystem time     : 0.000000000 seconds fast of NTP time\\nLast offset     : +0.000000000 seconds')"`;
      for (const role of ['hub', 'driver']) {
        await run('python3', [
          script('clock_collect.py'),
          'collect',
          '--host',
          `rehearsal-${role}`,
          '--role',
          role,
          '--command',
          chrony,
          '--out',
          join(dir, `clock-${role}.json`),
        ]);
      }
      const clock = join(dir, 'chrony.json');
      await run('python3', [
        script('clock_collect.py'),
        'merge',
        join(dir, 'clock-hub.json'),
        join(dir, 'clock-driver.json'),
        '--out',
        clock,
      ]);
      const common = [
        '--environment',
        'lab',
        '--protocol',
        'results/2026-12-22-f03-rehearsal-manual.md',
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
      const profiling = (await psql('show shared_preload_libraries')).includes('pg_stat_statements');
      if (profiling) await psql('create extension if not exists pg_stat_statements');
      const summary: string[] = [];

      for (const gateways of topologies) {
        const ingress = await startIngress(gateways);
        const frames = join(dir, `frames-${gateways}.csv`);
        const generatorProcess = agentsScript(['run', '--fleet', fleetFile, '--frames', frames]);
        const fleet = await startUntil(generatorProcess, 'ready', 60_000 + 100 * agentCount);
        stops.push(fleet.stop);

        // Har agent onlayn, har shlyuzda sessiya bor va jami agentlar soniga teng.
        const counts = async (query: SQL) =>
          ((await db.execute(query)) as unknown as { rows: { n: number }[] }).rows.map((row) => row.n);
        const split = await counts(
          sql`select count(*)::int as n from ns_message_sessions where device_id in (${inFleet}) group by gateway_id order by gateway_id`,
        );
        expect(split).toHaveLength(gateways);
        expect(split.reduce((a, b) => a + b, 0)).toBe(agentCount);
        const online = sql`select count(*)::int as n from devices where id in (${inFleet}) and last_heartbeat_at > now() - interval '30 seconds'`;
        expect(await counts(online)).toEqual([agentCount]);

        const heartbeats = join(dir, `heartbeats-${gateways}.csv`);
        const hostCsv = ingress.pids.map((p) => ({ ...p, file: join(dir, `host-${gateways}-${p.name}.csv`) }));
        const pgCsv = join(dir, `pg-${gateways}.csv`);
        // Yuk generatori ham o'lchanadi (server emas): o'zi tiqilib qolsa, raqamlar hubniki emas.
        const loadCsv = join(dir, `host-${gateways}-load-1.csv`);
        const sample = (source: string, host: string, out: string) => [
          'sample_host.py',
          'record',
          '--source',
          source,
          '--interval',
          '0.25',
          '--host',
          host,
          '--out',
          out,
        ];
        const recorders = [
          ['reconnect_watch.py', 'record', '--all', '--interval', '1', '--out', heartbeats],
          ...hostCsv.map((p) => sample(`ps:${p.pid}`, p.name, p.file)),
          sample(`ps:${generatorProcess.pid}`, 'load-1', loadCsv),
          sample('pg', 'pg-lab', pgCsv),
        ].map(([file, ...args]) => {
          const child = spawn('python3', [script(file as string), ...args], {
            env,
            stdio: ['ignore', 'inherit', 'inherit'],
          });
          const closed = new Promise<number | null>((done) => child.once('close', done));
          stops.push(() => void child.kill('SIGKILL'));
          return { child, closed };
        });
        await delay(3000);

        // K02: hamma ulangan, bitta xona yuboradi. K03: hamma xona bir vaqtda.
        const phases = [];
        for (const [step, scope, list] of [
          ['K02', 'room', manifest.rooms.slice(0, 1)],
          ['K03', 'campus', manifest.rooms],
        ] as const) {
          const from = new Date().toISOString();
          const profile = join(dir, `profile-${gateways}`);
          const fanout = execFile(probe as string, ['fanout'], { timeout: 600_000, maxBuffer: 1 << 24 });
          let stdout = '';
          fanout.stdout?.on('data', (chunk) => {
            stdout += chunk;
          });
          let log = '';
          const sending = new Promise<void>((done, fail) => {
            fanout.stderr?.on('data', (chunk) => {
              process.stderr.write(chunk);
              log += chunk;
              if (log.includes('yuborish boshlandi')) done();
            });
            fanout.once('close', () => fail(new Error(`fanout «yuborish boshlandi» yozmadi: ${log}`)));
          });
          const exited = new Promise<number | null>((done) => fanout.once('close', done));
          fanout.stdin?.end(
            JSON.stringify({
              origin,
              ca: tls.cert,
              messages,
              intervalMs: 300,
              text: `F03 ${step}`,
              endLessons: true,
              rooms: (list as { id: string; teacher: { username: string } }[]).map((room) => ({
                roomId: room.id,
                username: room.teacher.username,
                password: TEACHER_PASSWORD,
              })),
            }),
          );
          await sending;
          const capture =
            step === 'K03'
              ? run(
                  script('profile-capture.sh'),
                  [profile, ...Array.from({ length: gateways }, (_, i) => `http://127.0.0.1:${pprofBase + i}`)],
                  { env: { ...env, PROFILE_SECONDS: '3' } },
                ).then(
                  () => ({ code: 0, stderr: '' }),
                  (error: { code: number; stderr: string }) => ({ code: error.code, stderr: error.stderr }),
                )
              : undefined;
          expect(await exited).toBe(0);
          const sends = join(dir, `sends-${gateways}-${step}.csv`);
          await writeFile(sends, stdout);
          const commandIds = stdout
            .trim()
            .split('\n')
            .slice(1)
            .map((line) => line.split(',')[0] as string);
          expect(commandIds).toHaveLength(list.length * messages);
          await expect
            .poll(
              async () =>
                Number(
                  await psql(
                    `select count(*) from command_receipts where status='succeeded' and command_id in ('${commandIds.join("','")}')`,
                  ),
                ),
              { timeout: 60_000 + 200 * agentCount, interval: 500 },
            )
            .toBe(commandIds.length * perRoom);
          // Hamma bosqich bitta bazada: outbox navbati keyingi bosqich va topologiyaga o'tib, ularni sekinlashtirmasin.
          const drainStart = Date.now();
          await expect
            .poll(async () => psql('select count(*) from outbox where processed_at is null and attempts < 10'), {
              timeout: 300_000,
              interval: 500,
            })
            .toBe('0');
          const drainS = Math.round((Date.now() - drainStart) / 1000);
          if (step === 'K02' && gateways === topologies[0]) {
            // Yiqilgan fanout CSV yozmaydi: yarim jurnal bilan dalil chiqmasin. Tugagan darsga yuborish rad etiladi.
            const room = manifest.rooms[0] as { id: string; teacher: { username: string } };
            const lessonId = await psql(
              `select id from lessons where room_id = '${room.id}' and status = 'ended' limit 1`,
            );
            const rejected = execFile(probe as string, ['fanout'], { timeout: 60_000 });
            let output = '';
            rejected.stdout?.on('data', (chunk) => {
              output += chunk;
            });
            const code = new Promise<number | null>((done) => rejected.once('close', done));
            rejected.stdin?.end(
              JSON.stringify({
                origin,
                ca: tls.cert,
                messages: 1,
                intervalMs: 0,
                text: 'F03 rad',
                endLessons: false,
                rooms: [{ roomId: room.id, lessonId, username: room.teacher.username, password: TEACHER_PASSWORD }],
              }),
            );
            expect([await code, output]).toEqual([1, '']);
          }
          if (capture) {
            // pg_stat_statements yuklanmagan klasterda skript 2 bilan tugaydi va hech narsa qoldirmaydi.
            if (profiling) {
              expect(await capture).toEqual({ code: 0, stderr: '' });
              const statements = await readFile(join(profile, 'pg-statements.csv'), 'utf8');
              expect(statements).toContain('command_receipts');
              expect((await readFile(join(profile, 'gateway-1.cpu.pprof'))).length).toBeGreaterThan(0);
            } else {
              expect((await capture).code).toBe(2);
              await expect(readFile(join(profile, 'pg-statements.csv'))).rejects.toThrow();
            }
          }
          await delay(1500);
          phases.push({
            step,
            scope,
            sends,
            from,
            to: new Date().toISOString(),
            targets: commandIds.length * perRoom,
            drainS,
          });
          await delay(500);
        }
        await delay(2500);
        for (const recorder of recorders) recorder.child.kill('SIGTERM');
        expect(await Promise.all(recorders.map((r) => r.closed))).toEqual(recorders.map(() => 0));
        expect(await fleet.stop()).toBe(0);
        // Generatorning yakuniy sanog'i: kvitansiya, heartbeat yoki soket so'rovi rad etilmaydi. Hub soketni xatosiz yopishi
        // mumkin (mijoz qayta ulanadi, yetkazish quyida tekshiriladi): qayta ulanishlar soni o'lchov sifatida yoziladi.
        const generator = JSON.parse(fleet.lines.at(-1) as string) as {
          errors: object;
          closes: object;
          reconnects: number;
        };
        expect(generator.errors).toEqual({});
        expect(await ingress.stop()).toBe(0);

        const conditions = JSON.stringify({
          gateways,
          sessionsPerGateway: split,
          reconnects: generator.reconnects,
          rehearsal: `${agentCount} agent, ${rooms} xona`,
        });
        const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
        let sendWindow: { from: string; to: string } | undefined;
        const line = [
          `${gateways} shlyuz (${split.join('/')})`,
          `qayta ulanish ${generator.reconnects} ${JSON.stringify(generator.closes)}`,
        ];
        for (const phase of phases) {
          const report = join(dir, `report-${gateways}-${phase.step}.csv`);
          const csv = await run(
            'psql',
            [
              '-X',
              '-q',
              '--csv',
              '-v',
              `from=${phase.from}`,
              '-v',
              `to=${phase.to}`,
              '-f',
              script('campus-report.sql'),
            ],
            { env, maxBuffer: 1 << 28 },
          );
          await writeFile(report, csv.stdout);
          const out = join(evidenceDir, `f03-${agentCount}-${gateways}gw-${stamp}-${phase.step}.json`);
          await run(
            'python3',
            [
              script('campus_report.py'),
              report,
              '--heartbeats',
              heartbeats,
              '--sends',
              phase.sends,
              '--frames',
              frames,
              '--expect-targets',
              String(phase.targets),
              '--scope',
              phase.scope,
              '--conditions',
              conditions,
              '--out',
              out,
              ...common,
            ],
            { env: pyEnv },
          );
          type Split = Record<string, number> & { window: { from: string; to: string } };
          type Step = { id: string; status: string; value: number; details: { split?: Split } };
          const evidence = JSON.parse(await readFile(out, 'utf8')) as { environment: string; steps: Step[] };
          expect(evidence.environment).toBe('lab');
          expect(evidence.steps.map((s) => s.status)).toEqual(Array(4).fill('partial'));
          for (const id of ['K10', 'K11', 'K12']) {
            expect(evidence.steps.find((s) => s.id === id)).toMatchObject({
              value: 0,
              expected: phase.targets,
              observed: phase.targets,
            });
          }
          const measured = evidence.steps.find((s) => s.id === phase.step) as Step;
          expect(measured.details.split).toMatchObject({ frames: phase.targets, framesMissing: 0 });
          const { http202P95Ms, frameP95Ms, ackP95Ms, window } = measured.details.split as Split;
          if (phase.step === 'K03') sendWindow = window;
          line.push(
            `${phase.step}: p95 202=${http202P95Ms} kadr=${frameP95Ms} ACK=${ackP95Ms} ms, outbox ${phase.drainS} s da bo'shadi`,
          );
        }
        // CPU oynasi: K03 ning birinchi yuborishidan oxirgi ACK gacha (login kutishlari va K02 kirmaydi).
        const { from, to } = sendWindow as { from: string; to: string };
        const hostOut = join(evidenceDir, `f03-${agentCount}-${gateways}gw-${stamp}-host.json`);
        await run(
          'python3',
          [
            script('sample_host.py'),
            'summarize',
            ...hostCsv.map((p) => p.file),
            pgCsv,
            loadCsv,
            ...hostCsv.flatMap((p) => ['--server', p.name]),
            '--from',
            from,
            '--to',
            to,
            '--stage',
            `F03-${gateways}gw`,
            '--conditions',
            conditions,
            '--out',
            hostOut,
            ...common,
          ],
          { env: pyEnv },
        );
        type Server = { name: string; central: boolean; cpuP95: number; memMax: number; window: { from: string } };
        type Host = {
          steps: {
            id: string;
            status: string;
            details: { servers: Server[]; pg: { outboxDepthMax: number; maskedSessionsMax: number } };
          }[];
        };
        const k08 = (JSON.parse(await readFile(hostOut, 'utf8')) as Host).steps.find((s) => s.id === 'K08');
        expect(k08?.status).toBe('partial');
        const generatorHost = k08?.details.servers.find((s) => s.name === 'load-1');
        expect(generatorHost?.central).toBe(false);
        expect(Date.parse(generatorHost?.window.from as string)).toBe(Date.parse(from));
        expect(k08?.details.pg.maskedSessionsMax).toBe(0);
        line.push(
          `CPU p95 ${k08?.details.servers.map((s) => `${s.name}=${s.cpuP95}%`).join(' ')}, outbox maks ${k08?.details.pg.outboxDepthMax}`,
        );
        summary.push(line.join('; '));
        console.log(`F03 mashq ${agentCount} agent: ${line.join('; ')}`);
      }
      expect(summary).toHaveLength(topologies.length);
      console.log(`F03 dalillari (lab, partial): ${evidenceDir}`);
    } finally {
      for (const stop of stops.reverse()) await stop();
      await database.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
