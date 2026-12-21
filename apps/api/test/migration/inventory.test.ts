import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { deviceCapabilities, devices } from '../../src/db/schema.ts';
import { createTestDb, type TestDb } from '../support/db.ts';
import { seedOrg, seedRoom } from '../support/seed.ts';

const dimensions = ['satr', 'kuzatilgan_os', 'kuzatilgan_versiya', 'arxitektura', 'grafik_sessiya'] as const;
const counts = [
  'royxatdagi_qurilmalar',
  'heartbeat_yangi',
  'heartbeat_eski',
  'heartbeat_nomalum',
  'helper_yangi',
  'helper_eski',
  'helper_nomalum',
] as const;
const ids = ['tashkilot_id', 'bino_id', 'xona_id'] as const;
type Row = Record<string, string | number | null>;
type Statement = { fields: { name: string }[]; rows: Row[] };
type ScriptClient = { exec(text: string): Promise<Statement[]> } | { query(text: string): Promise<Statement[]> };

let database: TestDb;
beforeAll(async () => {
  database = await createTestDb();
});
afterAll(async () => {
  await database?.close();
});

async function runReport() {
  // psql fayli to'liq, BEGIN READ ONLY va COMMIT bilan, bitta ulanishda bajariladi.
  const text = await readFile(new URL('../../../../scripts/migration/inventory.sql', import.meta.url), 'utf8');
  const { $client } = database.db as typeof database.db & { $client: ScriptClient };
  const statements = 'exec' in $client ? await $client.exec(text) : await $client.query(text);
  const results = statements.filter((s) => s.fields.length > 0);
  expect(results).toHaveLength(1);
  const [result] = results;
  if (!result) throw new Error('Inventar satrlari qaytmadi');
  expect(result.fields.map((f) => f.name)).toEqual([
    'bino',
    'xona',
    ...dimensions.slice(0, 3),
    ...counts,
    ...ids,
    ...dimensions.slice(3),
  ]);
  return result.rows;
}

