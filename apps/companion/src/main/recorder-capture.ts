import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BrowserWindow, desktopCapturer, ipcMain, screen, session } from 'electron';
import {
  captureFailureCode,
  captureSize,
  RECORDING_STOP_TIMEOUT_MS,
  type RecordingSink,
  type RecordingStartOptions,
} from '../core/recording.ts';
import type { RecorderStart } from '../preload/recorder-bridge.ts';
import { allowScreenCaptureOnly, hardenContents, windowPreferences } from './security.ts';

const START_TIMEOUT_MS = 15_000;
const CANCELLED = 'recording cancelled';
// Windows antivirus/indekslovchi faylni soniyalab ushlashi mumkin: 5 urinish, kutish oshib boradi (100+200+300+400+500 = ~1.5 s).
const RENAME_RETRIES = 5;
const RENAME_RETRY_MS = 100;
// Hub'ning maxSegmentBytes chegarasi (32 MiB): kattaroq bo'lak hech qachon qabul qilinmaydi va qayta urinishni to'sib qo'yardi.
const MAX_SEGMENT_BYTES = 32 * 1024 * 1024;

// Ekran yozuvi: belgisi ko‘rinadigan sandbox oyna (MediaRecorder DOM API, shuning uchun renderer'da) ekranni oladi va tayyor
// WebM bo'laklarini IPC orqali beradi; sink ularni diskdagi spool'ga yozadi (yadroga bayt bermaydi).
// Fayl nomi: `<startedAt>_<seq>_<durationMs>_<lessonId>.webm` (FileSpoolStore shuni parse qiladi); avval `.part` temp'ga
// yoziladi, tugagach rename qilinadi — ro'yxat yarim yozilgan faylni ko'rmaydi. seq = bo'lak boshlangan vaqtning epoch soniyalari: qayta ishga tushirishdan keyin
// ham hub'dagi (dars, qurilma, seq) bilan to'qnashmaydi, tartibi saqlanadi, qayta yuborish bir xil seq (idempotent).
// shortcut: int32 chegarasi (2038-yil), hub ustuni kengaytirilganda olib tashlanadi. start()/stop() ketma-ket bajariladi.
export class ElectronRecorderSink implements RecordingSink {
  readonly #preload: string;
  readonly #page: string;
  readonly #spoolDir: string;
  #lessonId = '';
  #hubClock = 0;
  // Hali diskka yozilayotgan bo'laklar: stop() ularni kutadi.
  readonly #writes = new Set<Promise<void>>();
  #flushed: (() => void) | null = null;
  #closing: Promise<void> | null = null;
  #onFailed: ((reason: string) => void) | null = null;
  #win: BrowserWindow | null = null;
  #lastSeq = -1;
  // stop() har chaqirilganda oshadi: undan oldin navbatga qo'yilgan start() hech narsa ochmaydi.
  #gen = 0;
  #tail: Promise<unknown> = Promise.resolve();
  // Kutilayotgan start() uchun: renderer xabari yoki bekor qilish.
  #settle: { ok(): void; fail(err: Error): void } | null = null;

