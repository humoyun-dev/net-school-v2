import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { run } from '../../src/cli/run.ts';
import type { CliEnv } from '../../src/cli/types.ts';
import { migrationsFolder } from '../../src/db/migrate.ts';
import { verifyPassword } from '../../src/modules/identity/password.ts';
import { createTestDb, type TestDb } from '../support/db.ts';
import { seedOrg, seedUser } from '../support/seed.ts';
import { adminBinary as admin } from './go-message-fixture.ts';

// C plan Task 17: Go `netschool-admin` — apps/api/test/cli.test.ts holatlari NestJS CLI bilan yonma-yon: bir xil chiqish
// kodi, bir xil matn va bazada bir xil natija. O'rnatuvchining muvaffaqiyatli yuklanishi haqiqiy MeshCentral bilan
// tests/contracts/go-meshcentral.contract.ts da, campus-join ning muvaffaqiyati go-campus.e2e.ts da.
const CA = '-----BEGIN CERTIFICATE-----\nsinov\n-----END CERTIFICATE-----\n';

describe.skipIf(!admin || !process.env.TEST_DATABASE_URL)('netschool-admin parity', () => {
  let nest: TestDb;
  let go: TestDb;
  let dir: string;

  beforeEach(async () => {
    [nest, go] = await Promise.all([createTestDb(), createTestDb()]);
    dir = await mkdtemp(join(tmpdir(), 'ns-cli-'));
  });
  afterEach(async () => {
    await nest.close();
    await go.close();
    await rm(dir, { recursive: true, force: true });
  });

  interface Result {
    code: number | null;
    stdout: string;
    stderr: string;
  }

  async function runNest(args: string[], env: Partial<CliEnv> = {}): Promise<Result> {
    let stdout = '';
    try {
      const code = await run(args, {
        db: nest.db,
        driver: nest.driver,
        stdout: { write: (text) => (stdout += text) },
        ...env,
      });
      return { code, stdout, stderr: '' };
    } catch (err) {
      // main.ts: xato matni stderr'ga, chiqish kodi 1.
      return { code: 1, stdout, stderr: `netschool-admin: ${(err as Error).message}\n` };
    }
  }

  function runGo(args: string[], env: Record<string, string> = {}): Result {
    const res = spawnSync(admin as string, args, {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        PATH: process.env.PATH,
        PGSSLMODE: process.env.PGSSLMODE,
        PGSSLROOTCERT: process.env.PGSSLROOTCERT,
        DATABASE_URL: go.databaseUrl,
        HUB_MIGRATIONS_DIR: migrationsFolder(),
        ...env,
      } as NodeJS.ProcessEnv,
    });
    return { code: res.status, stdout: res.stdout, stderr: res.stderr };
  }

  const mask = (r: Result) => ({ ...r, stdout: r.stdout.replace(/password: [\w-]{20}\n/, 'password: <p>\n') });

  async function both(args: string[], nestEnv: Partial<CliEnv> = {}, goEnv: Record<string, string> = {}) {
    const fromNest = await runNest(args, nestEnv);
    const fromGo = runGo(args, goEnv);
    expect(mask(fromGo), args.join(' ')).toEqual(mask(fromNest));
    return { nest: fromNest, go: fromGo };
  }

  // Buyruqlar yozadigan hamma narsa, ID va vaqtlarsiz.
  async function state(db: TestDb) {
    const rows = async (query: ReturnType<typeof sql>) =>
      ((await db.db.execute(query)) as unknown as { rows: unknown[] }).rows;
    return {
      organizations: await rows(sql`select name from organizations order by name`),
      sites: await rows(sql`select name, mesh_domain_id from sites order by name`),
      users: await rows(sql`select username, display_name, must_change_password, failed_login_count,
        locked_until is not null as locked, disabled_at is not null as disabled,
        split_part(password_hash, '$', 1) as scheme from users order by username`),
      roles: await rows(sql`select u.username, r.role, r.site_id is null as org_wide from role_assignments r
        join users u on u.id = r.user_id order by 1, 2`),
      sessions: await rows(sql`select count(*)::int as n from auth_sessions`),
      audit: await rows(sql`select action, target_type, result, details::text as details, actor_user_id, campus_pending,
        target_id is not null as has_target from audit_events order by action`),
    };
  }
  const sameState = async () => expect(await state(go)).toEqual(await state(nest));
  const hashOf = async (db: TestDb, username: string) =>
    (
      (await db.db.execute(sql`select password_hash from users where username = ${username}`)) as unknown as {
        rows: { password_hash: string }[];
      }
    ).rows[0]?.password_hash as string;
  const passwordIn = (r: Result) => /password: (\S+)/.exec(r.stdout)?.[1] as string;

  test('usage, migrate and argument errors', async () => {
    for (const args of [
      [],
      ['frobnicate'],
      ['migrate'],
      ['bootstrap'],
      ['bootstrap', '--org', 'A', '--site', 'S', '--admin', 'Bad Name'],
      ['bootstrap', '--nope'],
      ['bootstrap', '--nope=1'],
      ['bootstrap', '--org'],
      ['bootstrap', '--org', '--site', 'x'],
      ['bootstrap', 'extra'],
      ['reset-password'],
      ['reset-password', 'a', 'b'],
      ['mesh-agent-installer'],
      ['mesh-agent-installer', '--site', 'x', '--arch', 'ia64', '--out', 'x'],
      ['campus-join'],
      ['campus-join', '--token'],
    ]) {
      await both(args);
    }
    // Ataylab farq: campus-join ortiqcha argumentni qaytarmaydi (token xato matniga tushmasin).
    const fromNest = await runNest(['campus-join', 'nsc_sir']);
    const fromGo = runGo(['campus-join', 'nsc_sir']);
    expect([fromGo.code, fromNest.code]).toEqual([1, 1]);
    expect(fromNest.stderr).toContain('nsc_sir');
    expect(fromGo.stderr).toBe(
      'netschool-admin: Unexpected argument. This command does not take positional arguments\n',
    );
    await sameState();
  });

  test('bootstrap once, then refused', async () => {
    const args = [
      'bootstrap',
      '--org',
      'Maktab 7',
      '--site',
      'Asosiy bino',
      '--admin',
      'admin',
      '--display-name=Bosh admin',
    ];
    const first = await both(args);
    expect(first.go.code).toBe(0);
    expect(await verifyPassword(passwordIn(first.go), await hashOf(go, 'admin'))).toBe(true);
    await sameState();
    const second = await both(['bootstrap', '--org', 'B', '--site', 'S', '--admin', 'admin2']);
    expect(second.go).toMatchObject({ code: 2, stdout: 'hub already has an organization; bootstrap refused\n' });
    await sameState();
  });

  test('reset-password unlocks, re-enables and revokes sessions', async () => {
    for (const db of [nest, go]) {
      const { orgId, siteId } = await seedOrg(db.db);
      const id = await seedUser(db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }]);
      await db.db.execute(sql`update users set failed_login_count = 10, locked_until = now() + interval '1 hour',
        disabled_at = now() where id = ${id}`);
      await db.db.execute(sql`insert into auth_sessions (user_id, token_hash, last_seen_at, expires_at)
        values (${id}, decode('01', 'hex'), now(), now() + interval '1 hour')`);
    }
    const reset = await both(['reset-password', 'TEACHER1']);
    expect(reset.go.code).toBe(0);
    expect(await verifyPassword(passwordIn(reset.go), await hashOf(go, 'teacher1'))).toBe(true);
    await sameState();
    expect((await both(['reset-password', 'ghost'])).go.code).toBe(1);
    await sameState();
  });

  test('mesh-agent-installer refusals', async () => {
    for (const db of [nest, go]) {
      const { otherSiteId } = await seedOrg(db.db);
      await db.db.execute(sql`update sites set mesh_domain_id = 'bino-b' where id = ${otherSiteId}`);
    }
    const out = join(dir, 'agent.exe');
    const args = (site: string) => ['mesh-agent-installer', '--site', site, '--arch', 'x64', '--out', out];
    // Yopiq port: o'rnatuvchini olish muvaffaqiyatsiz.
    const mesh = {
      MESHCENTRAL_URL: 'wss://127.0.0.1:1/control.ashx',
      MESHCENTRAL_USERNAME: 'svc',
      MESHCENTRAL_PASSWORD: 'pw',
      MESHCENTRAL_CA: CA,
    };
    const fake = {
      meshAgents: {
        installer: async () => {
          throw new Error('ulanib bo‘lmadi');
        },
      },
    };
    expect((await both(args('Yo‘q'), fake, mesh)).go.code).toBe(1);
    expect((await both(args('Maktab 1 bino A'))).go.code).toBe(2);
    expect((await both(args('Maktab 1 bino B'), fake, mesh)).go.code).toBe(2);
    const fromNest = await runNest(args('Maktab 1 bino A'), fake);
    const fromGo = runGo(args('Maktab 1 bino A'), mesh);
    const reason = (r: Result) => ({ ...r, stdout: r.stdout.replace(/(agent: ).*\n/, '$1<reason>\n') });
    expect(reason(fromGo)).toEqual(reason(fromNest));
    expect(fromGo.code).toBe(2);
    await expect(stat(out)).rejects.toThrow();
    await sameState();
  });

  test('campus-join refusals', async () => {
    const hubId = '0e8f7c2a-6f43-4d2b-9a57-2b7c0f9f3d11';
    for (const db of [nest, go]) {
      await seedOrg(db.db);
    }
    const keyFile = join(dir, 'hub.key');
    const caFile = join(dir, 'ca.pem');
    await writeFile(caFile, CA);
    const nestEnv = { campus: { centralUrl: 'https://127.0.0.1:1', centralCa: CA, keyFile } };
    const goEnv = { CENTRAL_URL: 'https://127.0.0.1:1', CENTRAL_CA_FILE: caFile, CAMPUS_KEY_FILE: keyFile };
    expect((await both(['campus-join', '--token', 'nsc_x'])).go.code).toBe(1);
    expect((await both(['campus-join'], nestEnv, goEnv)).go.code).toBe(1);
    // Mavjud kalit fayli ustidan yozilmaydi.
    await writeFile(keyFile, 'eski kalit');
    expect((await both(['campus-join', '--token', 'nsc_x'], nestEnv, goEnv)).go.code).toBe(2);
    expect(await readFile(keyFile, 'utf8')).toBe('eski kalit');
    for (const db of [nest, go]) {
      await db.db.execute(sql`insert into central_link (id, hub_id, joined_at) values (1, ${hubId}, now())`);
    }
    const joined = await both(['campus-join', '--token', 'nsc_x'], nestEnv, goEnv);
    expect(joined.go).toMatchObject({ code: 1, stdout: `already joined as campus hub ${hubId}\n` });
    await sameState();
  });
});
