// .NET `NetSchool.Device` sinovlari uchun Companion vektorlari: qiymatlar Companion kodining o‘zidan hosil qilinadi.
// Yangilash: node scripts/migration/companion-vectors.ts
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { capabilityReport, type PlatformFacts } from '../../apps/companion/src/core/capabilities.ts';
import { safeName } from '../../apps/companion/src/core/files.ts';
import { strings } from '../../apps/companion/src/core/i18n.ts';
import { parseSequence } from '../../apps/companion/src/core/overlay.ts';

export const VECTORS_PATH = fileURLToPath(new URL('../../tests/migration/companion-vectors.json', import.meta.url));

const base: PlatformFacts = { platform: 'win32', arch: 'x64', sessionType: null, screenAccess: 'unknown' };

// Faqat ASCII: .NET `JsonObject.ToJsonString()` ASCII bo‘lmagan belgilarni boshqacha yozadi.
const FACTS: Record<string, PlatformFacts> = {
  windowsSoft: base,
  windowsHard: { ...base, hardLock: { enforced: true } },
  windowsHookFailed: { ...base, hardLock: { enforced: false, reason: 'hook_failed' } },
  windowsHardLockNoReason: { ...base, hardLock: { enforced: false } },
  windowsWebAndRecording: { ...base, webFilter: 'requires_setup', recording: 'available' },
  windowsCaptureFailed: {
    ...base,
    hardLock: { enforced: true },
    webFilter: 'available',
    recording: 'capture_failed',
    recordingFailure: 'gum_NotReadableError',
  },
  macosDenied: { platform: 'darwin', arch: 'arm64', sessionType: null, screenAccess: 'denied' },
  macosGrantedIgnoresHardLock: {
    platform: 'darwin',
    arch: 'arm64',
    sessionType: null,
    screenAccess: 'granted',
    hardLock: { enforced: true },
  },
  linuxWayland: { platform: 'linux', arch: 'x64', sessionType: 'wayland', screenAccess: 'unknown' },
  freebsd: { platform: 'freebsd', arch: 'x64', sessionType: null, screenAccess: 'unknown' },
};

// `null` — hali holat yo‘q (−1); noto‘g‘ri qiymat — e’tiborsiz (output null).
const SEQUENCES: (string | null)[] = [
  null,
  '0',
  '1',
  '9',
  '10',
  '007',
  '123456789012345678901234567890',
  '1234567890123456789012345678901',
  '',
  '-1',
  '1.5',
  '2x',
  ' 1',
  '1\n',
  '١٢',
];

const NAMES = [
  'Vazifa 1.docx',
  '..\\..\\Windows\\evil.exe',
  '../../etc/passwd',
  'a:b*c?d"e<f>g|h.txt',
  'con',
  'CON.txt',
  'LPT1.txt',
  'com9.log',
  'report. . .',
  '..',
  '   ',
  '',
  'tab\there\u007f.txt',
  `${'a'.repeat(300)}.pptx`,
  `${'a'.repeat(300)}.${'e'.repeat(40)}`,
];

export function generate(): string {
  return `${JSON.stringify(
    {
      capabilityReport: Object.entries(FACTS).map(([name, facts]) => ({
        name,
        facts,
        // Kalit tartibi ham solishtiriladi: hisobot o‘zgarganini JSON matni bo‘yicha aniqlaymiz.
        report: JSON.stringify(capabilityReport(facts)),
      })),
      parseSequence: SEQUENCES.map((input) => ({ input, output: parseSequence(input)?.toString() ?? null })),
      // Task 11 uchun.
      safeName: NAMES.map((input) => ({ input, output: safeName(input) })),
      // Task 4 uchun: har tilning kalitlari va ularning tartibi.
      i18nKeys: Object.fromEntries(Object.entries(strings).map(([locale, table]) => [locale, Object.keys(table)])),
      // Task 4: matnlar ham (uch tilda), .NET `Strings` bilan so‘zma-so‘z solishtiriladi.
      i18nText: strings,
    },
    null,
    2,
  )}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(VECTORS_PATH, generate());
