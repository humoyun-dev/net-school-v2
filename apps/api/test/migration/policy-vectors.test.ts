import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { generate, VECTORS_PATH } from '../../../../scripts/migration/policy-vectors.ts';

// Go sinovlari shu faylni o‘qiydi: siyosat sxemasi yoki birlashtirish kodi o‘zgarsa, fayl qayta hosil qilinmaguncha bu sinov yiqiladi.
test('tests/migration/policy-vectors.json is fresh', () => {
  expect(readFileSync(VECTORS_PATH, 'utf8'), 'node scripts/migration/policy-vectors.ts').toBe(generate());
});
