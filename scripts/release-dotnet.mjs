// .NET Windows relizi (E02): MSI va Setup.exe ni tashkilot sertifikati bilan imzolash quvuri.
// Qadamlar: prepare -> (MSI ni imzolash) -> stage -> (Setup.exe ni imzolash) -> verify -> bundle.
// Har qadam alohida ishga tushadi, shuning uchun token bilan imzolash boshqa mashinada bajarilishi mumkin.
// Sertifikat, kalit va PIN repodan tashqarida: yo'l repo ichida bo'lsa 2 kodi bilan chiqadi. Lab kalitlari vaqtinchalik.
// Kod: 0 - tayyor, 1 - tekshiruv yoki vosita xatosi, 2 - noto'g'ri argument yoki sozlama.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { makeBundle, rawPublicKey } from './release/bundle.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROLES = { student: 'Student', teacher: 'Teacher' };
const SDK_IMAGE = 'netschool-student-b04-sdk';
const PACK_IMAGE = 'netschool-teacher-pack:b04';
const LAB_CN = 'NetSchool LAB — not for release';
const HEX64 = /^[0-9a-f]{64}$/;
const HUB_ORIGIN = /^https:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/;
const USAGE = `foydalanish: node scripts/release-dotnet.mjs <qadam> --role student|teacher [--dir <katalog>]
  prepare --version X.Y.Z [--source-rev <rev>] [--update-pubkey <b64>] [--no-audit]
          (--no-audit: faqat lab/oflayn mashq; bunday prepare verify --release dan o'tmaydi)
  sign <fayl> --signer pkcs11|signtool|lab [--release]
  stage [--signed-msi <fayl>] [--publisher-sha256 <hex>] [--hub <https-origin> [--hub-ca <pem>]]
          (--hub: Setup shu maktab uchun bitta fayl bo'ladi, kompyuterda faqat xona kodi yoziladi)
  verify [--ca <pem> --tsa-ca <pem>] [--crl <pem>] [--tsa-crl <pem>] [--scan-allow <nom>]
  verify --release --publisher-sha256 <hex> --ca <pem> --tsa-ca <pem> [--crl <pem>] [--tsa-crl <pem>]
  bundle [--release + verify --release argumentlari]   (faqat student)
  lab-ca --dir <mktemp katalogi>`;

export class ConfigError extends Error {}

function hasEntry(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

// Mavjud bo'lmagan yo'l uchun eng yaqin mavjud ota katalogning real yo'li (symlink va /tmp -> /private/tmp uchun).
// native: macOS harf registrini diskdagicha qaytaradi. Osilib qolgan symlink xato beradi (fail closed).
function realish(path) {
  let current = resolve(path);
  const rest = [];
  while (!hasEntry(current)) {
    rest.unshift(basename(current));
    current = dirname(current);
  }
  return join(realpathSync.native(current), ...rest);
}

function failClosed(path, check) {
  try {
    check(realish(path));
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`${path}: repo tashqarisida ekanini tekshirib bo'lmadi (${error.code ?? error.message})`);
  }
}

const insideRepo = (path) => new ConfigError(`${path} repo ichida: kalit, sertifikat va PIN repodan tashqarida turadi`);

// Shu skript turgan repo ichida emas. PKCS#11 modulga faqat shu: u kalit emas va Homebrew'ning o'zi git katalogi.
function assertOutsideRoot(path) {
  failClosed(path, (real) => {
    const rel = relative(realpathSync.native(ROOT), real);
    if (rel === '' || !(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))) throw insideRepo(path);
  });
}

// Kalit va sertifikat yo'li: hech qanday git nusxasi (asosiy checkout, boshqa worktree) ichida ham emas.
export function assertOutsideRepo(path) {
  assertOutsideRoot(path);
  failClosed(path, (real) => {
    for (let dir = real; ; dir = dirname(dir)) {
      if (hasEntry(join(dir, '.git'))) throw insideRepo(path);
      if (dir === dirname(dir)) return;
    }
  });
}

// HOME almashtirilsa ham akkauntning haqiqiy uyidagi kalit himoyada qoladi.
export const fleetKeyPaths = () =>
  [...new Set([homedir(), userInfo().homedir])].map((home) => join(home, '.netschool', 'update-signing.key'));

// Lab rejimi flot kalitini ishlatmaydi: symlink, hardlink va boshqa harf registri ham o'sha inode.
function assertNotFleetKey(path) {
  const inode = (file) => {
    const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
    return stat && `${stat.dev}:${stat.ino}`;
  };
  const id = inode(path);
  if (id && fleetKeyPaths().some((key) => inode(key) === id))
    throw new ConfigError(`${path} flot kaliti: u faqat --release bilan ishlatiladi`);
}

function need(env, names) {
  const missing = names.filter((name) => !env[name]);
  if (missing.length) throw new ConfigError(`muhit o'zgaruvchisi yo'q: ${missing.join(', ')}`);
}

