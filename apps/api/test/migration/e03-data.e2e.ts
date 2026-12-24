import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { makeCert } from '@netschool/test-support';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { expect, test } from 'vitest';
import { connectPg, type Db } from '../../src/db/client.ts';
import { migrationsFolder } from '../../src/db/migrate.ts';
import {
  auditEvents,
  campusActions,
  campusHubs,
  lessonFiles,
  lessonRecordings,
  lessons,
  policyVersions,
  softwareActions,
  softwareActionTargets,
  softwarePackages,
  users,
} from '../../src/db/schema.ts';
import { TABLES } from '../support/db.ts';
import { makeDeviceKey, seedDevice } from '../support/device.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { createEmptyDb } from './empty-db.ts';
import { binary, startEndpoint } from './go-message-fixture.ts';
import { toolchain } from './pg-toolchain.ts';

// E03: pilot (9e9137c) sxemasidagi ma'lumot va fayllar ko'chirishdan keyin butunligicha qolganini data-check.sh isbotlaydi.
const script = resolve(import.meta.dirname, '../../../../scripts/migration/data-check.sh');
// 9e9137c dagi oxirgi migratsiya; keyingilari faqat qo'shimcha jadval va triggerlar.
const PILOT_LAST = '0044_lesson_recording_grants';
const FILE_NAME = 'maxfiy-oquvchi-ishi.pdf';

// Konteyner tarmog'idagi PG uchun netschool-admin ham o'sha tarmoqda yurishi kerak, shuning uchun Linux binari alohida beriladi.
const admin = process.env.MIGRATION_GO_ADMIN_LINUX || process.env.MIGRATION_GO_ADMIN;
const run = test.skipIf(!process.env.TEST_DATABASE_URL || !binary || !admin);

async function migratePilot(url: string, work: string) {
  const folder = join(work, 'pilot-drizzle');
  await cp(migrationsFolder(), folder, { recursive: true });
  const file = join(folder, 'meta/_journal.json');
  const journal = JSON.parse(await readFile(file, 'utf8')) as { entries: { tag: string }[] };
  const last = journal.entries.findIndex((e) => e.tag === PILOT_LAST);
  expect(last).toBeGreaterThan(0);
  await writeFile(file, JSON.stringify({ ...journal, entries: journal.entries.slice(0, last + 1) }));
  const conn = connectPg(url);
  try {
    await migrate(conn.db as never, { migrationsFolder: folder });
  } finally {
    await conn.close();
  }
}

async function query(url: string, text: string, values: unknown[] = []) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query(text, values)).rows;
  } finally {
    await client.end();
  }
}

// Manbaga hech narsa yozilmaganini ko'rsatish uchun har jadvalning to'liq mazmun xeshi.
async function snapshot(url: string) {
  const tables = await query(
    url,
    `select schemaname || '.' || tablename as t from pg_tables where schemaname in ('public', 'drizzle') order by 1`,
  );
  const out: string[] = [];
  for (const { t } of tables) {
    const [row] = await query(
      url,
      `select md5(coalesce(string_agg(x::text, ',' order by x::text), '')) as h from ${t} x`,
    );
    out.push(`${t}:${row.h}`);
  }
  return out;
}

