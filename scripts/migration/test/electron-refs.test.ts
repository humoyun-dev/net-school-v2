import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });

const SCRIPT = fileURLToPath(new URL('../electron-refs.sh', import.meta.url));
const ALLOW = 'tests/migration/electron-refs-allow.txt';
const ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
};
const DEPENDENCY = '{ "devDependencies": { "electron": "45.2.1" } }\n';
let repo: string;

const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }).trim();
function commit(files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git('add', '-A');
  git('commit', '-qm', 'x');
}
const refs = (args: string[] = [], env: Record<string, string> = {}) =>
  spawnSync('bash', [SCRIPT, ...args], { cwd: repo, env: { ...ENV, ...env }, encoding: 'utf8' });
function counts(expected: string, status: number, args: string[] = []) {
  const result = refs(args);
  expect(result.stdout, result.stderr).toContain(expected);
  expect(result.status, result.stderr).toBe(status);
  return result.stdout;
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'electron-refs-'));
  git('init', '-q', '-b', 'main');
  commit({ 'package.json': '{}\n' });
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe('electron-refs.sh', () => {
  test('a clean tree counts nothing', () => {
    counts('M15=0 M16=0', 0);
  });

  test('a dependency in package.json is M15', () => {
    commit({ 'package.json': DEPENDENCY });
    expect(counts('M15=1 M16=0', 1)).toContain('package.json:1:');
  });

  test('a companion e2e step in a workflow is M16', () => {
    commit({ '.github/workflows/ci.yml': '      - run: xvfb-run -a pnpm test:e2e:companion\n' });
    counts('M15=0 M16=1', 1);
  });

  test('lockfiles, nested scripts, Dockerfiles, packaging, NuGet and pnpm workspace are searched', () => {
    commit({
      'pnpm-lock.yaml': '  electron@45.2.1:\n',
      'apps/x/scripts/pack.mjs': "import 'electron-builder';\n",
      'infra/x/Dockerfile': 'ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1\n',
      'packaging/windows/check.ps1': 'Get-Process msedgewebview2\n',
      'native/x/x.csproj': '<PackageReference Include="Microsoft.Web.WebView2" />\n',
      'pnpm-workspace.yaml': '  electron: true\n',
    });
    counts('M15=6 M16=0', 1);
  });

  test('an allow list line removes an in-scope file; documents are out of scope or allowed', () => {
    commit({ 'docs/adr/x.md': 'Electron\n', 'docs/poc/spikes/x/package.json': DEPENDENCY });
    counts('M15=1 M16=0', 1);
    commit({ [ALLOW]: '# izoh\n\ndocs/* # tarixiy matn\n' });
    counts('M15=0 M16=0', 0);
  });

  test('the name of this tool is not a reference, but the rest of that line still counts', () => {
    commit({ '.github/workflows/ci.yml': '      - run: bash scripts/migration/electron-refs.sh\n' });
    counts('M15=0 M16=0', 0);
    commit({ '.github/workflows/ci.yml': '      - run: bash electron-refs.sh && npx electron .\n' });
    counts('M15=0 M16=1', 1);
  });

  test('the given revision is searched, not the working tree', () => {
    commit({ 'package.json': DEPENDENCY });
    git('branch', 'old');
    commit({ 'package.json': '{}\n' });
    counts('M15=0 M16=0', 0);
    counts('M15=1 M16=0', 1, ['old']);
  });

  test('it cannot report zero when it cannot search', () => {
    expect(refs(['no-such-rev']).status).toBe(2);
    expect(refs(['--bogus']).status).toBe(2);
    commit({ [ALLOW]: 'docs/*\n' });
    expect(refs().status).toBe(2);
    rmSync(join(repo, ALLOW));
    rmSync(join(repo, 'package.json'));
    commit({ 'readme.txt': 'x\n' });
    const empty = refs();
    expect(empty.status).toBe(2);
    expect(empty.stdout).not.toContain('M15=');
  });

  test('--evidence writes M15 and M16 through evidence.py and needs an explicit environment', () => {
    commit({ 'package.json': DEPENDENCY });
    const lab = join(repo, '..', `${repo.split('/').pop()}-lab`);
    const out = join(lab, 'e.json');
    const meta = ['--protocol', 'results/x-manual.md', '--hub', '1.0.0', '--student', '1.0.0', '--teacher', '1.0.0'];
    const env = { NETSCHOOL_LAB_EVIDENCE: lab };
    try {
      expect(refs(['--evidence', out, ...meta], env).status).toBe(2);
      const result = refs(['--evidence', out, '--environment', 'lab', ...meta], env);
      expect(result.status, result.stderr).toBe(1);
      const doc = JSON.parse(readFileSync(out, 'utf8'));
      expect(doc.environment).toBe('lab');
      expect(doc.conditions.rev).toBe(git('rev-parse', 'HEAD'));
      expect(doc.steps.map((s: { id: string; value: number }) => [s.id, s.value])).toEqual([
        ['M15', 1],
        ['M16', 0],
      ]);
    } finally {
      rmSync(lab, { recursive: true, force: true });
    }
  });

  test('clean-build evidence needs both MSI hashes and is refused on macOS', () => {
    const extra = mkdtempSync(join(tmpdir(), 'electron-refs-cb-'));
    const out = join(extra, 'e.json');
    writeFileSync(join(extra, 'uname'), '#!/bin/sh\necho "$FAKE_UNAME"\n');
    chmodSync(join(extra, 'uname'), 0o755);
    const hashes = { studentMsiSha256: 'a'.repeat(64), teacherMsiSha256: 'b'.repeat(64) };
    const record = (os: string, conditions: Record<string, string>) =>
      refs(
        [
          ...['--evidence', out, '--environment', 'clean-build', '--protocol', 'results/x-manual.md'],
          ...['--hub', '1.0.0', '--student', '1.0.0', '--teacher', '1.0.0'],
          ...['--conditions', JSON.stringify(conditions)],
        ],
        { FAKE_UNAME: os, PATH: `${extra}${delimiter}${process.env.PATH}` },
      );
    try {
      const incomplete: Record<string, string>[] = [
        {},
        { studentMsiSha256: hashes.studentMsiSha256 },
        { ...hashes, teacherMsiSha256: 'x' },
      ];
      for (const bad of incomplete) {
        expect(record('Linux', bad).status, JSON.stringify(bad)).toBe(2);
        expect(existsSync(out)).toBe(false);
      }
      // Bo'sh `uname -s` (yo'q yoki yiqilgan) muhitni isbotlamaydi.
      expect(record('', hashes).status).toBe(2);
      expect(existsSync(out)).toBe(false);
      // Chaqiruvchi bergan `uname` haqiqiysini almashtira olmaydi.
      const mac = record('Darwin', { ...hashes, uname: 'Linux' });
      expect(mac.status, mac.stderr).toBe(2);
      expect(existsSync(out)).toBe(false);
      const linux = record('Linux', hashes);
      expect(linux.status, linux.stderr).toBe(0);
      const doc = JSON.parse(readFileSync(out, 'utf8'));
      expect(doc.conditions).toEqual({ ...hashes, uname: 'Linux', rev: git('rev-parse', 'HEAD') });
      expect(doc.steps.map((s: { status: string }) => s.status)).toEqual(['passed', 'passed']);
    } finally {
      rmSync(extra, { recursive: true, force: true });
    }
  });
});