// osslsigncode (pkcs11, lab) yoki signtool (Windows) uchun argumentlar. PIN argv ga tushmaydi: osslsigncode uni stdin dan o'qiydi.
export function signArgs(signer, file, { env = process.env, out = `${file}.signing` } = {}) {
  const tsa = env.NETSCHOOL_SIGN_TSA;
  if (signer === 'pkcs11') {
    need(env, ['NETSCHOOL_SIGN_PKCS11_MODULE', 'NETSCHOOL_SIGN_PKCS11_URI', 'NETSCHOOL_SIGN_CERT_CHAIN']);
    const {
      NETSCHOOL_SIGN_PKCS11_MODULE: module,
      NETSCHOOL_SIGN_PKCS11_URI: uri,
      NETSCHOOL_SIGN_CERT_CHAIN: chain,
    } = env;
    if (/pin-value/i.test(uri))
      throw new ConfigError('PKCS#11 URI da pin-value bor: PIN argv ga tushadi, NETSCHOOL_SIGN_PIN dan foydalaning');
    assertOutsideRepo(chain);
    assertOutsideRoot(module);
    return [
      'sign',
      '-pkcs11module',
      module,
      '-pkcs11cert',
      uri,
      '-key',
      uri,
      '-certs',
      chain,
      '-h',
      'sha256',
      ...(tsa ? ['-ts', tsa] : []),
      ...(env.NETSCHOOL_SIGN_PIN ? ['-readpass', '-'] : []),
      '-in',
      file,
      '-out',
      out,
    ];
  }
  if (signer === 'signtool') {
    need(env, ['NETSCHOOL_SIGN_THUMBPRINT']);
    if (!/^[0-9a-f]{40}$/i.test(env.NETSCHOOL_SIGN_THUMBPRINT))
      throw new ConfigError("NETSCHOOL_SIGN_THUMBPRINT 40 ta o'n oltilik belgi");
    if (env.NETSCHOOL_SIGN_PIN)
      throw new ConfigError('signtool: PIN token oynasida kiritiladi, NETSCHOOL_SIGN_PIN berilmaydi');
    return [
      'sign',
      '/sha1',
      env.NETSCHOOL_SIGN_THUMBPRINT,
      '/fd',
      'sha256',
      ...(tsa ? ['/tr', tsa, '/td', 'sha256'] : []),
      file,
    ];
  }
  if (signer === 'lab') {
    need(env, ['NETSCHOOL_SIGN_LAB_DIR']);
    const dir = env.NETSCHOOL_SIGN_LAB_DIR;
    assertOutsideRepo(dir);
    return [
      'sign',
      '-certs',
      join(dir, 'leaf.pem'),
      '-key',
      join(dir, 'leaf.key'),
      '-h',
      'sha256',
      '-TSA-certs',
      join(dir, 'tsa.pem'),
      '-TSA-key',
      join(dir, 'tsa.key'),
      '-in',
      file,
      '-out',
      out,
    ];
  }
  throw new ConfigError(`noma'lum signer: ${signer} (pkcs11, signtool yoki lab)`);
}

// osslsigncode verify chiqishida RFC 3161 qarshi imzo (countersignature) tasdiqlangan bo'lsa true.
export const isTimestamped = (text) =>
  /Timestamp time:/.test(text) && /Timestamp Server Signature verification: ok/.test(text);

export function releaseManifest(parts) {
  const { role, version, commit, signer, setupSha256, msiSha256, publisherSha256, timestamped, release, nsuSha256 } =
    parts;
  if (!(role in ROLES)) throw new Error(`role: ${role}`);
  if (typeof version !== 'string' || !version) throw new Error('version');
  if (typeof commit !== 'string' || !/^[0-9a-f]{7,40}(\+dirty)?$/.test(commit)) throw new Error(`commit: ${commit}`);
  if (signer !== 'org' && signer !== 'lab') throw new Error(`signer: ${signer}`);
  for (const [name, value] of Object.entries({ setupSha256, msiSha256, publisherSha256 })) {
    if (!HEX64.test(value)) throw new Error(`${name}: 64 ta kichik o'n oltilik belgi kerak`);
  }
  if (typeof timestamped !== 'boolean') throw new Error('timestamped: boolean kerak');
  if (typeof release !== 'boolean') throw new Error('release: boolean kerak');
  if (nsuSha256 !== undefined && !HEX64.test(nsuSha256))
    throw new Error("nsuSha256: 64 ta kichik o'n oltilik belgi kerak");
  return {
    role,
    version,
    commit,
    signer,
    setupSha256,
    msiSha256,
    publisherSha256,
    timestamped,
    release,
    ...(nsuSha256 ? { nsuSha256 } : {}),
  };
}

const sha256File = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

// ---- lab CA ----

