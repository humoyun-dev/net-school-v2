import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

// feat/dotnet-clients d8c81f0 dagi device-host.ts baytma-bayt shu sha256 ga ega (sarlavha `// vendored:` qatorlari hisobga olinmaydi).
const PINNED = '39256f34a4502b8e9f1b5777fc87641f6377a4a1627cf44a829d0217a70230e1';
const file = join(dirname(fileURLToPath(import.meta.url)), '../../../apps/api/test/migration/device-host.ts');

test('the vendored device-host.ts is the unedited feat/dotnet-clients copy', () => {
  const lines = readFileSync(file, 'utf8').split('\n');
  const body = lines.slice(lines.findIndex((l) => !l.startsWith('// vendored:'))).join('\n');
  expect(
    createHash('sha256').update(body).digest('hex'),
    'device-host.ts o‘zgargan: feat/dotnet-clients dan qayta ko‘chiring (re-vendor), sarlavhani yangilang va PINNED ni almashtiring',
  ).toBe(PINNED);
});
