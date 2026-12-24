import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { ElectronRecorderSink } from '../src/main/recorder-capture.ts';

const { createWindow, send } = vi.hoisted(() => ({ createWindow: vi.fn(), send: vi.fn() }));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    BrowserWindow: class {
      constructor() {
        createWindow(this);
      }
    },
    ipcMain: new EventEmitter(),
    screen: {
      getPrimaryDisplay: () => ({
        id: 1,
        size: { width: 1024, height: 768 },
        workArea: { x: 0, y: 0, width: 1024, height: 768 },
        scaleFactor: 1,
      }),
    },
    desktopCapturer: { getSources: async () => [{ id: 'fake', display_id: '1' }] },
    session: {
      fromPartition: () => ({
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn(),
        webRequest: { onBeforeRequest: vi.fn() },
      }),
    },
  };
});

test.each(['revoked', 'hidden', 'IPC timeout', 'revoked before paint'])(
  'the recorder needs a painted visible indicator and closes when %s',
  async (mode) => {
    const html = await readFile(new URL('../src/renderer/recorder.html', import.meta.url), 'utf8');
    expect(html).toContain('<strong role="status">🔴 Dars davomida ekran yozilmoqda</strong>');
    let visible = false;
    let destroyed = false;
    const win = Object.assign(new EventEmitter(), {
      webContents: Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn(), send }),
      setMenu: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      loadFile: vi.fn(async () => {}),
      showInactive: () => {
        visible = true;
      },
      isVisible: () => visible,
      isMinimized: () => false,
      isDestroyed: () => destroyed,
      destroy: () => {
        visible = false;
        destroyed = true;
      },
    });
    createWindow.mockImplementation((target) =>
      Object.assign(target, win, { on: win.on.bind(win), once: win.once.bind(win) }),
    );
    const { ipcMain } = await import('electron');
    send.mockReset().mockImplementation((channel: string) => {
      expect(visible).toBe(true);
      if (channel === 'recorder:stop') {
        if (mode !== 'IPC timeout') ipcMain.emit('recorder:stopped', { sender: win.webContents });
        return;
      }
      expect(channel).toBe('recorder:start');
      ipcMain.emit('recorder:started', { sender: win.webContents });
    });
    const sink = new ElectronRecorderSink({ preload: 'unused', rendererDir: 'unused', spoolDir: 'unused' });
    const start = sink.start({
      lessonId: 'lesson',
      segmentSeconds: 60,
      fps: 2,
      maxWidth: 1280,
      bitrateKbps: 250,
      hubClock: 0,
    });
    await vi.waitFor(() => expect(win.loadFile).toHaveBeenCalled());
    expect(send).not.toHaveBeenCalled();
    if (mode === 'revoked before paint') {
      const cancelled = expect(start).rejects.toThrow('cancelled');
      await sink.stop();
      win.emit('ready-to-show');
      await cancelled;
      expect(send).not.toHaveBeenCalled();
    } else {
      win.emit('ready-to-show');
      await start;
      expect(send).toHaveBeenCalledTimes(1);
      if (mode === 'revoked' || mode === 'IPC timeout') await sink.stop();
      else win.emit('hide');
    }
    expect(destroyed).toBe(true);
    expect(visible).toBe(false);
  },
);

test.each([25_000, 300_000, -300_000])(
  'pieces are stamped in hub time when the PC clock is %i ms off',
  async (ahead) => {
    const dir = await mkdtemp(join(tmpdir(), 'ns-rec-clock-'));
    const web = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn(), send });
    createWindow.mockImplementation((target) =>
      Object.assign(target, {
        webContents: web,
        setMenu: vi.fn(),
        setAlwaysOnTop: vi.fn(),
        loadFile: vi.fn(async () => {}),
        showInactive: vi.fn(),
        isVisible: () => true,
        isMinimized: () => false,
        isDestroyed: () => false,
        destroy: vi.fn(),
        on: vi.fn(),
        once: (_: string, ready: () => void) => ready(),
      }),
    );
    const { ipcMain } = await import('electron');
    send.mockReset().mockImplementation((channel: string) => {
      ipcMain.emit(channel === 'recorder:stop' ? 'recorder:stopped' : 'recorder:started', { sender: web });
    });
    const sink = new ElectronRecorderSink({ preload: 'unused', rendererDir: 'unused', spoolDir: dir });
    try {
      const hubClock = Date.now() - ahead - performance.now();
      // Hub soati yozuv paytida to'g'rilandi: keyingi heartbeat'dagi farq ishlatiladi.
      await sink.start({
        lessonId: 'lesson',
        segmentSeconds: 10,
        fps: 2,
        maxWidth: 1280,
        bitrateKbps: 250,
        hubClock: 0,
      });
      sink.renew(hubClock);
      const endedAt = Date.now();
      // Bo'lak ichida kompyuter soati to'g'rilandi: hub vaqtiga ta'sir qilmaydi.
      vi.spyOn(Date, 'now').mockReturnValue(endedAt - ahead);
      ipcMain.emit('recorder:segment', { sender: web }, { durationMs: 10_000, bytes: new Uint8Array([1]) });
      await sink.stop();
      const [name] = await readdir(dir);
      const [stamp, seq] = (name ?? '').split('_').map(Number) as [number, number];
      expect(Math.abs(stamp - (endedAt - ahead - 10_000))).toBeLessThan(50);
      expect(seq).toBe(Math.floor(stamp / 1000));
    } finally {
      vi.restoreAllMocks();
      ipcMain.removeAllListeners();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test('stopping a short recording ends the video track synchronously and delivers the last fragment before acknowledgement', async () => {
  const track = { stop: vi.fn(), readyState: 'live' };
  const source = { getTracks: () => [track], getVideoTracks: () => [track] };
  const bridge = {
    onStart: vi.fn(),
    onStop: vi.fn(),
    started: vi.fn(),
    stopped: vi.fn(),
    segment: vi.fn(),
    failed: vi.fn(),
  };
  class Recorder {
    static isTypeSupported() {
      return true;
    }
    state = 'inactive';
    onstop = () => {};
    ondataavailable = (_e: { data: Blob }) => {};
    start() {
      this.state = 'recording';
    }
    stop() {
      this.state = 'inactive';
      queueMicrotask(() => {
        this.ondataavailable({ data: new Blob(['sample']) });
        this.onstop();
      });
    }
  }
  vi.stubGlobal('MediaRecorder', Recorder);
  vi.stubGlobal('window', { netschoolRecorder: bridge });
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => source } });
  try {
    await import('../src/renderer/recorder.ts');
    await bridge.onStart.mock.calls[0]?.[0]({
      segmentSeconds: 60,
      fps: 2,
      maxWidth: 1280,
      maxHeight: 720,
      bitrateKbps: 250,
      sourceId: 'fake',
    });
    expect(bridge.started).toHaveBeenCalledOnce();
    bridge.onStop.mock.calls[0]?.[0]();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(bridge.stopped).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(bridge.stopped).toHaveBeenCalledOnce());
    expect(bridge.segment).toHaveBeenCalledExactlyOnceWith({
      durationMs: expect.any(Number),
      bytes: expect.any(ArrayBuffer),
    });
    expect(bridge.segment.mock.invocationCallOrder[0]).toBeLessThan(Number(bridge.stopped.mock.invocationCallOrder[0]));
  } finally {
    vi.unstubAllGlobals();
  }
});
