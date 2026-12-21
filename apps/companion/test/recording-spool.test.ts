import { mkdir, mkdtemp, readdir, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileSpoolStore, pruneArchive } from '../src/main/recording-spool.ts';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, unlink: vi.fn(fs.unlink) };
});

const L = '11111111-1111-4111-8111-111111111111';

describe('FileSpoolStore', () => {
  let dir: string;
  let store: FileSpoolStore;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'spool-'));
    store = new FileSpoolStore(dir);
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('lists finished files oldest-first and skips temp/garbage/empty', async () => {
    await writeFile(join(dir, `2000_2_500_${L}.webm`), 'bbb');
    await writeFile(join(dir, `1000_1_400_${L}.webm`), 'aa');
    await writeFile(join(dir, `.abc.part`), 'half');
    await writeFile(join(dir, 'garbage.webm'), 'x');
    await writeFile(join(dir, `3000_3_100_${L}.webm`), '');
    expect(await store.list()).toEqual([
      { key: `1000_1_400_${L}.webm`, lessonId: L, seq: 1, startedAt: 1000, durationMs: 400, size: 2 },
      { key: `2000_2_500_${L}.webm`, lessonId: L, seq: 2, startedAt: 2000, durationMs: 500, size: 3 },
    ]);
    expect(await store.totalBytes()).toBe(5);
  });

  it('a lesson-less segment (always-on recording) lists with lessonId null', async () => {
    await writeFile(join(dir, '1000_1_400_none.webm'), 'aa');
    expect(await store.list()).toEqual([
      { key: '1000_1_400_none.webm', lessonId: null, seq: 1, startedAt: 1000, durationMs: 400, size: 2 },
    ]);
  });

  it('reads, removes and tolerates a missing file', async () => {
    const key = `1000_1_400_${L}.webm`;
    await writeFile(join(dir, key), 'aa');
    expect((await store.read(key)).toString()).toBe('aa');
    await store.remove(key);
    await store.remove(key);
    expect(await store.list()).toEqual([]);
    expect(await new FileSpoolStore(join(dir, 'none')).list()).toEqual([]);
  });
});

