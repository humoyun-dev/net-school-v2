// P2a uchdan-uchgacha: haqiqiy LiveKit → hub signal proxy'si → paneldagi "Ekranni ko'rsatish" (headless Chromium) →
// haqiqiy Electron Companion oynasida video. Ekran o'rniga canvas oqimi (headless'da ekran yo'q); qolgani haqiqiy.
// Docker kerak: `NETSCHOOL_LIVEKIT_E2E=1 pnpm test:e2e:companion`. Media TCP orqali — UDP va TURN sinalmaydi.
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium, type ElectronApplication, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { auditEvents, lessons } from '../../api/src/db/schema.ts';
import { startTestApp, type TestApp } from '../../api/test/support/app.ts';
import { loginAs } from '../../api/test/support/login.ts';
import { PASSWORD, seedOrg, seedRoom, seedUser } from '../../api/test/support/seed.ts';
import { runEnrollCli } from '../src/cli/enroll.ts';
import { eventually, launch, windowsOf } from './harness.ts';

const IMAGE = 'livekit/livekit-server@sha256:25cd902de7cacbd5f1f779f6a6ac1eae20ba8f56b0935934ce6b0ab80d1e3d20';
const KEY = 'APIe2e';
const SECRET = 'e2e-secret-e2e-secret-e2e-secret-e2e';
const config = `
port: 7880
rtc: { tcp_port: 17881, udp_port: 17882, use_external_ip: false }
room: { auto_create: false }
keys: { ${KEY}: ${SECRET} }
`;

