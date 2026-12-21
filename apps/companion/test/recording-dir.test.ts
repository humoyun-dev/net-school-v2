import { link, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existingRecordingBaseDir,
  moveFiles,
  type RecordingDirDeps,
  recordingBaseDir,
} from '../src/main/recording-dir.ts';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, open: vi.fn(fs.open), link: vi.fn(fs.link) };
});

describe('recording folder on D:', () => {
  let tmp: string;
  let userData: string;
  let deps: RecordingDirDeps & { restrict: ReturnType<typeof vi.fn> };
  beforeEach(async () => {
    tmp = await mkdtemp(join(await realpath(tmpdir()), 'recdir-'));
    userData = join(tmp, 'profile');
    await mkdir(userData);
    deps = {
      root: join(tmp, 'D', 'NetSchool', 'yozuvlar'),
      fixedDrive: () => true,
      restrict: vi.fn(async () => true),
      user: 'o.ali',
    };
  });
  afterEach(() => rm(tmp, { recursive: true, force: true }));

  it('stays in the profile when D: is not a fixed disk', async () => {
    expect(await recordingBaseDir(userData, { ...deps, fixedDrive: () => false })).toBe(userData);
    expect(deps.restrict).not.toHaveBeenCalled();
  });

  it('returns null when the drive probe fails', async () => {
    deps.fixedDrive = () => {
      throw new Error('sinov');
    };
    expect(await existingRecordingBaseDir(userData, deps)).toBeNull();
    expect(await readdir(tmp)).toEqual(['profile']);
    expect(deps.restrict).not.toHaveBeenCalled();
  });

  it('creates a restricted, unguessable per-user folder and reuses it next time', async () => {
    const dir = await recordingBaseDir(userData, deps);
    expect(dir.startsWith(join(deps.root, 'o_ali-'))).toBe(true);
    expect(dir).toMatch(/-[0-9a-f]{12}$/);
    expect(deps.restrict).toHaveBeenCalledWith(dir);
    expect(await recordingBaseDir(userData, deps)).toBe(dir);
    // Ruxsatlar har ishga tushishda qayta qo'yiladi.
    expect(deps.restrict).toHaveBeenCalledTimes(2);
  });

  it('looks up the existing folder without creating or restricting anything', async () => {
    expect(await existingRecordingBaseDir(userData, deps)).toBeNull();
    expect(await readdir(tmp)).toEqual(['profile']);
    expect(await readdir(userData)).toEqual([]);
    const dir = await recordingBaseDir(userData, deps);
    deps.restrict.mockClear();
    const memo = join(userData, 'recordings-dir.txt');
    const original = await readFile(memo, 'utf8');
    expect(await existingRecordingBaseDir(userData, deps)).toBe(dir);
    expect(await existingRecordingBaseDir(userData, { ...deps, fixedDrive: () => false })).toBeNull();
    expect(await readFile(memo, 'utf8')).toBe(original);
    expect(await readdir(deps.root)).toEqual([basename(dir)]);
    expect(deps.restrict).not.toHaveBeenCalled();
  });

  it('requires the exact per-user name as a direct child of the recording root', async () => {
    const memo = join(userData, 'recordings-dir.txt');
    const name = 'o_ali-000000abcdef';
    for (const dir of [
      join(`${deps.root}-old`, name),
      join(deps.root, 'nested', name),
      join(deps.root, 'other-000000abcdef'),
      join(deps.root, 'o_ali-000000abcde'),
      join(deps.root, 'o_ali-000000abcdeg'),
      `${join(deps.root, name)}${sep}..${sep}${name}`,
    ]) {
      await mkdir(dir, { recursive: true });
      await writeFile(memo, dir);
      expect(await existingRecordingBaseDir(userData, deps)).toBeNull();
    }
    const file = join(deps.root, 'o_ali-a00000abcdef');
    await writeFile(file, '');
    await writeFile(memo, file);
    expect(await existingRecordingBaseDir(userData, deps)).toBeNull();
    expect(deps.restrict).not.toHaveBeenCalled();
    const fresh = await recordingBaseDir(userData, deps);
    expect(dirname(fresh)).toBe(deps.root);
    expect(deps.restrict.mock.calls).toEqual([[fresh]]);
  });

  it('recognizes the original 40-character user prefix and leaves a missing folder absent', async () => {
    deps.user = `o.${'a'.repeat(40)}`;
    const legacy = join(deps.root, `o_${'a'.repeat(38)}-abcdef123456`);
    await mkdir(legacy, { recursive: true });
    await writeFile(join(userData, 'recordings-dir.txt'), legacy);
    expect(await existingRecordingBaseDir(userData, deps)).toBe(legacy);
    await rm(legacy, { recursive: true });
    expect(await existingRecordingBaseDir(userData, deps)).toBeNull();
    expect(await readdir(deps.root)).toEqual([]);
    expect(deps.restrict).not.toHaveBeenCalled();
  });

  it('ignores a remembered directory junction and allocates a separate ordinary folder', async () => {
    const other = join(tmp, 'other');
    const dir = join(deps.root, 'o_ali-000000abcdef');
    await mkdir(other);
    await mkdir(deps.root, { recursive: true });
    await symlink(other, dir, 'junction');
    await writeFile(join(userData, 'recordings-dir.txt'), dir);
    expect(await existingRecordingBaseDir(userData, deps)).toBeNull();
    const fresh = await recordingBaseDir(userData, deps);
    expect(fresh).not.toBe(dir);
    expect(dirname(fresh)).toBe(deps.root);
    expect(deps.restrict.mock.calls).toEqual([[fresh]]);
    expect(await readdir(other)).toEqual([]);
  });

  it.each(['root', 'parent'])('falls back before writing beneath a redirected %s', async (which) => {
    const target = join(tmp, 'target');
    const redirect = which === 'root' ? deps.root : dirname(deps.root);
    const memo = join(userData, 'recordings-dir.txt');
    await mkdir(target);
    await mkdir(dirname(redirect), { recursive: true });
    await symlink(target, redirect, 'junction');
    await writeFile(memo, join(deps.root, 'o_ali-000000abcdef'));
    expect(await existingRecordingBaseDir(userData, deps)).toBeNull();
    expect(await recordingBaseDir(userData, deps)).toBe(userData);
    expect(await readdir(target)).toEqual([]);
    expect(await readFile(memo, 'utf8')).toBe(join(deps.root, 'o_ali-000000abcdef'));
    expect(deps.restrict).not.toHaveBeenCalled();
  });

  it('rejects a linked memo and redirected profile directory', async () => {
    const dir = await recordingBaseDir(userData, deps);
    const alias = join(tmp, 'profile-alias');
    await symlink(userData, alias, 'junction');
    deps.restrict.mockClear();
    expect(await existingRecordingBaseDir(alias, deps)).toBeNull();
    expect(await recordingBaseDir(alias, deps)).toBe(alias);
    const memo = join(userData, 'recordings-dir.txt');
    await link(memo, join(tmp, 'linked-memo'));
    expect(await existingRecordingBaseDir(userData, deps)).toBeNull();
    expect(await recordingBaseDir(userData, deps)).toBe(userData);
    expect(await readFile(memo, 'utf8')).toBe(dir);
    expect(deps.restrict).not.toHaveBeenCalled();
  });

  it('never keeps a folder whose permissions could not be restricted', async () => {
    deps.restrict.mockResolvedValue(false);
    expect(await recordingBaseDir(userData, deps)).toBe(userData);
    expect(await readdir(deps.root)).toEqual([]);
  });

  it('makes a new folder when the remembered one is gone or can no longer be restricted', async () => {
    const first = await recordingBaseDir(userData, deps);
    deps.restrict.mockImplementation(async (d: string) => d !== first);
    const second = await recordingBaseDir(userData, deps);
    expect(second).not.toBe(first);
    expect(second.startsWith(deps.root)).toBe(true);
  });

  it('moves finished segments across disks and leaves other files', async () => {
    const from = join(tmp, 'old');
    await mkdir(from);
    await writeFile(join(from, '1000_1_400_none.webm'), 'aa');
    await writeFile(join(from, '.x.part'), 'half');
    await moveFiles(from, join(tmp, 'new'));
    expect(await readdir(join(tmp, 'new'))).toEqual(['1000_1_400_none.webm']);
    expect(await readdir(from)).toEqual(['.x.part']);
  });

  it('exposes no final segment on an interrupted write and retries the whole file', async () => {
    const from = join(tmp, 'profile', 'recordings-spool');
    const to = join(tmp, 'destination', 'recordings-spool');
    const tempDir = join(dirname(to), 'recordings-upload-tmp');
    const name = '1000_1_400_none.webm';
    const bytes = Buffer.alloc(150_000, 42);
    await mkdir(from);
    await mkdir(dirname(to));
    await writeFile(join(from, name), bytes);
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let during: string[] | undefined;
    let staged: string | undefined;
    vi.mocked(open).mockImplementation(async (...args) => {
      const handle = await fs.open(...args);
      if (typeof args[0] === 'string' && args[0].endsWith('.part')) {
        staged = dirname(args[0]);
        vi.spyOn(handle, 'writeFile').mockImplementationOnce(async () => {
          await handle.write(bytes.subarray(0, 10));
          during = await readdir(to);
          throw new Error('Yozish uzildi');
        });
      }
      return handle;
    });
    try {
      await moveFiles(from, to);
    } finally {
      vi.mocked(open).mockImplementation(fs.open);
    }
    expect(staged).toBe(tempDir);
    expect(during).toEqual([]);
    expect(await readdir(to)).toEqual([]);
    expect(await readdir(tempDir)).toEqual([]);
    expect((await readFile(join(from, name))).equals(bytes)).toBe(true);

    await moveFiles(from, to);
    expect((await readFile(join(to, name))).equals(bytes)).toBe(true);
    expect(await readdir(from)).toEqual([]);
  });

  it.each(['collision', 'unsupported'])('retains the source on %s at publication and retries', async (reason) => {
    const from = join(tmp, 'old');
    const to = join(tmp, 'new');
    const name = '1000_1_400_none.webm';
    await mkdir(from);
    await writeFile(join(from, name), 'original');
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(link).mockImplementationOnce(async (part, dst) => {
      if (reason === 'unsupported') throw Object.assign(new Error(), { code: 'ENOTSUP' });
      await writeFile(dst, 'occupied', { flag: 'wx' });
      await fs.link(part, dst);
    });
    await moveFiles(from, to);
    expect(await readFile(join(from, name), 'utf8')).toBe('original');
    expect(await readdir(join(tmp, 'recordings-upload-tmp'))).toEqual([]);
    if (reason === 'collision') {
      expect(await readFile(join(to, name), 'utf8')).toBe('occupied');
      await rm(join(to, name));
    } else {
      expect(await readdir(to)).toEqual([]);
    }
    await moveFiles(from, to);
    expect(await readFile(join(to, name), 'utf8')).toBe('original');
    expect(await readdir(from)).toEqual([]);
  });

  it('keeps conflicts, linked files and unrelated WebM names in place', async () => {
    const from = join(tmp, 'old');
    const to = join(tmp, 'new');
    const name = '1000_1_400_none.webm';
    await mkdir(from);
    await mkdir(to);
    await writeFile(join(from, name), 'old');
    await writeFile(join(to, name), 'new');
    await writeFile(join(from, 'notes.webm'), 'notes');
    await link(join(from, 'notes.webm'), join(from, '2000_2_400_none.webm'));
    await moveFiles(from, to);
    expect(await readFile(join(from, name), 'utf8')).toBe('old');
    expect(await readFile(join(to, name), 'utf8')).toBe('new');
    expect(await readdir(to)).toEqual([name]);
    expect((await readdir(from)).sort()).toEqual([name, '2000_2_400_none.webm', 'notes.webm']);
  });

  it('skips redirected source and destination parents during migration', async () => {
    const parent = join(tmp, 'parent');
    const alias = join(tmp, 'alias');
    const from = join(parent, 'archive');
    const name = '1000_1_400_none.webm';
    await mkdir(from, { recursive: true });
    await symlink(parent, alias, 'junction');
    await writeFile(join(from, name), 'segment');
    await moveFiles(join(alias, 'archive'), join(tmp, 'new'));
    await moveFiles(from, join(alias, 'new'));
    expect(await readdir(parent)).toEqual(['archive']);
    expect(await readFile(join(from, name), 'utf8')).toBe('segment');
    expect(await readdir(tmp)).not.toContain('new');
  });

  it('leaves segments in place if the restricted destination base disappears', async () => {
    const from = join(userData, 'recordings-archive');
    const base = await recordingBaseDir(userData, deps);
    expect(dirname(base)).toBe(deps.root);
    await rm(base, { recursive: true });
    const name = '1000_1_400_none.webm';
    await mkdir(from);
    await writeFile(join(from, name), 'segment');
    await moveFiles(from, join(base, 'recordings-archive'));
    expect(await readdir(deps.root)).toEqual([]);
    expect(await readFile(join(from, name), 'utf8')).toBe('segment');
  });

  it.skipIf(process.platform === 'win32')('leaves source and destination file symlinks untouched', async () => {
    const from = join(tmp, 'old');
    const to = join(tmp, 'new');
    const linkedSource = '1000_1_400_none.webm';
    const linkedDest = '2000_2_400_none.webm';
    const other = join(tmp, 'other');
    await mkdir(from);
    await mkdir(to);
    await writeFile(other, 'other');
    await symlink(other, join(from, linkedSource));
    await writeFile(join(from, linkedDest), 'segment');
    await symlink(other, join(to, linkedDest));
    await moveFiles(from, to);
    expect(await readdir(to)).toEqual([linkedDest]);
    expect((await readdir(from)).sort()).toEqual([linkedSource, linkedDest]);
    expect(await readFile(other, 'utf8')).toBe('other');
  });
});
