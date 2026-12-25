// verify va bundle darvozalari: haqiqiy CLI bir martalik git nusxasida, soxta osslsigncode/docker/msiinfo bilan.
// Haqiqiy vositalar bilan zanjir: packaging/windows/check-signing-lab.sh. Kalitlar va HOME shu sinov uchun.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, X509Certificate } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { fleetKeyPaths } from '../../release-dotnet.mjs';
import { rawPublicKey } from '../bundle.mjs';
import { dotnetBundle, msi, msiinfoStub, stub } from './stubs.ts';

const REPO = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
const MSI = 'NetSchool-Student.msi';
const SETUP = 'NetSchool-Student-Setup.exe';
// Yangilanishni imzolaydigan bir martalik kalit; prepare aynan shuning ochiq qismini yozadi.
const updateKey = generateKeyPairSync('ed25519');
const updatePubkey = rawPublicKey(updateKey.publicKey);

// Bir martalik sertifikatlar: imzo baytlari (PKCS#7) va barg izi.
let certs: string;
const pin: Record<string, string> = {};
beforeAll(() => {
  certs = mkdtempSync(join(tmpdir(), 'release-certs-'));
  const openssl = (...args: string[]) =>
    execFileSync('openssl', args, { cwd: certs, stdio: ['ignore', 'ignore', 'pipe'] });
  const names = {
    org: 'Throwaway Publisher',
    other: 'Another Publisher',
    lab: 'NetSchool LAB — not for release (code signing)',
  };
  writeFileSync(join(certs, 'leaf.ext'), 'basicConstraints=CA:FALSE\n');
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
  for (const [name, cn] of Object.entries(names)) {
    openssl(
      'req',
      '-x509',
      ...ec,
      '-keyout',
      `${name}-ca.key`,
      '-out',
      `${name}-ca.pem`,
      '-days',
      '2',
      '-subj',
      `/CN=${name} root`,
      '-addext',
      'basicConstraints=critical,CA:TRUE',
    );
    openssl('req', '-new', ...ec, '-keyout', `${name}.key`, '-out', `${name}.csr`, '-utf8', '-subj', `/CN=${cn}`);
    openssl(
      'x509',
      '-req',
      '-in',
      `${name}.csr`,
      '-CA',
      `${name}-ca.pem`,
      '-CAkey',
      `${name}-ca.key`,
      '-set_serial',
      '1',
      '-days',
      '2',
      '-extfile',
      'leaf.ext',
      '-out',
      `${name}.pem`,
    );
    openssl(
      'crl2pkcs7',
      '-nocrl',
      '-certfile',
      `${name}.pem`,
      '-certfile',
      `${name}-ca.pem`,
      '-outform',
      'DER',
      '-out',
      `${name}.der`,
    );
    pin[name] = createHash('sha256')
      .update(new X509Certificate(readFileSync(join(certs, `${name}.pem`))).raw)
      .digest('hex');
    writeFileSync(join(certs, `${name}.sha256`), pin[name]);
  }
});
afterAll(() => rmSync(certs, { recursive: true, force: true }));

let work: string;
let repo: string;
let rel: string;
let home: string;
let bin: string;
let log: string;
let head: string;

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

