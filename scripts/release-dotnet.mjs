// .NET Windows relizi (E02): MSI va Setup.exe ni tashkilot sertifikati bilan imzolash quvuri.
// Qadamlar: prepare -> (MSI ni imzolash) -> stage -> (Setup.exe ni imzolash) -> verify -> bundle.
// Har qadam alohida ishga tushadi, shuning uchun token bilan imzolash boshqa mashinada bajarilishi mumkin.
// Sertifikat, kalit va PIN repodan tashqarida: yo'l repo ichida bo'lsa 2 kodi bilan chiqadi. Lab kalitlari vaqtinchalik.
// Kod: 0 - tayyor, 1 - tekshiruv yoki vosita xatosi, 2 - noto'g'ri argument yoki sozlama.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { makeBundle, rawPublicKey } from './release/bundle.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROLES = { student: 'Student', teacher: 'Teacher' };
const SDK_IMAGE = 'netschool-student-b04-sdk';
const PACK_IMAGE = 'netschool-teacher-pack:b04';
const LAB_CN = 'NetSchool LAB — not for release';
const HEX64 = /^[0-9a-f]{64}$/;
const USAGE = `foydalanish: node scripts/release-dotnet.mjs <qadam> --role student|teacher [--dir <katalog>]
  prepare --version X.Y.Z [--source-rev <rev>] [--update-pubkey <b64>]
  sign <fayl> --signer pkcs11|signtool|lab [--release]
  stage [--signed-msi <fayl>] [--publisher-sha256 <hex>]
  verify [--ca <pem>] [--crl <pem>] [--release] [--scan-allow <nom>]
  bundle [--release]            (faqat student)
  lab-ca --dir <mktemp katalogi>`;

export class ConfigError extends Error {}

// Mavjud bo'lmagan yo'l uchun eng yaqin mavjud ota katalogning real yo'li (symlink va /tmp -> /private/tmp uchun).
function realish(path) {
  let current = resolve(path);
  const rest = [];
  while (!existsSync(current)) {
    rest.unshift(basename(current));
    current = dirname(current);
  }
  return join(realpathSync(current), ...rest);
}

export function assertOutsideRepo(path) {
  const rel = relative(realpathSync(ROOT), realish(path));
  if (rel === '' || !(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))) {
    throw new ConfigError(`${path} repo ichida: kalit, sertifikat va PIN repodan tashqarida turadi`);
  }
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
    assertOutsideRepo(module);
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
  const { role, version, commit, signer, setupSha256, msiSha256, publisherSha256, timestamped, nsuSha256 } = parts;
  if (!(role in ROLES)) throw new Error(`role: ${role}`);
  if (typeof version !== 'string' || !version) throw new Error('version');
  if (typeof commit !== 'string' || !/^[0-9a-f]{7,40}(\+dirty)?$/.test(commit)) throw new Error(`commit: ${commit}`);
  if (signer !== 'org' && signer !== 'lab') throw new Error(`signer: ${signer}`);
  for (const [name, value] of Object.entries({ setupSha256, msiSha256, publisherSha256 })) {
    if (!HEX64.test(value)) throw new Error(`${name}: 64 ta kichik o'n oltilik belgi kerak`);
  }
  if (typeof timestamped !== 'boolean') throw new Error('timestamped: boolean kerak');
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
  openssl(
    'req',
    '-x509',
    '-newkey',
    'rsa:3072',
    '-nodes',
    '-keyout',
    'ca.key',
    '-out',
    'ca.pem',
    '-days',
    '30',
    '-utf8',
    '-subj',
    subject(LAB_CN),
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
  );
  // Windows bekor qilish ro'yxatini CDP dan oladi; oflayn PC da CRL oldindan do'konga qo'yiladi (B04).
  const leaf = (name, cn, usage) => {
    file(
      `${name}.ext`,
      `basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,${usage}\ncrlDistributionPoints=URI:http://crl.lab.invalid/netschool-lab.crl\n`,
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
      'ca.pem',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-days',
      '7',
      '-extfile',
      `${name}.ext`,
      '-out',
      `${name}.crt`,
    );
    file(`${name}.pem`, readFileSync(join(dir, `${name}.crt`), 'utf8') + readFileSync(join(dir, 'ca.pem'), 'utf8'));
  };
  leaf('leaf', `${LAB_CN} (code signing)`, 'codeSigning');
  leaf('tsa', `${LAB_CN} (timestamp)`, 'timeStamping');
  openssl('ca', '-config', 'ca.cnf', '-gencrl', '-out', 'crl.pem');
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

