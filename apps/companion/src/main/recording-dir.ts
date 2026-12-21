import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { type BigIntStats, constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { loadKoffi } from './koffi.ts';
import { SEGMENT_NAME } from './recording-spool.ts';

// Ekran yozuvi papkasi (egasi, 2026-12-20: laboratoriya kompyuterlarida C: to'lgan). D: doimiy lokal disk bo'lsa spool,
// arxiv va yuklash temp'i `D:\NetSchool\yozuvlar\<foydalanuvchi>-<tasodifiy>` ostida, aks holda avvalgidek userData'da.
// Nom tasodifiy, shuning uchun boshqa o'quvchi papkani oldindan yaratib qo'ya olmaydi; ruxsatlar har ishga tushishda
// faqat shu foydalanuvchi, Administrators va SYSTEM'ga qayta qo'yiladi (D: ildizi `Users`ga o'qishni beradi).
// shortcut: papka egasi tekshirilmaydi (yo'qolgan papka nomini boshqa foydalanuvchi qayta yaratsa va bizga to'liq ruxsat
// bersa, u egasi bo'lib qoladi); kerak bo'lsa Get-Acl bilan egasini tekshirish.
export const D_ROOT = 'D:\\NetSchool\\yozuvlar';
const MEMO = 'recordings-dir.txt';
const DRIVE_FIXED = 3;

export interface RecordingDirDeps {
  root: string;
  fixedDrive: () => boolean;
  // Papkani faqat joriy foydalanuvchi + Administrators + SYSTEM ko'radigan qiladi; muvaffaqiyatda true.
  restrict: (dir: string) => Promise<boolean>;
  user: string;
}

function folderPrefix(user: string): string {
  return `${user.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)}-`;
}

// Har bir ota katalog tekshiriladi. Yetishmagan qism faqat yozish yo'lida, tekshirilgan ota ostida yaratiladi.
async function checkedDirectory(dir: string, create: false | 'leaf' | 'tree' = false): Promise<void> {
  if (resolve(dir) !== dir) throw new Error('Katalog yo‘li mutlaq va kanonik bo‘lishi kerak');
  const parent = dirname(dir);
  if (dir !== parent) await checkedDirectory(parent, create === 'tree' ? 'tree' : false);
  const info = await lstat(dir).catch(async (err: NodeJS.ErrnoException) => {
    if (!create || parent === dir || err.code !== 'ENOENT') throw err;
    await mkdir(dir).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    });
    return lstat(dir);
  });
  if (!info.isDirectory() || relative(dir, await realpath(dir)) !== '') {
    throw new Error('Katalog yo‘naltirilgan yoki oddiy katalog emas');
  }
}

function missing(err: NodeJS.ErrnoException): null {
  if (err.code === 'ENOENT') return null;
  throw err;
}

async function rememberedDirectory(userData: string, deps: RecordingDirDeps): Promise<string | null> {
  await checkedDirectory(userData);
  const memo = join(userData, MEMO);
  const info = await lstat(memo, { bigint: true }).catch(missing);
  if (!info) return null;
  const file = await openCheckedFile(memo, info);
  let remembered: string;
  try {
    if (info.size > 4096n) return null;
    const data = Buffer.alloc(Number(info.size) + 1);
    const { bytesRead } = await file.read(data);
    if (BigInt(bytesRead) !== info.size) return null;
    remembered = data.toString('utf8', 0, bytesRead).trim();
  } finally {
    await file.close();
  }
  const suffix = remembered.slice(-12);
  if (!/^[0-9a-f]{12}$/.test(suffix) || remembered !== join(deps.root, folderPrefix(deps.user) + suffix)) {
    return null;
  }
  return checkedDirectory(remembered).then(
    () => remembered,
    () => null,
  );
}

// Saqlash muddatini tekshirish uchun: bu yo'l papka yaratmaydi, ruxsat yoki ko'rsatkichni yangilamaydi.
export async function existingRecordingBaseDir(userData: string, deps?: RecordingDirDeps): Promise<string | null> {
  try {
    const disk = deps ?? windowsDeps();
    return disk.fixedDrive() ? await rememberedDirectory(userData, disk) : null;
  } catch {
    return null;
  }
}

export async function recordingBaseDir(userData: string, deps: RecordingDirDeps = windowsDeps()): Promise<string> {
  if (!deps.fixedDrive()) return userData;
  try {
    const remembered = await rememberedDirectory(userData, deps);
    if (remembered && (await deps.restrict(remembered))) {
      await checkedDirectory(remembered);
      return remembered;
    }
    await checkedDirectory(deps.root, 'tree');
    const dir = join(deps.root, folderPrefix(deps.user) + randomBytes(6).toString('hex'));
    await mkdir(dir); // recursive emas: nom band bo'lsa xato (birovniki ishlatilmaydi)
    await checkedDirectory(dir);
    if (!(await deps.restrict(dir))) {
      await checkedDirectory(dir);
      await rmdir(dir).catch(() => undefined);
      return userData;
    }
    await checkedDirectory(dir);
    await checkedDirectory(userData);
    const temp = join(userData, `${MEMO}.${randomBytes(6).toString('hex')}.tmp`);
    await writeFile(temp, dir, { flag: 'wx' });
    try {
      await rename(temp, join(userData, MEMO));
    } finally {
      await rm(temp, { force: true }).catch(() => undefined);
    }
    return dir;
  } catch (err) {
    console.warn(
      `recording: D: folder unavailable, using the profile (${(err as NodeJS.ErrnoException).code ?? 'error'})`,
    );
    return userData;
  }
}

