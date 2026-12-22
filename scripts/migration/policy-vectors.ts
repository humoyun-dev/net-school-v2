// Go `policy`, `lessonfiles` va `recordings` sinovlari uchun vektorlar: TS kodining o‘zidan hosil qilinadi (sxema, birlashtirish,
// qoidalar, hash). Yangilash: node scripts/migration/policy-vectors.ts
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { canonical } from '../../apps/api/src/common/canonical-json.ts';
import {
  baselineDocumentSchema,
  createAppBlockSuspensionSchema,
  declareFileRequestSchema,
  declareRecordingRequestSchema,
  fileNameSchema,
  policyReceiptSchema,
} from '../../packages/contracts/src/index.ts';
import {
  activeRules,
  type EffectiveBaseline,
  type LessonDocument,
  mergeBaseline,
  receiptStatus,
} from '../../packages/domain/src/policy/merge.ts';

const SOURCES = ['packages/domain/src/policy/merge.ts', 'packages/contracts/src/api/v1/policy.ts'];
export const VECTORS_PATH = fileURLToPath(new URL('../../tests/migration/policy-vectors.json', import.meta.url));

const sha = (c: string) => c.repeat(64);
const U1 = '3f2a9c1e-0b7d-4a55-8c1e-aa00bb11cc22';
const image = { sha256: sha('a'), contentType: 'image/png', size: 1234 };
const app = (name: string, publisher: string, product: string) => ({ name, publisher, product });

