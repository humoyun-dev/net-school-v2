import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

// Real API + PGlite: to'liq suite yuklamasida hook'lar sekinlashadi.
vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

import { startTestApp, type TestApp } from '../../../apps/api/test/support/app.ts';
import { PASSWORD, seedOrg, seedUser } from '../../../apps/api/test/support/seed.ts';
import { connectHub } from '../../poc/hub-client.mjs';
import { cleanup, isLabHost, parseTarget, seed, writeSeed } from '../load-seed.mjs';

const FINAL = 'Yuk-sinov-parol-2026';
let app: TestApp;
let dir: string;
// Hub daqiqasiga 30 login qabul qiladi: soxta soat har testda oynani yangilaydi.
let clock = Date.now();

beforeAll(async () => {
  app = await startTestApp({ now: () => clock });
  dir = await mkdtemp(join(tmpdir(), 'ns-seed-'));
});
beforeEach(async () => {
  clock += 61_000;
  await app.db.reset();
  const { orgId } = await seedOrg(app.db.db);
  await seedUser(app.db.db, orgId, 'admin1', [{ role: 'school_admin', siteId: null }]);
});
afterAll(async () => {
  await app?.close();
  await rm(dir, { recursive: true, force: true });
});

const admin = () => connectHub({ origin: app.origin, ca: app.ca, username: 'admin1', password: PASSWORD });
const options = (over = {}) => ({ prefix: 'lt', rooms: 10, pcsPerRoom: 3, teacherPassword: FINAL, ...over });
const counts = async (hub: Awaited<ReturnType<typeof admin>>, siteId: string) => ({
  sites: (await hub.get('/api/v1/sites')).sites.filter((s: { name: string }) => s.name === 'lt').length,
  rooms: (await hub.get(`/api/v1/sites/${siteId}/rooms`)).rooms.length,
  users: (await hub.get('/api/v1/users')).users.filter((u: { username: string }) => u.username.startsWith('lt-'))
    .length,
  enrollments: (await hub.get(`/api/v1/sites/${siteId}/enrollments`)).enrollments.length,
});

