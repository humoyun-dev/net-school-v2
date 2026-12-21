import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { makeCert } from '@netschool/test-support';
import pg from 'pg';
import { expect, test } from 'vitest';
import { connectPg } from '../../src/db/client.ts';
import { migrateDb, migrationsFolder } from '../../src/db/migrate.ts';
import { freePort, localHttps } from '../support/app.ts';
import { createTestDb } from '../support/db.ts';
import { createEmptyDb } from './empty-db.ts';
import { binary } from './go-message-fixture.ts';

const run = test.skipIf(!binary || !process.env.TEST_DATABASE_URL);

// Go hub HUB_MIGRATE=1 bilan ishga tushadi: migratsiya tugamaguncha healthz javob bermaydi (tinglash migratsiyadan keyin).
async function goMigrates(databaseUrl: string) {
  if (!binary) throw new Error('MIGRATION_GO_HUB kerak');
  const tls = await makeCert('localhost');
  const dir = await mkdtemp(join(tmpdir(), 'ns-go-migrate-'));
  const port = await freePort();
  await writeFile(join(dir, 'cert.pem'), tls.cert, { mode: 0o600 });
  await writeFile(join(dir, 'key.pem'), tls.key, { mode: 0o600 });
  const child = spawn(resolve(binary), [], {
    cwd: dir,
    stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      HUB_ADDR: `127.0.0.1:${port}`,
      PUBLIC_ORIGIN: `https://localhost:${port}`,
      DATABASE_URL: databaseUrl,
      ...(process.env.PGSSLMODE ? { PGSSLMODE: process.env.PGSSLMODE } : {}),
      ...(process.env.PGSSLROOTCERT ? { PGSSLROOTCERT: process.env.PGSSLROOTCERT } : {}),
      TLS_CERT_FILE: join(dir, 'cert.pem'),
      TLS_KEY_FILE: join(dir, 'key.pem'),
      HUB_MIGRATE: '1',
      HUB_MIGRATIONS_DIR: migrationsFolder(),
    },
  });
  try {
    const hub = localHttps(port, tls.cert);
    const deadline = Date.now() + 20_000;
    for (;;) {
      if (child.exitCode !== null || child.signalCode) throw new Error('Go hub migratsiyadan keyin ishga tushmadi');
      const health = await hub
        .request('GET', '/api/v1/healthz', { signal: AbortSignal.timeout(1000) })
        .catch(() => undefined);
      if (health?.status === 200) return;
      if (Date.now() > deadline) throw new Error('Go hub javob bermadi');
      await delay(100);
    }
  } finally {
    child.kill('SIGTERM');
    await new Promise((done) => (child.exitCode !== null ? done(null) : child.once('close', done)));
    await rm(dir, { recursive: true, force: true });
  }
}

async function query<T extends object>(url: string, text: string): Promise<T[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query(text)).rows;
  } finally {
    await client.end();
  }
}

const journal = (url: string) =>
  query(url, 'select id, hash, created_at from drizzle.__drizzle_migrations order by id');

// Sxema qo‘lyozmasi: ustunlar, indekslar va cheklovlar (public va drizzle sxemalari).
async function schemaDump(url: string) {
  return {
    columns: await query(
      url,
      `select table_schema, table_name, column_name, ordinal_position, data_type, udt_name, is_nullable, column_default,
              character_maximum_length, numeric_precision, datetime_precision
         from information_schema.columns where table_schema in ('public', 'drizzle') order by 1, 2, 4`,
    ),
    indexes: await query(
      url,
      `select schemaname, tablename, indexname, indexdef from pg_indexes where schemaname in ('public', 'drizzle') order by 1, 2, 3`,
    ),
    constraints: await query(
      url,
      `select conrelid::regclass::text as tbl, conname, pg_get_constraintdef(oid) as def from pg_constraint
        where connamespace in ('public'::regnamespace, 'drizzle'::regnamespace) order by 1, 2`,
    ),
  };
}

run('Go migrator and Nest drizzle migrator produce the same schema and share one journal', async () => {
  const nest = await createTestDb();
  const goFirst = await createEmptyDb();
  try {
    const nestUrl = nest.databaseUrl;
    if (!nestUrl) throw new Error('Ajratilgan PostgreSQL sinov bazasi kerak');
    await goMigrates(goFirst.url);
    const nestJournal = await journal(nestUrl);
    expect(nestJournal.length).toBeGreaterThan(40);

    // Go bo‘sh bazada Nest bilan bir xil sxema va bir xil jurnal (hash, created_at, id) yaratadi.
    expect(await schemaDump(goFirst.url)).toEqual(await schemaDump(nestUrl));
    expect(await journal(goFirst.url)).toEqual(nestJournal);

    // Go'dan keyin Nest hech narsa qilmaydi.
    const conn = connectPg(goFirst.url);
    try {
      await migrateDb(conn.db, 'pg');
    } finally {
      await conn.close();
    }
    expect(await journal(goFirst.url)).toEqual(nestJournal);

    // Nest'dan keyin Go hech narsa qilmaydi (ikkinchi migrator hubni ishga tushirib yuboradi, jurnal o‘zgarmaydi).
    await goMigrates(nestUrl);
    expect(await journal(nestUrl)).toEqual(nestJournal);
    expect(await schemaDump(nestUrl)).toEqual(await schemaDump(goFirst.url));
  } finally {
    await nest.close();
    await goFirst.drop();
  }
});