const BASELINES: unknown[] = [
  { schemaVersion: 1 },
  { schemaVersion: 1.0 },
  { schemaVersion: 2 },
  { schemaVersion: '1' },
  {},
  [],
  null,
  'x',
  { schemaVersion: 1, extra: 1 },
  { schemaVersion: 1, web: { blocked: [] } },
  { schemaVersion: 1, web: { blocked: ['Game.com', 'https://GAME.com/', 'b.com/X', 'a.com'] } },
  { schemaVersion: 1, web: {} },
  { schemaVersion: 1, web: null },
  { schemaVersion: 1, web: { blocked: ['bad pattern'] } },
  { schemaVersion: 1, web: { blocked: [1] } },
  { schemaVersion: 1, web: { blocked: ['a.com'], extra: 1 } },
  { schemaVersion: 1, web: { blocked: Array.from({ length: 500 }, (_, i) => `h${i}.com`) } },
  { schemaVersion: 1, web: { blocked: Array.from({ length: 501 }, (_, i) => `h${i}.com`) } },
  { schemaVersion: 1, browser: {} },
  { schemaVersion: 1, browser: { managed: true, incognito: 'disabled', devTools: 'allowed' } },
  { schemaVersion: 1, browser: { managed: 'yes' } },
  { schemaVersion: 1, browser: { incognito: 'maybe' } },
  { schemaVersion: 1, browser: { devTools: null } },
  { schemaVersion: 1, browser: { managed: false, extra: true } },
  { schemaVersion: 1, os: {} },
  { schemaVersion: 1, os: { standardUser: true, blockAppInstall: false, lockWallpaper: true } },
  { schemaVersion: 1, os: { standardUser: 1 } },
  { schemaVersion: 1, os: { blockAppInstall: true, extra: 1 } },
  { schemaVersion: 1, os: { allowedApps: [] } },
  { schemaVersion: 1, os: { allowedApps: [app('  Zoom ', ' O=ZOOM VIDEO COMMUNICATIONS, INC. ', ' Zoom ')] } },
  { schemaVersion: 1, os: { allowedApps: [app('Z', 'O=Z', 'P'), app('Z2', 'O=z', 'p')] } },
  { schemaVersion: 1, os: { allowedApps: [app('', 'O=Zoom', 'Zoom')] } },
  { schemaVersion: 1, os: { allowedApps: [app('a'.repeat(81), 'O=Zoom', 'Zoom')] } },
  { schemaVersion: 1, os: { allowedApps: [app('a'.repeat(80), 'O=Zoom', 'Zoom')] } },
  { schemaVersion: 1, os: { allowedApps: [app('😀'.repeat(80), 'O=Zoom', 'Zoom')] } },
  { schemaVersion: 1, os: { allowedApps: [app('Zoom', 'O=', 'Zoom')] } },
  { schemaVersion: 1, os: { allowedApps: [app('Zoom', 'Zoom', 'Zoom')] } },
  { schemaVersion: 1, os: { allowedApps: [app('Zoom', 'O=ZOOM*', 'Zoom')] } },
  { schemaVersion: 1, os: { allowedApps: [app('Zoom', 'O=Zoom', '*')] } },
  { schemaVersion: 1, os: { allowedApps: [app('Zo\u0007om', 'O=Zoom', 'Zoom')] } },
  { schemaVersion: 1, os: { allowedApps: [app('Zoom', 'O=Zo\u0085om', 'Zoom')] } },
  { schemaVersion: 1, os: { allowedApps: [{ name: 'Zoom', publisher: 'O=Zoom' }] } },
  { schemaVersion: 1, os: { allowedApps: [{ ...app('Zoom', 'O=Zoom', 'Zoom'), extra: 1 }] } },
  { schemaVersion: 1, os: { allowedApps: Array.from({ length: 50 }, (_, i) => app(`A${i}`, `O=P${i}`, `X${i}`)) } },
  { schemaVersion: 1, os: { allowedApps: Array.from({ length: 51 }, (_, i) => app(`A${i}`, `O=P${i}`, `X${i}`)) } },
  { schemaVersion: 1, os: { wallpaperImage: null } },
  { schemaVersion: 1, os: { wallpaperImage: image } },
  { schemaVersion: 1, os: { wallpaperImage: { ...image, size: 0 } } },
  { schemaVersion: 1, os: { wallpaperImage: { ...image, size: 10 * 1024 * 1024 } } },
  { schemaVersion: 1, os: { wallpaperImage: { ...image, size: 10 * 1024 * 1024 + 1 } } },
  { schemaVersion: 1, os: { wallpaperImage: { ...image, size: 1.5 } } },
  { schemaVersion: 1, os: { wallpaperImage: { ...image, size: 5.0 } } },
  { schemaVersion: 1, os: { wallpaperImage: { ...image, contentType: 'image/gif' } } },
  { schemaVersion: 1, os: { wallpaperImage: { ...image, sha256: 'ABC' } } },
  { schemaVersion: 1, os: { wallpaperImage: { ...image, extra: 1 } } },
  { schemaVersion: 1, os: { wallpaperImage: { sha256: sha('b'), contentType: 'image/jpeg' } } },
  {
    schemaVersion: 1,
    web: { blocked: ['x.com'] },
    browser: { managed: true, incognito: 'disabled', devTools: 'disabled' },
    os: {
      standardUser: true,
      blockAppInstall: true,
      lockWallpaper: true,
      allowedApps: [app('Z', 'O=Z', 'P')],
      wallpaperImage: image,
    },
  },
];

// Birlashtirish uchun bazadagi (zod’dan o‘tgan) hujjatlar.
const doc = (extra: object) => ({ schemaVersion: 1, ...extra });
const MERGES: [unknown, unknown][] = [
  [null, null],
  [doc({}), null],
  [null, doc({ web: { blocked: ['b.com'] } })],
  [doc({ web: { blocked: ['b.com', 'a.com'] } }), doc({ web: { blocked: ['c.com', 'a.com'] } })],
  [
    doc({ browser: { managed: true, incognito: 'disabled' } }),
    doc({ browser: { managed: false, devTools: 'disabled' } }),
  ],
  [doc({ os: { standardUser: true } }), doc({ os: { standardUser: false, blockAppInstall: true } })],
  [
    doc({ os: { allowedApps: [app('Zoom', 'O=ZOOM', 'Zoom'), app('Telegram', 'O=Telegram', 'Telegram')] } }),
    doc({ os: { allowedApps: [app('zoom lower', 'O=zoom', 'ZOOM'), app('Abc', 'O=A', 'B')] } }),
  ],
  [doc({ os: { wallpaperImage: image } }), doc({ os: { wallpaperImage: null } })],
  [doc({ os: { wallpaperImage: image } }), doc({ os: { wallpaperImage: { ...image, sha256: sha('c') } } })],
  [doc({ os: { wallpaperImage: null } }), doc({})],
  [doc({ web: { blocked: ['é.com', 'z.com', 'Z.com', 'a.com'] } }), null],
];