async function put(root: string, key: string, bytes: Buffer = randomBytes(2048)) {
  await mkdir(join(root, key, '..'), { recursive: true });
  await writeFile(join(root, key), bytes);
  return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

async function seed(db: Db, root: string) {
  const one = await seedOrg(db, 'Maktab 1');
  const two = await seedOrg(db, 'Maktab 2');
  const room = await seedRoom(db, one.orgId, one.siteId, '101');
  const adminId = await seedUser(db, one.orgId, 'e03-admin', [{ role: 'school_admin', siteId: null }]);
  const teacher = await seedUser(db, one.orgId, 'e03-teacher', [{ role: 'teacher', siteId: one.siteId }], {
    roomIds: [room],
  });
  await seedUser(db, two.orgId, 'e03-other', [{ role: 'school_admin', siteId: null }]);
  const device = await seedDevice(db, one.orgId, one.siteId, makeDeviceKey().publicKey, { roomId: room });
  await seedDevice(db, two.orgId, two.siteId, makeDeviceKey().publicKey);
  const at = new Date(Date.now() - 3_600_000);
  const [lesson] = await db
    .insert(lessons)
    .values({
      organizationId: one.orgId,
      siteId: one.siteId,
      roomId: room,
      teacherUserId: teacher,
      status: 'ended',
      startedAt: at,
      scheduledEndAt: at,
      endedAt: at,
      endReason: 'teacher',
    })
    .returning();
  if (!lesson) throw new Error('seed lesson');

  const scope = { organizationId: one.orgId, siteId: one.siteId, lessonId: lesson.id };
  const fileKeys: string[] = [];
  for (let i = 0; i < 3; i++) {
    const id = randomUUID();
    fileKeys.push(`files/${id}`);
    const meta = await put(root, `files/${id}`);
    await db
      .insert(lessonFiles)
      .values({ ...scope, ...meta, id, kind: 'material', name: FILE_NAME, status: 'ready', createdAt: at });
  }
  // Baytlari hali kelmagan e'lon: fayl yo'qligi yo'qotish emas.
  await db.insert(lessonFiles).values({
    ...scope,
    kind: 'material',
    name: FILE_NAME,
    size: 10,
    sha256: 'a'.repeat(64),
    status: 'pending',
    createdAt: at,
  });

  const recording = randomUUID();
  await db.insert(lessonRecordings).values({
    ...scope,
    ...(await put(root, `recordings/${recording}`)),
    id: recording,
    deviceId: device,
    seq: 1,
    startedAt: at,
    durationMs: 1000,
    status: 'ready',
    createdAt: at,
  });

  const bytes = randomBytes(4096);
  const sha = createHash('sha256').update(bytes).digest('hex');
  await put(root, `packages/${sha}.msi`, bytes);
  await db.insert(softwarePackages).values({
    organizationId: one.orgId,
    name: 'Muharrir',
    version: '1.0.0',
    fileName: 'muharrir.msi',
    size: bytes.length,
    sha256: sha,
    createdBy: adminId,
    createdAt: at,
  });

  // Tozalangan eski NetSchool relizi: qatori qoladi, fayli yo'q (ADR 0018). Bu yo'qotish emas.
  await db.insert(softwarePackages).values({
    organizationId: one.orgId,
    name: 'NetSchool',
    version: '0.1.0',
    fileName: 'n.nsu',
    size: 10,
    sha256: 'b'.repeat(64),
    format: 'nsu',
    createdBy: adminId,
    createdAt: at,
    retiredAt: at,
  });

  // Ro'yxatdan olingan, lekin hali kerak relizlar: hub ularni tozalamaydi, fayli shart.
  const [hub] = await db
    .insert(campusHubs)
    .values({ organizationId: one.orgId, name: 'k', publicKey: randomBytes(44), createdBy: adminId })
    .returning();
  const neededKeys: string[] = [];
  for (const need of ['pending', 'paused', 'campus']) {
    const bytes = randomBytes(2048);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    neededKeys.push(`packages/${sha256}.msi`);
    const [release] = await db
      .insert(softwarePackages)
      .values({
        ...(await put(root, `packages/${sha256}.msi`, bytes)),
        organizationId: one.orgId,
        name: 'NetSchool',
        version: '0.2.0',
        fileName: 'n.nsu',
        format: 'nsu',
        createdBy: adminId,
        createdAt: at,
        retiredAt: at,
      })
      .returning();
    const common = { organizationId: one.orgId, requestedBy: adminId, createdAt: at, updatedAt: at };
    if (need === 'campus') {
      await db.insert(campusActions).values({
        ...common,
        hubId: hub?.id as string,
        kind: 'software',
        payload: { package: { sha256 } },
        expiresAt: new Date(at.getTime() + 86_400_000),
        status: 'delivered',
      });
      continue;
    }
    const [action] = await db
      .insert(softwareActions)
      .values({
        ...common,
        packageId: release?.id as string,
        type: 'update',
        scope: {},
        siteIds: [],
        batchSize: 1,
        status: need === 'paused' ? 'paused' : 'completed',
      })
      .returning();
    await db.insert(softwareActionTargets).values({
      ...{ actionId: action?.id as string, deviceId: device, organizationId: one.orgId, siteId: one.siteId },
      ...{ batch: 0, status: need === 'paused' ? 'queued' : 'pending', updatedAt: at },
    });
  }

  const image = randomBytes(512);
  const imageSha = createHash('sha256').update(image).digest('hex');
  await put(root, `files/wallpapers/${imageSha}.png`, image);
  await db.insert(policyVersions).values({
    organizationId: one.orgId,
    layer: 'baseline',
    version: 1,
    document: { os: { wallpaperImage: { sha256: imageSha, contentType: 'image/png', size: image.length } } },
    contentHash: imageSha,
    createdBy: adminId,
  });

  for (const action of ['e03.one', 'e03.two', 'e03.three']) {
    await db
      .insert(auditEvents)
      .values({ organizationId: one.orgId, action, result: 'succeeded', correlationId: action });
  }

  // Arxiv belgisi va uzilgan yuklash qoldig'i yetim fayl hisoblanmaydi.
  await put(root, 'files/.netschool-archive', Buffer.alloc(0));
  await put(root, 'recordings/.netschool-archive', Buffer.alloc(0));
  await put(root, `recordings/.upload-${randomUUID()}`);

  return {
    orgId: one.orgId,
    fileKeys,
    recordingKey: `recordings/${recording}`,
    packageKey: `packages/${sha}.msi`,
    neededKeys,
    wallpaperKey: `files/wallpapers/${imageSha}.png`,
  };
}

run(
  'data-check proves restored rows and stored files survive the move, and names what was lost',
  { timeout: 600_000 },
  async () => {
    const base = new URL(process.env.TEST_DATABASE_URL ?? '');
    const tools = toolchain(base);
    if (tools.container && !process.env.MIGRATION_GO_ADMIN_LINUX)
      throw new Error('Konteyner rejimida MIGRATION_GO_ADMIN_LINUX (linux binari) kerak');
    const ca = process.env.PGSSLROOTCERT;
    const adminCommand = tools.container
      ? [
          `docker run --rm --pull never --network container:${tools.container}`,
          `-v ${admin}:/netschool-admin:ro -v ${migrationsFolder()}:/drizzle:ro`,
          ...(ca ? [`-v ${ca}:/ca.pem:ro -e PGSSLROOTCERT=/ca.pem`] : []),
          '-e DATABASE_URL -e HUB_MIGRATIONS_DIR=/drizzle -e PGSSLMODE -e PGPASSWORD postgres:17 /netschool-admin',
        ].join(' ')
      : (admin as string);

    const work = await mkdtemp(join(tmpdir(), 'ns-e03-'));
    const [srcRoot, dstRoot, evidence] = ['manba', 'nishon', 'evidence'].map((d) => join(work, d)) as [
      string,
      string,
      string,
    ];
    const source = await createEmptyDb();
    const target = await createEmptyDb();
    const empty = await createEmptyDb();
    const staged = await createEmptyDb();
    const stops: (() => Promise<void>)[] = [];
    try {
      await migratePilot(source.url, work);
      const conn = connectPg(source.url);
      const data = await seed(conn.db, srcRoot).finally(() => conn.close());
      await cp(srcRoot, dstRoot, { recursive: true });
      await mkdir(evidence);

      // data-check parolli DSN'ni rad etadi: parol PGPASSWORD orqali beriladi.
      const password = decodeURIComponent(base.password);
      const dsn = (url: string) => {
        const copy = new URL(tools.url(url));
        copy.password = '';
        return copy.toString();
      };
      const src = dsn(source.url);
      const dst = dsn(target.url);
      let runs = 0;
      const check = (extra: Record<string, string> = {}, positional = [src, dst, srcRoot, dstRoot]) => {
        const out = join(evidence, `e03-${++runs}.json`);
        const res = spawnSync('bash', [script, ...positional, '--out', out], {
          encoding: 'utf8',
          timeout: 300_000,
          env: {
            ...process.env,
            ...tools.env,
            DATA_CHECK_ADMIN: adminCommand,
            NETSCHOOL_LAB_EVIDENCE: evidence,
            ...(password ? { PGPASSWORD: password } : {}),
            ...extra,
          },
        });
        const printed = `${res.stdout}${res.stderr}`;
        if (password) expect(printed).not.toContain(password);
        expect(printed, 'qator mazmuni chiqmasligi kerak').not.toContain(FILE_NAME);
        expect(printed).not.toMatch(/postgres(ql)?:\/\//);
        const step = async () => JSON.parse(await readFile(out, 'utf8')).steps[0];
        return { ...res, out, step };
      };
      const verify = { DATA_CHECK_VERIFY_ONLY: '1' };

      // 0. Parolli DSN argumentda psql va docker jarayonlari ro'yxatiga tushadi: hech biri ishga tushmasdan rad etiladi.
      const shim = join(work, 'shim');
      const called = join(work, 'shim.log');
      await mkdir(shim);
      for (const tool of ['docker', 'psql', 'pg_dump', 'pg_restore'])
        await writeFile(join(shim, tool), `#!/bin/sh\necho "$0" >>'${called}'\nexit 1\n`, { mode: 0o755 });
      const secret = 'e03-sirli-parol';
      for (const leaky of [
        `postgresql://postgres:${secret}@127.0.0.1:5432/x`,
        `postgres://postgres:p@${secret}@127.0.0.1/x`,
        `postgresql://127.0.0.1/x?user=postgres&password=${secret}`,
        `host=127.0.0.1 dbname=x password = '${secret}'`,
      ]) {
        for (const positional of [
          [leaky, dst, srcRoot, dstRoot],
          [src, leaky, srcRoot, dstRoot],
        ]) {
          const res = check({ PATH: `${shim}:${process.env.PATH}` }, positional);
          expect(res.status, res.stderr).toBe(2);
          expect(res.stderr).toMatch(/(manba|nishon) DSN.*parol/);
          expect(`${res.stdout}${res.stderr}`).not.toContain(secret);
          expect(existsSync(res.out)).toBe(false);
        }
      }
      expect(existsSync(called), 'parolli DSN bilan vosita ishga tushmasligi kerak').toBe(false);

      // 1. To'liq yurish: tiklash, migratsiya, solishtirish.
      const before = await snapshot(source.url);
      const ok = check();
      expect(ok.status, `${ok.stdout}${ok.stderr}`).toBe(0);
      const tables = [...ok.stdout.matchAll(/^jadval (\w+):/gm)].map((m) => m[1]).sort();
      expect(tables, 'TABLES va tekshirilgan jadvallar farq qiladi').toEqual(TABLES.split(', ').sort());
      const passed = await ok.step();
      expect(passed).toMatchObject({
        id: 'M18',
        status: 'partial',
        value: 0,
        limit: 0,
        details: { withinLimit: true, lostRows: 0, lostFiles: 0, orphans: 0, files: 9 },
      });
      expect(passed.expected).toBeGreaterThan(20);
      expect(passed.observed).toBe(passed.expected);
      const written = await readFile(ok.out, 'utf8');
      expect(written).not.toContain(FILE_NAME);
      if (password) expect(written).not.toContain(password);
      expect(await snapshot(source.url), 'manbaga yozilmasligi kerak').toEqual(before);
      expect(before.filter((t) => t.startsWith('public.thumbnail_watches'))).toEqual([]);
      expect(await query(target.url, 'select 1 from thumbnail_watches')).toEqual([]);

      // 2. Hech narsa solishtirilmaydigan yoki manbaga yozishi mumkin bo'lgan holatlar rad etiladi (2).
      const refused = (res: ReturnType<typeof check>, message: RegExp) => {
        expect(res.status, res.stderr).toBe(2);
        expect(res.stderr).toMatch(message);
      };
      refused(check(), /bo‘sh emas/);
      refused(check({ RESTORE_CHECK_VERIFY_ONLY: '1' }), /bo‘sh emas/);
      const alias = new URL(src);
      alias.searchParams.set('application_name', 'x');
      refused(check(verify, [src, alias.toString(), srcRoot, dstRoot]), /bir xil baza/);
      refused(check(verify, [src, dst, srcRoot, srcRoot]), /bir xil papka/);
      refused(check(verify, [src, dst, srcRoot, work]), /papkasi yo‘q/);
      refused(check(verify, [dsn(empty.url), dst, srcRoot, dstRoot]), /manba bazasi/);

      // 3. Nazorat: solishtirish rejimi o'zgarmagan nishonda o'tadi, aks holda quyidagi 1 kodlari hech narsani isbotlamaydi.
      const control = check(verify);
      expect(control.status, `${control.stdout}${control.stderr}`).toBe(0);

      // Staging (egasi ishlatadigan yo'l): sozlamalarsiz yoki Mac belgisi bilan boshlanmaydi. Solishtirish rejimi tiklash va
      // migratsiyani o'tkazib yuboradi, shuning uchun undan `passed` yozilmaydi; to'liq yurish `passed` dalil beradi.
      const release = ['--environment', 'staging', '--hub', '1.0.0', '--student', '1.0.0', '--teacher', '1.0.0'];
      const staging = (hostId: string, into: string, extra: Record<string, string> = {}) =>
        check(extra, [
          src,
          into,
          srcRoot,
          dstRoot,
          ...release,
          '--protocol',
          'results/2026-12-22-e03-manual.md',
          '--host',
          hostId,
        ]);
      refused(check({}, [src, dst, srcRoot, dstRoot, ...release]), /--host/);
      refused(staging('mac-mini', dst), /lab\/mac/);
      const shortcut = staging('hub-01', dst, verify);
      refused(shortcut, /DATA_CHECK_VERIFY_ONLY/);
      expect(existsSync(shortcut.out)).toBe(false);
      const real = staging('hub-01', dsn(staged.url));
      expect(real.status, real.stderr).toBe(0);
      expect(await real.step()).toMatchObject({ id: 'M18', status: 'passed', value: 0 });

      // 4. Qatorsiz fayl yetim: sanaladi, yo'qotish emas.
      await put(dstRoot, `files/${randomUUID()}`);
      const orphan = check(verify);
      expect(orphan.status, orphan.stderr).toBe(0);
      expect((await orphan.step()).details.orphans).toBe(1);

      // 5. Bitta yozuv fayli yo'q.
      await rm(join(dstRoot, data.recordingKey));
      const lost = check(verify);
      expect(lost.status, lost.stderr).toBe(1);
      expect(lost.stderr).toContain(data.recordingKey);
      expect(await lost.step()).toMatchObject({ value: 1, details: { withinLimit: false, lostFiles: 1 } });
      await cp(join(srcRoot, data.recordingKey), join(dstRoot, data.recordingKey));

      // 6. Hajmi bir xil, mazmuni boshqa; manbaga ishora qiluvchi havola; paket va oboi yo'q; manbada ham yo'q fayl.
      const [changed, linked, gone] = data.fileKeys as [string, string, string];
      await writeFile(join(dstRoot, changed), randomBytes(2048));
      await rm(join(dstRoot, linked));
      await symlink(join(srcRoot, linked), join(dstRoot, linked));
      await rm(join(dstRoot, gone));
      const original = await readFile(join(srcRoot, gone));
      await rm(join(srcRoot, gone));
      await rm(join(dstRoot, data.packageKey));
      await rm(join(dstRoot, data.wallpaperKey));
      for (const key of data.neededKeys) {
        await rename(join(srcRoot, key), join(work, basename(key)));
        await rm(join(dstRoot, key));
      }
      const broken = check(verify);
      expect(broken.status, broken.stderr).toBe(1);
      for (const key of [changed, linked, gone, data.packageKey, data.wallpaperKey, ...data.neededKeys])
        expect(broken.stderr).toContain(key);
      expect((await broken.step()).value).toBe(8);
      await writeFile(join(srcRoot, gone), original);
      for (const key of data.neededKeys) await rename(join(work, basename(key)), join(srcRoot, key));
      await rm(join(dstRoot, linked));
      for (const key of [changed, linked, gone, data.packageKey, data.wallpaperKey, ...data.neededKeys])
        await cp(join(srcRoot, key), join(dstRoot, key));
      const repaired = check(verify);
      expect(repaired.status, repaired.stderr).toBe(0);

      // 7. Go hub tiklangan bazada ishlaydi. Login nishonga yozadi, shuning uchun bazani buzishdan oldin, nazoratdan keyin.
      const tls = await makeCert('localhost');
      await writeFile(join(work, 'cert.pem'), tls.cert);
      await writeFile(join(work, 'key.pem'), tls.key, { mode: 0o600 });
      await mkdir(join(work, 'hub-archive'));
      const hub = await startEndpoint(tls.cert, stops, (port) =>
        spawn(resolve(binary as string), [], {
          cwd: work,
          stdio: ['ignore', 'ignore', 'inherit'],
          env: {
            HUB_ADDR: `127.0.0.1:${port}`,
            PUBLIC_ORIGIN: `https://localhost:${port}`,
            DATABASE_URL: target.url,
            ...(process.env.PGSSLMODE ? { PGSSLMODE: process.env.PGSSLMODE } : {}),
            ...(ca ? { PGSSLROOTCERT: ca } : {}),
            TLS_CERT_FILE: join(work, 'cert.pem'),
            TLS_KEY_FILE: join(work, 'key.pem'),
            RECORDINGS_DIR: join(work, 'hub-archive'),
          },
        }),
      );
      const cookie = await loginAs(hub as never, 'e03-admin');
      const listed = await hub.request('GET', '/api/v1/users', { cookie });
      expect(listed.status).toBe(200);
      const [{ count }] = await query(
        target.url,
        'select count(*)::int as count from users where organization_id = $1',
        [data.orgId],
      );
      expect(count).toBe(2);
      expect(listed.json.users).toHaveLength(count);
      await hub.kill();

      // 8. Bazadagi farqlar: mazmuni o'zgargan qator, yangi jadvaldagi qator, yo'qolgan FK va yo'qolgan audit yozuvi.
      const copy = connectPg(target.url);
      try {
        // Hub logini auth_sessions va audit_events'ga yozdi; ular nishonni manbadan farqlantiradi, shuning uchun tozalanadi.
        await query(target.url, 'delete from auth_sessions');
        await query(target.url, `delete from audit_events where action like 'auth.%'`);
        await query(target.url, 'update users set failed_login_count = 0, locked_until = null');
        const clean = check(verify);
        expect(clean.status, `${clean.stdout}${clean.stderr}`).toBe(0);
        await copy.db.update(users).set({ displayName: 'boshqa' }).where(eq(users.username, 'e03-teacher'));
        await copy.db.delete(auditEvents).where(eq(auditEvents.action, 'e03.two'));
      } finally {
        await copy.close();
      }
      await query(
        target.url,
        `insert into thumbnail_watches (device_id, organization_id, watched_until)
         select id, organization_id, now() from devices limit 1`,
      );
      await query(target.url, 'alter table lesson_files drop constraint lesson_files_lesson_fk');
      const diff = check(verify);
      expect(diff.status, diff.stderr).toBe(1);
      expect(diff.stdout).toMatch(/^jadval audit_events: .*FARQ/m);
      expect(diff.stdout).toMatch(/^jadval users: .*FARQ/m);
      expect(diff.stdout).toMatch(/^jadval thumbnail_watches: .*FARQ/m);
      expect(diff.stderr).toContain('audit_events');
      expect(diff.stderr).toContain('users');
      expect(diff.stderr).toContain('lesson_files_lesson_fk');
      expect((await diff.step()).details).toMatchObject({ lostRows: 4, lostFiles: 0, withinLimit: false });
      expect(diff.stderr).not.toContain('boshqa');
    } finally {
      for (const stop of stops.reverse()) await stop();
      await source.drop();
      await target.drop();
      await empty.drop();
      await staged.drop();
      await rm(work, { recursive: true, force: true });
    }
  },
);
