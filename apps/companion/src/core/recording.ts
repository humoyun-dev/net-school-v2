import { HubError } from './hub-client.ts';

// Ekran yozuvi yadrosi (platformadan mustaqil): ScreenRecorder faqat ekran olishni boshqaradi (sink bo'laklarni
// o'zi diskdagi spool'ga yozadi), SpoolUploader esa spool'ni darsdan mustaqil hub'ga bo'shatadi.
// Haqiqiy ekran olish (Electron), fayl spool va HTTP yuklash src/main'da shu portlarni amalga oshiradi.
// Media baytlari faqat portlar orqali o'tadi, hech qachon log'ga yozilmaydi.
// lessonId null — darssiz (doimiy) yozuv: bo'lak faqat kompyuterga bog'lanadi.
export interface RecordingSegment {
  lessonId: string | null;
  seq: number;
  startedAt: number;
  durationMs: number;
  bytes: Buffer;
}

export interface RecordingOptions {
  segmentSeconds: number;
  fps: number;
  maxWidth: number;
  bitrateKbps: number;
}

export interface RecordingStartOptions extends RecordingOptions {
  lessonId: string;
  // Hub vaqti minus shu jarayonning monoton soati (`performance.now()`), ruxsat kelgan lahzada.
  hubClock: number;
}

// Bitta start()..stop() davomida har `segmentSeconds`da bitta bo'lak. seq qat'iy o'sadi va qayta ishga tushirishdan
// omon qoladi (hub'da (dars, qurilma, seq) noyob): amalda bo'lak boshlangan vaqtning epoch soniyalari.
// Sink bo'laklarni o'zi spool'ga yozadi (yadroga bayt bermaydi). start() rad etsa — shu qurilma ekranni yoza olmaydi.
export interface RecordingSink {
  start(opts: RecordingStartOptions): Promise<void>;
  // Ishlab turgan yozuvda har heartbeat: hub soati surilsa yoki soatlar farqi yig'ilsa keyingi bo'laklar to'g'ri belgilanadi.
  renew(hubClock: number): void;
  // Bir marta ulanadi (ScreenRecorder konstruktorida): start() muvaffaqiyatli bo'lgach ekran olish uzilsa chaqiriladi.
  // `reason` — qisqa kod (masalan `track_ended`); start() xatosining `message`i ham shunday kod.
  onFailed(cb: (reason: string) => void): void;
  stop(): Promise<void>;
}

// Diskdagi spool (port). list() eng eskidan (startedAt, keyin seq) tartiblangan; yozilayotgan (tugallanmagan) bo'laklar
// ro'yxatga kirmaydi. remove() yo'q kalitda xato bermaydi (evict bilan poyga).
export interface SpoolEntry {
  key: string;
  lessonId: string | null;
  seq: number;
  startedAt: number;
  durationMs: number;
  size: number;
}

export interface SpoolStore {
  list(): Promise<SpoolEntry[]>;
  read(key: string): Promise<Buffer>;
  remove(key: string): Promise<void>;
  // Hub qabul qilgan bo'lakni kompyuterdagi 7 kunlik arxivga ko'chiradi (egasi qarori, 2026-12-20). Yo'q bo'lsa — o'chiriladi.
  archive?(key: string): Promise<void>;
  totalBytes(): Promise<number>;
}

// Hub ack'ida resolve bo'ladi; xatoda tashlaydi. `permanent: true` (hub 4xx) — bo'lak hech qachon qabul qilinmaydi:
// SpoolUploader uni spool'dan o'chirib keyingisiga o'tadi. Boshqa xato (5xx, tarmoq, timeout) — vaqtinchalik, qayta uriniladi.
// `permanent` belgisi: Task 3 HTTP uploader'i hub 4xx (408/429 dan tashqari) uchun qo'yadi.
export interface RecordingUploader {
  // `signal` — SpoolUploader.stop() yuklashni darhol uzadi (AbortError, vaqtinchalik: bo'lak spool'da qoladi).
  upload(seg: RecordingSegment, signal?: AbortSignal): Promise<void>;
}

// Hub HTTP 4xx (401/408/409/429 dan tashqari) — qayta urinish foyda bermaydi. 401 tiklanadigan (qayta imzo, qayta ro'yxatdan
// o'tish, soat tuzatilishi): uzilish paytidagi zaxira yo'qolmasin. 409 (`capability_unavailable`: hubda yozuv vaqtincha
// o'chirilgan / rolling deploy) — "hozir emas": spool o'chirilmasligi shart, qayta uriniladi. 403 (qurilma darsga a'zo emas) hech qachon o'tmaydi.
export function isPermanentUploadError(e: unknown): boolean {
  if (!(e instanceof HubError) || e.kind !== 'http' || e.status === null) return false;
  return (
    e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 408 && e.status !== 409 && e.status !== 429
  );
}