const inRepo = (path: string, text: string) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), 'release-gates-')));
  [repo, rel, home, bin, log] = ['repo', 'rel', 'home', 'bin', 'log'].map((name) => join(work, name)) as [
    string,
    string,
    string,
    string,
    string,
  ];
  for (const path of [repo, rel, home, bin]) mkdirSync(path);
  writeFileSync(log, '');
  for (const path of [
    'scripts/release-dotnet.mjs',
    'scripts/release/bundle.mjs',
    'scripts/migration/package-scan.sh',
  ]) {
    inRepo(path, readFileSync(join(REPO, path), 'utf8'));
  }
  inRepo(
    'packaging/windows/student/publish-student.sh',
    '# stub\ndotnet publish NetSchool.Student.Windows/NetSchool.Student.Windows.csproj\n',
  );
  inRepo('marker.txt', 'v1\n');
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'fixture');
  head = git('rev-parse', 'HEAD');

  msiinfoStub(bin);
  stub(
    bin,
    'osslsigncode',
    `const opt = (n) => argv[argv.indexOf(n) + 1];
const file = fs.readFileSync(opt('-in'), 'latin1');
const sig = /\\[sig=(\\w+)\\]/.exec(file)?.[1];
if (!sig) process.exit(1);
if (argv[0] === 'extract-signature') fs.copyFileSync(path.join(${JSON.stringify(certs)}, sig + '.der'), opt('-out'));
else {
  fs.appendFileSync(${JSON.stringify(log)}, argv.join(' ') + '\\n');
  if (opt('-require-leaf-hash') !== 'sha256:' + fs.readFileSync(path.join(${JSON.stringify(certs)}, sig + '.sha256'), 'utf8')) process.exit(1);
  if (!file.includes('[nots]')) console.log('Timestamp time: x\\nTimestamp Server Signature verification: ok');
  console.log('Signature verification: ok');
}`,
  );
  stub(
    bin,
    'docker',
    `if (argv[0] === 'run') {
  fs.appendFileSync(${JSON.stringify(log)}, argv.join(' ') + '\\n');
  if (process.env.BUNDLE_CHECK_FAILS && argv.includes('/recipe/check-bundle.py')) process.exit(1);
  if (process.env.AUDIT_FAILS && argv.includes('bridge')) process.exit(1);
  // Tekshiruv davomida kimdir reliz katalogidagi MSI ni almashtiradi.
  if (process.env.SWAP_DURING_VERIFY) fs.appendFileSync(process.env.SWAP_DURING_VERIFY, 'swapped');
  const src = argv.find((a) => a.endsWith(':/repo:ro'));
  if (src) fs.appendFileSync(${JSON.stringify(log)}, 'marker=' + fs.readFileSync(path.join(src.slice(0, -9), 'marker.txt'), 'utf8'));
}`,
  );
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const run = (args: string[], env: Record<string, string> = {}, script = join(repo, 'scripts/release-dotnet.mjs')) =>
  spawnSync(process.execPath, [script, ...args], {
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, GIT_CONFIG_NOSYSTEM: '1', ...env },
    encoding: 'utf8',
  });

type Artifacts = {
  labSignature?: boolean;
  commit?: string;
  msiSig?: string;
  setupSig?: string;
  files?: string[];
  msiExtra?: string;
  audit?: boolean;
  // prepare.json dagi yangilanish tartib raqami; null - --update-pubkey siz prepare.
  sequence?: number | null;
  // prepare ga --update-pubkey bilan berilgan kalit.
  pubkey?: string | null;
};

// stage qadamidan keyingi reliz katalogi.
function staged({
  commit = head,
  msiSig = 'org',
  setupSig = msiSig,
  files = ['NetSchool.Student.exe'],
  msiExtra = '',
  audit = true,
  sequence = 1_800_000_000,
  pubkey = updatePubkey,
  labSignature = false,
}: Artifacts = {}) {
  for (const part of ['staged', 'setup']) mkdirSync(join(rel, part), { recursive: true });
  const msiBytes = msi(files, `[sig=${msiSig}]${msiExtra}`);
  writeFileSync(
    join(rel, 'prepare.json'),
    JSON.stringify({
      role: 'student',
      version: '0.2.0',
      commit,
      audit,
      updatePubkey: pubkey,
      ...(sequence ? { sequence } : {}),
    }),
  );
  writeFileSync(join(rel, 'stage.json'), JSON.stringify({ publisherSha256: pin[msiSig], labSignature }));
  writeFileSync(join(rel, 'staged', MSI), msiBytes);
  writeFileSync(join(rel, 'staged', 'manifest.json'), JSON.stringify({ version: '0.2.0' }));
  writeFileSync(
    join(rel, 'setup', SETUP),
    dotnetBundle(['NetSchool-Student-Setup.dll'], [Buffer.from(`[sig=${setupSig}]${msiExtra}`), msiBytes]),
  );
}

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const manifest = () => JSON.parse(readFileSync(join(rel, 'release-manifest.json'), 'utf8'));
const hasManifest = () => existsSync(join(rel, 'release-manifest.json'));
const nsu = () => join(rel, 'netschool-0.2.0.nsu');

