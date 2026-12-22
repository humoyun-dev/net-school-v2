import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { assertOutsideRepo, isTimestamped, releaseManifest, signArgs } from '../../release-dotnet.mjs';

const SCRIPT = fileURLToPath(new URL('../../release-dotnet.mjs', import.meta.url));
const REPO = dirname(dirname(SCRIPT));
const PIN = 'S3cret-PIN-1234';
const HEX = 'a'.repeat(64);

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'release-dotnet-'));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const pkcs11 = (extra: Record<string, string> = {}) => ({
  NETSCHOOL_SIGN_PKCS11_MODULE: '/usr/lib/libeToken.dylib',
  NETSCHOOL_SIGN_PKCS11_URI: 'pkcs11:token=NetSchool;object=codesign',
  NETSCHOOL_SIGN_CERT_CHAIN: join(work, 'chain.pem'),
  NETSCHOOL_SIGN_TSA: 'http://tsa.example/rfc3161',
  ...extra,
});
const cli = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { PATH: process.env.PATH ?? '', HOME: work, ...env },
    encoding: 'utf8',
  });

describe('signArgs', () => {
  test('pkcs11: module, key URI, chain and RFC 3161 TSA, never the PIN', () => {
    const args = signArgs('pkcs11', '/x/a.msi', { env: pkcs11({ NETSCHOOL_SIGN_PIN: PIN }) });
    expect(args).toContain('-pkcs11module');
    expect(args[args.indexOf('-pkcs11module') + 1]).toBe('/usr/lib/libeToken.dylib');
    expect(args[args.indexOf('-ts') + 1]).toBe('http://tsa.example/rfc3161');
    expect(args).not.toContain('-pass');
    expect(args.join(' ')).not.toContain(PIN);
    expect(args.slice(args.indexOf('-readpass'), args.indexOf('-readpass') + 2)).toEqual(['-readpass', '-']);
  });

  test('pkcs11: a PIN inside the key URI would end up in argv and is refused', () => {
    expect(() =>
      signArgs('pkcs11', '/x/a.msi', { env: pkcs11({ NETSCHOOL_SIGN_PKCS11_URI: 'pkcs11:object=k;pin-value=1234' }) }),
    ).toThrow(/pin-value/);
  });

  test('pkcs11: a missing variable is a configuration error that names it', () => {
    const env = pkcs11();
    delete (env as Record<string, string | undefined>).NETSCHOOL_SIGN_PKCS11_MODULE;
    expect(() => signArgs('pkcs11', '/x/a.msi', { env })).toThrow(/NETSCHOOL_SIGN_PKCS11_MODULE/);
  });

  test('signtool: thumbprint and timestamp only, the PIN stays in the token window', () => {
    const env = { NETSCHOOL_SIGN_THUMBPRINT: 'AB'.repeat(20), NETSCHOOL_SIGN_TSA: 'http://tsa.example/rfc3161' };
    expect(signArgs('signtool', 'C:\\r\\a.msi', { env })).toEqual([
      'sign',
      '/sha1',
      'AB'.repeat(20),
      '/fd',
      'sha256',
      '/tr',
      'http://tsa.example/rfc3161',
      '/td',
      'sha256',
      'C:\\r\\a.msi',
    ]);
    expect(() => signArgs('signtool', 'a', { env: { ...env, NETSCHOOL_SIGN_PIN: PIN } })).toThrow(/PIN/);
  });

  test('lab: ephemeral key, chain and local lab TSA from NETSCHOOL_SIGN_LAB_DIR', () => {
    const args = signArgs('lab', '/x/a.exe', { env: { NETSCHOOL_SIGN_LAB_DIR: work }, out: '/x/a.exe.signing' });
    expect(args[args.indexOf('-key') + 1]).toBe(join(work, 'leaf.key'));
    expect(args[args.indexOf('-TSA-key') + 1]).toBe(join(work, 'tsa.key'));
    expect(args.slice(-4)).toEqual(['-in', '/x/a.exe', '-out', '/x/a.exe.signing']);
  });

  test('unknown signer', () => {
    expect(() => signArgs('hsm', 'a', { env: {} })).toThrow(/signer/);
  });
});