describe('load-seed', () => {
  test('creates the site, 10 rooms, 10 teachers and the enrollment tokens', async () => {
    const hub = await admin();
    const manifest = await seed(hub, options());
    expect(manifest.schema).toBe('netschool-load-seed/1');
    expect(manifest.rooms).toHaveLength(10);
    for (const room of manifest.rooms) {
      expect(room.enrollments).toHaveLength(3);
      expect(room.enrollments[0].token).toMatch(/^nse_/);
      expect(room.teacher.username).toMatch(/^lt-t\d{3}$/);
    }
    expect(await counts(hub, manifest.site.id)).toEqual({ sites: 1, rooms: 10, users: 10, enrollments: 30 });
    const teachers = await hub.get(`/api/v1/rooms/${manifest.rooms[0].id}/teachers`);
    expect(teachers.teachers.map((t: { username: string }) => t.username)).toEqual([
      manifest.rooms[0].teacher.username,
    ]);
  });

  test('a teacher can log in with the final password and is not forced to change it', async () => {
    const manifest = await seed(await admin(), options({ rooms: 2 }));
    const teacher = await connectHub({
      origin: app.origin,
      ca: app.ca,
      username: manifest.rooms[1].teacher.username,
      password: FINAL,
    });
    expect((await teacher.get('/api/v1/sites')).sites.length).toBeGreaterThan(0);
  });

  test('a second run creates nothing and keeps the same tokens', async () => {
    const hub = await admin();
    const first = await seed(hub, options());
    const second = await seed(hub, options(), first);
    expect(await counts(hub, first.site.id)).toEqual({ sites: 1, rooms: 10, users: 10, enrollments: 30 });
    expect(second.rooms.map((r: { enrollments: unknown }) => r.enrollments)).toEqual(
      first.rooms.map((r: { enrollments: unknown }) => r.enrollments),
    );
  });

  test('a revoked token is replaced and the batch is split above 60', async () => {
    const hub = await admin();
    const first = await seed(hub, options({ rooms: 1, pcsPerRoom: 70 }));
    expect(first.rooms[0].enrollments).toHaveLength(70);
    await hub.send('DELETE', `/api/v1/enrollments/${first.rooms[0].enrollments[0].id}`);
    const second = await seed(hub, options({ rooms: 1, pcsPerRoom: 70 }), first);
    expect(second.rooms[0].enrollments).toHaveLength(70);
    expect(second.rooms[0].enrollments.map((e: { id: string }) => e.id)).not.toContain(
      first.rooms[0].enrollments[0].id,
    );
    const live = (await hub.get(`/api/v1/sites/${first.site.id}/enrollments`)).enrollments.filter(
      (e: { status: string }) => e.status === 'pending',
    );
    expect(live).toHaveLength(70);
  });

  test('waits out a login rate limit and goes on', async () => {
    const hub = await admin();
    for (let i = 0; i < 30; i++) await admin().catch(() => undefined); // oynani to'ldiradi
    const sleep = vi.fn(async () => {
      clock += 61_000;
    });
    const manifest = await seed(hub, options({ rooms: 1, sleep, retryMs: 1 }));
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(manifest.rooms[0].teacher.username).toBe('lt-t001');
  });

  test('a teacher left in the forced-change state stops the run', async () => {
    const hub = await admin();
    const first = await seed(hub, options({ rooms: 1 }));
    await hub.send('POST', `/api/v1/users/${first.rooms[0].teacher.id}/password-reset`);
    await expect(seed(hub, options({ rooms: 1 }), first)).rejects.toThrow(/lt-t001/);
  });

  test('refuses a short teacher password, a bad count and a repo path; the file is private and has no password', async () => {
    const hub = await admin();
    await expect(seed(hub, options({ teacherPassword: 'qisqa' }))).rejects.toThrow(/12/);
    await expect(seed(hub, options({ rooms: 0 }))).rejects.toThrow(/rooms/);
    await expect(seed(hub, options({ pcsPerRoom: 1001 }))).rejects.toThrow(/pcsPerRoom/);
    const manifest = await seed(hub, options({ rooms: 1 }));
    await expect(writeSeed(join(process.cwd(), 'seed.json'), manifest)).rejects.toThrow(/repo/);
    const file = join(dir, 'seed.json');
    await writeSeed(file, manifest);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const text = await readFile(file, 'utf8');
    expect(text).not.toContain(FINAL);
    expect(JSON.parse(text).rooms[0].enrollments[0].token).toMatch(/^nse_/);
    await writeFile(file, 'eski');
    await writeSeed(file, manifest); // qayta yozish ruxsat, mode saqlanadi
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  test('cleanup removes the devices, pending tokens and teachers it created and keeps the shells', async () => {
    const hub = await admin();
    const manifest = await seed(hub, options({ rooms: 2, pcsPerRoom: 2 }));
    const done = await cleanup(hub, manifest);
    expect(done).toEqual({ devices: 0, enrollments: 4, teachers: 2 });
    const live = (await hub.get(`/api/v1/sites/${manifest.site.id}/enrollments`)).enrollments.filter(
      (e: { status: string }) => e.status === 'pending',
    );
    expect(live).toHaveLength(0);
    const users = (await hub.get('/api/v1/users')).users.filter((u: { username: string }) =>
      u.username.startsWith('lt-'),
    );
    expect(users.every((u: { disabled: boolean }) => u.disabled)).toBe(true);
    expect((await hub.get(`/api/v1/rooms/${manifest.rooms[0].id}/teachers`)).teachers).toHaveLength(0);
    expect((await hub.get(`/api/v1/sites/${manifest.site.id}/rooms`)).rooms).toHaveLength(2);
    await expect(cleanup(hub, { ...manifest, origin: 'https://boshqa.example:1' })).rejects.toThrow(/boshqa hubni/);
    await expect(cleanup(hub, { ...manifest, schema: 'x' })).rejects.toThrow(/netschool-load-seed/);
  });
});

describe('load-seed target guard', () => {
  const ca = join(process.cwd(), 'package.json'); // mavjud fayl: CA ning o'rniga faqat o'qiladi
  const base = ['--lab-hub', '--origin', 'https://127.0.0.1:8443', '--ca', ca, '--user', 'admin'];
  const env = { NETSCHOOL_LOAD_ADMIN_PASSWORD: 'x-parol' };
  const live = {
    NETSCHOOL_HUB_ORIGIN: 'https://jonli.example',
    NETSCHOOL_HUB_USER: 'owner',
    NETSCHOOL_PASSWORD: 'jonli-parol',
  };

  test('takes the origin from the command line only and never from the live hub variables', () => {
    expect(() => parseTarget(['--lab-hub', '--ca', ca, '--user', 'admin'], { ...env, ...live })).toThrow(/--origin/);
    const { hub } = parseTarget(base, { ...env, ...live });
    expect(hub).toMatchObject({ origin: 'https://127.0.0.1:8443', username: 'admin', password: 'x-parol' });
  });

  test('does not use the live hub password', () => {
    expect(() => parseTarget(base, live)).toThrow(/NETSCHOOL_LOAD_ADMIN_PASSWORD/);
  });

  test('needs --lab-hub, https and a CA and user', () => {
    expect(() =>
      parseTarget(
        base.filter((a) => a !== '--lab-hub'),
        env,
      ),
    ).toThrow(/--lab-hub/);
    expect(() =>
      parseTarget(
        base.map((a) => a.replace('https:', 'http:')),
        env,
      ),
    ).toThrow(/https/);
    expect(() => parseTarget(['--lab-hub', '--origin', 'https://127.0.0.1:1'], env)).toThrow(/--ca/);
  });

  test('refuses a non-local origin unless --allow-nonlocal, then warns loudly', () => {
    const remote = base.map((a) => a.replace('127.0.0.1', 'hub.maktab.uz'));
    expect(() => parseTarget(remote, env)).toThrow(/--allow-nonlocal/);
    expect(() =>
      parseTarget(
        base.map((a) => a.replace('127.0.0.1', '8.8.8.8')),
        env,
      ),
    ).toThrow(/--allow-nonlocal/);
    const allowed = parseTarget([...remote, '--allow-nonlocal'], env);
    expect(allowed.warnings[0]).toMatch(/DIQQAT.*hub\.maktab\.uz/);
  });

  test('knows the loopback and RFC1918 hosts', () => {
    for (const host of ['localhost', '[::1]', '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.1.5']) {
      expect(isLabHost(host), host).toBe(true);
    }
    for (const host of ['172.32.0.1', '11.0.0.1', '192.169.1.1', 'localhost.evil.com', '100.64.0.1']) {
      expect(isLabHost(host), host).toBe(false);
    }
  });
});
