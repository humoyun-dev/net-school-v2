import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError } from '../../common/errors.ts';

const MAX_FILES = 4;
const IDLE_MS = 3_600_000;
// Birlashtirgandan keyin diskda shuncha joy qolsin: baza ham shu diskda bo'lishi mumkin.
const DISK_RESERVE = 2 ** 30;

export type MediaKind = 'mp4' | 'webm';

export interface MergedVideo {
  path: string;
  kind: MediaKind;
  // Shu faylni ochgan adminlar: audit har biriga bir marta yoziladi (pleyerning surish so'rovlari auditni to'ldirmaydi).
  viewers: Map<string, Promise<void>>;
  expiry?: NodeJS.Timeout;
}

// Birlashtirilgan videolar diskda: ijro, surish va yuklab olish bitta tayyor fayldan beriladi, ffmpeg qayta ishlamaydi.
export class MergeCache {
  // Arxivdan tashqarida: tozalash skaneri bu nomlarni bilmaydi.
  dir = join(tmpdir(), 'netschool-merge');
  free = async (dir: string): Promise<number> => {
    const disk = await statfs(dir);
    return disk.bavail * disk.bsize;
  };
  // Kiritilish tartibi — oxirgi ishlatilish tartibi (eng eskisi birinchi).
  readonly #files = new Map<string, MergedVideo>();
  #wiped = false;
  #queue: Promise<void> = Promise.resolve();

  async find(key: string): Promise<MergedVideo | undefined> {
    const video = this.#files.get(key);
    if (!video) return undefined;
    this.#touch(key, video);
    if (await stat(video.path).catch(() => null)) return video;
    // Faylni tashqaridan (tizimning /tmp tozalagichi) o'chirishgan: qaytadan birlashtiriladi.
    this.#forget(key, video);
    return undefined;
  }

  // `size` — bo'laklar jami (video shuncha joy oladi). `merge` videoni berilgan vaqtinchalik yo'lga yozadi. `signal` — so'rov egasi ketdi: navbatda ham kutilmaydi.
  add(
    key: string,
    kind: MediaKind,
    size: number,
    signal: AbortSignal,
    merge: (out: string) => Promise<void>,
  ): Promise<MergedVideo> {
    return this.#oneAtATime(signal, async () => {
      // Navbat kutilgan paytda xuddi shu video tayyor bo'lgan bo'lishi mumkin.
      const ready = await this.find(key);
      if (ready) return ready;
      // Oldingi jarayondan qolgan fayllar hisobda yo'q: birinchi ishlatishda bir marta o'chiriladi.
      if (!this.#wiped) await rm(this.dir, { recursive: true, force: true });
      this.#wiped = true;
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      for (const old of [...this.#files.keys()].slice(0, 1 - MAX_FILES)) await this.#drop(old);
      while ((await this.free(this.dir)) < size + DISK_RESERVE) {
        const [old] = this.#files.keys();
        if (!old) throw new ApiError('internal', 'Not enough disk space to join the recording');
        await this.#drop(old);
      }
      const temp = join(this.dir, randomUUID());
      const video: MergedVideo = { path: join(this.dir, key), kind, viewers: new Map() };
      try {
        await merge(temp);
        await rename(temp, video.path);
      } finally {
        await rm(temp, { force: true });
      }
      this.#touch(key, video);
      return video;
    });
  }

  #touch(key: string, video: MergedVideo): void {
    this.#forget(key, video);
    this.#files.set(key, video);
    video.expiry = setTimeout(() => void this.#drop(key), IDLE_MS).unref();
  }

  #forget(key: string, video: MergedVideo): void {
    clearTimeout(video.expiry);
    if (this.#files.get(key) === video) this.#files.delete(key);
  }

  // Ayni paytda ijro etilayotgan fayl ochiq turadi: nomi o'chsa ham boshlangan javob oxirigacha yetadi.
  async #drop(key: string): Promise<void> {
    const video = this.#files.get(key);
    if (!video) return;
    this.#forget(key, video);
    await rm(video.path, { force: true }).catch(() => {});
  }

  // Bir vaqtda bitta birlashtirish: bir necha video ketma-ket ochilsa disk to'lib, yuklashlar sekinlashmasin.
  async #oneAtATime<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    const previous = this.#queue;
    let release = () => {};
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#queue = previous.then(() => mine);
    try {
      const gone = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      await Promise.race([previous, gone]);
      if (signal.aborted) throw new ApiError('internal', 'Recording merge failed');
      return await run();
    } finally {
      release();
    }
  }
}