export const RECORDING_STOP_TIMEOUT_MS = 500;

export type RecordingState = 'off' | 'on' | 'unsupported';

// Yozuv o'lchami: nisbat saqlanib `maxWidth` × (maxWidth·9/16) qutisiga (1280 → 720p) sig'adi, kattalashtirilmaydi.
// 16:10 yoki 4:3 ekranda ham balandlik 720 dan oshmaydi.
export function captureSize(width: number, height: number, maxWidth: number): { width: number; height: number } {
  const scale = Math.min(1, maxWidth / width, Math.round((maxWidth * 9) / 16) / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

// Ekran olish xatosi sababi hubga capability `reason`ida boradi: faqat qisqa xavfsiz kod (matn/yo'l/bayt emas).
export function captureFailureCode(v: unknown): string {
  const s = typeof v === 'string' ? v : v instanceof Error ? v.message : '';
  return /^[A-Za-z0-9_]{1,40}$/.test(s) ? s : 'error';
}

// Faqat ekran olishni boshqaradi: navbat ham, spool'ga tegish ham yo'q (stop() spool'ni o'chirmaydi).
export class ScreenRecorder {
  readonly #sink: RecordingSink;
  #running = false;
  #unsupported = false;
  // Hozirgi sessiya qaysi darsga tegishli (null — darssiz): dars almashsa sink qayta ishga tushadi (bo'laklar noto'g'ri
  // darsga yozilmasin).
  #lessonId: string | null = null;
  // stop()/start() har yangi sessiyada oshadi: eski sessiyaning kechikkan natijalari e'tiborsiz qoladi.
  #gen = 0;
  // Ekran olish uzilgach shu darsda qayta urinish vaqti (Win+L, UAC, ekran o'lchami o'zgarishi o'tib ketadi).
  #retryAt = 0;
  // Shu darsdagi qayta urinish ketmoqda: muvaffaqiyatgacha holat 'unsupported' qoladi (panel belgisi miltillamasin).
  #retrying = false;
  // Oxirgi ekran olish xatosining kodi ('unsupported' paytida).
  #failure: string | null = null;
  readonly #retryMs: number;
  readonly #now: () => number;

  constructor(deps: { sink: RecordingSink; retryMs?: number; now?: () => number }) {
    this.#sink = deps.sink;
    this.#retryMs = deps.retryMs ?? 30_000;
    this.#now = deps.now ?? Date.now;
    this.#sink.onFailed((reason) => void this.#failed(reason));
  }

  // 'unsupported' bo'lsa oxirgi xato kodi, aks holda null.
  failure(): string | null {
    return this.state() === 'unsupported' ? this.#failure : null;
  }

  state(): RecordingState {
    if (this.#unsupported || this.#retrying) return 'unsupported';
    return this.#running ? 'on' : 'off';
  }

  // Har heartbeat'da chaqiriladi: ishlab turgan yozuvda hech narsa qilmaydi; 'unsupported' bo'lsa `retryMs` o'tgach
  // shu darsda qayta urinadi. shortcut: yo'riqnoma o'zgarsa qayta ishga tushirilmaydi, keyingi darsda (stop) yangilanadi.
  async start(opts: RecordingStartOptions): Promise<void> {
    if (this.#running && opts.lessonId !== this.#lessonId) {
      const stopping = this.stop();
      const g = this.#gen; // stop()ning sinxron qismi gen'ni oshirgan; keyingi har qanday stop() uni yana oshiradi
      await stopping;
      if (this.#gen !== g) return; // kutish paytida tashqi stop() keldi: yozuv boshlanmaydi
    }
    // Yangi darsda avvalgi darsning 'unsupported'i qolmaydi; shu darsda esa `retryMs` o'tgach qayta urinadi.
    else if (this.#unsupported && (opts.lessonId !== this.#lessonId || this.#now() >= this.#retryAt)) {
      this.#retrying = opts.lessonId === this.#lessonId;
      this.#unsupported = false;
    }
    if (this.#running) this.#sink.renew(opts.hubClock);
    if (this.#running || this.#unsupported) return;
    this.#running = true;
    this.#lessonId = opts.lessonId;
    const gen = ++this.#gen;
    try {
      await this.#sink.start({
        lessonId: opts.lessonId,
        segmentSeconds: opts.segmentSeconds,
        fps: opts.fps,
        maxWidth: opts.maxWidth,
        bitrateKbps: opts.bitrateKbps,
        hubClock: opts.hubClock,
      });
    } catch (err) {
      if (gen !== this.#gen) return; // kutish paytida stop() bo'lgan
      this.#failure = captureFailureCode(err);
      this.#running = false;
      this.#retrying = false;
      this.#unsupported = true;
      this.#retryAt = this.#now() + this.#retryMs;
      // Yarim ochilgan sink oqib qolmasin.
      await this.#sink.stop().catch(() => undefined);
      return;
    }
    if (gen === this.#gen) this.#retrying = false;
    // start() kutilayotganda stop() kelgan: sink ishga tushib bo'ldi, lekin yozuv endi kerak emas (maxfiylik).
    // Yangi sessiya allaqachon boshlangan bo'lsa unga tegmaymiz (sink chaqiruvlarini ketma-ketlashtirish — sink'ning vazifasi).
    if (gen !== this.#gen && !this.#running) await this.#sink.stop().catch(() => undefined);
  }

  async stop(): Promise<void> {
    this.#unsupported = false;
    this.#retrying = false;
    // Allaqachon to'xtagan bo'lsa ham gen oshadi: qayta ishga tushirish kutayotgan start() buni sezib to'xtaydi.
    this.#gen++;
    if (!this.#running) return;
    this.#running = false;
    await this.#sink.stop().catch(() => undefined);
  }

  // Ekran olish yozuv paytida uzildi: yolg'on «yozilmoqda» demaymiz — holat 'unsupported', `retryMs`dan keyin qayta urinadi.
  async #failed(reason: string): Promise<void> {
    if (!this.#running) return;
    this.#failure = captureFailureCode(reason);
    this.#running = false;
    this.#unsupported = true;
    this.#retryAt = this.#now() + this.#retryMs;
    this.#gen++;
    await this.#sink.stop().catch(() => undefined);
  }
}

export type SpoolUploaderState = 'idle' | 'uploading' | 'buffering';

// Uploader `permanent: true` qo'ysa yoki hub HTTP 4xx (408/429 dan tashqari) bersa — doimiy rad.
function errReason(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : e instanceof Error ? e.name : 'unknown';
}

function isPermanent(e: unknown): boolean {
  const flagged = typeof e === 'object' && e !== null && (e as { permanent?: unknown }).permanent === true;
  return flagged || isPermanentUploadError(e);
}

// Diskdagi spool'ni darsdan mustaqil hub'ga bo'shatadi (agent umri davomida ishlaydi): eng eskidan birma-bir,
// ack'da o'chiradi; doimiy rad etilganini tashlaydi; vaqtinchalik xatoda backoff bilan o'sha bo'lakni qayta uradi.
export class SpoolUploader {
  readonly #store: SpoolStore;
  readonly #uploader: RecordingUploader;
  readonly #maxSpoolBytes: number;
  readonly #backoffMin: number;
  readonly #backoffMax: number;
  readonly #pollMs: number;
  #running = false;
  // start()/stop() har safar oshadi: to'xtatilayotgan eski sikl yangisi bilan aralashmasin.
  #gen = 0;
  #loop: Promise<void> | null = null;
  // stop() ishlayotgan yuklashni uzadi; har start()da yangisi (oldingi to'xtatish yangi ishga tegmasin).
  #abort = new AbortController();
  #uploading = false;
  #buffering = false;
  #wake: (() => void) | null = null;

  constructor(deps: {
    store: SpoolStore;
    uploader: RecordingUploader;
    maxSpoolBytes: number;
    backoffMinMs?: number;
    backoffMaxMs?: number;
    // Sink spool'ga bildirishnomasiz yozadi: bo'sh spool shu oraliqda qayta ko'riladi.
    pollMs?: number;
  }) {
    this.#store = deps.store;
    this.#uploader = deps.uploader;
    this.#maxSpoolBytes = deps.maxSpoolBytes;
    this.#backoffMin = deps.backoffMinMs ?? 1_000;
    this.#backoffMax = deps.backoffMaxMs ?? 30_000;
    this.#pollMs = deps.pollMs ?? 5_000;
  }

  state(): SpoolUploaderState {
    if (this.#uploading) return 'uploading';
    return this.#buffering ? 'buffering' : 'idle';
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#abort = new AbortController();
    this.#loop = this.#run(++this.#gen);
  }

  async stop(): Promise<void> {
    this.#running = false;
    this.#gen++;
    this.#abort.abort();
    this.#wake?.();
    const loop = this.#loop;
    await loop;
    // Kutish paytida start() yangi sikl boshlagan bo'lishi mumkin: uning holatiga tegmaymiz.
    if (this.#loop === loop) {
      this.#loop = null;
      this.#buffering = false;
    }
  }

  async #run(gen: number): Promise<void> {
    const alive = () => this.#running && gen === this.#gen;
    let backoff = this.#backoffMin;
    while (alive()) {
      // Uzilish paytida sink yozishda davom etadi: har aylanishda disk chegarasi tekshiriladi.
      await this.#evict().catch(() => undefined);
      let entries: SpoolEntry[] | null = null;
      try {
        entries = await this.#store.list();
      } catch {
        entries = null;
      }
      if (!alive()) return;
      if (entries && entries.length === 0) {
        this.#buffering = false;
        await this.#sleep(this.#pollMs);
        continue;
      }
      let failed = entries === null;
      for (const e of entries ?? []) {
        const r = await this.#send(e, alive, this.#abort.signal);
        if (r === 'halt') return;
        if (r === 'retry') {
          failed = true;
          break; // qayta ro'yxat: o'sha (eng eski) bo'lak yana birinchi bo'ladi
        }
        backoff = this.#backoffMin;
      }
      if (!alive()) return;
      if (failed) {
        this.#buffering = true;
        await this.#sleep(backoff);
        backoff = Math.min(backoff * 2, this.#backoffMax);
      }
    }
  }

  // 'ok' — bo'lak hal bo'ldi (ack yoki tashlandi); 'retry' — vaqtinchalik xato; 'halt' — to'xtatilgan.
  // Butun bo'lak davomida state 'uploading' (heartbeat bo'laklar orasida 'idle' ko'rmasin).
  async #send(e: SpoolEntry, alive: () => boolean, signal: AbortSignal): Promise<'ok' | 'retry' | 'halt'> {
    this.#uploading = true;
    try {
      let bytes: Buffer;
      let dropped = false;
      try {
        bytes = await this.#store.read(e.key);
      } catch (err) {
        // Faqat fayl haqiqatan yo'q (ENOENT: evict/remove poygasi) bo'lsa tashlanadi. EBUSY/EACCES/EIO (antivirus/indekslovchi
        // vaqtincha ushlab turgan Windows fayli) vaqtinchalik: o'chirilmaydi, backoff bilan qayta uriniladi. Baytlar log'ga yozilmaydi.
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          console.warn(`recording: spool entry unreadable, will retry (${errReason(err)})`);
          return 'retry';
        }
        console.warn(`recording: dropping vanished spool entry (${errReason(err)})`);
        dropped = true;
        bytes = Buffer.alloc(0);
      }
      let accepted = false;
      if (!dropped) {
        if (!alive()) return 'halt';
        try {
          await this.#uploader.upload(
            { lessonId: e.lessonId, seq: e.seq, startedAt: e.startedAt, durationMs: e.durationMs, bytes },
            signal,
          );
          accepted = true;
        } catch (err) {
          // stop() uzdi: bo'lak spool'da qoladi (keyingi ishga tushishda qayta yuboriladi), hech narsa o'chirilmaydi.
          if (signal.aborted) return 'halt';
          // Doimiy rad etilgan bo'lak abadiy qayta urinilib navbatni to'sib qo'ymasin: tashlanadi.
          if (!isPermanent(err)) return 'retry';
        }
      }
      try {
        // Hub qabul qilgan bo'lak kompyuterda arxivda qoladi; rad etilgani yoki yo'qolgani o'chiriladi.
        if (accepted && this.#store.archive) await this.#store.archive(e.key);
        else await this.#store.remove(e.key);
      } catch {
        return 'retry';
      }
      return 'ok';
    } finally {
      this.#uploading = false;
    }
  }

  // Disk to'lsa eng eski bo'laklar tashlanadi; eng yangisi har doim qoladi.
  async #evict(): Promise<void> {
    let total = await this.#store.totalBytes();
    if (total <= this.#maxSpoolBytes) return;
    const entries = await this.#store.list();
    for (let i = 0; i < entries.length - 1 && total > this.#maxSpoolBytes; i++) {
      const old = entries[i];
      if (!old) break;
      await this.#store.remove(old.key);
      total -= old.size;
    }
  }

  #sleep(ms: number): Promise<void> {
    if (!this.#running) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.#wake = null;
        resolve();
      };
      const t = setTimeout(done, ms);
      this.#wake = done;
    });
  }
}
