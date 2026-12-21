import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

// feat/dotnet-clients 3e2a886 dagi device-host.ts baytma-bayt shu sha256 ga ega (sarlavha `// vendored:` qatorlari hisobga olinmaydi).
const PINNED = 'e5dd77d6edabb32197acd8df2da0aae809c1c4c9a98af2e62b583c5042c2ebb9';
const file = join(dirname(fileURLToPath(import.meta.url)), '../../../apps/api/test/migration/device-host.ts');

test('the vendored device-host.ts is the unedited feat/dotnet-clients copy', () => {
  const lines = readFileSync(file, 'utf8').split('\n');
  const body = lines.slice(lines.findIndex((l) => !l.startsWith('// vendored:'))).join('\n');
  expect(
    createHash('sha256').update(body).digest('hex'),
    'device-host.ts o‘zgargan: feat/dotnet-clients dan qayta ko‘chiring (re-vendor), sarlavhani yangilang va PINNED ni almashtiring',
  ).toBe(PINNED);
});
