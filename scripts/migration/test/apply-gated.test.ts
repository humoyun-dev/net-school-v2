import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CRITERIA, GATE_ROWS, PARITY_ROWS } from '../../poc/criteria.mjs';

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
    'docs/poc/results/o‘lchov-manual.md',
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
        protocol: 'results/o‘lchov-manual.md',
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
  put('docs/poc/migration-parity.md', table('Vazifa', PARITY_ROWS, []));
  commit('base');
  git('switch', '-qc', 'prep/x');
  put('removed.txt', 'prepared\n');
  commit('prep');
  git('switch', '-q', 'main');
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

/** HEAD: B06 dalili bor, indeks esa ochiq. Yopiq jadval repodan tashqariga chiqmaydigan .git/closed.md ga yoziladi. */
function openHeadWithClosedTable() {
  closeB06();
  const closed = readFileSync(join(repo, 'docs/poc/migration-gates.md'), 'utf8');
  put('docs/poc/migration-gates.md', table('Darvoza', Object.keys(GATE_ROWS), []));
  put('.git/closed.md', closed);
  commit('evidence, gate still open');
  return closed;
}
const refused = (status = 1) => {
  expect(git('status', '--porcelain')).toBe('');
  unchanged(apply('prep/x', 'B06'), git('rev-parse', 'HEAD'), status);
};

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

  test('a parity row marked passed without evidence blocks a closed gate', () => {
    closeB06();
    put('docs/poc/migration-parity.md', table('Vazifa', PARITY_ROWS, []).replace('| not_tested |', '| passed |'));
    commit('evidence');
    const result = apply('prep/x', 'B06');
    unchanged(result, git('rev-parse', 'HEAD'), 1);
    expect(result.stderr).toContain('passed needs evidence');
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

  // Quyidagi to'rt holatda ish daraxti darvozani «yopiq» ko'rsatadi, HEAD esa yo'q.
  test('untracked evidence hidden from git status does not open the merge', () => {
    git('config', 'status.showUntrackedFiles', 'no');
    closeB06();
    git('add', 'docs/poc/migration-gates.md');
    git('commit', '-qm', 'index only');
    unchanged(apply('prep/x', 'B06'), git('rev-parse', 'HEAD'), 1);
  });

  test('ignored evidence does not open the merge', () => {
    appendFileSync(join(repo, '.git/info/exclude'), 'docs/poc/results/\n');
    closeB06();
    commit('index only');
    unchanged(apply('prep/x', 'B06'), git('rev-parse', 'HEAD'), 1);
  });

  test('a committed symlink to evidence outside the repo does not open the merge', () => {
    const outside = mkdtempSync(join(tmpdir(), 'apply-gated-out-'));
    try {
      closeB06();
      renameSync(join(repo, 'docs/poc/results'), join(outside, 'results'));
      symlinkSync(join(outside, 'results'), join(repo, 'docs/poc/results'));
      commit('symlinked evidence');
      unchanged(apply('prep/x', 'B06'), git('rev-parse', 'HEAD'), 1);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('a closed index hidden by skip-worktree does not open the merge', () => {
    closeB06();
    git('add', 'docs/poc/results');
    git('commit', '-qm', 'evidence only');
    git('update-index', '--skip-worktree', 'docs/poc/migration-gates.md');
    unchanged(apply('prep/x', 'B06'), git('rev-parse', 'HEAD'), 1);
  });

  test('a gate reopened in the working tree but not committed does not merge', () => {
    closeB06();
    commit('evidence');
    put('docs/poc/migration-gates.md', table('Darvoza', Object.keys(GATE_ROWS), []));
    unchanged(apply('prep/x', 'B06'), git('rev-parse', 'HEAD'), 1);
  });

  // Quyidagi holatlarda HEAD da darvoza ochiq va `git status` toza, faqat eksport boshqa matn olishi mumkin edi.
  test('a smudge filter cannot close a gate that is open in HEAD', () => {
    openHeadWithClosedTable();
    git('config', 'filter.x.smudge', `cat >/dev/null; cat "${join(repo, '.git/closed.md')}"`);
    put('.git/info/attributes', 'docs/poc/migration-gates.md filter=x\n');
    refused();
  });

  test('git replace cannot close a gate that is open in HEAD', () => {
    openHeadWithClosedTable();
    const open = git('rev-parse', 'HEAD:docs/poc/migration-gates.md');
    git('replace', open, git('hash-object', '-w', '.git/closed.md'));
    refused();
  });

  test('export-subst cannot close a gate that is open in HEAD', () => {
    const closed = openHeadWithClosedTable();
    put('docs/poc/migration-gates.md', '$Format:%b$\n');
    put('.gitattributes', 'docs/poc/migration-gates.md export-subst\n');
    git('add', '-A');
    git('commit', '-qm', 'subst', '-m', closed);
    refused();
  });

  test('a case-variant evidence file cannot overwrite the real one', () => {
    closeB06();
    const path = 'docs/poc/results/B06.video.json';
    const passed = readFileSync(join(repo, path), 'utf8');
    put('.git/passed.json', passed);
    put(path, passed.replace('"status":"passed"', '"status":"failed"'));
    commit('failed evidence');
    const variant = 'docs/poc/results/b06.video.json';
    git('update-index', '--add', '--cacheinfo', `100644,${git('hash-object', '-w', '.git/passed.json')},${variant}`);
    git('commit', '-qm', 'variant');
    git('update-index', '--skip-worktree', variant);
    refused();
  });

  test('a tag literally named refs/heads/<name> is not a branch', () => {
    closeB06();
    commit('evidence');
    git('tag', 'refs/heads/prep/y', 'prep/x');
    const head = git('rev-parse', 'HEAD');
    unchanged(apply('prep/y', 'B06'), head, 2);
  });

  test('a tag with the same name as the branch is not what gets merged', () => {
    closeB06();
    commit('evidence');
    git('switch', '-qc', 'other');
    put('tagged.txt', 'not prepared\n');
    commit('tagged');
    git('tag', 'prep/x');
    git('switch', '-q', 'main');
    const result = apply('prep/x', 'B06');
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(git('rev-parse', 'HEAD^2')).toBe(git('rev-parse', 'refs/heads/prep/x'));
    expect(existsSync(join(repo, 'tagged.txt'))).toBe(false);
  });

  test('a conflicting merge is aborted and exits 1', () => {
    closeB06();
    put('removed.txt', 'main\n');
    commit('evidence and a conflicting file');
    const head = git('rev-parse', 'HEAD');
    const result = apply('prep/x', 'B06');
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(existsSync(join(repo, '.git/MERGE_HEAD'))).toBe(false);
    expect(git('status', '--porcelain')).toBe('');
    expect(readFileSync(join(repo, 'removed.txt'), 'utf8')).toBe('main\n');
  });

  test('a merge already in progress is left alone, not aborted', () => {
    closeB06();
    put('c.txt', 'main\n');
    commit('evidence');
    git('switch', '-qc', 'theirs', 'HEAD~1');
    put('c.txt', 'theirs\n');
    commit('theirs');
    git('switch', '-q', 'main');
    expect(() => git('merge', 'theirs')).toThrow();
    put('c.txt', 'resolved by hand\n');
    const result = apply('prep/x', 'B06');
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(existsSync(join(repo, '.git/MERGE_HEAD'))).toBe(true);
    expect(readFileSync(join(repo, 'c.txt'), 'utf8')).toBe('resolved by hand\n');
  });
});