const RULE_DOCS = MERGES.map(([org, site]) =>
  mergeBaseline(org ? baselineDocumentSchema.parse(org) : null, site ? baselineDocumentSchema.parse(site) : null),
);
RULE_DOCS.push(
  mergeBaseline(
    baselineDocumentSchema.parse({
      schemaVersion: 1,
      web: { blocked: ['x.com'] },
      browser: { managed: true, incognito: 'disabled', devTools: 'disabled' },
      os: { standardUser: true, blockAppInstall: true, lockWallpaper: true },
    }),
    null,
  ),
);
const LESSON_DOCS = ['off', 'allowlist', 'blocklist'].map((mode) => ({
  schemaVersion: 1 as const,
  web: { mode: mode as 'off', patterns: [] as string[] },
}));

const RECEIPTS: unknown[] = [
  { layer: 'baseline', revision: { org: 1, site: 0 }, hash: sha('a'), rules: {} },
  {
    layer: 'baseline',
    revision: { org: 1, site: 2, extra: 'x' },
    hash: sha('a'),
    rules: { 'web.blocked': { state: 'applied' } },
  },
  {
    layer: 'baseline',
    revision: { org: 0, site: 0 },
    hash: sha('b'),
    rules: { 'os.standardUser': { state: 'failed', code: 'access_denied' } },
    repaired: ['os.standardUser'],
  },
  { layer: 'baseline', revision: { org: 1, site: 0 }, hash: sha('a'), rules: {}, repaired: [] },
  { layer: 'baseline', revision: { org: 1, site: 0 }, hash: sha('a'), rules: {}, repaired: ['nope'] },
  {
    layer: 'baseline',
    revision: { org: 1, site: 0 },
    hash: sha('a'),
    rules: {},
    repaired: Array.from({ length: 10 }, () => 'web.blocked'),
  },
  { layer: 'baseline', revision: { org: -1, site: 0 }, hash: sha('a'), rules: {} },
  { layer: 'baseline', revision: { org: 1.5, site: 0 }, hash: sha('a'), rules: {} },
  { layer: 'baseline', revision: { org: 1 }, hash: sha('a'), rules: {} },
  { layer: 'baseline', revision: null, hash: sha('a'), rules: {} },
  { layer: 'baseline', revision: { org: 1, site: 0 }, hash: 'x', rules: {} },
  { layer: 'baseline', revision: { org: 1, site: 0 }, hash: sha('a') },
  { layer: 'baseline', revision: { org: 1, site: 0 }, hash: sha('a'), rules: { 'bad.rule': { state: 'applied' } } },
  { layer: 'baseline', revision: { org: 1, site: 0 }, hash: sha('a'), rules: { 'web.blocked': { state: 'ok' } } },
  {
    layer: 'baseline',
    revision: { org: 1, site: 0 },
    hash: sha('a'),
    rules: { 'web.blocked': { state: 'failed', code: 'Bad Code' } },
  },
  {
    layer: 'baseline',
    revision: { org: 1, site: 0 },
    hash: sha('a'),
    rules: { 'web.blocked': { state: 'failed', code: 'x'.repeat(65) } },
  },
  {
    layer: 'baseline',
    revision: { org: 1, site: 0 },
    hash: sha('a'),
    rules: { 'web.blocked': { state: 'applied', extra: 1 } },
  },
  { layer: 'baseline', revision: { org: 1, site: 0 }, hash: sha('a'), rules: { 'web.blocked': null } },
  { layer: 'baseline', revision: { org: 1, site: 0 }, hash: sha('a'), rules: [] },
  { layer: 'baseline', revision: { org: 1, site: 0 }, hash: sha('a'), rules: {}, lessonId: U1 },
  { layer: 'baseline', revision: { org: 1, site: 0 }, hash: sha('a'), rules: {}, extra: true },
  { layer: 'lesson', lessonId: U1, version: 1, hash: sha('a'), rules: { 'web.lesson': { state: 'applied' } } },
  { layer: 'lesson', lessonId: U1, version: 0, hash: sha('a'), rules: {} },
  { layer: 'lesson', lessonId: U1, version: 3.0, hash: sha('a'), rules: {} },
  { layer: 'lesson', lessonId: 'nope', version: 1, hash: sha('a'), rules: {} },
  { layer: 'lesson', lessonId: U1, version: 1, hash: sha('a'), rules: {}, repaired: [] },
  { layer: 'lesson', lessonId: U1, version: 1, hash: sha('a') },
  { layer: 'lesson', hash: sha('a'), rules: {} },
  { layer: 'other', hash: sha('a'), rules: {} },
  { hash: sha('a'), rules: {} },
  { layer: 1 },
  [],
  null,
];

