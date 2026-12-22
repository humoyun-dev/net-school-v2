// 18 mezon va darvozalar indeksi tekshiruvi (E–H rejasi, Task 1). Uslub va katak grammatikasi matrix.mjs dagidek,
// lekin `passed` qat'iyroq: faqat results/*.json#qadam (qo'lda bayonnoma yetmaydi), muhit `lab` bo'lmaydi,
// chegara bu fayldagi CRITERIA dan olinadi (dalil faylidagi `limit` ahamiyatsiz).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCell } from './matrix.mjs';

const SCHEMA = 'netschool-evidence/1';
const SERVER = { cores: 16, ramGiB: 32 };
const MAX_CLOCK_OFFSET_MS = 1;

const c = (stat, limit, unit, environments, extra = {}) => ({ stat, limit, unit, environments, ...extra });
// server: 16 yadro / 32 GB shart; clock: hostlar soati maxOffsetMs ≤ 1 shart;
// requiresExpected: sanoq mezoni, expected > 0 va observed === expected (bo'sh oyna «0 yo'qotish» bo'lib o'tmasin).
export const CRITERIA = {
  K01: c('p95', 2, 'ms', ['campus']),
  K02: c('p95', 50, 'ms', ['campus'], { server: true, clock: true }),
  K03: c('p95', 250, 'ms', ['campus'], { server: true, clock: true }),
  K04: c('p95', 150, 'ms', ['campus']),
  K05: c('p95', 2, 's', ['campus'], { server: true, clock: true }),
  K06: c('p95', 5, 's', ['campus'], { server: true, clock: true }),
  K07: c('ratio', 0.1, '%', ['campus']),
  K08: c('p95', 70, '%', ['campus'], { server: true }),
  K09: c('max', 75, '%', ['campus'], { server: true }),
  K10: c('count', 0, 'ta', ['campus'], { requiresExpected: true }),
  K11: c('count', 0, 'ta', ['campus'], { requiresExpected: true }),
  K12: c('count', 0, 'ta', ['campus'], { requiresExpected: true }),
  M13: c('count', 0, 'ta', ['campus']),
  M14: c('count', 0, 'ta', ['release']),
  M15: c('count', 0, 'ta', ['clean-build']),
  M16: c('count', 0, 'ta', ['clean-build']),
  M17: c('count', 0, 'ta', ['release'], { requiresExpected: true }),
  M18: c('count', 0, 'ta', ['staging']),
};

// Qator -> ruxsat etilgan yagona muhit.
export const GATE_ROWS = {
  'B06.video': 'windows-pc',
  'B06.xizmat': 'windows-pc',
  'B06.paket': 'windows-pc',
  'E07.imzo': 'windows-pc',
  'E07.migratsiya': 'staging',
  'E07.qaytish': 'windows-pc',
  'E07.ruxsat': 'windows-pc',
  'E07.p1': 'windows-pc',
  'F07.tiklash': 'staging',
  'F07.n-1': 'staging',
  'F07.resurs': 'staging',
  'F07.reja': 'decision',
  G01: 'campus',
  G02: 'campus',
  G03: 'campus',
  G04: 'campus',
  G05: 'campus',
  H01: 'campus',
};
export const GATE_PREREQS = {
  B06: [],
  E07: ['B06'],
  F07: ['E07'],
  G01: ['F07'],
  G02: ['G01'],
  G03: ['G02'],
  G04: ['G03'],
  G05: ['G04'],
  H01: ['G05'],
};
// Darvoza qatorlari bilan birga shu mezonlar ham `passed` bo'lishi shart.
export const GATE_CRITERIA = {
  G05: ['K01', 'K02', 'K03', 'K04', 'K05', 'K06', 'K07', 'K08', 'K09', 'K10', 'K11', 'K12'],
  H01: ['M13', 'M14'],
};

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
// Darvoza qadami «ochiq shartlar soni»: value = 0, limit = 0 (o'lchov details ga yoziladi). Fayldagi limit hisobga olinmaydi.
const gateRule = (id) => ({ environments: [GATE_ROWS[id]], stat: 'count', unit: 'ta', limit: 0 });
// Qurilma ID si yoki hostname majburiy muhitlar (qaror va yig'ish/reliz muhitida kerak emas).
const PHYSICAL = new Set(['windows-pc', 'campus', 'staging']);
// Mac, Wine yoki lab mashqini bildiruvchi belgilar: haqiqiy muhit deb ko'rsatilgan dalilda bo'lmaydi.
const LAB_MARKER =
  /(^|[^a-z0-9])(macos|macbook|mac|darwin|wine|nswine|nsdotnet|nsmig|rehearsal|mashq)([^a-z0-9]|$)|^lab$|migration-lab/i;
