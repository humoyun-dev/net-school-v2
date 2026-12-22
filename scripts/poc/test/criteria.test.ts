import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { CRITERIA, checkCriteria, checkGates, checkParity, GATE_ROWS, gateStatus, PARITY_ROWS } from '../criteria.mjs';

const TEMPLATE = fileURLToPath(new URL('../../../docs/poc/templates/migration-protocol.md', import.meta.url));
const PROTOCOL =
  "# Bayonnoma\n\n- Reliz: hub `1`, talaba `1`, o'qituvchi `1`\n\nImzo yoki tasdiq (rol): QA muhandisi\n";
let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'criteria-'));
  mkdirSync(join(base, 'results'));
  writeFileSync(join(base, 'results', 'p-manual.md'), PROTOCOL);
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
    date: '2026-01-15',
    environment: rule ? rule.environments[0] : (GATE_ROWS as Record<string, string>)[id],
    release: { hub: '1', student: '1', teacher: '1' },
    conditions: { server: { cores: 16, ramGiB: 32 }, devices: ['PC-01'] },
    clockSync: { maxOffsetMs: 0.5, hosts: ['hub-1', 'pc-1'] },
    protocol: 'results/p-manual.md',
    steps: [
      {
        id,
        status: 'passed',
        stat: rule?.stat ?? 'count',
        value: 0,
        limit: rule?.limit ?? 0,
        unit: rule?.unit ?? 'ta',
        ...(rule?.requiresExpected ? { expected: 30, observed: 30 } : {}),
        ...step,
      },
    ],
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
    ['mean instead of p95', {}, { stat: 'mean' }],
    ['wrong unit', {}, { unit: 's' }],
    ['limit changed in the file', {}, { limit: 500 }],
    ['negative value', {}, { value: -1 }],
    ['template date placeholder', { date: 'YYYY-MM-DD' }, {}],
    ['impossible calendar date', { date: '2026-02-30' }, {}],
    ['future date', { date: '2999-01-01' }, {}],
    ['missing date', { date: undefined }, {}],
    ['placeholder release', { release: { hub: 'TODO', student: '1', teacher: '1' } }, {}],
    ['empty release value', { release: { hub: '', student: '1', teacher: '1' } }, {}],
    ['no hardware id', { conditions: { server: { cores: 16, ramGiB: 32 } } }, {}],
    ['empty devices', { conditions: { server: { cores: 16, ramGiB: 32 }, devices: [] } }, {}],
    ['conditions as an array', { conditions: ['devices'] }, {}],
    ['negative clock offset', { clockSync: { maxOffsetMs: -0.1, hosts: ['a'] } }, {}],
    ['clock without hosts', { clockSync: { maxOffsetMs: 0.1, hosts: [] } }, {}],
    ['clock hosts missing', { clockSync: { maxOffsetMs: 0.1 } }, {}],
    ['lab marker withinLimit', {}, { details: { withinLimit: true } }],
    ['mac host', { conditions: { server: { cores: 16, ramGiB: 32 }, devices: ['MacBook-Pro'] } }, {}],
    ['wine device', { conditions: { server: { cores: 16, ramGiB: 32 }, devices: ['PC-01', 'wine-vm'] } }, {}],
    ['mac clock host', { clockSync: { maxOffsetMs: 0.1, hosts: ['macbook.local'] } }, {}],
  ];
  test.each(bad)('K02 is rejected for %s', (_name, patch, step) => {
    expect(checkCriteria(criteriaMd({ K02: put('K02', patch, step) }), base)).toEqual([expect.stringMatching(/K02/)]);
  });

  test('message counters need expected > 0 and observed equal to it', () => {
    for (const id of ['K10', 'K11', 'K12']) {
      const cases: Step[] = [
        { expected: 30, observed: 29 },
        { expected: 0, observed: 0 },
        { expected: null, observed: null },
        { expected: 30, observed: null },
        { expected: undefined, observed: undefined },
      ];
      for (const [i, extra] of cases.entries()) {
        const cell = put(id, {}, extra, `${id}-${i}.json`);
        expect(checkCriteria(criteriaMd({ [id]: cell }), base), `${id} ${JSON.stringify(extra)}`).toEqual([
          expect.stringMatching(new RegExp(`${id}.*(expected|observed)`)),
        ]);
      }
      const full = put(id, {}, { expected: 30, observed: 30 }, `${id}-ok.json`);
      expect(checkCriteria(criteriaMd({ [id]: full }), base)).toEqual([]);
    }
  });

  test('null/null expected on another criterion is rejected too', () => {
    const cell = put('K02', {}, { expected: null, observed: null });
    expect(checkCriteria(criteriaMd({ K02: cell }), base)).toEqual([expect.stringMatching(/K02.*expected/)]);
  });

  test('server and clock rules apply to the right criteria only', () => {
    const small = { conditions: { server: { cores: 12, ramGiB: 32 }, devices: ['PC-01'] }, clockSync: undefined };
    expect(checkCriteria(criteriaMd({ K01: put('K01', small) }), base)).toEqual([]);
    for (const id of ['K03', 'K05', 'K06', 'K08', 'K09']) {
      expect(checkCriteria(criteriaMd({ [id]: put(id, small) }), base)).toEqual([expect.stringMatching(id)]);
    }
  });

  test('details: null is tolerated', () => {
    expect(checkCriteria(criteriaMd({ K02: put('K02', {}, { details: null }) }), base)).toEqual([]);
  });

  test('protocol must be filled in: empty file and the blank template are refused', () => {
    writeFileSync(join(base, 'results', 'empty-manual.md'), '');
    expect(checkCriteria(criteriaMd({ K02: put('K02', { protocol: 'results/empty-manual.md' }) }), base)).toEqual([
      expect.stringMatching(/K02.*protocol/),
    ]);
    copyFileSync(TEMPLATE, join(base, 'results', 'tpl-manual.md'));
    expect(checkCriteria(criteriaMd({ K02: put('K02', { protocol: 'results/tpl-manual.md' }) }), base)).toEqual([
      expect.stringMatching(/K02.*protocol/),
    ]);
  });

  test('protocol must name the evidence release and a signer role', () => {
    writeFileSync(
      join(base, 'results', 'other-manual.md'),
      "- Reliz: hub `9`, talaba `9`, o'qituvchi `9`\n\nImzo yoki tasdiq (rol): QA\n",
    );
    expect(checkCriteria(criteriaMd({ K02: put('K02', { protocol: 'results/other-manual.md' }) }), base)).toEqual([
      expect.stringMatching(/K02.*protocol/),
    ]);
    writeFileSync(
      join(base, 'results', 'nosign-manual.md'),
      "- Reliz: hub `1`, talaba `1`, o'qituvchi `1`\n\nImzo yoki tasdiq (rol):\n",
    );
    expect(checkCriteria(criteriaMd({ K02: put('K02', { protocol: 'results/nosign-manual.md' }) }), base)).toEqual([
      expect.stringMatching(/K02.*protocol/),
    ]);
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

  test('gate steps are pinned to value 0, limit 0, count/ta', () => {
    const cases: Step[] = [
      { value: 1, limit: 1 },
      { value: 3, limit: 5 },
      { limit: 5 },
      { stat: 'p95' },
      { unit: 'ms' },
    ];
    for (const [i, extra] of cases.entries()) {
      const cell = put('B06.video', {}, extra, `g${i}.json`);
      expect(checkGates(gatesMd({ 'B06.video': cell }), base), JSON.stringify(extra)).toEqual([
        expect.stringMatching(/B06\.video/),
      ]);
    }
  });

  test('a lab marker or a mac host on a gate row is refused', () => {
    const marker = put('B06.video', {}, { details: { withinLimit: false } });
    expect(checkGates(gatesMd({ 'B06.video': marker }), base)).toEqual([expect.stringMatching(/B06\.video/)]);
    const mac = put('B06.xizmat', { conditions: { devices: ['mac-mini'] } });
    expect(checkGates(gatesMd({ 'B06.xizmat': mac }), base)).toEqual([expect.stringMatching(/B06\.xizmat/)]);
  });

  test('decision gate rows need no hardware id', () => {
    const cell = put('F07.reja', { conditions: {} });
    expect(checkGates(gatesMd({ 'F07.reja': cell }), base)).toEqual([]);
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

describe('parity table', () => {
  const parityMd = () => table('Vazifa', Object.fromEntries(PARITY_ROWS.map((id) => [id, 'not_tested'])));
  const [first, second] = PARITY_ROWS;
  const line = `| \`${first}\` | not_tested |`;
  const setFirst = (to: string) => (md: string) => md.replace(line, to);
  const status = (cell: string) => setFirst(line.replace('not_tested', cell));

  const cases: [string, (md: string) => string, RegExp[]][] = [
    ['passed without evidence', status('passed'), [/passed needs evidence/]],
    ['evidence outside results/', status('passed (lab.json#x)'), [/must be a file in results/]],
    ['an empty status', status(''), [/unknown status/]],
    ['a row without its closing pipe', setFirst(line.slice(0, -1)), [/row needs 2 cells/]],
    ['an extra passed row without its leading pipe', (md) => `${md}x | passed |\n`, [/without a leading pipe/]],
    ['a passed row in place of the separator', (md) => md.replace('|---|---|', '| x | passed |'), [/separator/]],
    ['a deleted row', (md) => md.replace(`${line}\n`, ''), [/row missing/]],
    ['a row copied over another', (md) => md.replace(second, first), [/appears twice/, /row missing/]],
    ['an unknown row', (md) => `${md}| x | not_tested |\n`, [/unknown row/]],
  ];
  test.each(cases)('rejects %s', (_name, mutate, errors) => {
    expect(checkParity(mutate(parityMd()), base)).toEqual(errors.map((e) => expect.stringMatching(e)));
  });

  test('accepts an open table and requires the Vazifa/Holat header', () => {
    expect(checkParity(parityMd(), base)).toEqual([]);
    expect(checkParity(table('Mezon', { A: 'not_tested' }), base)).toEqual([expect.stringMatching(/Vazifa/)]);
  });

  test('the committed table is valid: 22 Companion, 18 Go helper and 6 A02 rows', () => {
    expect(new Set(PARITY_ROWS).size).toBe(46);
    const poc = fileURLToPath(new URL('../../../docs/poc/', import.meta.url));
    expect(checkParity(readFileSync(join(poc, 'migration-parity.md'), 'utf8'), poc)).toEqual([]);
  });
});

// Buyruq tanilmasa 0 qaytmasin: `"gate G05"` bitta argument bo'lib kelsa, darvoza tekshirilmagan bo'ladi.
test.each([['gate G05'], ['gates'], ['']])('CLI: unknown command %j exits non-zero', (command) => {
  const cli = fileURLToPath(new URL('../criteria.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [cli, command], { encoding: 'utf8' });
  expect(run.stderr).toContain('unknown command');
  expect(run.status).toBe(1);
});

test('CLI: no command still checks the index and exits 0', () => {
  const cli = fileURLToPath(new URL('../criteria.mjs', import.meta.url));
  expect(spawnSync(process.execPath, [cli], { encoding: 'utf8' }).status).toBe(0);
});
