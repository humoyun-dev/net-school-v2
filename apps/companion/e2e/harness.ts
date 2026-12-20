import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { _electron, type ElectronApplication, type Page } from 'playwright';
import { startTestApp, type TestApp } from '../../api/test/support/app.ts';
import { startLesson } from '../../api/test/support/lesson.ts';
import { loginAs } from '../../api/test/support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../../api/test/support/seed.ts';
import { runEnrollCli } from '../src/cli/enroll.ts';
import { strings } from '../src/core/i18n.ts';

const companionDir = join(import.meta.dirname, '..');
const electronPath: string = createRequire(join(companionDir, 'package.json'))('electron');
export const MAIN = join(companionDir, 'dist', 'main.cjs');
// Sinovlar o'zbekcha matnlar bilan: til NETSCHOOL_COMPANION_LOCALE bilan qotiriladi.
export const T = strings.uz;

export interface World {
  root: string;
  app: TestApp;
  admin: string;
  siteId: string;
  roomId: string;
  lessonId: string;
  deviceId: string;
  machineDir: string;
  stateDir: string;
}

// Real hub, tizimga kiritilgan admin, ro'yxatdan o'tgan qurilma (haqiqiy `enroll` CLI) va faol dars.
export async function createWorld(
  options: { teacherOwned?: boolean; webDistDir?: string; tls?: { cert: string; key: string; ca: string } } = {},
): Promise<World> {
  // Fon workerlari yoqilgan: outbox qurilmaning long-poll'ini darhol uyg'otadi (haqiqiy hub kabi).
  const app = await startTestApp({ workers: true, webDistDir: options.webDistDir, tls: options.tls });
  const root = mkdtempSync(join(tmpdir(), 'ns-e2e-'));
  try {
    const { orgId, siteId } = await seedOrg(app.db.db);
    const roomId = await seedRoom(app.db.db, orgId, siteId, '101');
    await seedUser(app.db.db, orgId, 'admin1', [{ role: 'school_admin', siteId }]);
    const admin = await loginAs(app, 'admin1');

    const machineDir = join(root, 'machine');
    const stateDir = join(root, 'state');
    const caFile = join(root, 'hub-ca.pem');
    writeFileSync(caFile, options.tls?.ca ?? app.ca);
    const token = (await app.request('POST', '/api/v1/enrollments', { body: { siteId, roomId }, cookie: admin })).json
      .token as string;
    const lines: string[] = [];
    const code = await runEnrollCli(
      ['--hub', app.origin, '--ca', caFile],
      { NETSCHOOL_COMPANION_DIR: machineDir, NETSCHOOL_ENROLL_TOKEN: token },
      { out: (l) => lines.push(l), err: (l) => lines.push(l) },
      { helper: () => null },
    );
    if (code !== 0) throw new Error(`enroll failed (${code}): ${lines.join(' ')}`);
    const { deviceId } = JSON.parse(readFileSync(join(machineDir, 'device.json'), 'utf8')) as { deviceId: string };
    let owner = admin;
    if (options.teacherOwned) {
      await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
      owner = await loginAs(app, 'teacher1');
    }
    const started = await startLesson(app, owner, roomId);
    if (started.status !== 201) throw new Error(`Dars ochilmadi: HTTP ${started.status}`);
    const lessonId = started.json.id as string;
    return { root, app, admin, siteId, roomId, lessonId, deviceId, machineDir, stateDir };
  } catch (error) {
    await app.close();
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

// Yashirin oyna ham faol dars uchun miniatura olishi mumkin. Bu yuk sinovi faqat xususiy Xvfb uchun.
export function requireIsolatedXvfb(): void {
  const display = /^:(\d+)(?:\.\d+)?$/.exec(process.env.DISPLAY ?? '');
  if (
    process.env.NETSCHOOL_A03_XVFB !== '1' ||
    process.platform !== 'linux' ||
    !display ||
    process.getuid?.() === 0 ||
    process.env.WAYLAND_DISPLAY ||
    process.env.XDG_SESSION_TYPE === 'wayland'
  )
    throw new Error('A03 uchun oddiy foydalanuvchi va alohida mahalliy Xvfb displeyi kerak.');
  const pid = readFileSync(`/tmp/.X${display[1]}-lock`, 'utf8').trim();
  if (!/^\d+$/.test(pid) || basename(readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0] ?? '') !== 'Xvfb')
    throw new Error('DISPLAY uchun Xvfb jarayoni tasdiqlanmadi.');
}

export function launch(
  world: Pick<World, 'machineDir' | 'stateDir'>,
  extra: string[] = [],
  options: { isolatedXvfb?: boolean; visibleInXvfb?: boolean } = {},
): Promise<ElectronApplication> {
  // Himoya: oddiy build oynalarni ekranda ko'rsatadi va ishchi ekranni qoplaydi — e2e faqat test build bilan.
  if (!readFileSync(MAIN, 'utf8').includes('NETSCHOOL_COMPANION_TEST_HIDDEN')) {
    throw new Error(
      'dist is not an e2e test build; run `pnpm test:e2e:companion` (it builds with NETSCHOOL_COMPANION_TEST_BUILD=1)',
    );
  }
  const isolated = options.isolatedXvfb || options.visibleInXvfb || process.env.NETSCHOOL_A03_XVFB === '1';
  if (isolated) requireIsolatedXvfb();
  if (options.visibleInXvfb && process.env.NETSCHOOL_A03_VISIBLE !== '1')
    throw new Error('Ko‘rinadigan Xvfb sinovi yoqilmagan.');
  return _electron.launch({
    ...(isolated ? { chromiumSandbox: true } : {}),
    executablePath: electronPath,
    args: [...extra, MAIN],
    env: {
      ...process.env,
      NETSCHOOL_COMPANION_DIR: world.machineDir,
      NETSCHOOL_COMPANION_STATE_DIR: world.stateDir,
      NETSCHOOL_COMPANION_SHOW_STATUS: '1',
      NETSCHOOL_COMPANION_LOCALE: 'uz',
      // Oynalar faqat alohida ruxsat berilgan Xvfb sinovida ko‘rsatiladi.
      NETSCHOOL_COMPANION_TEST_HIDDEN: options.visibleInXvfb ? '0' : '1',
    },
  });
}

export async function eventually<T>(
  check: () => T | null | false | undefined | Promise<T | null | false | undefined>,
  ms = 20_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 100));
  }
}

export const windowsOf = (electron: ElectronApplication, page: string): Page[] =>
  electron.windows().filter((w) => w.url().endsWith(`/${page}`) && !w.isClosed());

export const windowOf = (electron: ElectronApplication, page: string): Promise<Page> =>
  eventually(() => windowsOf(electron, page)[0]);