function docker(img, { mounts, env = {}, cache = false, workdir }, command) {
  image(img);
  const args = [
    'run',
    '--rm',
    '--pull',
    'never',
    '--network',
    'none',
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

// --source-rev berilsa shu revning `git archive` daraxti, aks holda joriy daraxt.
function withSource(rev, action) {
  if (!rev) return action(ROOT);
  const temp = mkdtempSync(join(tmpdir(), 'ns-src-'));
  try {
    execFileSync('sh', ['-c', 'git archive --format=tar "$1" | tar -x -C "$2"', 'sh', rev, temp], { cwd: ROOT });
    return action(temp);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();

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

function prepare(values) {
  const c = context(values);
  if (!/^\d+\.\d+\.\d+$/.test(values.version ?? '')) throw new ConfigError('--version X.Y.Z kerak');
  const pubkey = values['update-pubkey'];
  if (pubkey && Buffer.from(pubkey, 'base64').length !== 32)
    throw new ConfigError('--update-pubkey: xom 32 baytli Ed25519 kalit (base64)');
  if (existsSync(join(c.dir, 'payload')) || existsSync(join(c.dir, 'unsigned')))
    throw new ConfigError(`${c.dir} da payload yoki unsigned bor: yangi katalog bering`);
  mkdirSync(c.dir, { recursive: true });
  const rev = values['source-rev'];
  const commit = rev
    ? git('rev-parse', rev)
    : git('rev-parse', 'HEAD') + (git('status', '--porcelain', '--untracked-files=no') ? '+dirty' : '');
  withSource(rev, (source) => {
    const script = `packaging/windows/${c.role}/publish-${c.role}.sh`;
    if (!existsSync(join(source, script))) throw new Error(`${script} bu revda yo'q`);
    docker(
      SDK_IMAGE,
      {
        mounts: [
          [source, '/repo', 'ro'],
          [c.dir, '/out'],
        ],
        cache: true,
        workdir: '/repo',
        env: pubkey ? { NETSCHOOL_UPDATE_PUBLIC_KEY: pubkey } : {},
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
    `${JSON.stringify({ role: c.role, version: values.version, commit, sourceRev: rev ?? null, updatePubkey: pubkey ?? null }, null, 2)}\n`,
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
  const signedMsi = resolve(values['signed-msi'] ?? join(c.dir, 'signed', c.msi));
  const publisher = leafSha256(signedMsi);
  const given = values['publisher-sha256']?.toLowerCase();
  if (given && given !== publisher)
    throw new Error(`noshir izi mos kelmadi: berilgan ${given}, MSI imzosida ${publisher}`);
  try {
    withSource(prep.sourceRev, (source) => {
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
      const publish = `mkdir /tmp/src && tar -C /repo/native/dotnet --exclude=bin --exclude=obj -cf - NetSchool.Setup NetSchool.Setup.Preflight | tar -C /tmp/src -xf - && dotnet publish /tmp/src/NetSchool.Setup -c Release -r win-x64 --self-contained true -p:${c.name}PackageDir=/staged -p:PublisherSha256=${publisher} -p:NuGetAudit=false -o /out/setup -warnaserror`;
      docker(
        SDK_IMAGE,
        {
          mounts: [
            [source, '/repo', 'ro'],
            [join(c.dir, 'staged'), '/staged', 'ro'],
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
  writeFileSync(join(c.dir, 'stage.json'), `${JSON.stringify({ publisherSha256: publisher }, null, 2)}\n`);
  console.log(
    `Setup yig'ildi: ${join(c.dir, 'setup', c.setup)}\nnoshir izi (barg DER SHA-256): ${publisher}\nBu izni reliz egasi MSI dan mustaqil tasdiqlasin. Keyingi qadam: Setup.exe ni ayni sertifikat bilan imzolang.`,
  );
}

function verify(values) {
  const c = context(values);
  const prep = c.read('prepare.json');
  const staged = c.read('stage.json');
  if (!prep || !staged) throw new ConfigError("prepare.json yoki stage.json yo'q: avval prepare va stage");
  const release = values.release;
  const allow = values['scan-allow'] ?? [];
  if (release && allow.length) throw new ConfigError('--release --scan-allow bilan ishlamaydi');
  const lab = process.env.NETSCHOOL_SIGN_LAB_DIR;
  const ca = values.ca ?? (lab ? join(lab, 'ca.pem') : process.env.NETSCHOOL_SIGN_CERT_CHAIN);
  const crl = values.crl ?? (lab && !values.ca ? join(lab, 'crl.pem') : undefined);
  if (!ca) throw new ConfigError('--ca <pem> (yoki NETSCHOOL_SIGN_LAB_DIR / NETSCHOOL_SIGN_CERT_CHAIN) kerak');
  const setup = join(c.dir, 'setup', c.setup);
  const msi = join(c.dir, 'staged', c.msi);
  const publisher = staged.publisherSha256;
  let timestamped = true;
  for (const file of [msi, setup]) {
    if (leafSha256(file) !== publisher) throw new Error(`noshir izi mos kelmadi: ${file}`);
    const args = [
      'verify',
      '-in',
      file,
      '-CAfile',
      ca,
      '-TSA-CAfile',
      ca,
      '-require-leaf-hash',
      `sha256:${publisher}`,
      ...(crl ? ['-CRLfile', crl, '-TSA-CRLfile', crl] : []),
    ];
    const run = spawnSync('osslsigncode', args, { encoding: 'utf8' });
    const text = `${run.stdout}${run.stderr}`;
    if (run.status !== 0)
      throw new Error(
        `osslsigncode verify rad etdi (kod ${run.status}): ${file}\n${text.trim().split('\n').slice(-6).join('\n')}`,
      );
    if (!isTimestamped(text)) timestamped = false;
  }
  const leaf = signerLeaf(msi);
  const signer = leaf.subject.includes('NetSchool LAB') ? 'lab' : 'org';
  if (release && (signer !== 'org' || !timestamped))
    throw new Error("--release: tashkilot imzosi va RFC 3161 vaqt tamg'asi kerak");
  docker(
    PACK_IMAGE,
    {
      mounts: [
        [join(ROOT, 'packaging/windows/teacher'), '/recipe', 'ro'],
        [join(c.dir, 'staged'), '/staged', 'ro'],
        [join(c.dir, 'setup'), '/setup', 'ro'],
      ],
    },
    ['python3', '/recipe/check-bundle.py', '--role', c.role, '/staged', '/setup'],
  );
  const scan = spawnSync(
    'sh',
    [join(ROOT, 'scripts/migration/package-scan.sh'), ...allow.flatMap((name) => ['--allow', name]), setup, msi],
    { stdio: 'inherit' },
  );
  if (scan.status !== 0) throw new Error(`package-scan kod ${scan.status}: Electron/WebView2 qoldig'i`);
  const manifest = releaseManifest({
    role: c.role,
    version: prep.version,
    commit: prep.commit,
    signer,
    setupSha256: sha256File(setup),
    msiSha256: sha256File(msi),
    publisherSha256: publisher,
    timestamped,
  });
  writeFileSync(join(c.dir, 'release-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`verify o'tdi (signer ${signer}, timestamped ${timestamped}): ${join(c.dir, 'release-manifest.json')}`);
}

function bundle(values) {
  const c = context(values);
  if (c.role !== 'student') throw new ConfigError('.nsu faqat student uchun');
  const manifest = c.read('release-manifest.json');
  if (!manifest) throw new ConfigError("release-manifest.json yo'q: avval verify");
  const keyPath = values.release
    ? join(homedir(), '.netschool', 'update-signing.key')
    : process.env.NETSCHOOL_UPDATE_LAB_KEY;
  if (!keyPath) throw new ConfigError("NETSCHOOL_UPDATE_LAB_KEY yo'q (lab kaliti; vaqtinchalik, repodan tashqarida)");
  if (!values.release) assertOutsideRepo(keyPath);
  if (values.release && (manifest.signer !== 'org' || !manifest.timestamped))
    throw new ConfigError("--release: manifest tashkilot imzosi va vaqt tamg'asini talab qiladi");
  if (!existsSync(keyPath)) throw new ConfigError(`kalit yo'q: ${keyPath}`);
  const key = createPrivateKey(readFileSync(keyPath));
  const msi = join(c.dir, 'staged', c.msi);
  const temp = mkdtempSync(join(tmpdir(), 'ns-nsu-'));
  try {
    const zipPath = join(temp, 'update.zip');
    // Zip ichida imzolangan talaba MSI (D18 qabul qiluvchisi bu repoda yo'q: a'zo nomi NetSchool-Student.msi).
    execFileSync('python3', [
      '-I',
      '-c',
      'import sys,zipfile;z=zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED);z.write(sys.argv[2],sys.argv[3])',
      zipPath,
      msi,
      c.msi,
    ]);
    const sequence = Math.floor(Date.now() / 1000);
    const nsu = makeBundle({
      zip: readFileSync(zipPath),
      privateKey: key,
      version: manifest.version,
      sequence,
      arch: 'amd64',
    });
    const out = join(c.dir, `netschool-${manifest.version}.nsu`);
    writeFileSync(out, nsu);
    writeFileSync(
      join(c.dir, 'release-manifest.json'),
      `${JSON.stringify(releaseManifest({ ...manifest, nsuSha256: createHash('sha256').update(nsu).digest('hex') }), null, 2)}\n`,
    );
    console.log(`.nsu: ${out}\nochiq kalit (hub UPDATE_PUBLIC_KEY): ${rawPublicKey(key)}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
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
        signer: { type: 'string' },
        release: { type: 'boolean' },
        'signed-msi': { type: 'string' },
        'publisher-sha256': { type: 'string' },
        ca: { type: 'string' },
        crl: { type: 'string' },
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
