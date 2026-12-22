// Reliz vositalari sinovi uchun soxta `msiinfo` va sun'iy paket baytlari. Haqiqiy vositalar check-signing-lab.sh da.
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const OLE = Buffer.from('d0cf11e0a1b11ae1', 'hex');
const BUNDLE_SIGNATURE = Buffer.from('8b1202b96a612038727b930214d7a03213f5b9e6efae3318ee3b2dce24b36aae', 'hex');

export function stub(bin: string, name: string, body: string) {
  const path = join(bin, name);
  writeFileSync(
    path,
    `#!${process.execPath}\nconst fs = require('node:fs'); const path = require('node:path'); const argv = process.argv.slice(2);\n${body}\n`,
  );
  chmodSync(path, 0o755);
}

// `msiinfo export <fayl> File`: fayl OLE sarlavhasi va [files=a,b] bilan boshlanmasa o'qilmaydi.
export const msiinfoStub = (bin: string) =>
  stub(
    bin,
    'msiinfo',
    `if (argv[0] === '--version') process.exit(0);
const m = /^\\xd0\\xcf\\x11\\xe0\\xa1\\xb1\\x1a\\xe1\\[files=([^\\]]*)\\]/.exec(fs.readFileSync(argv[1], 'latin1'));
if (!m) process.exit(1);
console.log('File\\tComponent_\\tFileName\\ns72\\ts72\\tl255\\nFile\\tFile');
for (const name of m[1].split(',')) process.stdout.write(Buffer.from('f\\tc\\t' + name + '\\n', 'latin1'));`,
  );

// OLE sarlavhasi bor, lekin o'quvchi ocholmaydigan "MSI".
export const unreadableMsi = () => Buffer.concat([OLE, Buffer.from('junk')]);

export const msi = (files: string[], extra = '') =>
  Buffer.concat([OLE, Buffer.from(`[files=${files.join(',')}]${extra}`, 'latin1')]);

const lengthPrefixed = (text: string) => Buffer.concat([Buffer.from([text.length]), Buffer.from(text, 'latin1')]);

// .NET single-file apphost: marker (sarlavha offseti + imzo), ichki baytlar, oxirida 6.0 sarlavhasi.
export function dotnetBundle(entries: string[], inner: Buffer[]) {
  const head = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(8), BUNDLE_SIGNATURE, ...inner]);
  head.writeBigInt64LE(BigInt(head.length), 2);
  const version = Buffer.alloc(12);
  version.writeUInt32LE(6, 0);
  version.writeInt32LE(entries.length, 8);
  return Buffer.concat([
    head,
    version,
    lengthPrefixed('id'),
    Buffer.alloc(40),
    ...entries.flatMap((name) => [Buffer.alloc(25), lengthPrefixed(name)]),
  ]);
}

// Bitta bo'limli minimal x64 PE; overlay — bo'limlardan keyin qo'shilgan baytlar.
export function pe(overlay = 0) {
  const image = Buffer.alloc(1024 + overlay, 0);
  image.write('MZ', 0);
  image.writeUInt32LE(64, 60);
  image.write('PE\0\0', 64, 'latin1');
  image.writeUInt16LE(0x8664, 68);
  image.writeUInt16LE(1, 70); // bo'limlar soni
  image.writeUInt16LE(240, 84); // optional header o'lchami
  image.writeUInt16LE(0x20b, 88);
  image.writeUInt32LE(512, 64 + 24 + 240 + 16); // SizeOfRawData
  image.writeUInt32LE(512, 64 + 24 + 240 + 20); // PointerToRawData
  return image;
}
