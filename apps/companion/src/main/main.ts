import { statSync } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { app, BrowserWindow, dialog, globalShortcut, ipcMain, session } from 'electron';
import { type AgentStatus, CompanionAgent } from '../core/agent.ts';
import { StateCache } from '../core/cache.ts';
import { systemClock } from '../core/clock.ts';
import { CommandProcessor } from '../core/commands.ts';
import { LessonFiles } from '../core/files.ts';
import { HardLock } from '../core/hard-lock.ts';
import { HubClient } from '../core/hub-client.ts';
import { pickLocale, strings } from '../core/i18n.ts';
import { RequestSigner } from '../core/identity.ts';
import { LockPolicy } from '../core/lock-policy.ts';
import { loadEnrollment, machineDir } from '../core/machine-store.ts';
import { OverlayController } from '../core/overlay.ts';
import { hubPolicyDeps, PolicySync, type WebPolicyPush } from '../core/policy-sync.ts';
import { ScreenRecorder, SpoolUploader } from '../core/recording.ts';
import { watchAppReplaced } from '../core/relaunch-watch.ts';
import { ShowController } from '../core/show.ts';
import { ThumbnailUploader } from '../core/thumbnails.ts';
import { WallpaperGuard } from '../core/wallpaper-guard.ts';
import { WallpaperImages } from '../core/wallpaper-image.ts';
import { ElectronFrameSource } from './capture.ts';
import { dismissArgSchema, isTrustedSender } from './ipc.ts';
import { currentSessionId, platformFacts } from './platform.ts';
import { ElectronRecorderSink } from './recorder-capture.ts';
import { moveFiles, recordingBaseDir } from './recording-dir.ts';
import { FileSpoolStore, pruneArchive } from './recording-spool.ts';
import { HubRecordingUploader } from './recording-upload.ts';
import { hardenSession } from './security.ts';
import { createTray } from './tray.ts';
import { startWebPipe, webPipeName, webSocketPath } from './web-pipe.ts';
import { keyboardHookAvailable, WindowsKeyboardHook } from './win-keyboard-hook.ts';
import { windowsWallpaper } from './win-wallpaper.ts';
import { Windows } from './windows.ts';
import { WindowsRegistry } from './windows-registry.ts';

// Asosiy jarayon CommonJS bundle sifatida yig'iladi (Playwright ESM entry'ni ulay olmaydi), shuning uchun __dirname.
const here = __dirname;
// esbuild `define` (scripts/build.mjs): faqat e2e test build'ida true.
declare const __NETSCHOOL_TEST_BUILD__: boolean;

// Kompyuterdagi yozuv arxivi (egasi qarori, 2026-12-20): hub qabul qilgan bo'laklar 7 kun turadi, jami 2 GiB dan oshmaydi.
const ARCHIVE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const ARCHIVE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const ARCHIVE_PRUNE_MS = 60 * 60 * 1000;

// Ishga tushganda: RAM davridagi eski `recordings-tmp`, yarim yozilgan `.part` va qolib ketgan yuklash temp'lari o'chiriladi
// (tugallangan `*.webm` spool'da qoladi). Best-effort: xato ishga tushishni to'smaydi.
async function cleanRecordingLeftovers(userData: string, spoolDir: string, uploadTmp: string): Promise<void> {
  await rm(join(userData, 'recordings-tmp'), { recursive: true, force: true }).catch(() => undefined);
  await rm(uploadTmp, { recursive: true, force: true }).catch(() => undefined);
  await mkdir(spoolDir, { recursive: true }).catch(() => undefined);
  for (const name of await readdir(spoolDir).catch(() => [] as string[])) {
    if (name.endsWith('.part')) await rm(join(spoolDir, name), { force: true }).catch(() => undefined);
  }
}