describe('local recording archive', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(await realpath(tmpdir()), 'archive-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('archive() moves an uploaded segment out of the spool; without an archive dir it removes it', async () => {
    const spool = join(dir, 'spool');
    const archive = join(dir, 'archive');
    const key = `1000_1_400_${L}.webm`;
    const store = new FileSpoolStore(spool, archive);
    await mkdir(spool);
    await writeFile(join(spool, key), 'aa');
    await store.archive(key);
    await store.archive(key); // yo'q fayl xato emas
    expect(await store.list()).toEqual([]);
    expect(await readdir(archive)).toEqual([key]);
    const plain = new FileSpoolStore(archive);
    await plain.archive(key);
    expect(await readdir(archive)).toEqual([]);
  });

  it('pruneArchive drops segments older than the age limit, then the oldest over the size cap', async () => {
    const day = 24 * 60 * 60 * 1000;
    const now = 10 * day;
    const name = (startedAt: number, seq: number) => `${startedAt}_${seq}_60000_${L}.webm`;
    await writeFile(join(dir, name(now - 8 * day, 1)), 'x'.repeat(10)); // 8 kun: eski
    await writeFile(join(dir, name(now - 3 * day, 2)), 'x'.repeat(10));
    await writeFile(join(dir, name(now - 2 * day, 3)), 'x'.repeat(10));
    await writeFile(join(dir, name(now - 1 * day, 4)), 'x'.repeat(10));
    await writeFile(join(dir, 'notes.txt'), 'keep');
    expect(await pruneArchive(dir, now, 7 * day, 25)).toBe(2); // eski + hajm uchun eng eskisi
    expect((await readdir(dir)).sort()).toEqual([name(now - 2 * day, 3), name(now - 1 * day, 4), 'notes.txt'].sort());
    expect(await pruneArchive(join(dir, 'missing'), now, 7 * day, 25)).toBe(0);
  });

  it('shares one oldest-first quota across archives and counts each directory once', async () => {
    const profile = join(dir, 'profile');
    const drive = join(dir, 'drive');
    await mkdir(profile);
    await mkdir(drive);
    const oldest = '80_0_100_none.webm';
    const middle = '90_1_100_none.webm';
    const newest = '95_2_100_none.webm';
    await writeFile(join(profile, newest), '12345');
    await writeFile(join(drive, oldest), '12345');
    await writeFile(join(drive, middle), '12345');
    expect(await pruneArchive([profile, join(dir, 'missing'), drive, `${profile}/.`], 100, 50, 10)).toBe(1);
    expect(await readdir(profile)).toEqual([newest]);
    expect(await readdir(drive)).toEqual([middle]);
  });

  it('ignores segment-named directories and junctions', async () => {
    const folder = '1_0_100_none.webm';
    const link = '2_1_100_none.webm';
    const expired = '3_2_100_none.webm';
    const fresh = '99_3_100_none.webm';
    await mkdir(join(dir, folder));
    await writeFile(join(dir, folder, 'keep.txt'), 'saqlansin');
    await symlink(join(dir, folder), join(dir, link), 'junction');
    await writeFile(join(dir, expired), 'eski');
    await writeFile(join(dir, fresh), 'yangi');
    expect(await pruneArchive(dir, 100, 50, 5)).toBe(1);
    expect((await readdir(dir)).sort()).toEqual([folder, link, fresh].sort());
    expect(await readdir(join(dir, folder))).toEqual(['keep.txt']);
  });

  it('does not charge the target of a file link to the archive quota', async (ctx) => {
    const link = '1_1_100_none.webm';
    const fresh = '99_2_100_none.webm';
    const target = join(dir, 'notes.txt');
    await writeFile(target, 'saqlansin');
    try {
      await symlink(target, join(dir, link), 'file');
    } catch (err) {
      if (process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EPERM') {
        return ctx.skip('Windows faylga simvolik havola yaratish huquqini bermadi');
      }
      throw err;
    }
    await writeFile(join(dir, fresh), '12345');
    expect(await pruneArchive(dir, 100, 50, 5)).toBe(0);
    expect((await readdir(dir)).sort()).toEqual([link, fresh, 'notes.txt'].sort());
  });

  it.each(['archive', 'profile'])(
    'rejects a junction at the %s directory and still prunes the accessible archive',
    async (linkedDirectory) => {
      const profile = join(dir, 'profile');
      const target = join(profile, 'recordings-archive');
      const link = join(dir, 'link');
      const archive = join(dir, 'archive');
      const expired = '1_1_100_none.webm';
      await mkdir(target, { recursive: true });
      await mkdir(archive);
      await symlink(linkedDirectory === 'profile' ? profile : target, link, 'junction');
      const redirected = linkedDirectory === 'profile' ? join(link, 'recordings-archive') : link;
      await writeFile(join(target, expired), 'saqlansin');
      await writeFile(join(archive, expired), 'eski');
      await expect(pruneArchive([redirected, archive], 100, 50, 0)).rejects.toMatchObject({ code: 'ENOTDIR' });
      expect(await readdir(target)).toEqual([expired]);
      expect(await readdir(archive)).toEqual([]);
    },
  );

  it('retains failed bytes in the quota, finishes other removals and retries on the next sweep', async () => {
    const names = [1, 2, 90, 99].map((stamp) => `${stamp}_1_100_none.webm`);
    for (const name of names) await writeFile(join(dir, name), '12345');
    const busy = Object.assign(new Error('fayl band'), { code: 'EBUSY' });
    vi.mocked(unlink).mockRejectedValueOnce(busy);
    await expect(pruneArchive(dir, 100, 50, 10)).rejects.toBe(busy);
    expect((await readdir(dir)).sort()).toEqual([names[0], names[3]]);
    expect(await pruneArchive(dir, 100, 50, 10)).toBe(1);
    expect(await readdir(dir)).toEqual([names[3]]);
  });

  it('accounts for a vanished file without counting it as a removal', async () => {
    const oldest = '80_1_100_none.webm';
    const fresh = '99_2_100_none.webm';
    await writeFile(join(dir, oldest), '12345');
    await writeFile(join(dir, fresh), '12345');
    vi.mocked(unlink).mockImplementationOnce(async (path) => {
      await rm(path); // Boshqa tozalash jarayoni faylni oldinroq o'chirdi.
      await rm(path);
    });
    expect(await pruneArchive(dir, 100, 50, 5)).toBe(0);
    expect(await readdir(dir)).toEqual([fresh]);
  });
});
