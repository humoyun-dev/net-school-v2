import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { CRITERIA, checkCriteria, checkGates, GATE_ROWS, gateStatus } from '../criteria.mjs';

let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'criteria-'));
  mkdirSync(join(base, 'results'));
  writeFileSync(join(base, 'results', 'p-manual.md'), '# bayonnoma\n');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const table = (head: string, rows: Record<string, string>) =>
  `# Indeks\n\n| ${head} | Holat |\n|---|---|\n${Object.entries(rows)
    .map(([id, cell]) => `| \`${id}\` | ${cell} |`)
    .join('\n')}\n`;
const criteriaMd = (cells: Record<string, string> = {}) =>
  table('Mezon', Object.fromEntries(Object.keys(CRITERIA).map((id) => [id, cells[id] ?? 'not_tested'])));
const gatesMd = (cells: Record<string, string> = {}) =>
  table('Darvoza', Object.fromEntries(Object.keys(GATE_ROWS).map((id) => [id, cells[id] ?? 'not_tested'])));

type Step = Record<string, unknown>;
// Mezon uchun to'g'ri dalil; `patch` yuqori daraja, `step` qadam maydonlarini almashtiradi.
function put(id: string, patch: Record<string, unknown> = {}, step: Step = {}, file = `${id}.json`) {
  const rule = id in CRITERIA ? CRITERIA[id as keyof typeof CRITERIA] : null;
  const body = {
    schema: 'netschool-evidence/1',
    date: '2026-12-21',
    environment: rule ? rule.environments[0] : (GATE_ROWS as Record<string, string>)[id],
    release: { hub: '1', student: '1', teacher: '1' },
    conditions: { server: { cores: 16, ramGiB: 32 } },
    clockSync: { maxOffsetMs: 0.5, hosts: ['a'] },
    protocol: 'results/p-manual.md',
    steps: [{ id, status: 'passed', stat: 'p95', value: 0, limit: rule?.limit ?? 0, unit: 'x', ...step }],
    ...patch,
  };
  writeFileSync(join(base, 'results', file), JSON.stringify(body));
  return `passed (results/${file}#${id})`;
}
const passAllCriteria = () => Object.fromEntries(Object.keys(CRITERIA).map((id) => [id, put(id)]));
const passRows = (ids: string[]) => Object.fromEntries(ids.map((id) => [id, put(id)]));

