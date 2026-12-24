import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

const TEMPLATE_MD = readFileSync(doc('templates/g-wave-day.md'), 'utf8');

// G01 dalili `protocolText` bayonnomasi bilan; checkGates xatolari qaytadi.
function gateErrors(protocolText: string) {
  writeFileSync(join(base, 'results', 'p-manual.md'), protocolText);
  writeFileSync(
    join(base, 'results', 'G01.json'),
    JSON.stringify({
      schema: 'netschool-evidence/1',
      date: '2026-01-15',
      environment: 'campus',
      release: { hub: '1', student: '1', teacher: '1' },
      conditions: { devices: ['PC-01'] },
      protocol: 'results/p-manual.md',
      steps: [{ id: 'G01', status: 'passed', stat: 'count', value: 0, limit: 0, unit: 'ta' }],
    }),
  );
  const gates = `| Darvoza | Holat |\n|---|---|\n${Object.keys(GATE_ROWS)
    .map((id) => `| \`${id}\` | ${id === 'G01' ? 'passed (results/G01.json#G01)' : 'not_tested'} |`)
    .join('\n')}\n`;
  return checkGates(gates, base);
}

test('the blank wave-day template cannot pass as a protocol, a filled copy can', () => {
  expect(gateErrors(TEMPLATE_MD)).toEqual([expect.stringMatching(/G01.*protocol/)]);
  const filled = TEMPLATE_MD.replace(/^- Reliz: .*$/m, "- Reliz: hub `1`, talaba `1`, o'qituvchi `1`").replace(
    /^Imzo yoki tasdiq \(rol\):$/m,
    'Imzo yoki tasdiq (rol): QA',
  );
  expect(filled).not.toBe(TEMPLATE_MD);
  expect(gateErrors(filled)).toEqual([]); // musbat nazorat: tekshiruv bo'sh shablonni rad etgani uchun o'tmayapti
});

test('the template leaves the environment to the operator and holds no contacts', () => {
  const env = /^- Muhit \(`environment`.*$/m.exec(TEMPLATE_MD)?.[0] ?? '';
  expect(env).not.toBe('');
  expect(env).not.toMatch(/`campus`\s*$/);
  for (const text of [TEMPLATE_MD, RUNBOOK]) {
    expect(text).not.toMatch(/\+\d{2,}|\b\d{9,}\b|\b\d{2,3}[ -]\d{3}[ -]\d{2}[ -]\d{2}\b/); // telefon raqami
    expect(text).not.toMatch(/\S+@\S+\.\S+/);
  }
});

test('runbook never touches live containers or merges', () => {
  for (const [name, text] of [
    ['runbook', RUNBOOK],
    ['template', TEMPLATE_MD],
  ]) {
    for (const line of text.split('\n')) {
      if (/docker[ -]compose/.test(line)) expect(line, name).toMatch(/ -p /);
      expect(line, name).not.toMatch(/git (merge|push)|gh pr merge/);
    }
  }
  expect(RUNBOOK).toContain('nsmig-compose.sh');
});

test('runbook keeps owners, per-wave rollback, observation day, mixed state and the main freeze', () => {
  for (const needle of [
    '`main` muzlatilgan',
    "PC avto-tarqatish o'chiqligi tasdiqlangan",
    "Har to'lqin oldidan, egasi",
    'Aralash holat',
    '«Davom ettirish» tugmasini sabab topilmaguncha BOSMANG',
    'butunlay N−1 ga qaytariladi',
    "Qaytaruvchi reliz tayyor (har to'lqin oldidan yangidan)",
    'kamida bir ish kuni',
    '`SOFTWARE_PUBLISHERS`', // bo'sh bo'lsa Go helper'dan o'tish boshlanmaydi
    '-ExecutionPolicy Bypass -File legacy-scan.ps1', // standart siyosat skriptni ishga tushirmaydi
    'qaytaruvchi relizdan **yuqori**',
    "Hub mas'uli",
    'QA va egasi',
    'Oraliq hisobot',
    'Qaytish mashqi',
  ])
    expect(RUNBOOK, needle).toContain(needle);
  for (const needle of ['Aralash holat', '«Davom ettirish» bosilmadi', 'qaror egasi, rol']) {
    expect(TEMPLATE_MD, needle).toContain(needle);
  }
});

test('cancel wording matches the rollout code: a cancelled row may still install', () => {
  const rollout = readFileSync(
    fileURLToPath(new URL('../../../apps/api/src/modules/software/rollout.service.ts', import.meta.url)),
    'utf8',
  );
  expect(rollout).toMatch(/inArray\(softwareActionTargets\.status, \['queued', 'pending'\]\)/); // fetched-but-pending ham bekor bo'ladi
  for (const text of [RUNBOOK, TEMPLATE_MD]) {
    expect(text).toContain('«Bekor qilindi» qatori keyin «Bajarildi» ga');
    expect(text).toContain('PC N−1 da qolganini isbotlamaydi');
    expect(text).toContain('since the cancel');
    expect(text).toContain("haqiqatan o'rnatilgan");
  }
});

test('auto-update checks point at the real log and the read-only dry run', () => {
  const script = readFileSync(fileURLToPath(new URL('../../auto-update/auto-update.mjs', import.meta.url)), 'utf8');
  expect(script).toContain("join(stateDir, 'auto-update.log')");
  expect(script).toContain("includes('--dry-run')");
  expect(RUNBOOK).toContain('~/.netschool/auto-update/auto-update.log');
  expect(RUNBOOK).toContain('node scripts/auto-update/auto-update.mjs --dry-run');
});

test('wave rules never count an unreported PC as clean', () => {
  const lines = `${RUNBOOK}\n${TEMPLATE_MD}`.split('\n');
  for (const line of lines) expect(line).not.toMatch(/`legacy:found`[^.]{0,20}yo'q/);
  const rules = lines.filter((l) => l.includes('legacy_found = 0'));
  expect(rules.length).toBeGreaterThanOrEqual(4);
  for (const rule of rules) expect(rule).toContain('unreported = 0');
  expect(RUNBOOK).toContain('Go helper bunday belgi yubormaydi');
  expect(RUNBOOK).toContain("qobig'i qanday joylashtirilganini egasi yoki IT");
});

test('pre-G01 checklist does not depend on a later gate or on work after G01', () => {
  const pre = RUNBOOK.slice(RUNBOOK.indexOf('## 1. Oldindan shartlar'), RUNBOOK.indexOf('### G02 oldidan'));
  const boxes = pre.split('\n').filter((l) => l.startsWith('- [ ]'));
  expect(boxes.length).toBeGreaterThan(5);
  for (const box of boxes) expect(box).not.toMatch(/criteria\.mjs gate G0|G0[2-5] oldidan|§4\.5|Qaytish mashqi/);
  const later = RUNBOOK.slice(RUNBOOK.indexOf('### G02 oldidan'), RUNBOOK.indexOf('## 2. '));
  expect(later).toContain('Qaytish mashqi');
  expect(TEMPLATE_MD).toMatch(/## G02 oldidan[\s\S]*qaytish mashqi[\s\S]*## Kun jadvali/i);
});