const RELEASE_VALUE = /^\w[\w.+-]{0,63}$/;
const isPlain = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNames = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string' && x.trim());
const strings = (v) =>
  typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : [];

function dateProblem(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return `date ${date} is not YYYY-MM-DD`;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date)
    return `date ${date} is not a calendar date`;
  // UTC+14 gacha mahalliy sana UTC dan bir kun oldinda bo'lishi mumkin.
  if (parsed.getTime() > Date.now() + 86_400_000) return `date ${date} is in the future`;
  return null;
}

// Protokol to'ldirilgan bo'lishi shart: reliz qatori dalildagi versiyalarni, imzo qatori rolni aytadi (shablon nusxasi o'tmaydi).
function protocolProblem(proto, release) {
  const text = readFileSync(proto, 'utf8');
  const rel = /^- Reliz:[ \t]*(\S.*)$/m.exec(text)?.[1];
  const signer = /^Imzo yoki tasdiq \(rol\):[ \t]*(\S.*)$/m.exec(text)?.[1];
  if (!rel || rel.includes('…') || !['hub', 'student', 'teacher'].every((k) => rel.includes(release[k])))
    return 'has no filled "- Reliz:" line naming the evidence release';
  if (!signer || /[…<>]/.test(signer)) return 'has no filled "Imzo yoki tasdiq (rol):" line';
  return null;
}