const chains = () => ['--ca', join(work, 'ca.pem'), '--tsa-ca', join(work, 'tsa-ca.pem')];
const releaseArgs = (publisher = pin.org as string) => ['--release', '--publisher-sha256', publisher, ...chains()];
const verify = (args: string[] = releaseArgs(), env: Record<string, string> = {}) =>
  run(['verify', '--role', 'student', '--dir', rel, ...args], env);
const labVerify = (extra: string[] = []) => verify([...chains(), ...extra]);
const bundle = (args: string[] = releaseArgs(), env: Record<string, string> = {}) =>
  run(['bundle', '--role', 'student', '--dir', rel, ...args], env);

// Bir martalik kalit, soxta HOME ichida flot kaliti o'rnida.
function fakeFleetKey() {
  const path = join(home, '.netschool', 'update-signing.key');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, updateKey.privateKey.export({ type: 'pkcs8', format: 'pem' }), {
    mode: 0o600,
  });
  return path;
}

// Qo'lda yozilgan (tahrirlanadigan) manifest: fayllardagi haqiqiy xeshlar bilan.
function forged(extra: Record<string, unknown> = {}) {
  writeFileSync(
    join(rel, 'release-manifest.json'),
    JSON.stringify({
      role: 'student',
      version: '0.2.0',
      commit: head,
      signer: 'org',
      setupSha256: sha(join(rel, 'setup', SETUP)),
      msiSha256: sha(join(rel, 'staged', MSI)),
      publisherSha256: pin.org,
      timestamped: true,
      release: true,
      ...extra,
    }),
  );
}

// .nsu ichidagi zip dan MSI baytlari (zip siqilgan: fayl ichidan matn qidirib bo'lmaydi).
function zippedMsi() {
  const bytes = readFileSync(nsu());
  let at = 0;
  for (let line = 0; line < 3; line += 1) at = bytes.indexOf(10, at) + 1;
  writeFileSync(join(work, 'out.zip'), bytes.subarray(at));
  return execFileSync('python3', [
    '-I',
    '-c',
    'import sys,zipfile;sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]))',
    join(work, 'out.zip'),
    MSI,
  ]);
}

function refused(result: ReturnType<typeof run>, status: number, message: string) {
  expect(result.stderr).toContain(message);
  expect(result.status).toBe(status);
}

