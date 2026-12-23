import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

const SCRIPT = fileURLToPath(new URL('../clean-build.sh', import.meta.url));
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
// Soxta docker: har chaqiriqni bir satrda yozadi, stdin ni yutadi, MSI xeshlarini STUB_SUMS dan beradi.
const STUB = `#!/bin/sh
printf '%s ' "$@" | tr '\\n' ' ' >>"$STUB_LOG"; echo >>"$STUB_LOG"
case " $* " in *" -i "*) cat >/dev/null ;; esac
if [ -n "$STUB_FAIL" ]; then case "$*" in *"$STUB_FAIL"*) exit 1 ;; esac; fi
case "$1" in
  build) cat >/dev/null; echo sha256:pack ;;
  run) case "$*" in *sha256sum*) cat "$STUB_SUMS" ;; esac ;;
esac
`;
let dir: string;
let repo: string;
let out: string;

const ENV = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|NS_)/.test(k))),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
  PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`,
  NETSCHOOL_LAB_EVIDENCE: join(dir, 'lab'),
  STUB_LOG: join(dir, 'docker.log'),
  STUB_SUMS: join(dir, 'sums'),
});
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: ENV(), encoding: 'utf8' }).trim();
function commit(files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git('add', '-A');
  git('commit', '-qm', 'x');
}
const sums = (...hashes: string[]) =>
  writeFileSync(join(dir, 'sums'), hashes.map((h, i) => `${h}  msi-${i}\n`).join(''));
const args = () => [
  ...['HEAD', '--out', out, '--environment', 'lab', '--protocol', 'results/x-manual.md'],
  ...['--hub', '1.0.0', '--student', '1.0.1', '--teacher', '1.0.2'],
];
const build = (argv = args(), env: Record<string, string> = {}) =>
  spawnSync('bash', [SCRIPT, ...argv], { cwd: repo, env: { ...ENV(), ...env }, encoding: 'utf8' });
const calls = () =>
  existsSync(join(dir, 'docker.log'))
    ? readFileSync(join(dir, 'docker.log'), 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
    : [];
function volumeRemoved() {
  const created = calls().find((c) => c.startsWith('volume create '));
  expect(created).toMatch(/^volume create nsclean-/);
  expect(calls()).toContain(created?.replace('create', 'rm'));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'clean-build-'));
  repo = join(dir, 'repo');
  out = join(dir, 'lab', 'clean.json');
  mkdirSync(join(dir, 'bin'));
  mkdirSync(repo);
  writeFileSync(join(dir, 'bin/docker'), STUB);
  chmodSync(join(dir, 'bin/docker'), 0o755);
  // `clean-build` dalili macOS da rad etiladi: sinov har qayerda Linux deb ko'radi.
  writeFileSync(join(dir, 'bin/uname'), '#!/bin/sh\necho Linux\n');
  chmodSync(join(dir, 'bin/uname'), 0o755);
  git('init', '-q', '-b', 'main');
  commit({ 'package.json': '{}\n', 'packaging/windows/teacher/Dockerfile': 'FROM scratch\n' });
  sums(A, A, B, B);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('clean-build.sh', () => {
  test('builds from the archived revision in a new volume, offline for Go, and records M15/M16', () => {
    const result = build();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const doc = JSON.parse(readFileSync(out, 'utf8'));
    expect(doc.steps.map((s: { id: string; value: number }) => [s.id, s.value])).toEqual([
      ['M15', 0],
      ['M16', 0],
    ]);
    expect(doc.conditions).toEqual({
      studentMsiSha256: A,
      teacherMsiSha256: B,
      uname: 'Linux',
      rev: git('rev-parse', 'HEAD'),
    });

    const runs = calls().filter((c) => c.startsWith('run '));
    // Hech bir konteynerga xost katalogi ulanmaydi: faqat nomli volume'lar.
    for (const call of runs) expect(call).not.toMatch(/ -v [./~]| --mount /);
    const step = (marker: string) => runs.filter((c) => c.includes(marker));
    expect(step('pnpm install --frozen-lockfile')[0]).toMatch(/node:24 .*pnpm build:web.*pnpm typecheck/);
    expect(step('go build')[0]).toMatch(/--network none .*netschool-gomod:\/modules:ro.*GOPROXY=off.*golang:1\.26\.12/);
    const publishes = step('publish-student.sh');
    expect(publishes).toHaveLength(2);
    for (const call of publishes)
      expect(call).toMatch(/netschool-gomod:\/modules:ro.*GOPROXY=off.*sdk:10\.0\.405.*NetSchool\.Teacher\.csproj/);
    // Talaba publish'i MSI versiyasini oladi (xizmat hubga shuni yuboradi); takroriy yig'ishda ham bir xil.
    for (const call of publishes) expect(call).toMatch(/NETSCHOOL_VERSION="\$2" sh .*publish-student\.sh.* 1\.0\.1$/);
    expect(step('sha256sum')[0]).toMatch(/--network none .*--role student.* sh 1\.0\.1 1\.0\.2$/);
    volumeRemoved();
  });

  test('a clean-build record made through this script is accepted', () => {
    const result = build(args().map((a) => (a === 'lab' ? 'clean-build' : a)));
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const doc = JSON.parse(readFileSync(out, 'utf8'));
    expect(doc.environment).toBe('clean-build');
    expect(doc.steps.map((s: { status: string }) => s.status)).toEqual(['passed', 'passed']);
  });

  test('different or missing MSI hashes fail without evidence', () => {
    for (const bad of [
      [A, B, B, B],
      [A, A, B, A],
      [A, A, B],
    ]) {
      sums(...bad);
      expect(build().status).toBe(1);
      expect(existsSync(out)).toBe(false);
    }
    volumeRemoved();
  });

  test('a failing stage stops the run, writes nothing and removes the volume', () => {
    for (const fail of ['pnpm install', 'go build', 'publish-student.sh', 'sha256sum']) {
      rmSync(join(dir, 'docker.log'), { force: true });
      expect(build(args(), { STUB_FAIL: fail }).status, fail).not.toBe(0);
      expect(existsSync(out)).toBe(false);
      volumeRemoved();
    }
  });

  test('a remaining Electron reference is recorded and exits 1', () => {
    commit({ 'package.json': '{ "devDependencies": { "electron": "45.2.1" } }\n' });
    const result = build();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(JSON.parse(readFileSync(out, 'utf8')).steps[0]).toMatchObject({ id: 'M15', value: 1 });
  });

  test('bad arguments, a missing Go cache or existing output stop before any container runs', () => {
    expect(build([]).status).toBe(2);
    expect(build(args().map((a) => (a === '1.0.1' ? '1' : a))).status).toBe(2);
    expect(build(args().map((a) => (a === 'lab' ? 'campus' : a))).status).toBe(2);
    expect(build(args().map((a) => (a === 'HEAD' ? 'nope' : a))).status).toBe(2);
    expect(build(args(), { STUB_FAIL: 'volume inspect' }).status).toBe(2);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, 'x');
    expect(build().status).toBe(2);
    expect(calls().filter((c) => !c.startsWith('volume inspect'))).toEqual([]);
  });
});
