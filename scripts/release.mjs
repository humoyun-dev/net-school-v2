// NetSchool relizi (ADR 0021): `keygen` bir marta, keyin `build` — helper'ni ochiq kalit va tartib raqami bilan
// yig'adi, Companion paketini tuzadi va imzolaydi. Maxfiy kalit faqat shu kompyuterda: repo'da ham, hub'da ham yo'q.
// Kalit yo'qolsa kompyuterlarni qo'lda qayta o'rnatish kerak: uni oflayn zaxiralang.
import { execFileSync } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeBundle, rawPublicKey } from './release/bundle.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const keyPath = join(homedir(), '.netschool', 'update-signing.key');

function privateKey() {
  if (!existsSync(keyPath)) throw new Error(`kalit yo'q: avval \`pnpm release:keygen\` (${keyPath})`);
  return createPrivateKey(readFileSync(keyPath));
}

function keygen() {
  if (existsSync(keyPath)) throw new Error(`kalit allaqachon bor, ustiga yozilmaydi: ${keyPath}`);
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  const { privateKey: key } = generateKeyPairSync('ed25519');
  writeFileSync(keyPath, key.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  console.log(`maxfiy kalit: ${keyPath} (oflayn zaxiralang, hech kimga bermang)`);
  console.log(`hub sozlamasi: UPDATE_PUBLIC_KEY=${rawPublicKey(key)}`);
}

const OSES = ['windows', 'linux', 'darwin'];
const ARCHES = ['x64', 'arm64'];
const USAGE = `foydalanish: node scripts/release.mjs keygen | pubkey | build [--os ${OSES.join('|')}] [--arch ${ARCHES.join('|')}]`;

// Argumentlar kalitni o'qishdan OLDIN tekshiriladi; Windows faqat x64.
function parseBuildArgs(args) {
  const opts = { os: 'windows', arch: 'x64' };
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i]?.replace(/^--/, '');
    const value = args[i + 1];
    if (!['os', 'arch'].includes(name) || value === undefined || value.startsWith('--')) return null;
    opts[name] = value;
  }
  if (!OSES.includes(opts.os) || !ARCHES.includes(opts.arch) || (opts.os === 'windows' && opts.arch !== 'x64'))
    return null;
  return opts;
}

function build(args) {
  const opts = parseBuildArgs(args);
  if (!opts) {
    console.error(USAGE);
    process.exit(2);
  }
  const { os, arch } = opts;
  const key = privateKey();
  const sequence = Math.floor(Date.now() / 1000);
  // Tag'lar (avtomatik GitHub Release'lar, ADR 0032) versiyaga kirmasin: faqat qisqa commit.
  const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  // Bir commit'dan ikki reliz panelda va kompyuterda farqlansin.
  const version = `${commit}.${sequence}`;
  const goArch = arch === 'x64' ? 'amd64' : arch;
  const env = {
    ...process.env,
    NETSCHOOL_HELPER_OSES: os,
    NETSCHOOL_HELPER_ARCHES: goArch,
    NETSCHOOL_HELPER_VERSION: version,
    NETSCHOOL_UPDATE_PUBLIC_KEY: rawPublicKey(key),
    NETSCHOOL_UPDATE_SEQUENCE: String(sequence),
  };
  const node = (...a) => execFileSync(process.execPath, a, { cwd: root, env, stdio: 'inherit' });
  const out = join(root, 'apps', 'companion', 'out');
  const scripts = join(root, 'apps', 'companion', 'scripts');
  if (os === 'windows') {
    node(join(root, 'scripts', 'build-helper.mjs'));
    node(join(scripts, 'pack-win.mjs'), '--arch', 'x64');
    const zip = readFileSync(join(out, 'netschool-companion-win32-x64.zip'));
    const bundle = join(out, `netschool-${version}.nsu`);
    writeFileSync(bundle, makeBundle({ zip, privateKey: key, version, sequence, arch: 'amd64' }));
    console.log(`\nqo'lda o'rnatish (birinchi marta): ${join(out, 'netschool-companion-win32-x64.zip')}`);
    console.log(`paneldan yangilash:               ${bundle}`);
    return;
  }
  // Unix: pack CLI helper'ni o'zi yig'adi (muhitdagi kalit, tartib raqami va versiya bilan). .deb/.pkg versiyasi faqat
  // raqamlardan iborat bo'lishi kerak, shuning uchun u tartib raqamidan olinadi.
  const pkgVersion = `0.0.${sequence}`;
  const updateZip = join(out, `netschool-${os}-${arch}-update.zip`);
  // Pack CLI o'zi chop etgan yo'llar (.deb/.rpm/.pkg) olinadi, nomlar formulasi pack skriptlaridan chetga chiqmasin.
  const printed = execFileSync(
    process.execPath,
    [
      join(scripts, os === 'linux' ? 'pack-linux.mjs' : 'pack-mac.mjs'),
      '--arch',
      arch,
      '--update-zip',
      updateZip,
      '--pkg-version',
      pkgVersion,
    ],
    { cwd: root, env, encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['inherit', 'pipe', 'inherit'] },
  );
  process.stdout.write(printed);
  const packages = printed.split('\n').filter((line) => /\.(deb|rpm|pkg)$/.test(line));
  if (packages.length === 0) throw new Error("pack skripti paket yo'lini chop etmadi");
  const bundle = join(out, `netschool-${version}-${os}-${arch}.nsu`);
  const zip = readFileSync(updateZip);
  writeFileSync(bundle, makeBundle({ zip, privateKey: key, version, sequence, arch: goArch, os }));
  console.log("\nqo'lda o'rnatish (birinchi marta):");
  for (const p of packages) console.log(`  ${p}`);
  console.log(`paneldan yangilash: ${bundle}`);
}

const commands = { keygen, build, pubkey: () => console.log(rawPublicKey(privateKey())) };
const command = commands[process.argv[2]];
if (!command) {
  console.error(USAGE);
  process.exit(2);
}
command(process.argv.slice(3));