describe('verify', () => {
  test('lab verify records release: false', () => {
    staged();
    expect(labVerify().status).toBe(0);
    expect(manifest()).toMatchObject({ release: false, signer: 'org', timestamped: true });
  });

  test('--release with an independent publisher pin records release: true', () => {
    staged();
    const result = verify();
    expect(result.stderr).toBe('');
    expect(manifest()).toMatchObject({ release: true, signer: 'org', commit: head, publisherSha256: pin.org });
  });

  test('--release refuses a Setup built to accept the lab signature', () => {
    staged({ labSignature: true });
    refused(verify(), 1, 'sinov imzosini qabul qiladigan');
    expect(hasManifest()).toBe(false);
  });

  test('--release without --publisher-sha256: exit 2', () => {
    staged();
    refused(verify(['--release', ...chains()]), 2, '--publisher-sha256');
  });

  test('--release refuses NETSCHOOL_SIGN_LAB_DIR', () => {
    staged();
    refused(verify(releaseArgs(), { NETSCHOOL_SIGN_LAB_DIR: join(work, 'lab') }), 2, 'NETSCHOOL_SIGN_LAB_DIR');
  });

  test('--release with another organization signer than the pinned one', () => {
    staged({ msiSig: 'other' });
    refused(verify(), 1, 'noshir izi');
    expect(hasManifest()).toBe(false);
  });

  test('a Setup signed by someone else', () => {
    staged({ setupSig: 'other' });
    refused(verify(), 1, 'noshir izi');
  });

  test('--release refuses a lab-named signer even when pinned', () => {
    staged({ msiSig: 'lab' });
    refused(verify(releaseArgs(pin.lab)), 1, 'tashkilot imzosi');
  });

  test('--release refuses a signature without a timestamp', () => {
    staged({ msiExtra: '[nots]' });
    refused(verify(), 1, "vaqt tamg'asi");
  });

  test('--release refuses a +dirty build', () => {
    staged({ commit: `${head}+dirty` });
    refused(verify(), 1, 'toza commit');
  });

  test.each([
    ['an untracked file', () => inRepo('stray.txt', 'x')],
    ['a changed tracked file', () => appendFileSync(join(repo, 'marker.txt'), 'changed\n')],
  ])('--release refuses %s in the tree', (_name, dirty) => {
    staged();
    dirty();
    refused(verify(), 1, 'toza emas');
  });

  test('a failed verify deletes the previous manifest', () => {
    staged();
    expect(labVerify().status).toBe(0);
    staged({ files: ['electron.dll'] });
    expect(labVerify().status).toBe(1);
    expect(hasManifest()).toBe(false);
  });

  test('a version that is not the one embedded in the staged manifest', () => {
    staged();
    writeFileSync(join(rel, 'prepare.json'), JSON.stringify({ role: 'student', version: '9.9.9', commit: head }));
    refused(labVerify(), 1, 'versiya');
  });

  test('the TSA chain and CRL are separate from the signing chain', () => {
    staged();
    expect(labVerify(['--crl', join(work, 'crl.pem'), '--tsa-crl', join(work, 'tsa-crl.pem')]).status).toBe(0);
    const call = readFileSync(log, 'utf8')
      .split('\n')
      .find((line) => line.startsWith('verify '));
    expect(call).toContain(`-CAfile ${join(work, 'ca.pem')}`);
    expect(call).toContain(`-CRLfile ${join(work, 'crl.pem')}`);
    expect(call).toContain(`-TSA-CAfile ${join(work, 'tsa-ca.pem')}`);
    expect(call).toContain(`-TSA-CRLfile ${join(work, 'tsa-crl.pem')}`);
  });

  test('a signing chain from the environment is not used as a trusted root', () => {
    staged();
    const env = { NETSCHOOL_SIGN_CERT_CHAIN: join(work, 'chain.pem') };
    refused(verify(['--tsa-ca', join(work, 'tsa-ca.pem')], env), 2, '--ca');
  });
});