/** `passed` qatorining dalil faylini qat'iy tekshiradi; muammolar ro'yxatini qaytaradi. */
function strictProblems(file, stepId, id, rule, baseDir) {
  if (!file.endsWith('.json') || !stepId)
    return ['passed needs a results/*.json#step record, a manual record is not enough'];
  if (stepId !== id) return [`step ${stepId} does not belong to row ${id}`];
  let doc;
  try {
    doc = JSON.parse(readFileSync(resolve(baseDir, file), 'utf8'));
  } catch {
    return [`evidence ${file} is not valid JSON`];
  }
  const step = doc?.steps?.find((s) => s.id === stepId);
  const problems = [];
  if (doc.schema !== SCHEMA) problems.push(`schema is not ${SCHEMA}`);
  const dateError = dateProblem(doc.date);
  if (dateError) problems.push(dateError);
  if (!rule.environments.includes(doc.environment)) {
    problems.push(`environment ${doc.environment} is not one of ${rule.environments.join('|')}`);
  }
  const release = doc.release;
  const versions = ['hub', 'student', 'teacher'].map((k) => release?.[k]);
  if (!isPlain(release) || !versions.every((v) => typeof v === 'string' && RELEASE_VALUE.test(v) && /\d/.test(v))) {
    problems.push('release needs hub, student and teacher versions (no placeholders)');
  }
  const conditions = doc.conditions;
  if (!isPlain(conditions)) problems.push('conditions must be an object');
  if (PHYSICAL.has(doc.environment) && !(isNames(conditions?.devices) || isNames(conditions?.hosts))) {
    problems.push('conditions.devices or conditions.hosts (hardware id) is required');
  }
  const looksLab = [...strings(conditions), ...strings(doc.clockSync?.hosts), ...strings(step.details)].find((t) =>
    LAB_MARKER.test(t),
  );
  if (looksLab !== undefined) problems.push(`"${looksLab}" looks like a lab/mac/wine rehearsal`);
  if (isPlain(step.details) && 'withinLimit' in step.details) problems.push('details.withinLimit is a lab marker');
  const proto = typeof doc.protocol === 'string' ? resolve(baseDir, doc.protocol) : '';
  if (
    !proto.startsWith(resolve(baseDir, 'results') + sep) ||
    !proto.endsWith('-manual.md') ||
    !existsSync(proto) ||
    !statSync(proto).isFile()
  ) {
    problems.push(`protocol ${doc.protocol} is not an existing results/*-manual.md file`);
  } else if (isPlain(release)) {
    const protocolError = protocolProblem(proto, release);
    if (protocolError) problems.push(`protocol ${doc.protocol} ${protocolError}`);
  }
  if (step.status !== 'passed') problems.push(`step is ${step.status}, not passed`);
  if (step.stat !== rule.stat) problems.push(`stat ${step.stat} must be ${rule.stat}`);
  if (step.unit !== rule.unit) problems.push(`unit ${step.unit} must be ${rule.unit}`);
  if (step.limit !== rule.limit) problems.push(`limit ${step.limit} must be ${rule.limit}`);
  if (!isNum(step.value) || step.value < 0) problems.push('value is not a non-negative number');
  else if (step.value > rule.limit) problems.push(`value ${step.value} exceeds limit ${rule.limit}`);
  if (rule.requiresExpected || 'expected' in step || 'observed' in step) {
    if (!isNum(step.expected) || !isNum(step.observed) || step.observed !== step.expected) {
      problems.push(`observed ${step.observed} must be a number equal to expected ${step.expected}`);
    } else if (rule.requiresExpected && step.expected <= 0) problems.push(`expected ${step.expected} must be > 0`);
  }
  const offset = doc.clockSync?.maxOffsetMs;
  if (rule.clock && !(isNum(offset) && offset >= 0 && offset <= MAX_CLOCK_OFFSET_MS && isNames(doc.clockSync?.hosts))) {
    problems.push(`clockSync needs maxOffsetMs in [0, ${MAX_CLOCK_OFFSET_MS}] and a non-empty hosts list`);
  }
  const server = conditions?.server;
  if (rule.server && !(server?.cores === SERVER.cores && server?.ramGiB === SERVER.ramGiB)) {
    problems.push(`server must be ${SERVER.cores} cores / ${SERVER.ramGiB} GiB`);
  }
  return problems;
}

/** Bitta qatordagi xatolar (bo'sh bo'lsa katak to'g'ri). */
function rowErrors(id, cell, rule, baseDir) {
  const error = checkCell(cell, id, baseDir);
  if (error) return [error];
  const m = /^(\w+)(?:\s*\(([^)]*)\))?$/.exec(cell);
  if (m[1] !== 'passed') return [];
  const [file, stepId] = m[2].split('#').map((s) => s?.trim());
  const problems = strictProblems(file, stepId, id, rule, baseDir);
  return problems.length ? [`${id}: ${problems.join('; ')}`] : [];
}