describe.skipIf(!process.env.NETSCHOOL_LIVEKIT_E2E)('teacher screen reaches the student computer', () => {
  let app: TestApp;
  let browser: Browser;
  let electron: ElectronApplication;
  let panel: Page;
  let container: string | undefined;

  const startMedia = async () => {
    container = execFileSync(
      'docker',
      [
        'run',
        '-d',
        '--rm',
        '-p',
        '127.0.0.1:17880:7880',
        '-p',
        '127.0.0.1:17881:17881',
        '-p',
        '127.0.0.1:17882:17882/udp',
        '-e',
        `LIVEKIT_CONFIG=${config}`,
        IMAGE,
        '--node-ip',
        '127.0.0.1',
      ],
      { encoding: 'utf8' },
    ).trim();
    await eventually(async () => (await fetch('http://127.0.0.1:17880').catch(() => null))?.ok);
  };
  const stopMedia = () => {
    if (container) execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
  };

  beforeAll(async () => {
    await startMedia();
    app = await startTestApp({
      workers: true,
      webDistDir: join(import.meta.dirname, '..', '..', 'web', 'dist'),
      media: { url: 'http://127.0.0.1:17880', apiKey: KEY, apiSecret: SECRET },
    });
    const { orgId, siteId } = await seedOrg(app.db.db);
    const roomId = await seedRoom(app.db.db, orgId, siteId, '101');
    await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
    await seedUser(app.db.db, orgId, 'admin1', [{ role: 'school_admin', siteId }]);
    const admin = await loginAs(app, 'admin1');

    const root = mkdtempSync(join(tmpdir(), 'ns-show-'));
    const machineDir = join(root, 'machine');
    const caFile = join(root, 'hub-ca.pem');
    writeFileSync(caFile, app.ca);
    const token = (await app.request('POST', '/api/v1/enrollments', { body: { siteId, roomId }, cookie: admin })).json
      .token as string;
    const code = await runEnrollCli(
      ['--hub', app.origin, '--ca', caFile],
      { NETSCHOOL_COMPANION_DIR: machineDir, NETSCHOOL_ENROLL_TOKEN: token },
      { out: () => {}, err: () => {} },
      { helper: () => null },
    );
    expect(code).toBe(0);
    readFileSync(join(machineDir, 'device.json'));

    // Test sertifikati: Chromium faqat shu kalitga ishonadi (haqiqiy o'rnatishda hub CA'si OS omboriga qo'shiladi).
    const spki = createHash('sha256')
      .update(createPublicKey(app.ca).export({ type: 'spki', format: 'der' }))
      .digest('base64');
    const trust = `--ignore-certificate-errors-spki-list=${spki}`;
    electron = await launch({ machineDir, stateDir: join(root, 'state') }, [
      trust,
      `--user-data-dir=${join(root, 'profile')}`,
    ]);
    browser = await chromium.launch({ headless: true, args: [trust] });
    panel = await (await browser.newContext({ locale: 'uz-UZ' })).newPage();
    await panel.addInitScript(() => {
      navigator.mediaDevices.getDisplayMedia = async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 360;
        const context = canvas.getContext('2d') as CanvasRenderingContext2D;
        let frame = 0;
        setInterval(() => {
          context.fillStyle = frame++ % 2 ? '#c00' : '#0c0';
          context.fillRect(0, 0, 640, 360);
        }, 100);
        return canvas.captureStream(10);
      };
    });
    await panel.goto(`${app.origin}/login`);
    await panel.getByLabel('Login').fill('teacher1');
    await panel.getByLabel('Parol').fill(PASSWORD);
    await panel.getByRole('button', { name: 'Kirish' }).click();
    await panel.getByRole('main').getByRole('link', { name: '101' }).click();
    // Companion ulanib, capability yuborgach dars boshlanadi.
    await new Promise((r) => setTimeout(r, 3_000));
    await panel.getByRole('button', { name: 'Darsni boshlash' }).click();
  }, 120_000);

  afterAll(async () => {
    await electron?.close().catch(() => {});
    await browser?.close().catch(() => {});
    await app?.close();
    stopMedia();
  });

  test('the student sees the picture, and it closes when the teacher stops', async () => {
    await panel.getByRole('button', { name: "Ekranni ko'rsatish" }).click();
    const viewer = await eventually(() => windowsOf(electron, 'show.html')[0], 30_000);
    await eventually(
      () =>
        viewer.evaluate(() => {
          const video = document.getElementById('screen') as HTMLVideoElement;
          return video.videoWidth === 640 && video.currentTime > 0.5;
        }),
      30_000,
    );
    await panel.getByRole('button', { name: "Ko'rsatishni to'xtatish" }).click();
    await eventually(() => windowsOf(electron, 'show.html').length === 0, 30_000);
  }, 90_000);

  // O'quvchi taqdimoti: Companion uzatadi (sinov build'ida ekran o'rniga rasm), o'qituvchi panelda ko'radi.
  test("the teacher shows the student's screen and sees it in the panel", async () => {
    await panel.getByRole('button', { name: /^Sinfga ko'rsatish:/ }).click();
    const presenter = await eventually(() => windowsOf(electron, 'present.html')[0], 30_000);
    await eventually(
      () => presenter.evaluate(() => document.getElementById('state')?.textContent?.includes('sinfga')),
      10_000,
    );
    await panel.waitForFunction(
      () => {
        const video = document.querySelector('[role="dialog"] video') as HTMLVideoElement | null;
        return video !== null && video.videoWidth === 640 && video.currentTime > 0.5;
      },
      undefined,
      { timeout: 40_000 },
    );
    // Taqdim etuvchida o'z ekranini tomosha qiladigan butun ekranli oyna ochilmaydi.
    expect(windowsOf(electron, 'show.html')).toHaveLength(0);
    await panel.getByRole('dialog').getByRole('button', { name: "Ko'rsatishni to'xtatish" }).click();
    await eventually(() => windowsOf(electron, 'present.html').length === 0, 30_000);
  }, 120_000);

  // Media server qayta ishga tushsa xonalar yo'qoladi (auto_create: false): panel yangi ko'rsatuv ochadi, Companion uni
  // heartbeat'da ko'radi. O'qituvchi hech narsa bosmaydi. SDK uzilishni ~50 s da tan oladi.
  const restartMedia = async () => {
    stopMedia();
    await startMedia();
  };
  const playing = (viewer: Page | undefined) =>
    viewer
      ?.evaluate(() => {
        const video = document.getElementById('screen') as HTMLVideoElement;
        return video.videoWidth === 640 && video.currentTime > 0.5;
      })
      .catch(() => false);
  // Berilgan oynadan boshqa (yangi ochilgan) oyna.
  const reopened = (page: string, old: Page) => windowsOf(electron, page).find((w) => w !== old);
  const liveShowId = async () => (await app.db.db.select().from(lessons))[0]?.showId;

  test('the student screen gets the picture back after the media server restarts', async () => {
    await panel.getByRole('button', { name: "Ekranni ko'rsatish" }).click();
    const first = await eventually(() => windowsOf(electron, 'show.html')[0], 30_000);
    await eventually(() => playing(first), 30_000);
    const before = await liveShowId();
    const restarted = Date.now();
    await restartMedia();
    await eventually(() => playing(reopened('show.html', first)), 150_000);
    console.info(`show picture back ${Math.round((Date.now() - restarted) / 1000)} s after the media restart`);
    expect(await liveShowId()).not.toBe(before);
    // Yangi ko'rsatuv yangi id bilan yangilanadi: ijara (30 s) o'tgach ham tirik.
    await new Promise((r) => setTimeout(r, 35_000));
    expect(windowsOf(electron, 'show.html')).toHaveLength(1);
    await panel.getByRole('button', { name: "Ko'rsatishni to'xtatish" }).click();
    await eventually(() => windowsOf(electron, 'show.html').length === 0, 30_000);
    expect(await liveShowId()).toBeNull();
  }, 300_000);

  test("a student's presentation comes back after the media server restarts", async () => {
    await panel.getByRole('button', { name: /^Sinfga ko'rsatish:/ }).click();
    const first = await eventually(() => windowsOf(electron, 'present.html')[0], 30_000);
    const frames = () =>
      panel.evaluate(
        () =>
          document.querySelector<HTMLVideoElement>('[role="dialog"] video')?.getVideoPlaybackQuality().totalVideoFrames,
      );
    const moving = async () => {
      const before = (await frames()) ?? 0;
      await new Promise((r) => setTimeout(r, 500));
      return ((await frames()) ?? 0) > before;
    };
    await eventually(moving, 40_000);
    await restartMedia();
    await eventually(() => reopened('present.html', first), 150_000);
    await eventually(moving, 40_000);
    await panel.getByRole('dialog').getByRole('button', { name: "Ko'rsatishni to'xtatish" }).click();
    await eventually(() => windowsOf(electron, 'present.html').length === 0, 30_000);
    await eventually(async () => (await liveShowId()) === null, 10_000);
  }, 300_000);

  // Hub xonani ataylab o'chirsa panel qayta ulanmaydi, aks holda ikki panel ko'rsatuvni bir-biridan tortib olaverardi.
  test('a show replaced from another session is not taken back', async () => {
    await panel.getByRole('button', { name: "Ekranni ko'rsatish" }).click();
    const first = await eventually(() => windowsOf(electron, 'show.html')[0], 30_000);
    await eventually(() => playing(first), 30_000);
    const starts = async () =>
      (await app.db.db.select().from(auditEvents)).filter((e) => e.action === 'lesson.show_start').length;
    const before = await starts();
    const [lesson] = await app.db.db.select().from(lessons);
    const cookie = await loginAs(app, 'teacher1');
    const other = await app.request('POST', `/api/v1/lessons/${lesson?.id}/show`, { cookie, body: {} });
    await panel.getByRole('button', { name: "Ekranni ko'rsatish" }).waitFor({ timeout: 15_000 });
    // Eski panelning to'xtatishi yangi ko'rsatuvga tegmagan.
    expect(await liveShowId()).toBe(other.json.showId);
    await new Promise((r) => setTimeout(r, 12_000));
    expect(await starts()).toBe(before + 1);
  }, 120_000);
});
