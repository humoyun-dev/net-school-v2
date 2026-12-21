import type { BigIntStats } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, unlink } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import type { SpoolEntry, SpoolStore } from '../core/recording.ts';

// Fayl nomi: `<startedAt>_<seq>_<durationMs>_<lessonId>.webm` (sink yozadi). lessonId (UUID) ichida `_` yo'q, lekin
// baribir 3-`_`dan keyingi hamma narsa lessonId deb olinadi. `size` fayldan. Darssiz bo'lakda lessonId o'rnida NO_LESSON.
export const SEGMENT_NAME = /^(\d+)_(\d+)_(\d+)_([A-Za-z0-9_-]+)\.webm$/;
export const NO_LESSON = 'none';

// Diskdagi spool: faqat tugallangan `*.webm` fayllar (sink `.part` temp'ga yozib rename qiladi) ko'rinadi.
export class FileSpoolStore implements SpoolStore {
  readonly #dir: string;
  readonly #archiveDir: string | null;

  // archiveDir berilsa hub qabul qilgan bo'laklar o'chirilmay shu papkaga ko'chadi (pruneArchive tozalaydi).
  constructor(dir: string, archiveDir: string | null = null) {
    this.#dir = dir;
    this.#archiveDir = archiveDir;
  }

  async list(): Promise<SpoolEntry[]> {
    const out: SpoolEntry[] = [];
    for (const name of await this.#names()) {
      const m = SEGMENT_NAME.exec(name);
      const size = await this.#size(name);
      // O'qib bo'lmaydigan (nom noto'g'ri yoki 0 bayt) fayl hech qachon yuborilmaydi: tozalanadi, navbatni to'smaydi.
      if (!m || size === null || size === 0) {
        if (size !== null) await this.remove(name);
        continue;
      }
      out.push({
        key: name,
        startedAt: Number(m[1]),
        seq: Number(m[2]),
        durationMs: Number(m[3]),
        lessonId: m[4] === NO_LESSON ? null : (m[4] as string),
        size,
      });
    }
    return out.sort((a, b) => a.startedAt - b.startedAt || a.seq - b.seq);
  }

  read(key: string): Promise<Buffer> {
    return readFile(this.#path(key));
  }

  async remove(key: string): Promise<void> {
    await rm(this.#path(key), { force: true }); // force: yo'q fayl (ENOENT) xato emas
  }

  async archive(key: string): Promise<void> {
    if (!this.#archiveDir) return this.remove(key);
    await mkdir(this.#archiveDir, { recursive: true });
    try {
      await rename(this.#path(key), join(this.#archiveDir, key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; // evict bilan poyga: fayl allaqachon yo'q
    }
  }

  async totalBytes(): Promise<number> {
    let total = 0;
    for (const name of await this.#names()) total += (await this.#size(name)) ?? 0;
    return total;
  }

  // `.part` temp'lar va boshqa narsalar chiqarib tashlanadi.
  async #names(): Promise<string[]> {
    try {
      return (await readdir(this.#dir)).filter((n) => n.endsWith('.webm') && !n.startsWith('.'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  async #size(name: string): Promise<number | null> {
    try {
      const s = await stat(this.#path(name));
      return s.isFile() ? s.size : null;
    } catch {
      return null; // evict bilan poyga: fayl yo'q bo'ldi
    }
  }

  // Kalit faqat fayl nomi: yo'l ajratgichli kalit spool'dan chiqib ketmasin.
  #path(key: string): string {
    if (key !== key.replace(/[\\/]/g, '') || key === '..' || key === '.') throw new Error('invalid spool key');
    return join(this.#dir, key);
  }
}

async function archiveDirectory(path: string): Promise<BigIntStats> {
  const root = await lstat(path, { bigint: true });
  if (!root.isDirectory() || relative(path, await realpath(path)) !== '') {
    throw Object.assign(new Error("Arxiv papkasi yoki unga olib boruvchi yo'l yaroqsiz"), { code: 'ENOTDIR' });
  }
  return root;
}

// Barcha arxivlar uchun yosh va hajm chegarasi umumiy. Faqat bizning nomdagi oddiy fayllar o'chiriladi.
// Yo'qolgan fayl hisoblanmaydi. Boshqa xato bo'lsa, qolganlarini tozalab bo'lgach birinchi xato qaytariladi.
export async function pruneArchive(
  dir: string | readonly string[],
  now: number,
  maxAgeMs: number,
  maxBytes: number,
): Promise<number> {
  type Archive = { path: string; stat: BigIntStats; bytes: bigint; unavailable: boolean };
  const files: { archive: Archive; path: string; startedAt: number; stat: BigIntStats }[] = [];
  const seen = new Set<string>();
  let total = 0n;
  let firstError: unknown;
  const recordFailure = (err: unknown) => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    firstError ??= err;
    return true;
  };
  const sameNode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;

  for (const input of typeof dir === 'string' ? [dir] : dir) {
    if (!input) continue; // Bo'sh yo'l joriy ish papkasini anglatmasin.
    const path = resolve(input);
    let root: BigIntStats;
    let names: string[];
    try {
      root = await archiveDirectory(path);
      const id = root.ino === 0n ? path : `${root.dev}:${root.ino}`;
      if (seen.has(id)) continue;
      names = await readdir(path);
      seen.add(id);
    } catch (err) {
      recordFailure(err);
      continue;
    }

    const archive: Archive = { path, stat: root, bytes: 0n, unavailable: false };
    for (const name of names) {
      const match = SEGMENT_NAME.exec(name);
      if (!match) continue;
      const entry = join(path, name);
      try {
        const stat = await lstat(entry, { bigint: true });
        if (!stat.isFile()) continue;
        files.push({ archive, path: entry, startedAt: Number(match[1]), stat });
        archive.bytes += stat.size;
      } catch (err) {
        recordFailure(err);
      }
    }
    total += archive.bytes;
  }

  files.sort((a, b) => a.startedAt - b.startedAt);
  let removed = 0;
  for (const file of files) {
    if (file.startedAt >= now - maxAgeMs && total <= maxBytes) break;
    const { archive } = file;
    if (archive.unavailable) continue;
    try {
      const root = await archiveDirectory(archive.path);
      if (!sameNode(root, archive.stat)) {
        throw Object.assign(new Error('Arxiv papkasi almashdi'), { code: 'ESTALE' });
      }
    } catch (err) {
      recordFailure(err);
      // Bu papka endi hisobda yo'q; undagi baytlar uchun boshqa arxivdan fayl o'chirilmaydi.
      total -= archive.bytes;
      archive.unavailable = true;
      continue;
    }
    try {
      const current = await lstat(file.path, { bigint: true });
      if (current.isFile() && sameNode(current, file.stat)) {
        await unlink(file.path);
        removed++;
      }
    } catch (err) {
      if (recordFailure(err)) continue; // O'chmay qolgan fayl hajmi hisobda qoladi.
    }
    total -= file.stat.size;
    archive.bytes -= file.stat.size;
  }
  if (firstError) throw firstError;
  return removed;
}