describe('assertOutsideRepo', () => {
  test('a .pfx inside the repo is refused, also through a symlink', () => {
    expect(() => assertOutsideRepo(join(REPO, 'packaging', 'org.pfx'))).toThrow(/repo/);
    expect(() => assertOutsideRepo(REPO)).toThrow(/repo/);
    symlinkSync(join(REPO, 'packaging'), join(work, 'link'));
    expect(() => assertOutsideRepo(join(work, 'link', 'org.pfx'))).toThrow(/repo/);
  });

  test.each([
    ['directory (main checkout)', (path: string) => mkdirSync(path)],
    ['file (another worktree)', (path: string) => writeFileSync(path, 'gitdir: /x')],
  ])('any checkout is refused: .git %s in an ancestor', (_kind, git) => {
    git(join(work, '.git'));
    mkdirSync(join(work, 'certs'));
    expect(() => assertOutsideRepo(join(work, 'certs', 'org.pfx'))).toThrow(/repo/);
  });

  test('a dangling symlink cannot be checked, so it is refused', () => {
    symlinkSync(join(REPO, 'packaging', 'missing.pfx'), join(work, 'dangling.pfx'));
    expect(() => assertOutsideRepo(join(work, 'dangling.pfx'))).toThrow();
  });

  // Faqat registrni farqlamaydigan fayl tizimida ma'noli (macOS): Linux'da bunday yo'l boshqa katalog.
  test.runIf(existsSync(REPO.toUpperCase()))('another letter case of a repo path is still the repo', () => {
    const shouted = join(dirname(REPO), REPO.slice(dirname(REPO).length + 1).toUpperCase(), 'packaging');
    expect(() => assertOutsideRepo(join(shouted, 'org.pfx'))).toThrow(/repo/);
    const env = pkcs11({ NETSCHOOL_SIGN_PKCS11_MODULE: join(shouted, 'evil.so') });
    expect(() => signArgs('pkcs11', '/x/a.msi', { env })).toThrow(/repo/);
  });

  test('a PKCS#11 module from a git-managed prefix (Homebrew) is not a key path', () => {
    mkdirSync(join(work, '.git'));
    const env = pkcs11({
      NETSCHOOL_SIGN_PKCS11_MODULE: join(work, 'lib', 'opensc.so'),
      NETSCHOOL_SIGN_CERT_CHAIN: join(tmpdir(), 'chain.pem'),
    });
    expect(() => signArgs('pkcs11', '/x/a.msi', { env })).not.toThrow();
  });

  test('.gitignore covers PKCS#12 key files', () => {
    const run = spawnSync('git', ['check-ignore', '--no-index', 'x.pfx', 'a/b.p12'], { cwd: REPO, encoding: 'utf8' });
    expect(run.stdout.trim().split('\n')).toEqual(['x.pfx', 'a/b.p12']);
  });

  test('outside paths pass, including a sibling whose name starts with the repo name', () => {
    expect(() => assertOutsideRepo(join(work, 'org.pfx'))).not.toThrow();
    expect(() => assertOutsideRepo(`${REPO}-sibling/org.pfx`)).not.toThrow();
  });
});

