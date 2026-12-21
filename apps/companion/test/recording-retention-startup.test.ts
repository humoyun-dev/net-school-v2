import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';

const boot = vi.hoisted(() => ({
  on: vi.fn(),
  once: vi.fn<(event: string, listener: () => void) => void>(),
  existingBase: vi.fn<() => Promise<string | null>>(),
  getPath: vi.fn(),
  setPath: vi.fn(),
  loadEnrollment: vi.fn(),
  openCache: vi.fn(),
  showStatus: vi.fn(),
  recorder: vi.fn(),
  hub: vi.fn(),
}));
vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    requestSingleInstanceLock: () => true,
    whenReady: async () => {},
    on: boot.on,
    once: boot.once,
    getPath: boot.getPath,
    setPath: boot.setPath,
    getAppPath: () => '.',
    getLocale: () => 'uz',
    exit: vi.fn(),
  },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  session: { defaultSession: {} },
  globalShortcut: { register: () => true },
}));
vi.mock('../src/main/windows.ts', () => ({
  Windows: class {
    showStatus = boot.showStatus;
  },
}));
vi.mock('../src/main/security.ts', () => ({ hardenSession: vi.fn() }));
vi.mock('../src/main/tray.ts', () => ({ createTray: vi.fn() }));
vi.mock('../src/core/relaunch-watch.ts', () => ({ watchAppReplaced: vi.fn() }));
// D: diskni aniqlash alohida sinaladi. Bu yerda faqat qaysi papka mavjudligi almashtiriladi.
vi.mock('../src/main/recording-dir.ts', () => ({ existingRecordingBaseDir: boot.existingBase }));
vi.mock('../src/core/machine-store.ts', () => ({ machineDir: () => 'fixture', loadEnrollment: boot.loadEnrollment }));
vi.mock('../src/core/cache.ts', () => ({ StateCache: { open: boot.openCache } }));
vi.mock('../src/core/hub-client.ts', () => ({ HubClient: boot.hub }));
vi.mock('../src/main/recorder-capture.ts', () => ({ ElectronRecorderSink: boot.recorder }));

const hour = 60 * 60 * 1000;
test.each([
  { platform: 'win32', packaged: true, enrollment: 'absent', cleanup: true },
  { platform: 'win32', packaged: true, enrollment: 'broken', cleanup: true },
  { platform: 'win32', packaged: true, enrollment: 'broken cache', cleanup: true },
  { platform: 'win32', packaged: false, enrollment: 'absent', cleanup: false },
  { platform: 'linux', packaged: true, enrollment: 'absent', cleanup: false },
  { platform: 'win32', packaged: true, testBuild: true, enrollment: 'absent', cleanup: true },
])('archive at startup: $platform packaged=$packaged enrollment=$enrollment testBuild=$testBuild', async (scenario) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'companion-retention-'));
  const normalPath = join(root, 'profile');
  const overridePath = join(root, 'override');
  const useOverride = scenario.platform === 'linux' || !scenario.packaged || scenario.testBuild === true;
  const profile = useOverride ? overridePath : normalPath;
  const archive = join(profile, 'recordings-archive');
  const unusedArchive = join(useOverride ? normalPath : overridePath, 'recordings-archive');
  const now = Date.now();
  const stale = `${now - 8 * 24 * hour}_1_60000_none.webm`;
  const fresh = `${now}_2_60000_none.webm`;
  const hostPlatform = process.platform;
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    await mkdir(archive, { recursive: true });
    await mkdir(unusedArchive, { recursive: true });
    await writeFile(join(unusedArchive, stale), 'untouched');
    await writeFile(join(archive, stale), 'expired');
    await writeFile(join(archive, fresh), 'fresh');
    const { app } = await import('electron');
    vi.spyOn(app, 'isPackaged', 'get').mockReturnValue(scenario.packaged);
    vi.stubEnv('NETSCHOOL_COMPANION_STATE_DIR', overridePath);
    vi.stubGlobal('__NETSCHOOL_TEST_BUILD__', scenario.testBuild === true);
    boot.existingBase.mockResolvedValue(null);
    let userData = normalPath;
    boot.setPath.mockImplementation((name: string, path: string) => {
      expect(name).toBe('userData');
      userData = path;
    });
    boot.getPath.mockImplementation((name: string) => {
      expect(name).toBe('userData');
      return userData;
    });
    boot.loadEnrollment.mockImplementation(() => {
      if (scenario.enrollment === 'broken') throw new Error('broken enrollment');
      return scenario.enrollment === 'broken cache' ? {} : null;
    });
    boot.openCache.mockImplementation(() => {
      throw new Error('broken cache');
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    Object.defineProperty(process, 'platform', { value: scenario.platform });
    await import('../src/main/main.ts');
    await vi.waitFor(() => expect(boot.on).toHaveBeenCalledWith('activate', expect.any(Function)));
    expect(app.exit).not.toHaveBeenCalled();
    expect(boot.loadEnrollment).toHaveBeenCalledOnce();
    expect(boot.showStatus).toHaveBeenCalledOnce();
    if (scenario.enrollment === 'broken cache')
      expect(boot.openCache).toHaveBeenCalledWith(join(profile, 'state.sqlite'));
    else expect(boot.openCache).not.toHaveBeenCalled();
    if (scenario.enrollment !== 'absent')
      expect(errors).toHaveBeenCalledWith('companion cannot start:', expect.any(Error));

    if (scenario.cleanup) {
      await expect.poll(() => readdir(archive)).toEqual([fresh]);
      const mounted = join(profile, 'test-drive');
      const driveArchive = join(mounted, 'recordings-archive');
      await mkdir(driveArchive, { recursive: true });
      await writeFile(join(driveArchive, stale), 'expired');
      boot.existingBase.mockResolvedValue(mounted);
      await vi.advanceTimersByTimeAsync(hour);
      await expect.poll(() => readdir(driveArchive)).toEqual([]);
      expect(boot.once).toHaveBeenCalledWith('will-quit', expect.any(Function));
      boot.once.mock.calls.find(([event]) => event === 'will-quit')?.[1]();
      expect(vi.getTimerCount()).toBe(0);
    } else {
      expect(boot.existingBase).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect((await readdir(archive)).sort()).toEqual([stale, fresh].sort());
    }
    if (useOverride) expect(boot.setPath).toHaveBeenCalledWith('userData', overridePath);
    else expect(boot.setPath).not.toHaveBeenCalled();
    expect(await readFile(join(unusedArchive, stale), 'utf8')).toBe('untouched');
    expect(await readFile(join(archive, fresh), 'utf8')).toBe('fresh');
    expect(boot.recorder).not.toHaveBeenCalled();
    expect(boot.hub).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, 'platform', { value: hostPlatform });
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