const SUSPENSIONS: unknown[] = [
  { scope: { kind: 'rooms', roomIds: [U1] }, minutes: 30 },
  { scope: { kind: 'devices', deviceIds: [U1, U1.toUpperCase()] }, minutes: 720, confirmDeviceCount: 2 },
  { scope: { kind: 'rooms', roomIds: [U1] }, minutes: 721 },
  { scope: { kind: 'rooms', roomIds: [U1] }, minutes: 0 },
  { scope: { kind: 'rooms', roomIds: [U1] }, minutes: 1.5 },
  { scope: { kind: 'rooms', roomIds: [U1] }, minutes: 30, confirmDeviceCount: -1 },
  { scope: { kind: 'rooms', roomIds: [U1] }, minutes: 30, confirmDeviceCount: 0 },
  { scope: { kind: 'rooms', roomIds: [] }, minutes: 30 },
  { scope: { kind: 'rooms', roomIds: Array.from({ length: 200 }, () => U1) }, minutes: 30 },
  { scope: { kind: 'rooms', roomIds: Array.from({ length: 201 }, () => U1) }, minutes: 30 },
  { scope: { kind: 'devices', deviceIds: Array.from({ length: 500 }, () => U1) }, minutes: 30 },
  { scope: { kind: 'devices', deviceIds: Array.from({ length: 501 }, () => U1) }, minutes: 30 },
  { scope: { kind: 'rooms', deviceIds: [U1] }, minutes: 30 },
  { scope: { kind: 'sites', siteIds: [U1] }, minutes: 30 },
  { scope: { kind: 'organization' }, minutes: 30 },
  { scope: { kind: 'rooms', roomIds: ['nope'] }, minutes: 30 },
  { scope: { kind: 'rooms', roomIds: [U1], extra: 1 }, minutes: 30 },
  { scope: { kind: 'rooms', roomIds: [U1] }, minutes: 30, extra: 1 },
  { minutes: 30 },
  { scope: { kind: 'rooms', roomIds: [U1] } },
  {},
  [],
  null,
];

const NAMES = [
  'a',
  'Vazifa 1.docx',
  '',
  'a'.repeat(200),
  'a'.repeat(201),
  '😀'.repeat(200),
  '😀'.repeat(201),
  'o‘'.repeat(3),
  'a\nb',
  'a\u0085b',
  'a‮b',
  'a​b',
  'a­b',
  'a\ud800b'.replace('\ud800', 'x'),
  'tab\there',
  ' pad ',
  '../etc/passwd',
  'x\u007fy',
  'é',
];