function labCa(dir) {
  assertOutsideRepo(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  if (readdirSync(dir).length) throw new ConfigError(`${dir} bo'sh emas`);
  const openssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
  const file = (name, text) => writeFileSync(join(dir, name), text, { mode: 0o600 });
  const subject = (cn) => `/O=NetSchool/CN=${cn}`;
  file(
    'ca.cnf',
    '[ca]\ndefault_ca=c\n[c]\ndatabase=index.txt\ncrlnumber=crlnumber\ndefault_md=sha256\ndefault_crl_days=30\nprivate_key=ca.key\ncertificate=ca.pem\n',
  );
  file('index.txt', '');
  file('crlnumber', '01\n');
  // Imzo va vaqt tamg'asi ildizlari alohida: haqiqiy ommaviy TSA ham tashkilot CA sidan boshqa zanjirda.
  const authority = (name, cn) =>
    openssl(
      'req',
      '-x509',
      '-newkey',
      'rsa:3072',
      '-nodes',
      '-keyout',
      `${name}.key`,
      '-out',
      `${name}.pem`,
      '-days',
      '30',
      '-utf8',
      '-subj',
      subject(cn),
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,keyCertSign,cRLSign',
    );
  authority('ca', LAB_CN);
  authority('tsa-ca', `${LAB_CN} (timestamp CA)`);
  // Windows bekor qilish ro'yxatini CDP dan oladi; oflayn PC da CRL oldindan do'konga qo'yiladi (B04).
  const leaf = (name, cn, usage, ca) => {
    file(
      `${name}.ext`,
      `basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,${usage}\ncrlDistributionPoints=URI:http://crl.lab.invalid/netschool-lab-${ca}.crl\n`,
    );
    openssl(
      'req',
      '-new',
      '-newkey',
      'rsa:3072',
      '-nodes',
      '-keyout',
      `${name}.key`,
      '-out',
      `${name}.csr`,
      '-utf8',
      '-subj',
      subject(cn),
    );
    openssl(
      'x509',
      '-req',
      '-in',
      `${name}.csr`,
      '-CA',
      `${ca}.pem`,
      '-CAkey',
      `${ca}.key`,
      '-CAcreateserial',
      '-days',
      '7',
      '-extfile',
      `${name}.ext`,
      '-out',
      `${name}.crt`,
    );
    file(`${name}.pem`, readFileSync(join(dir, `${name}.crt`), 'utf8') + readFileSync(join(dir, `${ca}.pem`), 'utf8'));
  };
  leaf('leaf', `${LAB_CN} (code signing)`, 'codeSigning', 'ca');
  leaf('tsa', `${LAB_CN} (timestamp)`, 'timeStamping', 'tsa-ca');
  for (const [ca, crl] of [
    ['ca', 'crl.pem'],
    ['tsa-ca', 'tsa-crl.pem'],
  ]) {
    openssl('ca', '-config', 'ca.cnf', '-gencrl', '-cert', `${ca}.pem`, '-keyfile', `${ca}.key`, '-out', crl);
  }
  for (const name of readdirSync(dir)) {
    if (/\.(csr|crt|ext|cnf|srl|old|attr)$|^(index|crlnumber)/.test(name)) rmSync(join(dir, name), { force: true });
    else chmodSync(join(dir, name), 0o600);
  }
  console.log(`lab CA tayyor (${LAB_CN}): ${dir}`);
}

// ---- imzo o'qish ----

// Imzolangan fayldagi noshir (barg) sertifikati: imzoda CA bo'lmagan yagona sertifikat.
function signerLeaf(file) {
  const temp = mkdtempSync(join(tmpdir(), 'ns-sig-'));
  try {
    const der = join(temp, 'sig.der');
    const extract = spawnSync('osslsigncode', ['extract-signature', '-in', file, '-out', der], { encoding: 'utf8' });
    if (extract.status !== 0) throw new Error(`imzo yo'q yoki o'qilmadi: ${file}`);
    const pem = execFileSync('openssl', ['pkcs7', '-inform', 'DER', '-in', der, '-print_certs'], { encoding: 'utf8' });
    const certs = (pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []).map(
      (c) => new X509Certificate(c),
    );
    const leaves = certs.filter((c) => !c.ca);
    if (leaves.length !== 1) throw new Error(`imzoda bitta noshir sertifikati kutilgan, ${leaves.length} ta: ${file}`);
    return leaves[0];
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
const leafSha256 = (file) => createHash('sha256').update(signerLeaf(file).raw).digest('hex');

// ---- docker ----

function image(name) {
  if (spawnSync('docker', ['image', 'inspect', name], { stdio: 'ignore' }).status !== 0) {
    throw new ConfigError(
      `docker obrazi yo'q: ${name} (packaging/windows/{student,teacher}/README.md dagi \`docker build\` buyrug'i)`,
    );
  }
}

function docker(img, { mounts, env = {}, cache = false, workdir, network = 'none' }, command) {
  image(img);
  const args = [
    'run',
    '--rm',
    '--pull',
    'never',
    '--network',
    network,
    '--user',
    `${process.getuid()}:${process.getgid()}`,
    '-e',
    'HOME=/tmp',
  ];
  for (const [host, guest, mode] of mounts) args.push('-v', `${host}:${guest}${mode ? `:${mode}` : ''}`);
  if (cache) {
    // NuGet va Go modul keshlari (D rejasidagi nsdotnet bilan bir xil tomlar): tarmoqsiz publish uchun.
    args.push('-v', 'netschool-nuget:/nuget:ro', '-v', 'netschool-gomod:/gomod:ro');
    args.push('-e', 'NUGET_PACKAGES=/nuget', '-e', 'DOTNET_NOLOGO=1', '-e', 'DOTNET_CLI_TELEMETRY_OPTOUT=1');
    args.push('-e', 'GOMODCACHE=/gomod', '-e', 'GOPROXY=off', '-e', 'GOCACHE=/tmp/gocache');
  }
  for (const [name, value] of Object.entries(env)) args.push('-e', `${name}=${value}`);
  if (workdir) args.push('-w', workdir);
  const run = spawnSync('docker', [...args, img, ...command], { stdio: 'inherit' });
  if (run.status !== 0) throw new Error(`docker (${img}) ${command[0]} kodi ${run.status}`);
}

// rev berilsa shu commitning `git archive` daraxti, aks holda (toza emas qurilish) joriy daraxt.
function withSource(rev, action) {
  if (!rev) return action(ROOT);
  const temp = mkdtempSync(join(tmpdir(), 'ns-src-'));
  try {
    const tar = join(temp, 'source.tar');
    const tree = join(temp, 'tree');
    mkdirSync(tree);
    git('archive', '--format=tar', '-o', tar, rev);
    execFileSync('tar', ['-xf', tar, '-C', tree]);
    return action(tree);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
const isCommit = (value) => /^[0-9a-f]{40}$/.test(value);
const dirtyTree = () => git('status', '--porcelain', '--untracked-files=normal') !== '';

// Ref surilishi mumkin: yozib qo'yiladigani va quriladigani ayni shu commit.
function resolveCommit(rev) {
  try {
    return git('rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`);
  } catch {
    throw new ConfigError(`commit emas: ${rev}`);
  }
}

// ---- qadamlar ----

function context(values) {
  const role = values.role;
  if (!(role in ROLES)) throw new ConfigError('--role student|teacher kerak');
  const name = ROLES[role];
  const dir = resolve(
    values.dir ?? (values.version ? join(homedir(), '.netschool', 'releases', `${role}-${values.version}`) : ''),
  );
  if (!values.dir && !values.version) throw new ConfigError('--dir yoki --version kerak');
  const read = (file) => (existsSync(join(dir, file)) ? JSON.parse(readFileSync(join(dir, file), 'utf8')) : null);
  return { role, name, dir, msi: `NetSchool-${name}.msi`, setup: `NetSchool-${name}-Setup.exe`, read };
}

// NuGet audit: publish skripti yig'adigan loyihalar va Setup tarmoqli konteynerda faqat tiklanadi (yig'ish tarmoqsiz qoladi).
// Audit ma'lumoti olinmasa (NU1900, NU1905) xato, aks holda audit jimgina o'tib ketardi. Zaifliklarda xatti-harakat loyihaniki
// (talaba loyihalarida TreatWarningsAsErrors, o'qituvchida ogohlantirish).
function audit(source, script) {
  const published = [...readFileSync(join(source, script), 'utf8').matchAll(/dotnet publish (\S+\.csproj)/g)];
  if (published.length === 0) throw new Error(`${script}: audit uchun "dotnet publish <loyiha>.csproj" topilmadi`);
  const projects = [...published.map((match) => match[1]), 'NetSchool.Setup/NetSchool.Setup.csproj'];
  const restore = `mkdir /tmp/src && tar -C /repo --exclude=bin --exclude=obj -cf - native | tar -C /tmp/src -xf - && for p in ${projects.join(' ')}; do dotnet restore /tmp/src/native/dotnet/$p -r win-x64 -p:NuGetAudit=true -p:NuGetAuditMode=all '-warnaserror:NU1900;NU1905' || exit 1; done`;
  docker(SDK_IMAGE, { mounts: [[source, '/repo', 'ro']], cache: true, network: 'bridge' }, ['sh', '-ec', restore]);
}

function prepare(values) {
  const c = context(values);
  if (!/^\d+\.\d+\.\d+$/.test(values.version ?? '')) throw new ConfigError('--version X.Y.Z kerak');
  const pubkey = values['update-pubkey'];
  if (pubkey && Buffer.from(pubkey, 'base64').length !== 32)
    throw new ConfigError('--update-pubkey: xom 32 baytli Ed25519 kalit (base64)');
  if (existsSync(join(c.dir, 'payload')) || existsSync(join(c.dir, 'unsigned')))
    throw new ConfigError(`${c.dir} da payload yoki unsigned bor: yangi katalog bering`);
  const rev = values['source-rev'];
  const resolved = resolveCommit(rev ?? 'HEAD');
  const dirty = !rev && dirtyTree();
  const commit = dirty ? `${resolved}+dirty` : resolved;
  // O'zini yangilash (ADR 0021): tartib raqami publish DAN OLDIN tanlanadi (binar va MSI ga yoziladi), bundle aynan shuni
  // ishlatadi. Vaqt bo'yicha o'sadi: keyinroq tayyorlangan qaytaruvchi reliz ham kattaroq raqam oladi.
  const sequence = pubkey ? Math.floor(Date.now() / 1000) : null;
  mkdirSync(c.dir, { recursive: true });
  withSource(dirty ? null : resolved, (source) => {
    const script = `packaging/windows/${c.role}/publish-${c.role}.sh`;
    if (!existsSync(join(source, script))) throw new Error(`${script} bu revda yo'q`);
    if (!values['no-audit']) audit(source, script);
    docker(
      SDK_IMAGE,
      {
        mounts: [
          [source, '/repo', 'ro'],
          [c.dir, '/out'],
        ],
        cache: true,
        workdir: '/repo',
        // Tarmoqsiz yig'ishda audit ma'lumoti yo'q: audit yuqorida tarmoqli restore bilan o'tgan (yoki --no-audit berilgan).
        env: {
          NuGetAudit: 'false',
          // Talaba xizmati hubga MSI versiyasini yuborsin (o'qituvchi publish'i buni o'qimaydi).
          NETSCHOOL_VERSION: values.version,
          ...(pubkey ? { NETSCHOOL_UPDATE_PUBLIC_KEY: pubkey, NETSCHOOL_UPDATE_SEQUENCE: sequence } : {}),
        },
      },
      ['sh', script, '/out/payload'],
    );
    const pack = `python3 /recipe/build.py --role ${c.role} /payload ${values.version} /out/unsigned && python3 /recipe/verify.py --role ${c.role} /payload /out/unsigned`;
    docker(
      PACK_IMAGE,
      {
        mounts: [
          [join(source, 'packaging/windows/teacher'), '/recipe', 'ro'],
          [join(c.dir, 'payload'), '/payload', 'ro'],
          [c.dir, '/out'],
        ],
      },
      ['sh', '-ec', pack],
    );
  });
  writeFileSync(
    join(c.dir, 'prepare.json'),
    `${JSON.stringify({ role: c.role, version: values.version, commit, updatePubkey: pubkey ?? null, sequence, audit: !values['no-audit'] }, null, 2)}\n`,
  );
  console.log(
    `tayyor: ${join(c.dir, 'unsigned', c.msi)} (imzosiz). Keyingi qadam: nusxasini ${join(c.dir, 'signed')} ga qo'yib sign ni bajaring.`,
  );
}

function sign(values, positionals) {
  const [file] = positionals;
  if (!file || !existsSync(file)) throw new ConfigError('sign <fayl>: fayl topilmadi');
  const signer = values.signer;
  if (values.release && signer === 'lab') throw new ConfigError('--release lab imzosini rad etadi');
  if (values.release && !process.env.NETSCHOOL_SIGN_TSA)
    throw new ConfigError("--release RFC 3161 vaqt tamg'asisiz imzolamaydi: NETSCHOOL_SIGN_TSA yo'q");
  const out = `${resolve(file)}.signing`;
  const args = signArgs(signer, resolve(file), { out });
  const pin = process.env.NETSCHOOL_SIGN_PIN;
  const run = spawnSync(signer === 'signtool' ? 'signtool' : 'osslsigncode', args, {
    input: pin && signer === 'pkcs11' ? `${pin}\n` : undefined,
    stdio: [pin && signer === 'pkcs11' ? 'pipe' : 'inherit', 'inherit', 'inherit'],
  });
  if (run.status !== 0) {
    rmSync(out, { force: true });
    throw new Error(`imzolash tugamadi (kod ${run.status})`);
  }
  if (signer !== 'signtool') renameSync(out, resolve(file));
  console.log(`imzolandi: ${file}`);
}

function stage(values) {
  const c = context(values);
  const prep = c.read('prepare.json');
  if (!prep) throw new ConfigError(`${c.dir}/prepare.json yo'q: avval prepare`);
  if (existsSync(join(c.dir, 'staged')) || existsSync(join(c.dir, 'setup')))
    throw new ConfigError(`${c.dir} da staged yoki setup bor: stage qayta ishga tushmaydi, yangi prepare qiling`);
  const rev = prep.commit?.endsWith('+dirty') ? null : prep.commit;
  if (rev !== null && !isCommit(rev))
    throw new ConfigError('prepare.json: commit 40 ta hex emas, prepare ni qaytaring');
  const signedMsi = resolve(values['signed-msi'] ?? join(c.dir, 'signed', c.msi));
  const publisher = leafSha256(signedMsi);
  // Ixtiyoriy: Setup bitta fayl bo'lsin (hub manzili va sertifikati ichida). Manzil sh satriga tushadi: qat'iy shakl.
  const { hub, 'hub-ca': hubCa } = values;
  if (hub && (!HUB_ORIGIN.test(hub) || hub !== URL.parse(hub)?.origin))
    throw new ConfigError('--hub https://<nom yoki IP>[:port] shaklida (443 yozilmaydi)');
  if (hubCa && !hub) throw new ConfigError('--hub-ca faqat --hub bilan');
  if (hubCa && !/^-----BEGIN CERTIFICATE-----/.test(readFileSync(hubCa, 'utf8')))
    throw new ConfigError('--hub-ca: PEM sertifikat kerak');
  const labSignature = signerLeaf(signedMsi).subject.includes('NetSchool LAB');
  const given = values['publisher-sha256']?.toLowerCase();
  if (given && given !== publisher)
    throw new Error(`noshir izi mos kelmadi: berilgan ${given}, MSI imzosida ${publisher}`);
  try {
    withSource(rev, (source) => {
      const recipe = [join(source, 'packaging/windows/teacher'), '/recipe', 'ro'];
      docker(
        PACK_IMAGE,
        {
          mounts: [
            recipe,
            [join(c.dir, 'payload'), '/payload', 'ro'],
            [join(c.dir, 'unsigned'), '/unsigned', 'ro'],
            [signedMsi, `/signed/${c.msi}`, 'ro'],
            [c.dir, '/out'],
          ],
        },
        [
          'python3',
          '/recipe/stage-msi.py',
          '--role',
          c.role,
          '/payload',
          '/unsigned',
          `/signed/${c.msi}`,
          '/out/staged',
        ],
      );
      const publish = `mkdir /tmp/src && tar -C /repo/native/dotnet --exclude=bin --exclude=obj -cf - NetSchool.Setup NetSchool.Setup.Preflight | tar -C /tmp/src -xf - && dotnet publish /tmp/src/NetSchool.Setup -c Release -r win-x64 --self-contained true -p:${c.name}PackageDir=/staged -p:PublisherSha256=${publisher} -p:LabSignature=${labSignature} -p:SetupHub=${hub ?? ''}${hubCa ? ' -p:SetupHubCa=/hub-ca.pem' : ''} -p:NuGetAudit=false -o /out/setup -warnaserror`;
      docker(
        SDK_IMAGE,
        {
          mounts: [
            [source, '/repo', 'ro'],
            [join(c.dir, 'staged'), '/staged', 'ro'],
            ...(hubCa ? [[resolve(hubCa), '/hub-ca.pem', 'ro']] : []),
            [c.dir, '/out'],
          ],
          cache: true,
        },
        ['sh', '-ec', publish],
      );
      docker(
        PACK_IMAGE,
        {
          mounts: [
            [join(source, 'packaging/windows/teacher'), '/recipe', 'ro'],
            [join(c.dir, 'staged'), '/staged', 'ro'],
            [join(c.dir, 'setup'), '/setup', 'ro'],
          ],
        },
        ['python3', '/recipe/check-bundle.py', '--role', c.role, '/staged', '/setup'],
      );
    });
  } catch (error) {
    for (const part of ['staged', 'setup']) rmSync(join(c.dir, part), { recursive: true, force: true });
    throw error;
  }
  writeFileSync(
    join(c.dir, 'stage.json'),
    `${JSON.stringify({ publisherSha256: publisher, labSignature, hub: hub ?? null }, null, 2)}\n`,
  );
  console.log(
    `Setup yig'ildi: ${join(c.dir, 'setup', c.setup)}\nnoshir izi (barg DER SHA-256): ${publisher}\nBu izni reliz egasi MSI dan mustaqil tasdiqlasin. Keyingi qadam: Setup.exe ni ayni sertifikat bilan imzolang.`,
  );
}

// Tekshiruv sozlamalari. --release: noshir izi paketlardan mustaqil beriladi, lab katalogi rad etiladi.
function trust(values) {
  const release = Boolean(values.release);
  const lab = process.env.NETSCHOOL_SIGN_LAB_DIR;
  const publisher = values['publisher-sha256']?.toLowerCase();
  if (release) {
    if (lab) throw new ConfigError('--release: NETSCHOOL_SIGN_LAB_DIR berilmaydi (muhitdan olib tashlang)');
    if (values['scan-allow']) throw new ConfigError('--release --scan-allow bilan ishlamaydi');
    if (!HEX64.test(publisher ?? ''))
      throw new ConfigError('--release: --publisher-sha256 <64 hex> kerak (reliz egasi mustaqil bergan noshir izi)');
  }
  const ca = values.ca ?? (lab && join(lab, 'ca.pem'));
  const tsaCa = values['tsa-ca'] ?? (lab && join(lab, 'tsa-ca.pem'));
  const crl = values.crl ?? (lab && !values.ca ? join(lab, 'crl.pem') : undefined);
  const tsaCrl = values['tsa-crl'] ?? (lab && !values['tsa-ca'] ? join(lab, 'tsa-crl.pem') : undefined);
  if (!ca || !tsaCa)
    throw new ConfigError("--ca <pem> va --tsa-ca <pem> kerak (imzo va vaqt tamg'asi ildizlari alohida)");
  for (const path of [ca, crl, tsaCa, tsaCrl]) if (path) assertOutsideRepo(path);
  return { release, publisher, ca, crl, tsaCa, tsaCrl, allow: values['scan-allow'] ?? [] };
}

// stage natijalari va ular bo'yicha umumiy darvozalar. Qaytadigan publisher imzolarda talab qilinadigan iz.
function stageInputs(c, t) {
  const prep = c.read('prepare.json');
  const staged = c.read('stage.json');
  if (!prep || !staged) throw new ConfigError("prepare.json yoki stage.json yo'q: avval prepare va stage");
  const publisher = t.publisher ?? staged.publisherSha256;
  if (publisher !== staged.publisherSha256)
    throw new Error(`noshir izi mos kelmadi: berilgan ${publisher}, Setup ${staged.publisherSha256} bilan yig'ilgan`);
  if (t.release) {
    if (staged.labSignature !== false)
      throw new Error(
        "--release: Setup sinov imzosini qabul qiladigan qilib yig'ilgan (yoki eski vosita bilan): stage ni qayta qiling",
      );
    if (!isCommit(prep.commit))
      throw new Error(`--release: toza commitdan qilingan prepare kerak (yozilgani ${prep.commit})`);
    if (prep.audit !== true)
      throw new Error(
        '--release: NuGet auditsiz prepare (--no-audit yoki eski vosita): prepare ni --no-audit siz qiling',
      );
    // Tekshiruv vositalarining o'zi (check-bundle.py, package-scan.sh) ham commitdagi bo'lsin.
    if (dirtyTree()) throw new Error("--release: repo daraxti toza emas (o'zgargan yoki untracked fayl)");
  }
  return { prep, publisher };
}

// Tekshiriladigan, xeshlanadigan va zip qilinadigan baytlar bitta: staged/ va setup/ xususiy (0700) katalogga ko'chadi.
function withSnapshot(c, action) {
  const dir = mkdtempSync(join(tmpdir(), 'ns-snap-'));
  try {
    for (const part of ['staged', 'setup']) {
      mkdirSync(join(dir, part));
      for (const name of readdirSync(join(c.dir, part))) copyFileSync(join(c.dir, part, name), join(dir, part, name));
    }
    return action({ dir, msi: join(dir, 'staged', c.msi), setup: join(dir, 'setup', c.setup) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// To'liq tekshiruv: noshir izi, zanjirlar, vaqt tamg'asi, versiya, Setup ichidagi MSI va M14 skani.
function inspect(c, snap, { prep, publisher }, t) {
  let timestamped = true;
  for (const file of [snap.msi, snap.setup]) {
    if (leafSha256(file) !== publisher) throw new Error(`noshir izi mos kelmadi: ${basename(file)}`);
    const args = [
      'verify',
      '-in',
      file,
      '-CAfile',
      t.ca,
      '-TSA-CAfile',
      t.tsaCa,
      '-require-leaf-hash',
      `sha256:${publisher}`,
      ...(t.crl ? ['-CRLfile', t.crl] : []),
      ...(t.tsaCrl ? ['-TSA-CRLfile', t.tsaCrl] : []),
    ];
    const run = spawnSync('osslsigncode', args, { encoding: 'utf8' });
    const text = `${run.stdout}${run.stderr}`;
    if (run.status !== 0) {
      // Sabab qatorlari CRL yuklash shovqini ostida qolib ketmasin.
      const lines = text.trim().split('\n');
      const why = lines.filter(
        (line) => /error|failed|expired/i.test(line) && !/^HTTP failure|Failed to get CRL/.test(line),
      );
      const shown = (why.length ? why : lines).slice(-8).join('\n');
      throw new Error(`osslsigncode verify rad etdi (kod ${run.status}): ${basename(file)}\n${shown}`);
    }
    if (!isTimestamped(text)) timestamped = false;
  }
  const signer = signerLeaf(snap.msi).subject.includes('NetSchool LAB') ? 'lab' : 'org';
  if (t.release && signer !== 'org') throw new Error('--release: tashkilot imzosi kerak, bu lab imzosi');
  if (t.release && !timestamped) throw new Error("--release: RFC 3161 vaqt tamg'asi yo'q yoki tasdiqlanmadi");
  // manifest.json imzolangan Setup ichida (check-bundle.py), shuning uchun versiya prepare.json dan emas, shundan.
  const { version } = JSON.parse(readFileSync(join(snap.dir, 'staged', 'manifest.json'), 'utf8'));
  if (version !== prep.version) throw new Error(`versiya mos kelmadi: prepare ${prep.version}, paket ${version}`);
  docker(
    PACK_IMAGE,
    {
      mounts: [
        [join(ROOT, 'packaging/windows/teacher'), '/recipe', 'ro'],
        [join(snap.dir, 'staged'), '/staged', 'ro'],
        [join(snap.dir, 'setup'), '/setup', 'ro'],
      ],
    },
    ['python3', '/recipe/check-bundle.py', '--role', c.role, '/staged', '/setup'],
  );
  const scan = spawnSync(
    'sh',
    [
      join(ROOT, 'scripts/migration/package-scan.sh'),
      ...t.allow.flatMap((name) => ['--allow', name]),
      snap.setup,
      snap.msi,
    ],
    { stdio: 'inherit' },
  );
  if (scan.status !== 0)
    throw new Error(`package-scan kod ${scan.status}: Electron/WebView2 qoldig'i yoki tekshirilmagan`);
  return releaseManifest({
    role: c.role,
    version,
    commit: prep.commit,
    signer,
    setupSha256: sha256File(snap.setup),
    msiSha256: sha256File(snap.msi),
    publisherSha256: publisher,
    timestamped,
    release: t.release,
  });
}

const writeManifest = (c, parts) =>
  writeFileSync(join(c.dir, 'release-manifest.json'), `${JSON.stringify(releaseManifest(parts), null, 2)}\n`);

function verify(values) {
  const c = context(values);
  // Muvaffaqiyatsiz verify dan oldingi manifest qolib ketmaydi.
  rmSync(join(c.dir, 'release-manifest.json'), { force: true });
  const t = trust(values);
  const inputs = stageInputs(c, t);
  const manifest = withSnapshot(c, (snap) => inspect(c, snap, inputs, t));
  writeManifest(c, manifest);
  console.log(
    `verify o'tdi (signer ${manifest.signer}, timestamped ${manifest.timestamped}, release ${manifest.release}): ${join(c.dir, 'release-manifest.json')}`,
  );
}

// release-manifest.json tahrirlanadigan fayl: unga ishonib imzolanmaydi. --release to'liq tekshiruvni qayta bajaradi.
function bundle(values) {
  const c = context(values);
  if (c.role !== 'student') throw new ConfigError('.nsu faqat student uchun');
  const t = values.release ? trust(values) : null;
  const keyPath = t ? join(homedir(), '.netschool', 'update-signing.key') : process.env.NETSCHOOL_UPDATE_LAB_KEY;
  if (!keyPath) throw new ConfigError("NETSCHOOL_UPDATE_LAB_KEY yo'q (lab kaliti; vaqtinchalik, repodan tashqarida)");
  assertOutsideRepo(keyPath);
  if (!t) assertNotFleetKey(keyPath);
  const manifest = c.read('release-manifest.json');
  if (!manifest) throw new ConfigError("release-manifest.json yo'q: avval verify");
  if (t && manifest.release !== true)
    throw new ConfigError('release-manifest.json --release siz yozilgan: avval verify --release');
  // PC .nsu dagi raqamni MSI ichidagi NETSCHOOLSEQUENCE bilan solishtiradi: boshqasi bad_package bo'ladi.
  const prep = c.read('prepare.json');
  const sequence = prep?.sequence;
  if (!Number.isSafeInteger(sequence) || sequence < 1)
    throw new ConfigError("prepare.json da sequence yo'q: .nsu uchun prepare ni --update-pubkey bilan qayta bajaring");
  withSnapshot(c, (snap) => {
    const bytes = readFileSync(snap.msi);
    const msiSha256 = createHash('sha256').update(bytes).digest('hex');
    if (msiSha256 !== manifest.msiSha256 || sha256File(snap.setup) !== manifest.setupSha256)
      throw new Error("verify dan keyin MSI yoki Setup o'zgargan (manifest xeshiga mos emas): verify ni qaytaring");
    let checked = manifest;
    if (t) {
      checked = inspect(c, snap, stageInputs(c, t), t);
      for (const [name, value] of Object.entries(checked)) {
        if (manifest[name] !== value) throw new Error(`release-manifest.json ${name} tekshiruv natijasiga mos emas`);
      }
    }
    // Kalit hamma darvozadan keyingina o'qiladi.
    if (!existsSync(keyPath)) throw new ConfigError(`kalit yo'q: ${keyPath}`);
    const key = createPrivateKey(readFileSync(keyPath));
    // Xato ko'chirilgan --update-pubkey: PC bu .nsu ni eski kaliti bilan qabul qiladi, yangi xizmat esa noto'g'ri kalitga
    // ishonib har bir keyingi yangilanishni rad etadi (faqat qo'lda qayta o'rnatish).
    if (rawPublicKey(key) !== prep.updatePubkey)
      throw new ConfigError(
        `prepare.json dagi updatePubkey imzolash kalitiniki emas (${rawPublicKey(key)}): .nsu yasalmadi va bu relizni o'rnatmang, prepare ni to'g'ri --update-pubkey bilan qayta bajaring`,
      );
    const zipPath = join(snap.dir, 'update.zip');
    // Zip ichida imzolangan talaba MSI (D18 qabul qiluvchisi bu repoda yo'q: a'zo nomi NetSchool-Student.msi).
    // Baytlar stdin dan: zip qilinadigani aynan yuqorida xeshlangani.
    execFileSync(
      'python3',
      [
        '-I',
        '-c',
        'import sys,zipfile;zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED).writestr(sys.argv[2],sys.stdin.buffer.read())',
        zipPath,
        c.msi,
      ],
      { input: bytes },
    );
    const nsu = makeBundle({
      zip: readFileSync(zipPath),
      privateKey: key,
      version: checked.version,
      sequence,
      arch: 'amd64',
    });
    const out = join(c.dir, `netschool-${checked.version}.nsu`);
    writeFileSync(out, nsu);
    writeManifest(c, { ...checked, nsuSha256: createHash('sha256').update(nsu).digest('hex') });
    console.log(`.nsu: ${out}\nochiq kalit (hub UPDATE_PUBLIC_KEY): ${rawPublicKey(key)}`);
  });
}

const STEPS = { prepare, sign, stage, verify, bundle };

export function main(argv) {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        role: { type: 'string' },
        dir: { type: 'string' },
        version: { type: 'string' },
        'source-rev': { type: 'string' },
        'update-pubkey': { type: 'string' },
        'no-audit': { type: 'boolean' },
        signer: { type: 'string' },
        release: { type: 'boolean' },
        'signed-msi': { type: 'string' },
        hub: { type: 'string' },
        'hub-ca': { type: 'string' },
        'publisher-sha256': { type: 'string' },
        ca: { type: 'string' },
        crl: { type: 'string' },
        'tsa-ca': { type: 'string' },
        'tsa-crl': { type: 'string' },
        'scan-allow': { type: 'string', multiple: true },
      },
    });
    const [step, ...rest] = positionals;
    if (step === 'lab-ca') {
      if (!values.dir) throw new ConfigError('lab-ca --dir <mktemp katalogi> kerak');
      return labCa(resolve(values.dir));
    }
    if (!(step in STEPS)) throw new ConfigError(USAGE);
    if (step === 'sign') return sign(values, rest);
    return STEPS[step](values);
  } catch (error) {
    if (error instanceof ConfigError || error?.code?.startsWith?.('ERR_PARSE_ARGS')) {
      console.error(`release-dotnet: ${error.message}`);
      process.exit(2);
    }
    console.error(`release-dotnet: ${error.message}`);
    process.exit(1);
  }
}

// Real yo'llar solishtiriladi: symlink orqali chaqirilganda skript jim 0 bilan chiqib ketmasin.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)))
  main(process.argv.slice(2));