function sameNode(a: BigIntStats, b: BigIntStats): boolean {
  return b.isFile() && a.dev === b.dev && a.ino === b.ino;
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return sameNode(a, b) && b.nlink === 1n && a.size === b.size && a.mtimeNs === b.mtimeNs;
}

async function openCheckedFile(path: string, original: BigIntStats) {
  if (!original.isFile() || original.nlink !== 1n || relative(path, await realpath(path)) !== '') {
    throw new Error('Oddiy fayl kerak');
  }
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!sameFile(original, await file.stat({ bigint: true }))) throw new Error('Fayl almashgan');
    return file;
  } catch (err) {
    await file.close();
    throw err;
  }
}

// .part o'sha diskdagi yopiq yuklash temp'ida: keyingi ishga tushish uni tozalaydi.
// link tugallangan nusxani bitta amalda e'lon qiladi. Nom band yoki disk hardlink'siz bo'lsa, manba qoladi.
async function copySegment(src: string, dst: string, original: BigIntStats): Promise<BigIntStats | null> {
  const source = await openCheckedFile(src, original);
  try {
    const to = dirname(dst);
    await checkedDirectory(to, 'leaf');
    if (await lstat(dst).catch(missing)) return null;
    const tempDir = join(dirname(to), 'recordings-upload-tmp');
    await checkedDirectory(tempDir, 'leaf');
    const part = join(tempDir, `.move-${randomBytes(12).toString('hex')}.part`);
    const output = await open(part, 'wx', 0o600);
    let created: BigIntStats | undefined;
    try {
      created = await output.stat({ bigint: true });
      await checkedDirectory(tempDir);
      if (!sameFile(created, await lstat(part, { bigint: true }))) return null;
      const input = source.createReadStream();
      try {
        await output.writeFile(input);
      } finally {
        input.destroy();
      }
      await output.close();
      await checkedDirectory(tempDir);
      const complete = await lstat(part, { bigint: true });
      if (!sameNode(created, complete) || complete.nlink !== 1n || complete.size !== original.size) return null;
      await checkedDirectory(dirname(src));
      if (!sameFile(original, await lstat(src, { bigint: true }))) return null;
      await checkedDirectory(to);
      await link(part, dst);
      return complete;
    } finally {
      await output.close();
      await checkedDirectory(tempDir);
      const remaining = await lstat(part, { bigint: true }).catch(missing);
      if (created && remaining && sameNode(created, remaining)) await rm(part);
    }
  } finally {
    await source.close();
  }
}

// Disklar orasida `rename` ishlamaydi (EXDEV): nusxa, keyin o'chirish. Ko'chmagan fayl joyida qoladi (keyingi safar).
export async function moveFiles(from: string, to: string): Promise<void> {
  const entries = await checkedDirectory(from)
    .then(() => readdir(from, { withFileTypes: true }))
    .catch(() => []);
  for (const { name } of entries.filter((entry) => entry.isFile() && SEGMENT_NAME.test(entry.name))) {
    try {
      const src = join(from, name);
      const dst = join(to, name);
      await checkedDirectory(from);
      const original = await lstat(src, { bigint: true });
      const result = await copySegment(src, dst, original);
      if (!result) continue;
      await checkedDirectory(to);
      const copied = await lstat(dst, { bigint: true });
      if (!sameNode(result, copied) || copied.size !== original.size) continue;
      await checkedDirectory(from);
      const current = await lstat(src, { bigint: true });
      if (sameFile(original, current)) await rm(src);
    } catch {
      // Nusxa ko'chmasa (shu jumladan, nom band bo'lsa), asl bo'lak saqlanadi.
    }
  }
}

function windowsDeps(): RecordingDirDeps {
  const domain = process.env.USERDOMAIN;
  const user = userInfo().username;
  const account = domain ? `${domain}\\${user}` : user;
  return {
    root: D_ROOT,
    user,
    fixedDrive: () => {
      if (process.platform !== 'win32') return false;
      try {
        const kernel32 = loadKoffi().load('kernel32.dll');
        const getDriveType = kernel32.func('uint32 __stdcall GetDriveTypeW(str16 root)');
        return getDriveType('D:\\') === DRIVE_FIXED;
      } catch {
        return false;
      }
    },
    restrict: (dir) =>
      new Promise((resolve) => {
        // (OI)(CI)F — papka va ichidagi hamma narsaga to'liq; meros uziladi (/inheritance:r), boshqalar ko'rmaydi.
        execFile(
          'icacls',
          [dir, '/inheritance:r', '/grant:r', `${account}:(OI)(CI)F`, '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F'],
          { windowsHide: true, timeout: 30_000 },
          (err) => resolve(!err),
        );
      }),
  };
}
