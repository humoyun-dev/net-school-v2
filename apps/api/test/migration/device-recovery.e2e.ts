import { execFile, execFileSync } from 'node:child_process';
import { closeSync, openSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { commandSchema } from '@netschool/contracts';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { devices } from '../../src/db/schema.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { issueCommand, startLesson } from '../support/lesson.ts';
import { deviceHost, type HostRun, hostEnroll, runHost } from './device-host.ts';
import { binary, classroom, migration } from './go-message-fixture.ts';

// E05: talaba paketini N−1 ga qaytarish qurilma shaxsini saqlaydi. DeviceHost ro'yxatdan o'tadi va xabar oladi; uning profili
// Wine prefiksida N−1 → N → olib tashlash → N−1 (check-wine.sh rollback) dan o'tadi; prefiksdan qaytgan fayllar bilan xost
// keyingi xabarni ayni qurilma ID si bilan tasdiqlaydi. Wine .NET xizmatini ishga tushirmaydi: xizmat profilni o'qishi fizik
// sinovda (S1) tekshiriladi.
// MIGRATION_ROLLBACK_LAB: `n-1/` va `n/` talaba reliz kataloglari hamda `wine/` (`check-build.sh wine`).
const lab = process.env.MIGRATION_ROLLBACK_LAB;
const ready = Boolean(deviceHost && lab);
const run = promisify(execFile);
// x64 Wine ARM64 Mac'da emulyatsiyada yuradi.
const WINE_SECONDS = 1_500;
const TIMEOUT = (WINE_SECONDS + 300) * 1000;
const PROFILE = ['device.json', 'device.key', 'hub-ca.pem'];
type Hub = Pick<TestApp, 'origin' | 'ca' | 'request'>;

async function wineRollback(profile: string, restored: string) {
  const recipe = resolve(import.meta.dirname, '../../../../packaging/windows/student/check-wine.sh');
  const mounts = [
    [recipe, '/check.sh'],
    [profile, '/b04-enrolled'],
    ...['n-1', 'n', 'wine'].map((name) => [join(lab ?? '', name), `/lab/${name}`]),
  ].flatMap(([from = '', to]) => ['-v', `${realpathSync(from)}:${to}:ro`]);
  // Wine obrazdagi tester hisobida ishlaydi. Tiklangan kalit faqat xususiy tmpfs orqali qaytadi.
  const started = await run('docker', [
    ...['run', '--detach', '--rm', '--init', '--pull=never', '--platform=linux/amd64', '--network=none'],
    ...['--cap-drop=ALL', '--security-opt=no-new-privileges', '--env=B04_ENROLLED_FIXTURE=1'],
    ...['--tmpfs', '/b04-restored:rw,noexec,nosuid,size=64k,mode=0700,uid=1000,gid=1000'],
    ...mounts,
    ...['netschool-student-b04-wine', 'sleep', String(WINE_SECONDS + 120)],
  ]);
  const container = started.stdout.trim();
  try {
    const wine = run(
      'docker',
      [
        ...['exec', container, 'timeout', `${WINE_SECONDS}s`, 'xvfb-run', '-a'],
        ...['sh', '/check.sh', 'rollback', '/lab/n-1', '/lab/n', '/lab/wine'],
      ],
      { timeout: (WINE_SECONDS + 60) * 1000 },
    );
    wine.child.stdout?.pipe(process.stdout, { end: false });
    wine.child.stderr?.pipe(process.stderr, { end: false });
    const { stdout } = await wine;
    expect(stdout).toContain('check-wine rollback:');
    for (const file of PROFILE) {
      const output = openSync(join(restored, file), 'wx', 0o600);
      try {
        execFileSync('docker', ['exec', container, 'cat', `/b04-restored/${file}`], {
          stdio: ['ignore', output, 'pipe'],
          timeout: 30_000,
        });
      } finally {
        closeSync(output);
      }
    }
  } finally {
    await run('docker', ['rm', '--force', container]);
  }
}

// `nest`: baza va urug'lar; `hub`: o'qituvchi va qurilma ulanadigan server (Nest yoki Go).
async function scenario(nest: TestApp, hub: Hub) {
  const app = hub as TestApp;
  const root = await mkdtemp(join(tmpdir(), 'ns-recovery-'));
  const runs: HostRun[] = [];
  try {
    const { orgId, siteId, room, admin, teacher } = await classroom(nest);
    const token = await app.request('POST', '/api/v1/enrollments', { cookie: admin, body: { siteId, roomId: room } });
    expect(token.status).toBe(201);
    const ca = join(root, 'hub-ca.pem');
    await writeFile(ca, hub.ca);
    const profile = join(root, 'companion');
    const enrolled = await hostEnroll({ profile, helper: join(root, 'helper') }, token.json.token, [
      '--hub',
      hub.origin,
      '--ca',
      ca,
    ]);
    expect(enrolled.code, enrolled.text).toBe(0);
    const id: string = JSON.parse(await readFile(join(profile, 'device.json'), 'utf8')).deviceId;
    const lesson = await startLesson(app, teacher, room);
    expect(lesson.status).toBe(201);

    const deliver = async (from: string, text: string) => {
      const state = await mkdtemp(join(root, 'state-'));
      const host = runHost(from, state, ['--heartbeat-ms', '1000', '--poll-wait', '2', '--capability-ms', '1000']);
      runs.push(host);
      await host.waitFor((l) => l.type === 'status' && l.lessonId === lesson.json.id, 'dars holatda', 60_000);
      // Capability hubga yetguncha buyruq rad etiladi: host uni o'zi PUT qiladi.
      let issued = await issueCommand(app, teacher, lesson.json.id, { type: 'message.show', payload: { text } });
      for (let tries = 0; issued.status !== 202 && tries < 100; tries++) {
        await new Promise((done) => setTimeout(done, 100));
        issued = await issueCommand(app, teacher, lesson.json.id, { type: 'message.show', payload: { text } });
      }
      expect(issued.status, JSON.stringify(issued.json)).toBe(202);
      const { id: commandId } = commandSchema.parse(issued.json);
      const shown = await host.waitFor((l) => l.type === 'message' && l.commandId === commandId, 'xabar chizish');
      expect(shown.text).toBe(text);
      const target = async () => {
        const view = await app.request('GET', `/api/v1/commands/${commandId}`, { cookie: teacher });
        expect(view.json.targets).toHaveLength(1);
        return view.json.targets[0];
      };
      await expect.poll(target, { timeout: 20_000 }).toMatchObject({ deviceId: id, status: 'acknowledged' });
      host.send(`rendered ${commandId}`);
      await expect.poll(target, { timeout: 20_000 }).toMatchObject({ deviceId: id, status: 'succeeded' });
      expect(await host.quit()).toBe(0);
    };

    await deliver(profile, 'Qaytishdan avvalgi xabar');
    const restored = join(root, 'restored');
    await mkdir(restored, { mode: 0o700 });
    await wineRollback(profile, restored);
    for (const file of PROFILE) {
      expect((await readFile(join(restored, file))).equals(await readFile(join(profile, file))), file).toBe(true);
    }
    // Xost faqat prefiksdan qaytgan fayllarni ko'radi.
    await rm(profile, { recursive: true });
    await deliver(restored, 'Qaytishdan keyingi xabar');
    const rows = await nest.db.db.select({ id: devices.id }).from(devices).where(eq(devices.organizationId, orgId));
    expect(rows).toEqual([{ id }]);
  } finally {
    for (const host of runs) host.kill();
    await rm(root, { recursive: true, force: true });
  }
}

test.skipIf(!ready)(
  'the profile that survived an N-1 rollback acknowledges the next message on the Nest hub',
  async () => {
    const app = await startTestApp();
    try {
      await scenario(app, app);
    } finally {
      await app.close();
    }
  },
  TIMEOUT,
);

migration.skipIf(!ready || !binary || !process.env.TEST_DATABASE_URL)(
  'the profile that survived an N-1 rollback acknowledges the next message on the Go hub',
  async ({ hub: { nest, go } }) => {
    await scenario(nest, go);
  },
  TIMEOUT,
);