const DECLARE_FILES: unknown[] = [
  { lessonId: U1, name: 'ish.zip', size: 10, sha256: sha('a') },
  { lessonId: U1, name: 'ish.zip', size: 0, sha256: sha('a') },
  { lessonId: U1, name: 'ish.zip', size: 1.5, sha256: sha('a') },
  { lessonId: U1, name: 'ish.zip', size: 4.0, sha256: sha('a') },
  { lessonId: U1, name: 'ish.zip', size: '10', sha256: sha('a') },
  { lessonId: U1, name: 'ish.zip', size: 2 ** 40, sha256: sha('a') },
  { lessonId: U1, name: '', size: 10, sha256: sha('a') },
  { lessonId: U1, name: 'ish.zip', size: 10, sha256: 'A'.repeat(64) },
  { lessonId: 'nope', name: 'ish.zip', size: 10, sha256: sha('a') },
  { lessonId: U1, name: 'ish.zip', size: 10, sha256: sha('a'), extra: 1 },
  { lessonId: U1, name: 'ish.zip', size: 10 },
  {},
  null,
  // dbb4a09 Companion tanasi; kalit bor, lekin qiymati yo'q bo'lsa rad etiladi.
  { name: 'ish.zip', size: 10, sha256: sha('a') },
  { lessonId: null, name: 'ish.zip', size: 10, sha256: sha('a') },
  { lessonId: '', name: 'ish.zip', size: 10, sha256: sha('a') },
];

const T = '2026-12-01T09:00:00.123Z';
const DECLARE_RECORDINGS: unknown[] = [
  { lessonId: U1, captureMode: 'visible-lesson', seq: 0, startedAt: T, durationMs: 1000, size: 10, sha256: sha('a') },
  {
    lessonId: U1,
    captureMode: 'visible-lesson',
    seq: 2147483647,
    startedAt: T,
    durationMs: 2147483647,
    size: 2147483647,
    sha256: sha('a'),
  },
  {
    lessonId: U1,
    captureMode: 'visible-lesson',
    seq: 2147483648,
    startedAt: T,
    durationMs: 1000,
    size: 10,
    sha256: sha('a'),
  },
  { lessonId: U1, captureMode: 'visible-lesson', seq: -1, startedAt: T, durationMs: 1000, size: 10, sha256: sha('a') },
  { lessonId: U1, captureMode: 'visible-lesson', seq: 0, startedAt: T, durationMs: 0, size: 10, sha256: sha('a') },
  { lessonId: U1, captureMode: 'visible-lesson', seq: 0, startedAt: T, durationMs: 1000, size: 0, sha256: sha('a') },
  { lessonId: U1, captureMode: 'hidden', seq: 0, startedAt: T, durationMs: 1000, size: 10, sha256: sha('a') },
  { lessonId: U1, seq: 0, startedAt: T, durationMs: 1000, size: 10, sha256: sha('a') },
  {
    lessonId: U1,
    captureMode: 'visible-lesson',
    seq: 0,
    startedAt: '2026-12-01T09:00:00+05:00',
    durationMs: 1000,
    size: 10,
    sha256: sha('a'),
  },
  {
    lessonId: U1,
    captureMode: 'visible-lesson',
    seq: 0,
    startedAt: '2026-12-01T09:00:00.123456789-03:30',
    durationMs: 1000,
    size: 10,
    sha256: sha('a'),
  },
  {
    lessonId: U1,
    captureMode: 'visible-lesson',
    seq: 0,
    startedAt: '2026-12-01T09:00:00',
    durationMs: 1000,
    size: 10,
    sha256: sha('a'),
  },
  {
    lessonId: U1,
    captureMode: 'visible-lesson',
    seq: 0,
    startedAt: '2026-12-01T09:00Z',
    durationMs: 1000,
    size: 10,
    sha256: sha('a'),
  },
  {
    lessonId: U1,
    captureMode: 'visible-lesson',
    seq: 0,
    startedAt: '2026-02-29T09:00:00Z',
    durationMs: 1000,
    size: 10,
    sha256: sha('a'),
  },
  {
    lessonId: U1,
    captureMode: 'visible-lesson',
    seq: 0,
    startedAt: '2028-02-29T09:00:00Z',
    durationMs: 1000,
    size: 10,
    sha256: sha('a'),
  },
  {
    lessonId: U1,
    captureMode: 'visible-lesson',
    seq: 0,
    startedAt: '2026-12-01 09:00:00Z',
    durationMs: 1000,
    size: 10,
    sha256: sha('a'),
  },
  {
    lessonId: U1,
    captureMode: 'visible-lesson',
    seq: 0,
    startedAt: T,
    durationMs: 1000,
    size: 10,
    sha256: sha('a'),
    extra: 1,
  },
  {},
  null,
];

