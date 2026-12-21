import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { generate, VECTORS_PATH } from '../../../../scripts/migration/authorize-vectors.ts';

// Go sinovlari shu faylni o‘qiydi: authorize.ts yoki roles.ts o‘zgarsa, fayl qayta hosil qilinmaguncha bu sinov yiqiladi.
test('tests/migration/authorize-vectors.json is fresh', () => {
  expect(readFileSync(VECTORS_PATH, 'utf8'), 'node scripts/migration/authorize-vectors.ts').toBe(generate());
});
