import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { generate, VECTORS_PATH } from '../../../../scripts/migration/lesson-vectors.ts';

// Go sinovlari shu faylni o‘qiydi: URL pattern yoki LiveKit token kodi o‘zgarsa, fayl qayta hosil qilinmaguncha bu sinov yiqiladi.
test('tests/migration/lesson-vectors.json is fresh', () => {
  expect(readFileSync(VECTORS_PATH, 'utf8'), 'node scripts/migration/lesson-vectors.ts').toBe(generate());
});