async function main(): Promise<void> {
  // Bitta OS user ichida bitta nusxa; per-user holat katalogi testlar uchun almashtiriladi.
  if (process.env.NETSCHOOL_COMPANION_STATE_DIR) app.setPath('userData', process.env.NETSCHOOL_COMPANION_STATE_DIR);
  if (!app.requestSingleInstanceLock()) {
    app.quit(); // ikkinchi nusxa hech narsa qilmaydi
    return;
  }

  // Oxirgi oyna yopilganda ham ilova ishlashda davom etadi (overlay va holat oynasi vaqtincha yopiq bo'lishi mumkin).
  app.on('window-all-closed', () => {});
  app.on('second-instance', () => {});

  await app.whenReady();
  if (process.platform === 'darwin') app.dock?.hide();

  // Linux/macOS: o'z-o'zini yangilash ilova papkasini almashtirsa, yangi versiyada qayta ishga tushamiz (yangilash dars
  // paytida bajarilmaydi). macOS'da LaunchAgent (KeepAlive) o'zi qayta ochadi, `relaunch` ikkinchi nusxa berardi.
  if (app.isPackaged && (process.platform === 'linux' || process.platform === 'darwin')) {
    watchAppReplaced({
      path: app.getAppPath(),
      stat: (p) => {
        try {
          return statSync(p);
        } catch {
          return null;
        }
      },
      every: (ms, fn) => {
        const timer = setInterval(fn, ms);
        return () => clearInterval(timer);
      },
      onReplaced: () => {
        if (process.platform === 'linux') app.relaunch();
        app.exit(0);
      },
    });
  }

  // NETSCHOOL_COMPANION_LOCALE: IT admin yoki sinov uchun tilni qo'lda belgilash (uz | ru | en).
  const text = strings[pickLocale(process.env.NETSCHOOL_COMPANION_LOCALE ?? app.getLocale())];
  const windows = new Windows({
    preload: join(here, 'preload.cjs'),
    rendererDir: join(here, 'renderer'),
    // Faqat e2e test build'ida (build vaqtidagi bayroq): oddiy build'da o'quvchi overlay'ni muhit orqali yashira olmaydi.
    hidden: __NETSCHOOL_TEST_BUILD__
      ? process.env.NETSCHOOL_COMPANION_TEST_HIDDEN === '1' && Boolean(process.env.NETSCHOOL_COMPANION_STATE_DIR)
      : false,
  });
  // OS o'chirilishi yoki chiqish: oynalar yopilishiga ruxsat (aks holda ilova o'chirishni to'sib qo'yadi).
  app.on('before-quit', () => windows.allowClose());
  hardenSession(session.defaultSession);

  const trusted = (frameUrl: string | undefined) => isTrustedSender(frameUrl, windows.rendererDir);
  // Buzilgan enrollment (JSON, kalit mos emas, huquq) yoki ochilmaydigan kesh: ilova jimgina yo'qolmaydi, sababni ko'rsatadi.
  let enrollment: ReturnType<typeof loadEnrollment> = null;
  let cache: StateCache | null = null;
  let broken = false;
  try {
    // Katalogni muhit orqali almashtirish faqat e2e test build'ida (oddiy build'da o'quvchi uni `setx` bilan bera olardi).
    enrollment = loadEnrollment(machineDir(process.platform, process.env, { allowOverride: __NETSCHOOL_TEST_BUILD__ }));
    if (enrollment) cache = StateCache.open(join(app.getPath('userData'), 'state.sqlite'));
  } catch (err) {
    broken = true;
    enrollment = null;
    console.error('companion cannot start:', err);
  }
  const pageText = broken ? { ...text, notEnrolled: text.enrollmentBroken } : text;
  ipcMain.handle('i18n:strings', (event) => (trusted(event.senderFrame?.url) ? pageText : null));
  ipcMain.on('message:dismiss', (event, id: unknown) => {
    const parsed = dismissArgSchema.safeParse(id);
    if (trusted(event.senderFrame?.url) && parsed.success) windows.dismissMessage(parsed.data);
  });

  // Windows'da tray belgisi yo'q (egasi qarori, 2026-12-20): holat va "Yordam so'rash" oynasi Ctrl+Alt+Y bilan ochiladi.
  const tray =
    process.platform === 'win32' ? { update: (_s: AgentStatus) => {} } : createTray(text, () => windows.showStatus());
  if (process.platform === 'win32' && !globalShortcut.register('Control+Alt+Y', () => windows.showStatus()))
    console.error('help shortcut Ctrl+Alt+Y is taken by another app');

  if (!enrollment || !cache) {
    // Ro'yxatdan o'tmagan kompyuter: agent ishga tushmaydi, holat oynasi sababni ko'rsatadi.
    ipcMain.handle('help:raise', () => Promise.reject(new Error('not enrolled')));
    ipcMain.handle('help:withdraw', () => Promise.reject(new Error('not enrolled')));
    ipcMain.handle('files:submit', () => Promise.reject(new Error('not enrolled')));
    windows.showStatus();
  } else {
    const signer = new RequestSigner(enrollment.identity);
    const hub = new HubClient({ origin: enrollment.config.hubOrigin, ca: enrollment.ca, signer });
    // Kuchli bloklash faqat Windows'da (ADR 0012). Hook yuklanmasa (koffi yo'q) yoki o'rnatilmasa, overlay yumshoq qoladi
    // va capability sababini aytadi; yolg'on «bloklangan» da'vo qilinmaydi.
    const hardLock =
      process.platform === 'win32'
        ? new HardLock({
            policy: new LockPolicy(new WindowsRegistry(), {
              load: () => cache.loadPolicyJournal(),
              save: (entries) => cache.savePolicyJournal(entries),
            }),
            hook: new WindowsKeyboardHook(),
            onError: (reason, err) => console.error(`hard lock: ${reason}`, err),
          })
        : null;
    const hookReady = hardLock !== null && keyboardHookAvailable();
    const hardLockFacts = () =>
      hookReady ? hardLock.facts() : { enforced: false, reason: 'hook_unavailable' as const };
    const overlay = new OverlayController(systemClock, cache, (view) => {
      void hardLock?.set(view.locked);
    });
    // P2b: materiallar o'quvchining Documents\\NetSchool papkasiga (dars oxiridagi qayta yuklashdan keyin ham qoladi).
    const files = new LessonFiles({ hub, folder: join(app.getPath('documents'), 'NetSchool') });
    const commands = new CommandProcessor({
      hub,
      hubTimeMs: () => signer.hubTimeMs(),
      cache,
      overlay,
      files,
      ui: {
        showMessage: (t, signal) => windows.showMessage(t, signal),
        showDiskFull: () => windows.showNotice(text.fileDiskFull),
        showFile: (name) => windows.showNotice(text.fileReceived.replace('{name}', name)),
      },
    });
    const thumbnails = new ThumbnailUploader({ hub, signer, source: new ElectronFrameSource() });
    const onStatus = (status: AgentStatus) => {
      windows.update(status);
      tray.update(status);
    };
    // P2c: siyosat; web qoidalari brauzer extension'iga web pipe orqali beriladi (faqat Windows).
    const webListeners = new Set<(push: WebPolicyPush) => void>();
    const policy = new PolicySync(
      hubPolicyDeps(hub, cache, systemClock, (push) => {
        for (const fn of webListeners) fn(push);
      }),
    );
    // P2a: o'qituvchi ekrani (hub'da media server sozlangan bo'lsagina heartbeat `show` bildiradi).
    const origin = enrollment.config.hubOrigin;
    const show: ShowController = new ShowController({
      hub,
      open: ({ url, token, role }) => {
        const preload = join(here, 'show-preload.cjs');
        const gone = () => show.windowGone();
        // publish — o'qituvchi shu kompyuter ekranini sinfga ko'rsatyapti.
        if (role === 'publish') {
          windows.presentScreen({ url, token, connecting: text.showPresenting }, origin, preload, gone);
        } else windows.showScreen({ url, token, connecting: text.showConnecting }, origin, preload, gone);
      },
      close: () => windows.hideShow(),
      locked: () => overlay.view().locked,
    });
    ipcMain.on('show:failed', (event) => {
      if (windows.isShowSender(event.sender)) show.windowFailed();
    });
    // Ekran yozuvi (faqat o'rnatilgan Windows ilovasi): sink bo'laklarni diskdagi spool'ga yozadi, SpoolUploader
    // uni darsdan mustaqil (qayta ishga tushirish/logoff'dan keyin ham) hub'ga bo'shatadi.
    let recording: ScreenRecorder | null = null;
    let recordingUploader: SpoolUploader | null = null;
    if (app.isPackaged && process.platform === 'win32') {
      const userData = app.getPath('userData');
      // D: doimiy disk bo'lsa yozuvlar o'sha yerda (C: to'lmasin); spool, arxiv va temp bitta diskda (rename uchun).
      const base = await recordingBaseDir(userData);
      const spoolDir = join(base, 'recordings-spool');
      const uploadTmp = join(base, 'recordings-upload-tmp');
      const archiveDir = join(base, 'recordings-archive');
      await cleanRecordingLeftovers(userData, spoolDir, uploadTmp);
      if (base !== userData) {
        // Avval C:'da to'plangan bo'laklar D:'ga ko'chadi (yuborilmaganlari yuboriladi, arxiv 7 kun turadi).
        await moveFiles(join(userData, 'recordings-spool'), spoolDir);
        await moveFiles(join(userData, 'recordings-archive'), archiveDir);
        await rm(join(userData, 'recordings-upload-tmp'), { recursive: true, force: true }).catch(() => undefined);
      }
      const prune = () =>
        pruneArchive(archiveDir, Date.now(), ARCHIVE_MAX_AGE_MS, ARCHIVE_MAX_BYTES).catch((err: unknown) =>
          console.warn(`recording: archive prune failed (${(err as NodeJS.ErrnoException | null)?.code ?? 'error'})`),
        );
      void prune();
      setInterval(prune, ARCHIVE_PRUNE_MS).unref();
      recordingUploader = new SpoolUploader({
        store: new FileSpoolStore(spoolDir, archiveDir),
        uploader: new HubRecordingUploader({ hub, dir: uploadTmp }),
        maxSpoolBytes: 1024 * 1024 * 1024,
      });
      recording = new ScreenRecorder({
        sink: new ElectronRecorderSink({
          preload: join(here, 'recorder-preload.cjs'),
          rendererDir: join(here, 'renderer'),
          spoolDir,
        }),
      });
    }
    const agent = new CompanionAgent({
      hub,
      show,
      cache,
      overlay,
      commands,
      thumbnails,
      recording,
      recordingUploader,
      policy,
      facts: async () => ({
        ...(await platformFacts(hardLockFacts)),
        ...(process.platform === 'win32' ? { webFilter: policy.webFilterState() } : {}),
      }),
      enforcement: () => (hookReady && overlay.view().locked && hardLock.facts().enforced ? 'hard' : 'soft'),
      onStatus,
    });

    ipcMain.handle('help:raise', async (event) => {
      if (!trusted(event.senderFrame?.url)) throw new Error('forbidden');
      await agent.raiseHelp();
    });
    ipcMain.handle('help:withdraw', async (event) => {
      if (!trusted(event.senderFrame?.url)) throw new Error('forbidden');
      await agent.withdrawHelp();
    });
    ipcMain.handle('files:submit', async (event) => {
      if (!trusted(event.senderFrame?.url)) throw new Error('forbidden');
      const lessonId = agent.lessonId;
      if (!lessonId) return false;
      const picked = await dialog.showOpenDialog({ properties: ['openFile'] });
      const path = picked.canceled ? undefined : picked.filePaths[0];
      if (!path) return false;
      return files.submit(lessonId, path, async () => {
        const { response } = await dialog.showMessageBox({
          message: text.filePending,
          buttons: [text.fileRetry, text.fileDiscard, text.fileKeep],
          defaultId: 0,
          cancelId: 2,
        });
        if (response === 0) return 'retry';
        return response === 1 ? 'discard' : 'keep';
      });
    });

    // Oldingi ishga tushishdan qolgan siyosat qaytariladi; lock bo'lsa overlay tiklanishi uni qayta qo'llaydi.
    await hardLock?.start();
    const restoreTimer = hardLock ? setInterval(() => void hardLock.reconcile(), 30_000) : null; // yo'qolgan hook va qolib ketgan siyosat
    restoreTimer?.unref();
    // Oboi qulfi: Windows siyosati faqat Sozlamalarni to'sadi; boshqa yo'llar bilan o'zgargan oboi shu yerda qaytariladi.
    let wallpaperTimer: NodeJS.Timeout | null = null;
    if (process.platform === 'win32') {
      try {
        const wallpaperDir = join(app.getPath('userData'), 'wallpaper');
        const { port, store } = windowsWallpaper(wallpaperDir);
        const log = (message: string, err: unknown) => console.error(message, err);
        const guard = new WallpaperGuard(port, store, log);
        // Maktab rasmi fonda yuklanadi; 2 soniyalik tick faqat tayyor holatni o'qiydi.
        const images = new WallpaperImages({ hub, dir: wallpaperDir, log });
        wallpaperTimer = setInterval(
          () => guard.tick(policy.lockWallpaper(), images.target(policy.wallpaperImage())),
          2000,
        );
        wallpaperTimer.unref();
      } catch (err) {
        console.error('wallpaper guard: skipped', err);
      }
    }
    await agent.start();
    // Web pipe: ochilmasa (koffi yo'q, nom band) extension ulanmaydi va panelda `extension_missing` ko'rinadi.
    const sessionId = process.platform === 'win32' ? currentSessionId() : null;
    const webPath =
      process.platform === 'win32' ? (sessionId === null ? null : webPipeName(sessionId)) : webSocketPath();
    if (webPath === null && process.platform !== 'win32') {
      console.error('web pipe: skipped (no XDG_RUNTIME_DIR), the browser extension will not connect');
    }
    const webPipe =
      webPath === null
        ? null
        : await startWebPipe(webPath, policy, (fn) => {
            webListeners.add(fn);
            return () => webListeners.delete(fn);
          }).catch((err: unknown) => {
            console.error('web pipe', err);
            return null;
          });
    if (process.env.NETSCHOOL_COMPANION_SHOW_STATUS === '1') windows.showStatus();
    // Avval agent to'xtaydi (sikllar keshga yozishni tugatadi), keyin kesh yopiladi va chiqish davom etadi.
    let shuttingDown = false;
    app.on('before-quit', (event) => {
      if (shuttingDown) return;
      shuttingDown = true;
      event.preventDefault();
      windows.allowClose();
      void agent.stop().finally(async () => {
        if (restoreTimer) clearInterval(restoreTimer);
        if (wallpaperTimer) clearInterval(wallpaperTimer);
        await webPipe?.close();
        await hardLock?.dispose();
        cache.close();
        app.quit();
      });
    });
  }

  // Bo'sh oyna ro'yxati bilan qayta faollashtirish (macOS) hech narsa ochmaydi.
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) windows.showStatus();
  });
}

main().catch((err) => {
  console.error(err);
  app.exit(1);
});