test('inventory.sql preserves registered totals and separates observed platforms without endpoint identifiers', async () => {
  const db = database.db;
  const a = await seedOrg(db, 'Sinov');
  const b = await seedOrg(db, 'Sinov');
  const room = await seedRoom(db, a.orgId, a.siteId, '101');
  const other = await seedRoom(db, b.orgId, b.siteId, '101');
  const empty = await seedRoom(db, a.orgId, a.siteId, '102');
  const vacant = await seedRoom(db, a.orgId, a.otherSiteId, '101');
  const privateMarker = 'fixture-private';
  const linux = { inventory: { edition: 'Ubuntu 24.04 LTS', build: 6, account: privateMarker } };
  const past = sql`now() - interval '1 day'`;
  const future = sql`now() + interval '1 day'`;
  const recent = sql`now()`;
  async function endpoint(
    site: typeof a,
    roomId: string | null,
    report?: Record<string, unknown>,
    helperStatus?: unknown,
    times: {
      lastHeartbeatAt?: typeof recent;
      helperStatusAt?: typeof recent;
      retiredAt?: typeof recent;
    } = {},
  ) {
    // Faqat sintetik yozuvlar; qurilma kaliti yoki tashqi tarmoq kerak emas.
    const id = randomUUID();
    await db.insert(devices).values({
      id,
      organizationId: site.orgId,
      siteId: site.siteId,
      roomId,
      hostname: privateMarker,
      machineId: id,
      publicKey: Buffer.from('fixture'),
      keyFingerprint: id,
      helperStatus,
      ...times,
    });
    if (report)
      await db
        .insert(deviceCapabilities)
        .values({ deviceId: id, organizationId: site.orgId, reportedAt: new Date(), report });
  }

  const platforms = [
    { architecture: 'x64', desktopSession: 'x11' },
    { architecture: 'amd64', desktopSession: 'x11' },
    { architecture: 'x86_64', desktopSession: 'wayland' },
    { architecture: 'arm64', desktopSession: 'wayland' },
    { architecture: 'aarch64', desktopSession: 'wayland' },
    { architecture: 'ia32', desktopSession: 'none' },
    { architecture: 'ia32', desktopSession: null },
    { architecture: 'arm', desktopSession: 'x11' },
    { architecture: privateMarker, desktopSession: 'X11' },
    { architecture: { name: 'x64' }, desktopSession: ['wayland'] },
    { desktopSession: 'none' },
  ];
  for (const [i, platform] of platforms.entries()) {
    const times = [
      { lastHeartbeatAt: recent, helperStatusAt: past },
      { lastHeartbeatAt: past, helperStatusAt: future },
      { lastHeartbeatAt: future, helperStatusAt: recent },
    ][i];
    await endpoint(a, room, { os: 'linux', ...platform }, linux, times);
  }
  await endpoint(a, room);
  await endpoint(a, empty, { os: 'linux', architecture: 'x64', desktopSession: 'x11' }, linux, { retiredAt: past });
  await endpoint(
    a,
    null,
    { os: 'macos', architecture: 'aarch64', desktopSession: 'macos' },
    { inventory: { edition: 'macOS 15.2' } },
  );
  await endpoint(
    b,
    other,
    { os: 'windows', architecture: 'amd64', desktopSession: 'windows' },
    { inventory: { build: 22631 } },
  );

  const rows = await runReport();
  const group = (
    kind: string,
    n: number,
    [os = null, ver = null, arch = null, session = null]: (string | null)[] = [],
    [hbNew = 0, hbOld = 0, helperNew = 0, helperOld = 0]: number[] = [],
  ) => [
    kind,
    os,
    ver,
    arch,
    session,
    n,
    hbNew,
    hbOld,
    n - hbNew - hbOld,
    helperNew,
    helperOld,
    n - helperNew - helperOld,
  ];
  const os = (n: number, family: string, version: string, freshness?: number[]) =>
    group('os_kesimi', n, [family, version], freshness);
  const platform = (n: number, family: string, version: string, arch: string, session: string, freshness?: number[]) =>
    group('platforma_kesimi', n, [family, version, arch, session], freshness);
  const tally = [1, 1, 1, 1];
  const unknown = 'nomalum';
  const linuxPlatform = (n: number, arch: string, session: string, freshness?: number[]) =>
    platform(n, 'linux', '24.04', arch, session, freshness);

  const remaining = new Set(rows);
  function checkScope(
    orgId: string,
    siteId: string,
    roomId: string | null,
    building: string,
    name: string | null,
    expected: ReturnType<typeof group>[],
  ) {
    const bucket = rows.filter((r) => r.tashkilot_id === orgId && r.bino_id === siteId && r.xona_id === roomId);
    const actual = bucket.map((r) => {
      remaining.delete(r);
      expect([r.bino, r.xona]).toEqual([building, name]);
      // pg count(*) ni matn, PGlite esa son sifatida qaytarishi mumkin.
      const totals = counts.map((k) => {
        expect(String(r[k])).toMatch(/^(0|[1-9][0-9]*)$/);
        return Number(r[k]);
      });
      return [...dimensions.map((k) => r[k]), ...totals];
    });
    expect(actual).toHaveLength(expected.length);
    expect(actual).toEqual(expect.arrayContaining(expected));
  }
  checkScope(a.orgId, a.siteId, room, 'Sinov bino A', '101', [
    group('xona_jami', 12, [], tally),
    os(11, 'linux', '24.04', tally),
    os(1, unknown, unknown),
    linuxPlatform(2, 'x64', 'x11', [1, 1, 0, 1]),
    linuxPlatform(1, 'x64', 'wayland', [0, 0, 1, 0]),
    linuxPlatform(2, 'arm64', 'wayland'),
    linuxPlatform(1, 'ia32', 'none'),
    linuxPlatform(1, 'ia32', unknown),
    linuxPlatform(1, 'arm', 'x11'),
    linuxPlatform(2, unknown, unknown),
    linuxPlatform(1, unknown, 'none'),
    platform(1, unknown, unknown, unknown, unknown),
  ]);
  checkScope(a.orgId, a.siteId, empty, 'Sinov bino A', '102', [group('xona_jami', 0)]);
  checkScope(a.orgId, a.otherSiteId, vacant, 'Sinov bino B', '101', [group('xona_jami', 0)]);
  checkScope(a.orgId, a.siteId, null, 'Sinov bino A', null, [
    group('bino_jami', 13, [], tally),
    group('xonasiz_jami', 1),
    os(1, 'macos', '15.2'),
    platform(1, 'macos', '15.2', 'arm64', 'macos'),
  ]);
  checkScope(b.orgId, b.siteId, other, 'Sinov bino A', '101', [
    group('xona_jami', 1),
    os(1, 'windows', 'build 22631'),
    platform(1, 'windows', 'build 22631', 'x64', 'windows'),
  ]);
  checkScope(b.orgId, b.siteId, null, 'Sinov bino A', null, [group('bino_jami', 1)]);
  for (const site of [a, b])
    checkScope(site.orgId, site.otherSiteId, null, 'Sinov bino B', null, [group('bino_jami', 0)]);
  expect(remaining.size).toBe(0);
  expect(JSON.stringify(rows)).not.toContain(privateMarker);
});
