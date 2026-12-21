import { type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { expect, test } from 'vitest';
import { roleAssignments } from '../../src/db/schema.ts';
import { createTestDb } from '../support/db.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { createEmptyDb } from './empty-db.ts';

const script = resolve(import.meta.dirname, '../../../../scripts/migration/restore-check.sh');
const run = test.skipIf(!process.env.TEST_DATABASE_URL);

// Server major versiyasiga mos pg_dump host'da bo‘lmasa (laboratoriya: server 17, host 16), vositalar PG konteyneri tarmog‘ida
// postgres:17 ichida yuradi. Konteyner ichida server 5432 da, host porti emas.
function toolchain(url: URL): { env: Record<string, string>; url: (u: string) => string } {
  const listed = spawnSync('docker', ['ps', '--format', '{{.Names}} {{.Ports}}'], { encoding: 'utf8' });
  const container =
    listed.status === 0
      ? listed.stdout
          .split('\n')
          .find((line) => line.includes(`:${url.port || 5432}->`))
          ?.split(' ')[0]
      : undefined;
  if (!container) return { env: {}, url: (u) => u };
  return {
    env: { RESTORE_CHECK_DOCKER_NETWORK: `container:${container}` },
    url(u) {
      const copy = new URL(u);
      copy.port = '5432';
      return copy.toString();
    },
  };
}

run('restore-check passes a faithful restore and fails when one row is missing', async () => {
  const base = new URL(process.env.TEST_DATABASE_URL ?? '');
  const tools = toolchain(base);
  const source = await createTestDb();
  const target = await createEmptyDb();
  try {
    if (!source.databaseUrl) throw new Error('Ajratilgan PostgreSQL sinov bazasi kerak');
    const { orgId, siteId } = await seedOrg(source.db);
    const room = await seedRoom(source.db, orgId, siteId, '101');
    await seedUser(source.db, orgId, 'teacher', [{ role: 'teacher', siteId }], { roomIds: [room] });
    await seedUser(source.db, orgId, 'admin', [{ role: 'school_admin', siteId: null }]);

    const check = (extra: Record<string, string> = {}): SpawnSyncReturns<string> =>
      spawnSync('bash', [script, tools.url(source.databaseUrl as string), tools.url(target.url)], {
        encoding: 'utf8',
        env: { ...process.env, ...tools.env, ...extra },
      });
    const noSecrets = (res: SpawnSyncReturns<string>) => {
      if (base.password) expect(`${res.stdout}${res.stderr}`).not.toContain(decodeURIComponent(base.password));
    };

    const ok = check();
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toMatch(/OK, \d+ jadval/);
    noSecrets(ok);

    // Bo‘sh bo‘lmagan nusxaga tiklash rad etiladi (manbaning o‘ziga yozmaslik uchun ham).
    const refused = check();
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('bo‘sh emas');

    // Nusxadan bitta qator yo‘qolsa (rol biriktirmasi) solishtirish 1 qaytaradi va qaysi jadval farq qilganini ko‘rsatadi.
    const copy = new pg.Client({ connectionString: target.url });
    await copy.connect();
    const [row] = await source.db.select().from(roleAssignments).where(eq(roleAssignments.siteId, siteId)).limit(1);
    expect(row).toBeDefined();
    try {
      await copy.query('delete from role_assignments where id = $1', [row?.id]);
    } finally {
      await copy.end();
    }
    const diff = check({ RESTORE_CHECK_VERIFY_ONLY: '1' });
    expect(diff.status, diff.stderr).toBe(1);
    expect(diff.stderr).toContain('role_assignments');
    noSecrets(diff);
    // Chiqishda faqat nomlar, sonlar va md5 xeshlar bor: kalit yoki qator matni (foydalanuvchi nomi, UUID) yo‘q.
    const hash = '(?:[0-9a-f]{32})?';
    const allowed = new RegExp(
      `^(?:restore-check: .*|\\d+(?:,\\d+)?[acd]\\d+(?:,\\d+)?|---|[<>] (?:jadval [\\w.]+\\|\\d+\\|${hash}\\|${hash}\\|[0-9a-f]{32}|fk [^|]+\\|\\d+|indekslar\\|\\d+))$`,
    );
    const lines = diff.stderr.split('\n').filter(Boolean);
    expect(lines.length).toBeGreaterThan(2);
    for (const line of lines) expect(line, 'qator mazmuni chiqmasligi kerak').toMatch(allowed);
    expect(diff.stderr).not.toContain('teacher');
    expect(diff.stderr).not.toContain(row?.id as string);

    // Vosita xatosi: stderr uzatilmaydi, faqat qat'iy xabar (2).
    const missing = new URL(target.url);
    missing.pathname = `${missing.pathname}_yoq`;
    const broken = spawnSync('bash', [script, tools.url(source.databaseUrl as string), tools.url(missing.toString())], {
      encoding: 'utf8',
      env: { ...process.env, ...tools.env },
    });
    expect(broken.status).toBe(2);
    expect(broken.stderr).toMatch(/^restore-check: [^\n]*\n$/);
    expect(broken.stderr).not.toMatch(/does not exist|FATAL|DETAIL/i);
  } finally {
    await source.close();
    await target.drop();
  }
});