const parse = (schema: { safeParse(v: unknown): { success: boolean; data?: unknown } }, input: unknown) => {
  const r = schema.safeParse(input);
  return r.success ? { input, valid: true, output: r.data } : { input, valid: false };
};

export function generate(): string {
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  return `${JSON.stringify(
    {
      sources: Object.fromEntries(
        SOURCES.map((s) => [s, sha256(readFileSync(new URL(`../../${s}`, import.meta.url), 'utf8'))]),
      ),
      baselines: BASELINES.map((input) => {
        const parsed = baselineDocumentSchema.safeParse(input);
        return parsed.success
          ? {
              input,
              valid: true,
              document: parsed.data,
              canonical: canonical(parsed.data),
              hash: sha256(canonical(parsed.data)),
            }
          : { input, valid: false };
      }),
      merges: MERGES.map(([org, site]) => {
        const effective = mergeBaseline(
          org ? baselineDocumentSchema.parse(org) : null,
          site ? baselineDocumentSchema.parse(site) : null,
        );
        return { org, site, effective, canonical: canonical(effective), hash: sha256(canonical(effective)) };
      }),
      rules: [
        ...RULE_DOCS.flatMap((document) =>
          (['companion', 'helper'] as const).flatMap((reporter) =>
            [false, true].map((noHelper) => ({
              layer: 'baseline',
              document,
              reporter,
              noHelper,
              expected: expected('baseline', document, reporter, noHelper),
            })),
          ),
        ),
        ...LESSON_DOCS.flatMap((document) =>
          (['companion', 'helper'] as const).flatMap((reporter) =>
            [false, true].map((noHelper) => ({
              layer: 'lesson',
              document,
              reporter,
              noHelper,
              expected: expected('lesson', document, reporter, noHelper),
            })),
          ),
        ),
      ],
      statuses: [
        { expected: [], rules: {} },
        { expected: ['web.blocked'], rules: {} },
        { expected: ['web.blocked'], rules: { 'web.blocked': { state: 'applied' } } },
        { expected: ['web.blocked'], rules: { 'web.blocked': { state: 'failed' } } },
        { expected: ['web.blocked'], rules: { 'web.blocked': { state: 'unsupported' } } },
        { expected: ['web.blocked', 'browser.managed'], rules: { 'web.blocked': { state: 'applied' } } },
        {
          expected: ['web.blocked', 'browser.managed'],
          rules: { 'web.blocked': { state: 'applied' }, 'browser.managed': { state: 'applied' } },
        },
        {
          expected: ['web.blocked', 'browser.managed'],
          rules: { 'web.blocked': { state: 'unsupported' }, 'browser.managed': { state: 'failed' } },
        },
      ].map((c) => ({ ...c, status: receiptStatus(c.expected as never, c.rules as never) })),
      receipts: RECEIPTS.map((i) => parse(policyReceiptSchema, i)),
      suspensions: SUSPENSIONS.map((i) => parse(createAppBlockSuspensionSchema, i)),
      names: NAMES.map((name) => ({ name, valid: fileNameSchema.safeParse(name).success })),
      declareFiles: DECLARE_FILES.map((i) => parse(declareFileRequestSchema, i)),
      declareRecordings: DECLARE_RECORDINGS.map((i) => parse(declareRecordingRequestSchema, i)),
    },
    null,
    2,
  )}\n`;
}

// policy-delivery.service.ts `expectedRules`.
function expected(
  layer: 'baseline' | 'lesson',
  document: EffectiveBaseline | LessonDocument,
  reporter: 'companion' | 'helper',
  noHelper: boolean,
) {
  if (!noHelper) return activeRules(layer, document, reporter);
  return reporter === 'helper'
    ? []
    : [...activeRules(layer, document, 'companion'), ...activeRules(layer, document, 'helper')];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(VECTORS_PATH, generate());
