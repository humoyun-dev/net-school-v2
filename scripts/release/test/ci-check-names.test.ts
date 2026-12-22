import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { ciJobs } from '../../auto-update/lib.mjs';

const block = (yaml: string, job: string) =>
  yaml.split(new RegExp(`^  ${job}:\\s*$`, 'm'))[1]?.split(/^ {2}[A-Za-z0-9_-]+:\s*$/m)[0] ?? '';

// auto-update (ADR 0032) `ci.yml` dagi ish ID larini check-run nomi deb kutadi. `strategy.matrix`, ishdagi `name:` yoki
// reusable workflow (`uses:`) boshqa nom beradi ("student-unix (macos-latest)"): majburiy nom hech qachon paydo
// bo'lmaydi va deploy abadiy kutadi.
const unreachable = (yaml: string) =>
  ciJobs(yaml).filter((job) => /^ {4}(name|uses|strategy):/m.test(block(yaml, job)));

const ci = readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8');

// Osilgan ish GitHub'ning 360 daqiqalik chegarasigacha turadi va auto-update deploy'i shu payt kutadi.
test('every job has a time limit', () => {
  expect(ciJobs(ci).filter((job) => !/^ {4}timeout-minutes: \d+$/m.test(block(ci, job)))).toEqual([]);
});

test('every job auto-update waits for appears under its own id', () => {
  expect(ciJobs(ci).length).toBeGreaterThan(5);
  expect(unreachable(ci)).toEqual([]);
  // Trigger yo'qolsa yoki yo'l filtri qo'shilsa, ba'zi commitlarda hech qaysi nom chiqmaydi.
  expect(ci).toMatch(/^on:\n {2}push:\n {4}branches: \[main\]$/m);
  expect(ci.split('\njobs:')[0]).not.toMatch(/paths(-ignore)?:/);
});

test.each([
  ['matrix', '    strategy:\n      matrix:\n        os: [a, b]\n'],
  ['job name', '    name: Boshqa nom\n'],
  ['reusable workflow', '    uses: ./.github/workflows/x.yml\n'],
])('a %s hides the job id', (_, lines) => {
  expect(unreachable(`jobs:\n  ok:\n    runs-on: x\n  bad:\n${lines}  # izoh\n  last:\n    runs-on: x\n`)).toEqual([
    'bad',
  ]);
});