  constructor(opts: { preload: string; rendererDir: string; spoolDir: string }) {
    this.#spoolDir = opts.spoolDir;
    this.#preload = opts.preload;
    this.#page = join(opts.rendererDir, 'recorder.html');
    // Faqat shu sink'ning oynasidan kelgan xabarlar qabul qilinadi.
    const mine = (e: Electron.IpcMainEvent) =>
      this.#win !== null && !this.#win.isDestroyed() && e.sender === this.#win.webContents;
    ipcMain.on('recorder:started', (e) => {
      if (mine(e)) this.#settle?.ok();
    });
    ipcMain.on('recorder:stopped', (e) => {
      if (mine(e)) this.#flushed?.();
    });
    ipcMain.on('recorder:failed', (e, reason: unknown) => {
      if (!mine(e)) return;
      const code = captureFailureCode(reason);
      if (this.#settle) this.#settle.fail(new Error(code));
      else this.#died(this.#win, code); // yozish paytida oqim uzildi
    });
    ipcMain.on('recorder:segment', (e, seg: unknown) => {
      if (mine(e)) this.#segment(seg);
    });
  }

  onFailed(cb: (reason: string) => void): void {
    this.#onFailed = cb;
  }

  start(opts: RecordingStartOptions): Promise<void> {
    const gen = this.#gen;
    return this.#serial(async () => {
      await this.#closing;
      return this.#start(opts, gen);
    });
  }

  renew(hubClock: number): void {
    this.#hubClock = hubClock;
  }

  // Renderer treklarni darhol to‘xtatadi. Indikator oxirgi bo‘lak kelguncha yoki IPC muddati tugaguncha turadi.
  stop(): Promise<void> {
    this.#gen++;
    if (this.#closing) return this.#closing;
    const win = this.#win;
    if (this.#settle || !win || win.isDestroyed()) {
      this.#settle?.fail(new Error(CANCELLED));
      this.#destroy();
      return Promise.allSettled([...this.#writes]).then(() => undefined);
    }
    const flushed = new Promise<void>((resolve) => {
      this.#flushed = resolve;
    });
    const timer = setTimeout(() => this.#flushed?.(), RECORDING_STOP_TIMEOUT_MS);
    this.#closing = flushed.then(async () => {
      clearTimeout(timer);
      this.#flushed = null;
      this.#destroy();
      await Promise.allSettled([...this.#writes]);
      this.#closing = null;
    });
    try {
      win.webContents.send('recorder:stop');
    } catch {
      this.#flushed?.();
    }
    return this.#closing;
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(fn, fn);
    this.#tail = next.catch(() => undefined);
    return next;
  }

  async #start(opts: RecordingStartOptions, gen: number): Promise<void> {
    // lessonId fayl nomiga kiradi: yo'l ajratgichlariga yo'l qo'yilmaydi.
    if (!opts.lessonId || !/^[A-Za-z0-9_-]+$/.test(opts.lessonId)) throw new Error('invalid lessonId');
    this.#destroy();
    if (gen !== this.#gen) throw new Error(CANCELLED);
    const display = screen.getPrimaryDisplay();
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    const source = sources.find((s) => s.display_id === String(display.id)) ?? sources[0];
    if (!source) throw new Error('no_screen');
    if (gen !== this.#gen) throw new Error(CANCELLED);

    // Haqiqiy piksellar 720p qutisidan katta bo'lsa, nisbat saqlanib kichraytiriladi (kattalashtirilmaydi).
    const size = captureSize(
      display.size.width * display.scaleFactor,
      display.size.height * display.scaleFactor,
      opts.maxWidth,
    );
    const start: RecorderStart = {
      sourceId: source.id,
      fps: opts.fps,
      maxWidth: size.width,
      maxHeight: size.height,
      bitrateKbps: opts.bitrateKbps,
      segmentSeconds: opts.segmentSeconds,
    };

    // Alohida sessiya: faqat ekran olish (`media`) ruxsat, tarmoq yo'q.
    const recorder = session.fromPartition('netschool-recorder');
    allowScreenCaptureOnly(recorder);
    recorder.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('file:') }));
    const win = new BrowserWindow({
      show: false,
      width: 300,
      height: 46,
      x: display.workArea.x + display.workArea.width - 300,
      y: display.workArea.y,
      frame: false,
      focusable: false,
      movable: false,
      resizable: false,
      minimizable: false,
      alwaysOnTop: true,
      webPreferences: { ...windowPreferences(this.#preload), session: recorder, backgroundThrottling: false },
    });
    hardenContents(win.webContents);
    win.setMenu(null);
    win.setAlwaysOnTop(true, 'screen-saver');
    this.#win = win;
    this.#lessonId = opts.lessonId;
    this.#hubClock = opts.hubClock;
    this.#lastSeq = -1;
    win.on('closed', () => this.#died(win, 'window_closed'));

    const hidden = () => this.#died(win, 'indicator_hidden');
    win.on('hide', hidden);
    win.on('minimize', hidden);

    const timer: { id?: NodeJS.Timeout } = {};
    const started = new Promise<void>((ok, fail) => {
      this.#settle = { ok, fail };
      timer.id = setTimeout(() => fail(new Error('start_timeout')), START_TIMEOUT_MS);
    });
    win.webContents.on('render-process-gone', () => {
      if (this.#settle) this.#settle.fail(new Error('renderer_gone'));
      else this.#died(win, 'renderer_gone');
    });
    const painted = new Promise<void>((resolve) => win.once('ready-to-show', resolve));
    try {
      void Promise.all([painted, win.loadFile(this.#page)])
        .then(() => {
          if (win.isDestroyed() || gen !== this.#gen) return;
          win.showInactive();
          if (!win.isVisible() || win.isMinimized()) return this.#died(win, 'indicator_hidden');
          win.webContents.send('recorder:start', start);
        })
        .catch(() => this.#settle?.fail(new Error('load_failed')));
      await started;
    } catch (err) {
      this.#destroy();
      throw err;
    } finally {
      clearTimeout(timer.id);
      this.#settle = null;
    }
  }

  #destroy(): void {
    const win = this.#win;
    this.#win = null;
    if (win && !win.isDestroyed()) win.destroy();
  }

  // Oyna yozish paytida o'ldi (oqim tugadi, renderer qulab tushdi, oyna yopildi): ScreenRecorder'ga xabar beramiz.
  // Bizning o'z #destroy()imiz #win'ni oldin null qiladi, shuning uchun u bu yerga kelmaydi.
  #died(win: BrowserWindow | null, reason: string): void {
    if (!win || this.#win !== win) return;
    this.#destroy();
    if (this.#flushed) this.#flushed();
    else if (this.#settle) this.#settle.fail(new Error(reason));
    else this.#onFailed?.(reason);
  }

  // Rad etishda faqat sabab yoziladi (ekran baytlari hech qachon logga tushmaydi).
  #segment(raw: unknown): void {
    const reject = (why: string): void => {
      console.error(`recorder: segment rejected (${why})`);
    };
    const seg = raw as { durationMs?: unknown; bytes?: unknown } | null;
    // Renderer ArrayBuffer yuboradi; Uint8Array/Buffer ham qabul qilinadi.
    const bytes =
      seg?.bytes instanceof ArrayBuffer
        ? Buffer.from(new Uint8Array(seg.bytes))
        : seg?.bytes instanceof Uint8Array
          ? Buffer.from(seg.bytes)
          : null;
    if (!seg || !bytes || bytes.length === 0) {
      reject('no bytes');
      return;
    }
    if (bytes.length > MAX_SEGMENT_BYTES) {
      reject('too large');
      return;
    }
    const { durationMs } = seg;
    if (typeof durationMs !== 'number' || !Number.isInteger(durationMs) || durationMs < 1) {
      reject('durationMs');
      return;
    }
    // Boshlanishi hub vaqtida: bo'lak tugashi bilan keladi. Kompyuter soati ishlatilmaydi: u noto'g'ri bo'lsa hub bo'lakni
    // ruxsatdan tashqarida deb rad etar, u o'chirilardi.
    const startedAt = Math.round(performance.now() + this.#hubClock - durationMs);
    // Bir soniyada ikkita bo'lak chiqsa ham seq qat'iy o'sadi.
    const seq = Math.max(Math.floor(startedAt / 1000), this.#lastSeq + 1);
    this.#lastSeq = seq;
    const write = this.#write(`${startedAt}_${seq}_${durationMs}_${this.#lessonId}.webm`, bytes).catch(
      (err: unknown) => {
        console.error(`recorder: spool write failed (${(err as NodeJS.ErrnoException | null)?.code ?? 'error'})`);
      },
    );
    this.#writes.add(write);
    void write.finally(() => this.#writes.delete(write));
  }

  // Temp nomga yozib, so'ng rename: spool ro'yxati faqat tugallangan fayllarni ko'radi.
  async #write(name: string, bytes: Buffer): Promise<void> {
    await mkdir(this.#spoolDir, { recursive: true });
    const temp = join(this.#spoolDir, `.${randomUUID()}.part`);
    try {
      await writeFile(temp, bytes, { mode: 0o600 });
      // Windows: antivirus/indekslovchi faylni ushlab tursa rename EPERM/EBUSY beradi; qisqa kutib qayta uriniladi.
      const dest = join(this.#spoolDir, name);
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(temp, dest);
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (attempt >= RENAME_RETRIES || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
          await new Promise((r) => setTimeout(r, RENAME_RETRY_MS * (attempt + 1)));
        }
      }
    } catch (err) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw err;
    }
  }
}