describe('bundle --release verifies what it signs', () => {
  test('signs exactly the verified MSI bytes', () => {
    staged();
    fakeFleetKey();
    expect(verify().status).toBe(0);
    const result = bundle();
    expect(result.stderr).toBe('');
    expect(manifest()).toMatchObject({ release: true, nsuSha256: sha(nsu()) });
    expect(zippedMsi().equals(readFileSync(join(rel, 'staged', MSI)))).toBe(true);
    // PC .nsu raqamini MSI dagi (prepare da tanlangan) raqam bilan solishtiradi.
    expect(JSON.parse(readFileSync(nsu(), 'utf8').split('\n')[1] as string).sequence).toBe(1_800_000_000);
  });

  // Xato ko'chirilgan --update-pubkey: PC paketni eski (to'g'ri) kaliti bilan qabul qilardi, yangi xizmat esa noto'g'ri
  // kalitga ishonib, har bir keyingi yangilanishni rad etardi.
  test.each([
    ['--release', () => releaseArgs()],
    ['lab', () => [] as string[]],
  ])('%s: a release prepared with another public key is not bundled', (_name, args) => {
    for (const pubkey of [Buffer.alloc(32, 7).toString('base64'), null]) {
      staged({ pubkey });
      const env = { NETSCHOOL_UPDATE_LAB_KEY: join(work, 'lab.key') };
      copyFileSync(fakeFleetKey(), env.NETSCHOOL_UPDATE_LAB_KEY);
      expect(verify().status).toBe(0);
      refused(bundle(args(), env), 2, 'updatePubkey');
      expect(existsSync(nsu())).toBe(false);
      expect(manifest().nsuSha256).toBeUndefined();
      rmSync(rel, { recursive: true });
      mkdirSync(rel);
    }
  });

  test('a release prepared without an update key is not bundled', () => {
    staged({ sequence: null });
    fakeFleetKey();
    expect(verify().status).toBe(0);
    refused(bundle(), 2, 'sequence');
    expect(existsSync(nsu())).toBe(false);
  });

  test('a file swapped while verification runs does not reach the .nsu', () => {
    staged();
    fakeFleetKey();
    expect(verify().status).toBe(0);
    const original = sha(join(rel, 'staged', MSI));
    expect(bundle(releaseArgs(), { SWAP_DURING_VERIFY: join(rel, 'staged', MSI) }).status).toBe(0);
    expect(sha(join(rel, 'staged', MSI))).not.toBe(original);
    expect(manifest().msiSha256).toBe(original);
    expect(createHash('sha256').update(zippedMsi()).digest('hex')).toBe(original);
  });

  test('a text file with a hand-written manifest is not signed', () => {
    staged();
    fakeFleetKey();
    writeFileSync(join(rel, 'staged', MSI), 'just text');
    forged();
    refused(bundle(), 1, "imzo yo'q");
    expect(existsSync(nsu())).toBe(false);
  });

  test.each([
    ['--release', () => releaseArgs()],
    ['lab', () => [] as string[]],
  ])('%s: an MSI changed after verify is not signed', (_name, args) => {
    staged();
    const env = { NETSCHOOL_UPDATE_LAB_KEY: join(work, 'lab.key') };
    copyFileSync(fakeFleetKey(), env.NETSCHOOL_UPDATE_LAB_KEY);
    expect(verify().status).toBe(0);
    appendFileSync(join(rel, 'staged', MSI), 'x');
    refused(bundle(args(), env), 1, "o'zgargan");
    expect(existsSync(nsu())).toBe(false);
  });

  test('a manifest from a verify without --release', () => {
    staged();
    fakeFleetKey();
    expect(labVerify().status).toBe(0);
    refused(bundle(), 2, 'verify --release');
  });

  test.each([
    ['--publisher-sha256', () => ['--release', ...chains()], {} as Record<string, string>],
    ['NETSCHOOL_SIGN_LAB_DIR', () => releaseArgs(), { NETSCHOOL_SIGN_LAB_DIR: '/tmp/ns-lab' }],
    ['--ca', () => ['--release', '--publisher-sha256', pin.org as string], {}],
  ])('the same release arguments as verify: %s', (message, args, env) => {
    staged();
    fakeFleetKey();
    forged();
    refused(bundle(args(), env), 2, message);
    expect(existsSync(nsu())).toBe(false);
  });

  test('a Setup that check-bundle.py rejects, in verify and in bundle', () => {
    staged();
    fakeFleetKey();
    const env = { BUNDLE_CHECK_FAILS: '1' };
    refused(verify(releaseArgs(), env), 1, 'python3 kodi 1');
    expect(hasManifest()).toBe(false);
    forged();
    refused(bundle(releaseArgs(), env), 1, 'python3 kodi 1');
    expect(existsSync(nsu())).toBe(false);
  });

  test('--release refuses --scan-allow, in verify and in bundle', () => {
    staged({ files: ['NetSchool.Watch.exe'] });
    fakeFleetKey();
    const args = [...releaseArgs(), '--scan-allow', 'NetSchool.Watch.exe'];
    refused(verify(args), 2, '--scan-allow');
    expect(hasManifest()).toBe(false);
    forged();
    refused(bundle(args), 2, '--scan-allow');
    expect(existsSync(nsu())).toBe(false);
  });

  test('the package scan runs again', () => {
    staged({ files: ['electron.dll'] });
    fakeFleetKey();
    forged();
    refused(bundle(), 1, 'package-scan');
    expect(existsSync(nsu())).toBe(false);
  });

  test('a manifest field that the fresh verification does not confirm', () => {
    staged();
    fakeFleetKey();
    forged({ version: '99.0.0' });
    refused(bundle(), 1, 'version');
    expect(existsSync(join(rel, 'netschool-99.0.0.nsu'))).toBe(false);
  });

  test('every gate passes but there is no key: the key is read last', () => {
    staged();
    expect(verify().status).toBe(0);
    refused(bundle(), 2, "kalit yo'q");
  });
});