describe('criteria index', () => {
  test('a fresh index with all rows not_tested has no errors', () => {
    expect(checkCriteria(criteriaMd(), base)).toEqual([]);
    expect(checkGates(gatesMd(), base)).toEqual([]);
  });

  test('CRITERIA keeps the spec limits verbatim', () => {
    const limits = Object.fromEntries(Object.entries(CRITERIA).map(([id, c]) => [id, c.limit]));
    expect(limits).toEqual({
      K01: 2,
      K02: 50,
      K03: 250,
      K04: 150,
      K05: 2,
      K06: 5,
      K07: 0.1,
      K08: 70,
      K09: 75,
      K10: 0,
      K11: 0,
      K12: 0,
      M13: 0,
      M14: 0,
      M15: 0,
      M16: 0,
      M17: 0,
      M18: 0,
    });
  });

  test('a fully evidenced K02 passes', () => {
    expect(checkCriteria(criteriaMd({ K02: put('K02', {}, { value: 49.9 }) }), base)).toEqual([]);
  });

  const bad: [string, Record<string, unknown>, Step][] = [
    ['lab environment', { environment: 'lab' }, {}],
    ['release environment for a campus criterion', { environment: 'release' }, {}],
    ['null value', {}, { value: null }],
    ['value over the limit', {}, { value: 51 }],
    ['passed label over a failed step', {}, { status: 'failed' }],
    ['clock offset 1.5 ms', { clockSync: { maxOffsetMs: 1.5, hosts: ['a'] } }, {}],
    ['no clockSync', { clockSync: undefined }, {}],
    ['12-core server', { conditions: { server: { cores: 12, ramGiB: 32 } } }, {}],
    ['wrong schema', { schema: 'x' }, {}],
    ['incomplete release', { release: { hub: '1' } }, {}],
    ['missing protocol file', { protocol: 'results/none-manual.md' }, {}],
  ];
  test.each(bad)('K02 is rejected for %s', (_name, patch, step) => {
    expect(checkCriteria(criteriaMd({ K02: put('K02', patch, step) }), base)).toEqual([expect.stringMatching(/K02/)]);
  });

  test('K10 with observed below expected is rejected, equal is accepted', () => {
    const gap = put('K10', {}, { expected: 30, observed: 29 });
    expect(checkCriteria(criteriaMd({ K10: gap }), base)).toEqual([expect.stringMatching(/K10.*observed/)]);
    const full = put('K10', {}, { expected: 30, observed: 30 }, 'full.json');
    expect(checkCriteria(criteriaMd({ K10: full }), base)).toEqual([]);
  });

  test('server and clock rules apply to the right criteria only', () => {
    const small = { conditions: { server: { cores: 12, ramGiB: 32 } }, clockSync: undefined };
    expect(checkCriteria(criteriaMd({ K01: put('K01', small) }), base)).toEqual([]);
    for (const id of ['K03', 'K05', 'K06', 'K08', 'K09']) {
      expect(checkCriteria(criteriaMd({ [id]: put(id, small) }), base)).toEqual([expect.stringMatching(id)]);
    }
  });

  test('a manual record never closes a criterion', () => {
    expect(checkCriteria(criteriaMd({ K04: 'passed (results/p-manual.md)' }), base)).toEqual([
      expect.stringMatching(/K04.*results\/\*\.json#step/),
    ]);
    expect(checkCriteria(criteriaMd({ K04: 'passed' }), base)).toEqual([expect.stringMatching(/K04.*evidence/)]);
  });

  test('evidence outside results/ is refused (lab files live elsewhere)', () => {
    writeFileSync(join(base, 'lab.json'), '{}');
    expect(checkCriteria(criteriaMd({ K02: 'passed (lab.json#K02)' }), base)).toEqual([
      expect.stringMatching(/K02.*results/),
    ]);
  });

  test('the row id must match the step id', () => {
    const cell = put('K04', {}, {}, 'k04.json');
    expect(checkCriteria(criteriaMd({ K05: cell }), base)).toEqual([expect.stringMatching(/K05.*K04/)]);
  });

  test('17 rows, a duplicate row and an unknown row are rejected', () => {
    const rows = Object.fromEntries(Object.keys(CRITERIA).map((id) => [id, 'not_tested']));
    delete (rows as Record<string, string>).M18;
    expect(checkCriteria(table('Mezon', rows), base).join('\n')).toMatch(/M18/);
    const dup = `${criteriaMd()}| \`K05\` | not_tested |\n`;
    expect(checkCriteria(dup, base).join('\n')).toMatch(/K05.*twice|duplicate/i);
    expect(checkCriteria(table('Mezon', { ...rows, K99: 'not_tested' }), base).join('\n')).toMatch(/K99/);
  });
});

describe('gates', () => {
  test('gate E07 is open on a fresh index and lists B06 and E07 rows', () => {
    const r = gateStatus({ gates: gatesMd(), criteria: criteriaMd() }, base, 'E07');
    expect(r.closed).toBe(false);
    expect(r.open).toEqual(
      expect.arrayContaining([
        'B06.video',
        'B06.xizmat',
        'B06.paket',
        'E07.imzo',
        'E07.migratsiya',
        'E07.qaytish',
        'E07.ruxsat',
        'E07.p1',
      ]),
    );
  });

  test('B06 closes only with valid windows-pc evidence on every row', () => {
    const rows = ['B06.video', 'B06.xizmat', 'B06.paket'];
    expect(gateStatus({ gates: gatesMd(passRows(rows)), criteria: criteriaMd() }, base, 'B06')).toEqual({
      closed: true,
      open: [],
    });
    const lab = { ...passRows(rows), 'B06.paket': put('B06.paket', { environment: 'lab' }, {}, 'lab.json') };
    const r = gateStatus({ gates: gatesMd(lab), criteria: criteriaMd() }, base, 'B06');
    expect(r).toEqual({ closed: false, open: ['B06.paket'] });
    expect(checkGates(gatesMd(lab), base)).toEqual([expect.stringMatching(/B06\.paket/)]);
  });

  test('a passed gate row with a manual record does not close the gate', () => {
    const gates = { ...passRows(['B06.video', 'B06.xizmat']), 'B06.paket': 'passed (results/p-manual.md)' };
    expect(gateStatus({ gates: gatesMd(gates), criteria: criteriaMd() }, base, 'B06').closed).toBe(false);
  });

  test('G01 stays open while F07 is open even if its own row passed', () => {
    const r = gateStatus({ gates: gatesMd(passRows(['G01'])), criteria: criteriaMd() }, base, 'G01');
    expect(r.closed).toBe(false);
    expect(r.open).toEqual(expect.arrayContaining(['F07.tiklash', 'F07.reja']));
    expect(r.open).not.toContain('G01');
  });

  const through = (last: string) => {
    const order = Object.keys(GATE_ROWS);
    return passRows(order.slice(0, order.indexOf(last) + 1));
  };

  test('G05 needs K01-K12 closed as well', () => {
    const gates = gatesMd(through('G05'));
    const { K07: _skipped, ...rest } = passAllCriteria();
    const r = gateStatus({ gates, criteria: criteriaMd(rest) }, base, 'G05');
    expect(r).toEqual({ closed: false, open: ['K07'] });
    expect(gateStatus({ gates, criteria: criteriaMd(passAllCriteria()) }, base, 'G05')).toEqual({
      closed: true,
      open: [],
    });
  });

  test('H01 stays open while M14 is open', () => {
    const gates = gatesMd(through('H01'));
    const criteria = passAllCriteria();
    delete (criteria as Record<string, string>).M14;
    const r = gateStatus({ gates, criteria: criteriaMd(criteria) }, base, 'H01');
    expect(r).toEqual({ closed: false, open: ['M14'] });
  });
});