describe('releaseManifest', () => {
  const parts = {
    role: 'student',
    version: '0.2.0',
    commit: 'abcdef1',
    signer: 'lab',
    setupSha256: HEX,
    msiSha256: 'b'.repeat(64),
    publisherSha256: 'c'.repeat(64),
    timestamped: false,
    release: false,
  };

  test('keeps signer lab and timestamped false, nsuSha256 only when given', () => {
    const manifest = releaseManifest(parts);
    expect(manifest).toMatchObject({ signer: 'lab', timestamped: false });
    expect(Object.keys(manifest)).toEqual([
      'role',
      'version',
      'commit',
      'signer',
      'setupSha256',
      'msiSha256',
      'publisherSha256',
      'timestamped',
      'release',
    ]);
    expect(releaseManifest({ ...parts, nsuSha256: HEX }).nsuSha256).toBe(HEX);
  });

  test('rejects a bad signer, role or hash', () => {
    expect(() => releaseManifest({ ...parts, signer: 'self' })).toThrow(/signer/);
    expect(() => releaseManifest({ ...parts, role: 'admin' })).toThrow(/role/);
    expect(() => releaseManifest({ ...parts, msiSha256: 'xyz' })).toThrow(/msiSha256/);
    expect(() => releaseManifest({ ...parts, timestamped: 'yes' })).toThrow(/timestamped/);
    expect(() => releaseManifest({ ...parts, release: undefined })).toThrow(/release/);
  });
});

describe('sign command exit codes', () => {
  const file = () => {
    const path = join(work, 'a.msi');
    writeFileSync(path, 'x');
    return path;
  };

  test('missing environment: exit 2', () => {
    const run = cli(['sign', file(), '--signer', 'pkcs11']);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('NETSCHOOL_SIGN_PKCS11_MODULE');
  });

  test('certificate chain inside the repo: exit 2', () => {
    const run = cli(
      ['sign', file(), '--signer', 'pkcs11'],
      pkcs11({ NETSCHOOL_SIGN_CERT_CHAIN: join(REPO, 'org.pem') }),
    );
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('repo');
  });

  test('lab directory inside the repo: exit 2', () => {
    const run = cli(['sign', file(), '--signer', 'lab'], { NETSCHOOL_SIGN_LAB_DIR: join(REPO, 'packaging') });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('repo');
  });

  test('--release refuses the lab signer', () => {
    mkdirSync(join(work, 'lab'));
    const run = cli(['sign', file(), '--signer', 'lab', '--release'], { NETSCHOOL_SIGN_LAB_DIR: join(work, 'lab') });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('lab');
  });

  test('--release refuses signing without a timestamp authority', () => {
    const env = pkcs11();
    delete (env as Record<string, string | undefined>).NETSCHOOL_SIGN_TSA;
    const run = cli(['sign', file(), '--signer', 'pkcs11', '--release'], env);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('NETSCHOOL_SIGN_TSA');
  });

  test('unknown step: exit 2', () => {
    expect(cli(['frobnicate']).status).toBe(2);
  });
});

describe('lab-ca', () => {
  test('a separate TSA root with its own CRL, every file 0600', () => {
    const dir = join(work, 'lab');
    expect(cli(['lab-ca', '--dir', dir]).status).toBe(0);
    const cert = (name: string) => new X509Certificate(readFileSync(join(dir, name)));
    expect(cert('tsa.pem').checkIssued(cert('tsa-ca.pem'))).toBe(true);
    expect(cert('tsa.pem').checkIssued(cert('ca.pem'))).toBe(false);
    expect(cert('leaf.pem').checkIssued(cert('ca.pem'))).toBe(true);
    expect(readdirSync(dir)).toEqual(expect.arrayContaining(['crl.pem', 'tsa-crl.pem']));
    for (const name of readdirSync(dir)) expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
  }, 30_000);
});

describe('isTimestamped', () => {
  // osslsigncode 2.16 verify chiqishidan (qisqartirilgan).
  const signed =
    'Countersignatures:\n\tTimestamp time: Dec 21 17:31:45 2026 GMT\nTimestamp Server Signature verification: ok\nSignature verification: ok\n';
  const plain = 'Authenticated attributes:\n\tSigning time: Dec 21 17:31:45 2026 GMT\nSignature verification: ok\n';

  test('only a verified RFC 3161 countersignature counts', () => {
    expect(isTimestamped(signed)).toBe(true);
    expect(isTimestamped(plain)).toBe(false);
    expect(isTimestamped('Timestamp time: x\nTimestamp Server Signature verification: failed')).toBe(false);
  });
});
