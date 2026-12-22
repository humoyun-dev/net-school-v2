import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CRITERIA, GATE_ROWS } from '../../poc/criteria.mjs';

vi.setConfig({ testTimeout: 30_000 });

const SCRIPT = fileURLToPath(new URL('../apply-gated.sh', import.meta.url));
const POC = fileURLToPath(new URL('../../poc/', import.meta.url));
// GIT_* olib tashlanadi: test hech qachon haqiqiy ish daraxtiga merge qila olmasin.
const ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
};
let repo: string;

const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }).trim();
const put = (path: string, text: string) => {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
};
const commit = (message: string) => {
  git('add', '-A');
  git('commit', '-qm', message);
};
const apply = (...args: string[]) => spawnSync('bash', [SCRIPT, ...args], { cwd: repo, env: ENV, encoding: 'utf8' });

const table = (head: string, ids: string[], closed: string[]) =>
  `| ${head} | Holat |\n|---|---|\n${ids
    .map((id) => `| \`${id}\` | ${closed.includes(id) ? `passed (results/${id}.json#${id})` : 'not_tested'} |`)
    .join('\n')}\n`;

/** B06 qatorlarini haqiqiy tekshiruvchi qabul qiladigan dalil bilan yopadi. */
function closeB06() {
  const ids = Object.keys(GATE_ROWS).filter((id) => id.startsWith('B06.'));
  put(
    'docs/poc/results/p-manual.md',
    "- Reliz: hub `1`, talaba `1`, o'qituvchi `1`\n\nImzo yoki tasdiq (rol): QA muhandisi\n",
  );
  for (const id of ids) {
    put(
      `docs/poc/results/${id}.json`,
      JSON.stringify({
        schema: 'netschool-evidence/1',
        date: '2026-01-15',
        environment: 'windows-pc',
        release: { hub: '1', student: '1', teacher: '1' },
        conditions: { devices: ['PC-01'] },
        protocol: 'results/p-manual.md',
        steps: [{ id, status: 'passed', stat: 'count', value: 0, limit: 0, unit: 'ta' }],
      }),
    );
  }
  put('docs/poc/migration-gates.md', table('Darvoza', Object.keys(GATE_ROWS), ids));
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'apply-gated-'));
  git('init', '-q', '-b', 'main');
  mkdirSync(join(repo, 'scripts/poc'), { recursive: true });
  for (const file of ['criteria.mjs', 'matrix.mjs']) copyFileSync(join(POC, file), join(repo, 'scripts/poc', file));
  put('docs/poc/migration-gates.md', table('Darvoza', Object.keys(GATE_ROWS), []));
  put('docs/poc/migration-criteria.md', table('Mezon', Object.keys(CRITERIA), []));
  commit('base');
  git('switch', '-qc', 'prep/x');
  put('removed.txt', 'prepared\n');
  commit('prep');
  git('switch', '-q', 'main');
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

const unchanged = (result: ReturnType<typeof apply>, head: string, status: number) => {
  expect(result.status, result.stdout + result.stderr).toBe(status);
  expect(git('rev-parse', 'HEAD')).toBe(head);
  expect(existsSync(join(repo, 'removed.txt'))).toBe(false);
  expect(existsSync(join(repo, '.git/MERGE_HEAD'))).toBe(false);
};

describe('apply-gated.sh', () => {
  test('an open gate is not merged, prints the open rows and exits 1', () => {
    const head = git('rev-parse', 'HEAD');
    const result = apply('prep/x', 'H01');
    unchanged(result, head, 1);
    expect(result.stdout).toMatch(/gate H01: ochiq \(.*H01/);
  });

  test('a closed gate is merged with a merge commit', () => {
    closeB06();
    commit('evidence');
    const result = apply('prep/x', 'B06');
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('gate B06: yopiq');
    expect(git('rev-parse', 'HEAD^2')).toBe(git('rev-parse', 'prep/x'));
    expect(existsSync(join(repo, 'removed.txt'))).toBe(true);
  });

  test('one open gate among closed ones blocks the merge', () => {
    closeB06();
    commit('evidence');
    const head = git('rev-parse', 'HEAD');
    unchanged(apply('prep/x', 'B06', 'H01'), head, 1);
  });

  test('evidence that is not committed does not open the merge', () => {
    closeB06();
    const head = git('rev-parse', 'HEAD');
    unchanged(apply('prep/x', 'B06'), head, 1);
  });

  test('no gates, an unknown gate or an unknown branch never merge', () => {
    const head = git('rev-parse', 'HEAD');
    unchanged(apply('prep/x'), head, 2);
    unchanged(apply(), head, 2);
    unchanged(apply('prep/x', 'G99'), head, 1);
    unchanged(apply('prep/none', 'H01'), head, 2);
  });

  test('a checker that cannot run or confirms nothing never merges', () => {
    // Masalan symlink orqali chaqirilgan criteria.mjs hech narsa qilmay 0 bilan chiqadi.
    put('scripts/poc/criteria.mjs', '');
    commit('silent checker');
    let head = git('rev-parse', 'HEAD');
    unchanged(apply('prep/x', 'H01'), head, 1);
    rmSync(join(repo, 'scripts/poc/criteria.mjs'));
    commit('no checker');
    head = git('rev-parse', 'HEAD');
    unchanged(apply('prep/x', 'H01'), head, 1);
  });
});