function parseTable(markdown, head) {
  const lines = markdown.split('\n').filter((l) => l.trim().startsWith('|'));
  const cells = lines.map((l) =>
    l
      .split('|')
      .slice(1, -1)
      .map((x) => x.trim()),
  );
  if (cells.length < 3 || cells[0][0] !== head || cells[0][1] !== 'Holat')
    return { error: `table "| ${head} | Holat |" not found`, rows: [] };
  return { rows: cells.slice(2).map(([id, cell]) => [id.replace(/`/g, ''), cell ?? '']) };
}

function checkRows(markdown, head, rules, baseDir) {
  const table = parseTable(markdown, head);
  if (table.error) return [table.error];
  const errors = [];
  const seen = new Set();
  for (const [id, cell] of table.rows) {
    if (!(id in rules)) errors.push(`${id}: unknown row`);
    else if (seen.has(id)) errors.push(`${id}: row appears twice`);
    else errors.push(...rowErrors(id, cell, rules[id], baseDir));
    seen.add(id);
  }
  for (const id of Object.keys(rules)) if (!seen.has(id)) errors.push(`${id}: row missing`);
  return errors;
}

export const checkCriteria = (markdown, baseDir) => checkRows(markdown, 'Mezon', CRITERIA, baseDir);
export const checkGates = (markdown, baseDir) =>
  checkRows(markdown, 'Darvoza', Object.fromEntries(Object.keys(GATE_ROWS).map((id) => [id, gateRule(id)])), baseDir);

/** E01 band dalili (S1): darvoza qadami qoidasi (windows-pc, count/ta, limit 0) bilan o'sha qat'iy tekshiruv. Bo'sh ro'yxat: dalil to'g'ri. */
export const evidenceProblems = (file, id, baseDir) =>
  rowErrors(
    id,
    `passed (${file}#${id})`,
    { environments: ['windows-pc'], stat: 'count', unit: 'ta', limit: 0 },
    baseDir,
  );

const cellMap = (markdown, head) => new Map(parseTable(markdown, head).rows);
const isClosed = (cell, id, rule, baseDir) =>
  /^passed\b/.test(cell ?? '') && rowErrors(id, cell, rule, baseDir).length === 0;

/** Darvoza yopiq: o'z qatorlari, oldingi darvozalar va GATE_CRITERIA dagi mezonlar hammasi to'g'ri `passed`. */
export function gateStatus({ gates, criteria }, baseDir, gate) {
  if (!(gate in GATE_PREREQS)) throw new Error(`unknown gate ${gate}`);
  const gateCells = cellMap(gates, 'Darvoza');
  const criteriaCells = cellMap(criteria, 'Mezon');
  const open = (g) => [
    ...GATE_PREREQS[g].flatMap(open),
    ...Object.keys(GATE_ROWS).filter(
      (id) => (id === g || id.startsWith(`${g}.`)) && !isClosed(gateCells.get(id), id, gateRule(id), baseDir),
    ),
    ...(GATE_CRITERIA[g] ?? []).filter((id) => !isClosed(criteriaCells.get(id), id, CRITERIA[id], baseDir)),
  ];
  const list = [...new Set(open(gate))];
  return { closed: list.length === 0, open: list };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const base = join(fileURLToPath(import.meta.url), '..', '..', '..', 'docs', 'poc');
  // criteria.mjs evidence <results/fayl.json> <qadam ID> [docs/poc o'rniga boshqa baza]: muammolar stderr ga, kod 1.
  if (process.argv[2] === 'evidence') {
    const [, , , file, id, dir] = process.argv;
    const problems = evidenceProblems(file, id, dir ?? base);
    for (const p of problems) console.error(p);
    process.exit(problems.length ? 1 : 0);
  }
  const gates = readFileSync(join(base, 'migration-gates.md'), 'utf8');
  const criteria = readFileSync(join(base, 'migration-criteria.md'), 'utf8');
  const errors = [...checkCriteria(criteria, base), ...checkGates(gates, base)];
  for (const e of errors) console.error(e);
  const [command, ...ids] = process.argv.slice(2);
  if (command === 'gate') {
    let ok = errors.length === 0 && ids.length > 0;
    for (const id of ids) {
      if (!(id in GATE_PREREQS)) {
        console.error(`unknown gate ${id}`);
        ok = false;
        continue;
      }
      const { closed, open } = gateStatus({ gates, criteria }, base, id);
      console.log(closed ? `gate ${id}: yopiq` : `gate ${id}: ochiq (${open.join(', ')})`);
      ok &&= closed;
    }
    process.exitCode = ok ? 0 : 1;
  } else {
    const closed = Object.keys(CRITERIA).filter((id) =>
      isClosed(cellMap(criteria, 'Mezon').get(id), id, CRITERIA[id], base),
    ).length;
    console.log(errors.length === 0 ? `18 mezon: ${closed} yopiq` : `migration criteria: ${errors.length} error(s)`);
    process.exitCode = errors.length === 0 ? 0 : 1;
  }
}
