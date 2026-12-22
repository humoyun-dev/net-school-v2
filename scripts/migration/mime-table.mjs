// apps/hub-go/web/mime_gen.go ni yaratadi: Nest panel aktivlari (send -> mime-types@3, mime-db) bergan Content-Type.
// Ishlatish: node scripts/migration/mime-table.mjs > apps/hub-go/web/mime_gen.go && gofmt -w apps/hub-go/web/mime_gen.go

import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const pnpm = join(import.meta.dirname, '..', '..', 'node_modules', '.pnpm');
const dir = readdirSync(pnpm).find((name) => name.startsWith('mime-types@3.'));
if (!dir) throw new Error('mime-types@3 topilmadi: pnpm install');
const require = createRequire(join(pnpm, dir, 'node_modules', 'mime-types', 'package.json'));
const mime = require('mime-types');
const db = require('mime-db');

const table = new Map();
for (const entry of Object.values(db)) {
  for (const ext of entry.extensions ?? []) {
    const type = mime.contentType(`.${ext}`);
    if (type) table.set(ext, type);
  }
}
const rows = [...table].sort(([a], [b]) => (a < b ? -1 : 1));
console.log(`// Kod yaratilgan (scripts/migration/mime-table.mjs, mime-types@${require('mime-types/package.json').version}); qo‘lda tahrirlanmaydi.
package web

var mimeTypes = map[string]string{`);
for (const [ext, type] of rows) console.log(`\t${JSON.stringify(`.${ext}`)}: ${JSON.stringify(type)},`);
console.log('}');
