import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { CRITERIA, checkGates, GATE_ROWS } from '../criteria.mjs';

const doc = (path: string) => fileURLToPath(new URL(`../../../docs/poc/${path}`, import.meta.url));
const RUNBOOK = readFileSync(doc('migration-g-rollout.md'), 'utf8');
let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'rollout-'));
  mkdirSync(join(base, 'results'));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

// Runbook jadvalidagi to'lqin qatorlari: [to'lqin, xona / PC, mezonlar].
const waves = RUNBOOK.split('\n')
  .filter((l) => /^\| G0[1-5] \|/.test(l))
  .map((l) => l.split('|').map((c) => c.trim()))
  .filter((c) => c.length === 8)
  .map((c) => [c[1], c[2], c[6]]);

test('wave table keeps the 1 → 10 → 30 → 60 → 100 room plan', () => {
  expect(waves.map(([id, scale]) => [id, scale])).toEqual([
    ['G01', '1 / 30'],
    ['G02', '10 / 300'],
    ['G03', '30 / 900'],
    ['G04', '60 / 1 800'],
    ['G05', '100 / 3 000'],
  ]);
  expect(Object.keys(GATE_ROWS)).toEqual(expect.arrayContaining(waves.map(([id]) => id)));
});

test('every criterion named in the wave table exists, and only G05 covers all K01–K12', () => {
  const ids = (cell: string) =>
    [...cell.matchAll(/([KM]\d\d)(?:–([KM]\d\d))?/g)].flatMap(([, from, to]) => {
      const first = Number(from.slice(1));
      return Array.from(
        { length: to ? Number(to.slice(1)) - first + 1 : 1 },
        (_, i) => `${from[0]}${String(first + i).padStart(2, '0')}`,
      );
    });
  for (const [, , cell] of waves) for (const id of ids(cell)) expect(CRITERIA).toHaveProperty(id);
  const g05 = ids(waves.find(([id]) => id === 'G05')?.[2] ?? '');
  expect(g05).toEqual(Object.keys(CRITERIA).filter((id) => id.startsWith('K')));
  for (const [id, , cell] of waves.filter(([id]) => id !== 'G05')) expect(ids(cell).length, id).toBeLessThan(12);
});

test('runbook keeps the spec stop rule and never rolls back to Electron', () => {
  expect(RUNBOOK).toContain("«Xato amal yoki ma'lumot yo'qolishi aniqlansa, tarqatish to'xtatiladi.»");
  expect(RUNBOOK).toContain("Qaytish hech qachon Electron'ga bo'lmaydi.");
});

test('the blank wave-day template cannot pass as a protocol', () => {
  copyFileSync(doc('templates/g-wave-day.md'), join(base, 'results', 'tpl-manual.md'));
  writeFileSync(
    join(base, 'results', 'G01.json'),
    JSON.stringify({
      schema: 'netschool-evidence/1',
      date: '2026-01-15',
      environment: 'campus',
      release: { hub: '1', student: '1', teacher: '1' },
      conditions: { devices: ['PC-01'] },
      protocol: 'results/tpl-manual.md',
      steps: [{ id: 'G01', status: 'passed', stat: 'count', value: 0, limit: 0, unit: 'ta' }],
    }),
  );
  const gates = `| Darvoza | Holat |\n|---|---|\n${Object.keys(GATE_ROWS)
    .map((id) => `| \`${id}\` | ${id === 'G01' ? 'passed (results/G01.json#G01)' : 'not_tested'} |`)
    .join('\n')}\n`;
  expect(checkGates(gates, base)).toEqual([expect.stringMatching(/G01.*protocol/)]);
});