describe('lab bundle never uses the fleet key', () => {
  const aliases: [string, (key: string) => string][] = [
    ['the path itself', (key) => key],
    [
      'a symlink',
      (key) => {
        symlinkSync(key, join(work, 'alias.key'));
        return join(work, 'alias.key');
      },
    ],
    [
      'a hard link',
      (key) => {
        linkSync(key, join(work, 'hard.key'));
        return join(work, 'hard.key');
      },
    ],
    // Harf registri: faqat registrni farqlamaydigan fayl tizimida ma'noli (macOS).
    ['another letter case', (key) => (existsSync(key.toUpperCase()) ? key.toUpperCase() : key)],
  ];

  test.each(aliases)('%s', (_name, alias) => {
    staged();
    const key = fakeFleetKey();
    expect(labVerify().status).toBe(0);
    refused(bundle([], { NETSCHOOL_UPDATE_LAB_KEY: alias(key) }), 2, 'flot kaliti');
    expect(existsSync(nsu())).toBe(false);
  });

  test('overriding HOME does not unprotect the account key', () => {
    const before = process.env.HOME;
    process.env.HOME = work;
    try {
      expect(fleetKeyPaths()).toEqual(
        expect.arrayContaining([work, userInfo().homedir].map((dir) => join(dir, '.netschool', 'update-signing.key'))),
      );
    } finally {
      process.env.HOME = before;
    }
  });
});

describe('the recorded commit is what was built', () => {
  const prepare = (extra: string[] = []) =>
    run(['prepare', '--role', 'student', '--version', '0.2.0', '--dir', rel, ...extra]);
  const recorded = () => JSON.parse(readFileSync(join(rel, 'prepare.json'), 'utf8')).commit;

  test('--source-rev stores the commit behind the ref, and stage builds that commit after the ref moved', () => {
    git('tag', '-a', '-m', 'release', 'rel-tag');
    git('branch', 'moving');
    expect(prepare(['--source-rev', 'rel-tag']).status).toBe(0);
    expect(recorded()).toBe(head);
    rmSync(rel, { recursive: true });
    mkdirSync(rel);

    expect(prepare(['--source-rev', 'moving']).status).toBe(0);
    inRepo('marker.txt', 'v2\n');
    git('commit', '-qam', 'move');
    git('branch', '-f', 'moving', 'HEAD');
    mkdirSync(join(rel, 'signed'));
    writeFileSync(join(rel, 'signed', MSI), msi(['a.dll'], '[sig=org]'));
    writeFileSync(log, '');
    const result = run(['stage', '--role', 'student', '--dir', rel]);
    expect(result.status).toBe(0);
    expect(readFileSync(log, 'utf8')).toContain('marker=v1');
    expect(readFileSync(log, 'utf8')).not.toContain('marker=v2');
  });

  test('stage builds the school hub address into Setup and refuses one the PC would not match', () => {
    expect(prepare().status).toBe(0);
    mkdirSync(join(rel, 'signed'));
    writeFileSync(join(rel, 'signed', MSI), msi(['a.dll'], '[sig=org]'));
    const stage = (...extra: string[]) => run(['stage', '--role', 'student', '--dir', rel, ...extra]);
    for (const hub of ['http://hub', 'https://hub:443', 'https://hub/', 'https://hub;id', 'https://Hub'])
      expect(stage('--hub', hub).status).toBe(2);
    expect(stage('--hub-ca', join(work, 'ca.pem')).status).toBe(2);
    expect(stage('--hub', 'https://10.0.0.5:8443').status).toBe(0);
    expect(readFileSync(log, 'utf8')).toContain('-p:LabSignature=false -p:SetupHub=https://10.0.0.5:8443 ');
    expect(JSON.parse(readFileSync(join(rel, 'stage.json'), 'utf8'))).toMatchObject({
      hub: 'https://10.0.0.5:8443',
      labSignature: false,
    });
  });

  test('a clean tree is built from the commit, not from the working directory', () => {
    expect(prepare().status).toBe(0);
    expect(recorded()).toBe(head);
    expect(readFileSync(log, 'utf8')).not.toContain(`${repo}:/repo:ro`);
  });

  test('an untracked file marks the build dirty', () => {
    inRepo('native/new.cs', 'x');
    expect(prepare().status).toBe(0);
    expect(recorded()).toBe(`${head}+dirty`);
  });

  test('a ref that is not a commit: exit 2', () => {
    expect(prepare(['--source-rev', 'no-such-ref']).status).toBe(2);
  });
});

