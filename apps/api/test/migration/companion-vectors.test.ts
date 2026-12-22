import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { generate, VECTORS_PATH } from '../../../../scripts/migration/companion-vectors.ts';

// .NET sinovlari shu faylni o‘qiydi: Companion kodi o‘zgarsa, fayl qayta hosil qilinmaguncha bu sinov yiqiladi.
test('tests/migration/companion-vectors.json is fresh', () => {
  expect(readFileSync(VECTORS_PATH, 'utf8'), 'node scripts/migration/companion-vectors.ts').toBe(generate());
});
