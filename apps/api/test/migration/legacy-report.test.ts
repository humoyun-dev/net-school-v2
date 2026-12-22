import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { devices } from '../../src/db/schema.ts';
import { HELPER_STATUS_FRESH_MS } from '../../src/modules/devices/enforcement.ts';
import { createTestDb, type TestDb } from '../support/db.ts';
import { seedOrg, seedRoom } from '../support/seed.ts';

type Row = Record<string, string | number | null>;
type Statement = { fields: { name: string }[]; rows: Row[] };
type ScriptClient = { exec(text: string): Promise<Statement[]> } | { query(text: string): Promise<Statement[]> };

const source = () => readFile(new URL('../../../../scripts/migration/legacy-report.sql', import.meta.url), 'utf8');

let database: TestDb;
beforeAll(async () => {
  database = await createTestDb();
});
afterAll(async () => {
  await database?.close();
});

test('legacy-report.sql counts fresh tags per room and treats silence as unreported', async () => {
  const db = database.db;
  const org = await seedOrg(db);
  const room = await seedRoom(db, org.orgId, org.siteId, '101');
  async function device(
    hostname: string,
    roomId: string | null,
    features: unknown,
    ageSeconds: number | null,
    extra: { retired?: boolean; machineId?: string } = {},
  ) {
    const id = randomUUID();
    await db.insert(devices).values({
      id,
      organizationId: org.orgId,
      siteId: org.siteId,
      roomId,
      hostname,
      publicKey: Buffer.from(id),
      keyFingerprint: id,
      helperStatus: features === undefined ? null : { version: '1', features },
      helperStatusAt: ageSeconds === null ? null : sql`now() - make_interval(secs => ${ageSeconds})`,
      retiredAt: extra.retired ? sql`now()` : null,
      machineId: extra.machineId ?? null,
    });
  }
  await device('found-1', room, ['software', 'legacy:found'], 5);
  await device('none-1', room, ['legacy:none'], 5);
  await device('none-2', room, ['legacy:none'], 60);
  await device('stale-found', room, ['legacy:found'], 120);
  await device('stale-none', room, ['legacy:none'], 120);
  await device('old-helper', room, ['software'], 5);
  await device('no-status', room, undefined, null);
  await device('retired', room, ['legacy:found'], 5, { retired: true });
  await device('chromebook', room, undefined, null, { machineId: 'cros-1' });
  await device('lobby', null, ['legacy:none'], 5);

  const text = (await source()).replace(/^\\.*$/gm, '');
  const { $client } = db as typeof db & { $client: ScriptClient };
  const statements = 'exec' in $client ? await $client.exec(text) : await $client.query(text);
  const [result, ...rest] = statements.filter((s) => s.fields.length > 0);
  expect(rest).toHaveLength(0);
  expect(result?.fields.map((f) => f.name)).toEqual([
    'room_id',
    'legacy_found',
    'legacy_none',
    'unreported',
    'hostnames',
  ]);
  const rows = new Map(
    result?.rows.map((r) => [
      r.room_id,
      {
        found: Number(r.legacy_found),
        none: Number(r.legacy_none),
        unreported: Number(r.unreported),
        hostnames: (JSON.parse(String(r.hostnames)) as string[]).sort(),
      },
    ]),
  );
  expect(rows.get(room)).toEqual({
    found: 1,
    none: 2,
    unreported: 4,
    hostnames: ['found-1', 'no-status', 'none-1', 'none-2', 'old-helper', 'stale-found', 'stale-none'],
  });
  expect(rows.get('')).toEqual({ found: 0, none: 1, unreported: 0, hostnames: ['lobby'] });
  expect(rows.size).toBe(2);
});

test('legacy-report.sql uses the same freshness window as the hub', async () => {
  expect(await source()).toContain(`interval '${HELPER_STATUS_FRESH_MS / 1000} seconds'`);
});