describe('the update sequence', () => {
  const pubkey = Buffer.alloc(32, 7).toString('base64');
  const prepare = (extra: string[] = []) => {
    writeFileSync(log, '');
    rmSync(rel, { recursive: true, force: true });
    mkdirSync(rel);
    expect(
      run(['prepare', '--role', 'student', '--version', '0.2.0', '--dir', rel, '--no-audit', ...extra]).status,
    ).toBe(0);
    const publish = readFileSync(log, 'utf8')
      .split('\n')
      .find((line) => line.includes('publish-student.sh /out/')) as string;
    return { publish, recorded: JSON.parse(readFileSync(join(rel, 'prepare.json'), 'utf8')) };
  };

  test('prepare picks it before publish, hands it to the build and records it; a rollback release included', () => {
    const before = Math.floor(Date.now() / 1000);
    for (const extra of [[], ['--source-rev', head]]) {
      const { publish, recorded } = prepare(['--update-pubkey', pubkey, ...extra]);
      // Vaqt bo'yicha: keyinroq tayyorlangan qaytaruvchi reliz kattaroq raqam oladi.
      expect(recorded.sequence).toBeGreaterThanOrEqual(before);
      expect(recorded.sequence).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
      expect(publish).toContain(`-e NETSCHOOL_UPDATE_PUBLIC_KEY=${pubkey} `);
      expect(publish).toContain(`-e NETSCHOOL_UPDATE_SEQUENCE=${recorded.sequence} `);
    }
  });

  test('prepare hands the package version to the publish, so the service reports it', () => {
    expect(prepare().publish).toContain('-e NETSCHOOL_VERSION=0.2.0 ');
  });

  test('without an update key neither variable is passed', () => {
    const { publish, recorded } = prepare();
    expect(publish).not.toContain('NETSCHOOL_UPDATE');
    expect(recorded.sequence).toBeNull();
  });
});

describe('the NuGet audit', () => {
  const prepare = (extra: string[] = [], env: Record<string, string> = {}) =>
    run(['prepare', '--role', 'student', '--version', '0.2.0', '--dir', rel, ...extra], env);
  const runs = () =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('run '));
  const audited = () => JSON.parse(readFileSync(join(rel, 'prepare.json'), 'utf8')).audit;

  test('prepare audits every published project with network before the offline build', () => {
    expect(prepare().status).toBe(0);
    const restore = runs().findIndex((line) => line.includes('--network bridge') && line.includes('dotnet restore'));
    const publish = runs().findIndex((line) => line.includes('packaging/windows/student/publish-student.sh /out/'));
    expect(restore).toBeGreaterThanOrEqual(0);
    expect(publish).toBeGreaterThan(restore);
    for (const part of [
      'NetSchool.Student.Windows/NetSchool.Student.Windows.csproj',
      'NetSchool.Setup/NetSchool.Setup.csproj',
      '-p:NuGetAudit=true',
      '-warnaserror:NU1900;NU1905',
    ])
      expect(runs()[restore]).toContain(part);
    expect(runs()[publish]).toContain('--network none');
    expect(audited()).toBe(true);
  });

  test('a failed audit stops prepare before anything is built', () => {
    expect(prepare([], { AUDIT_FAILS: '1' }).status).not.toBe(0);
    expect(runs()).toHaveLength(1);
    expect(existsSync(join(rel, 'prepare.json'))).toBe(false);
  });

  test('--no-audit stays offline and records it', () => {
    expect(prepare(['--no-audit']).status).toBe(0);
    expect(runs().some((line) => line.includes('--network bridge'))).toBe(false);
    expect(audited()).toBe(false);
  });

  test('--release refuses an unaudited prepare; a lab verify still accepts it', () => {
    staged({ audit: false });
    refused(verify(), 1, 'NuGet auditsiz');
    expect(hasManifest()).toBe(false);
    expect(labVerify().status).toBe(0);
  });
});

test('running the script through a symlink does not silently do nothing', () => {
  symlinkSync(repo, join(work, 'link'));
  const result = run(['frobnicate'], {}, join(work, 'link', 'scripts/release-dotnet.mjs'));
  expect(result.status).toBe(2);
});
