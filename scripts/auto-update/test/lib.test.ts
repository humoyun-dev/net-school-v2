import { describe, expect, test } from 'vitest';
import {
  backupsToPrune,
  ciJobs,
  ciVerdict,
  decide,
  meshPinChanged,
  needsPcRelease,
  releaseArtifacts,
  replacesUpdate,
} from '../lib.mjs';

const BASE = {
  head: 'a',
  remote: 'b',
  branch: 'main',
  dirty: false,
  fastForward: true,
  failedSha: null,
  ci: 'green',
  activeLessons: 0,
};

describe('auto-update decision', () => {
  test('a new green commit outside lessons is deployed', () => {
    expect(decide(BASE)).toEqual({ action: 'deploy', reason: 'new_commit' });
  });

  test('nothing to do when the checkout is at origin/main', () => {
    expect(decide({ ...BASE, remote: 'a' }).action).toBe('idle');
  });

  test.each([
    [{ branch: 'feat/x' }, 'not_on_main'],
    [{ dirty: true }, 'dirty_checkout'],
    [{ fastForward: false }, 'local_commits'],
    [{ failedSha: 'b' }, 'failed_before'],
    [{ ci: 'red' }, 'ci_red'],
    [{ ci: 'pending' }, 'ci_pending'],
    [{ activeLessons: 1 }, 'lesson_active'],
  ])('waits when %o', (over, reason) => {
    expect(decide({ ...BASE, ...over })).toEqual({ action: 'wait', reason });
  });

  test('a commit that failed before is retried once main moves on', () => {
    expect(decide({ ...BASE, failedSha: 'old' }).action).toBe('deploy');
  });
});

describe('ci verdict', () => {
  const run = (status: string, conclusion: string | null, name = 'unit') => ({ name, status, conclusion });
  test('a required job that has not started yet keeps it pending (no early green right after a push)', () => {
    expect(ciVerdict([run('completed', 'success', 'GitGuardian')], ['unit', 'e2e'])).toBe('pending');
    expect(ciVerdict([run('completed', 'success', 'unit'), run('completed', 'success', 'e2e')], ['unit', 'e2e'])).toBe(
      'green',
    );
  });
  test('all completed and passing (skipped counts) is green', () => {
    expect(ciVerdict([run('completed', 'success'), run('completed', 'skipped')])).toBe('green');
  });
  test('no runs yet or one still running is pending', () => {
    expect(ciVerdict([])).toBe('pending');
    expect(ciVerdict([run('completed', 'success'), run('in_progress', null)])).toBe('pending');
  });
  test('any failure is red even while others run', () => {
    expect(ciVerdict([run('completed', 'failure'), run('queued', null)])).toBe('red');
    expect(ciVerdict([run('completed', 'cancelled')])).toBe('red');
  });
});

describe('pc release paths', () => {
  test('companion, helper and shared contracts code needs a release', () => {
    expect(needsPcRelease(['apps/companion/src/main/main.ts'])).toBe(true);
    expect(needsPcRelease(['native/helper/internal/service/software.go'])).toBe(true);
    expect(needsPcRelease(['packages/contracts/src/capabilities.ts'])).toBe(true);
    expect(needsPcRelease(['pnpm-lock.yaml'])).toBe(true);
  });
  test('hub-only code, tests, e2e and docs do not', () => {
    expect(
      needsPcRelease([
        'apps/api/src/web/static-web.ts',
        'apps/web/src/admin/recordings-page.tsx',
        'apps/companion/test/agent.test.ts',
        'apps/companion/e2e/app.e2e.ts',
        'apps/companion/README.md',
        'docs/adr/0030-screen-recording.md',
      ]),
    ).toBe(false);
  });
});

test('only a moved submodule pointer counts as a new MeshCentral pin', () => {
  expect(meshPinChanged(['apps/api/src/main.ts', 'infra/meshcentral/upstream'])).toBe(true);
  expect(meshPinChanged(['infra/meshcentral/upstream.lock.json', 'infra/meshcentral/Dockerfile'])).toBe(false);
  expect(meshPinChanged([''])).toBe(false);
});

test('release artifacts are read from the release output', () => {
  const out = [
    "qo'lda o'rnatish (birinchi marta): /r/apps/companion/out/netschool-companion-win32-x64.zip",
    'paneldan yangilash:               /r/apps/companion/out/netschool-c0f6519.1797750000.nsu',
  ].join('\n');
  expect(releaseArtifacts(out)).toEqual({
    zip: '/r/apps/companion/out/netschool-companion-win32-x64.zip',
    nsu: '/r/apps/companion/out/netschool-c0f6519.1797750000.nsu',
    version: 'c0f6519.1797750000',
  });
  expect(releaseArtifacts('build failed')).toBeNull();
});

test('only the oldest automatic backups are pruned', () => {
  const names = [
    'backup-netschool-before-main-202612201125.sql',
    'backup-netschool-auto-202612201200-aaaaaaa.sql',
    'backup-netschool-auto-202612201300-bbbbbbb.sql',
    'backup-netschool-auto-202612201400-ccccccc.sql',
    'admin_password',
  ];
  expect(backupsToPrune(names, 2)).toEqual(['backup-netschool-auto-202612201200-aaaaaaa.sql']);
  expect(backupsToPrune(names, 5)).toEqual([]);
});

test('ci job names are read from the workflow', () => {
  const yaml = [
    'name: ci',
    'on:',
    '  push:',
    'jobs:',
    '  unit:',
    '    runs-on: x',
    '    steps:',
    '      - run: a',
    '  helper-windows:',
    '    runs-on: y',
  ].join('\n');
  expect(ciJobs(yaml)).toEqual(['unit', 'helper-windows']);
});

test('an update supersedes only covered targets on the same OS and architecture', () => {
  const old = {
    id: 'old',
    type: 'update',
    packageName: 'NetSchool',
    status: 'paused',
    packageOs: 'linux',
    packageArch: 'amd64',
    targets: [{ deviceId: 'pc', status: 'pending' }],
  };
  const next = { ...old, id: 'new' };
  expect(replacesUpdate(next, old)).toBe(true);
  expect(replacesUpdate({ ...next, packageOs: 'windows' }, old)).toBe(false);
  expect(replacesUpdate({ ...next, packageArch: 'arm64' }, old)).toBe(false);
  expect(replacesUpdate({ ...next, targets: [{ deviceId: 'pc', status: 'failed' }] }, old)).toBe(false);
  expect(replacesUpdate({ ...next, targets: [] }, old)).toBe(false);
});
