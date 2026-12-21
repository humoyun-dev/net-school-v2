import { type MeResponse, meResponseSchema } from '@netschool/contracts';
import { eq } from 'drizzle-orm';
import { expect } from 'vitest';
import { authSessions, users } from '../../src/db/schema.ts';
import { SESSION_IDLE_MS } from '../../src/modules/identity/sessions.ts';
import type { TestApp, TestResponse } from '../support/app.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { binary, profileMigration } from './go-message-fixture.ts';

const me = '/api/v1/me';
const correlationId = 'migration-profile-read';
const run = profileMigration.skipIf(!binary);

function read(endpoint: Pick<TestApp, 'request'>, cookie?: string, etag?: string, method = 'GET') {
  return endpoint.request(method, me, {
    cookie,
    headers: { 'x-correlation-id': correlationId, ...(etag ? { 'if-none-match': etag } : {}) },
  });
}

function ordered(profile: MeResponse) {
  return {
    ...profile,
    assignments: [...profile.assignments].sort(
      (a, b) => a.role.localeCompare(b.role) || (a.siteId ?? '').localeCompare(b.siteId ?? ''),
    ),
    roomIds: [...profile.roomIds].sort(),
  };
}

function checkProfile(res: TestResponse, expected: MeResponse) {
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toMatch(/^application\/json\b/);
  expect(res.headers.get('content-length')).toBe(String(res.bytes.length));
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('x-correlation-id')).toBe(correlationId);
  expect(res.headers.has('set-cookie')).toBe(false);
  // Taqiqlangan ortiqcha maydon bo‘lsa, xabarda faqat maydon nomlari ko‘rinadi.
  expect(Object.keys(res.json).sort()).toEqual(Object.keys(expected).sort());
  expect(Object.keys(res.json.user).sort()).toEqual(Object.keys(expected.user).sort());
  const profile = meResponseSchema.parse(res.json);
  for (const entry of res.json.assignments) expect(Object.keys(entry).sort()).toEqual(['role', 'siteId']);
  expect(ordered(profile)).toEqual(ordered(expected));
  const tag = res.headers.get('etag');
  if (!tag) throw new Error('Profil uchun ETag qaytmadi');
  return tag;
}

function checkDenied(res: TestResponse) {
  expect(res.status).toBe(401);
  expect(res.headers.get('x-correlation-id')).toBe(correlationId);
  expect(res.json).toEqual({ error: { code: 'unauthenticated', message: 'Authentication required', correlationId } });
}

async function account(
  nest: TestApp,
  organizationId: string,
  username: string,
  assignments: MeResponse['assignments'],
  roomIds: string[] = [],
  mustChangePassword = false,
) {
  const id = await seedUser(nest.db.db, organizationId, username, assignments, { roomIds, mustChangePassword });
  const cookie = await loginAs(nest, username);
  const profile: MeResponse = {
    user: { id, username, displayName: username, mustChangePassword },
    organizationId,
    assignments,
    roomIds,
  };
  return { cookie, profile };
}

run('Go and Nest read the current user, roles and room memberships for each organization', async ({ hub }) => {
  const { nest, go } = hub;
  const db = nest.db.db;
  const a = await seedOrg(db, 'A');
  const b = await seedOrg(db, 'B');
  const first = await seedRoom(db, a.orgId, a.siteId, '101');
  const second = await seedRoom(db, a.orgId, a.otherSiteId, '101');
  const third = await seedRoom(db, a.orgId, a.siteId, '102');
  const outside = await seedRoom(db, b.orgId, b.siteId, '101');
  const teacher = await account(
    nest,
    a.orgId,
    'profile-teacher',
    [
      { role: 'teacher', siteId: a.otherSiteId },
      { role: 'teacher', siteId: a.siteId },
    ],
    [second, first],
  );
  const foreign = await account(
    nest,
    b.orgId,
    'profile-reset',
    [{ role: 'teacher', siteId: b.siteId }],
    [outside],
    true,
  );
  const empty = await account(nest, a.orgId, 'profile-empty', []);
  const admin = await account(nest, a.orgId, 'profile-admin', [{ role: 'school_admin', siteId: null }]);
  const endpoints = [nest, go];
  const tags: string[] = [];
  for (const endpoint of endpoints) {
    const initial = await read(endpoint, teacher.cookie);
    const tag = checkProfile(initial, teacher.profile);
    tags.push(tag);
    const head = await read(endpoint, teacher.cookie, undefined, 'HEAD');
    expect(head.status).toBe(200);
    expect(head.bytes.length).toBe(0);
    for (const key of ['etag', 'content-type', 'content-length', 'x-correlation-id', 'cache-control']) {
      expect(head.headers.get(key)).toBe(initial.headers.get(key));
    }
    for (const method of ['GET', 'HEAD']) {
      const cached = await read(endpoint, teacher.cookie, tag, method);
      expect(cached.status).toBe(304);
      expect(cached.bytes.length).toBe(0);
      expect(cached.headers.get('etag')).toBe(tag);
      expect(cached.headers.get('cache-control')).toBe('no-store');
      expect(cached.headers.get('x-correlation-id')).toBe(correlationId);
    }
    checkDenied(await read(endpoint, undefined, tag));
    const anonymousHead = await read(endpoint, undefined, tag, 'HEAD');
    expect(anonymousHead.status).toBe(401);
    expect(anonymousHead.headers.get('x-correlation-id')).toBe(correlationId);
    expect(anonymousHead.bytes.length).toBe(0);
    for (const subject of [foreign, empty, admin])
      checkProfile(await read(endpoint, subject.cookie, tag), subject.profile);
  }

  const id = teacher.profile.user.id;
  const added = { role: 'it_support' as const, siteId: a.siteId };
  expect((await nest.request('POST', `/api/v1/users/${id}/roles`, { cookie: admin.cookie, body: added })).status).toBe(
    201,
  );
  expect((await nest.request('DELETE', `/api/v1/rooms/${first}/teachers/${id}`, { cookie: admin.cookie })).status).toBe(
    204,
  );
  expect((await nest.request('PUT', `/api/v1/rooms/${third}/teachers/${id}`, { cookie: admin.cookie })).status).toBe(
    204,
  );
  const updated = {
    ...teacher.profile,
    assignments: [...teacher.profile.assignments, added],
    roomIds: [second, third],
  };
  for (const [index, endpoint] of endpoints.entries()) {
    const tag = checkProfile(await read(endpoint, teacher.cookie, tags[index]), updated);
    expect(tag).not.toBe(tags[index]);
    tags[index] = tag;
  }

  expect((await nest.request('POST', '/api/v1/auth/logout', { cookie: teacher.cookie })).status).toBe(204);
  for (const [index, endpoint] of endpoints.entries()) checkDenied(await read(endpoint, teacher.cookie, tags[index]));
});

run(
  'Go and Nest apply session touch, expiry and disabled-account revocation before using a cached profile',
  async ({ hub }) => {
    const { nest, go } = hub;
    const db = nest.db.db;
    const { orgId, siteId } = await seedOrg(db);
    for (const [label, endpoint] of [
      ['nest', nest],
      ['go', go],
    ] as const) {
      const subject = await account(nest, orgId, `clock-${label}`, [{ role: 'teacher', siteId }]);
      const userId = subject.profile.user.id;
      const byUser = eq(authSessions.userId, userId);
      const stored = () =>
        db
          .select({ lastSeenAt: authSessions.lastSeenAt, expiresAt: authSessions.expiresAt })
          .from(authSessions)
          .where(byUser);
      const tag = checkProfile(await read(endpoint, subject.cookie), subject.profile);
      const [original] = await stored();
      if (!original) throw new Error('Login sessiyasi topilmadi');

      // Haqiqiy soat bilan 60 soniyalik yozish chegarasining ikki tomonini tekshiramiz.
      const recent = new Date(Date.now() - 45_000);
      await db.update(authSessions).set({ lastSeenAt: recent }).where(byUser);
      expect((await read(endpoint, subject.cookie, tag)).status).toBe(304);
      expect(await stored()).toEqual([{ ...original, lastSeenAt: recent }]);

      await db
        .update(authSessions)
        .set({ lastSeenAt: new Date(Date.now() - 75_000) })
        .where(byUser);
      const before = Date.now();
      expect((await read(endpoint, subject.cookie, tag, 'HEAD')).status).toBe(304);
      const [touched] = await stored();
      if (!touched) throw new Error('Tirik sessiya yo‘qoldi');
      expect(touched.lastSeenAt.getTime()).toBeGreaterThanOrEqual(before);
      expect(touched.lastSeenAt.getTime()).toBeLessThanOrEqual(Date.now());
      expect(touched.expiresAt).toEqual(original.expiresAt);

      // Har bir holatga alohida tirik sessiya beriladi. Shunda bir serverning
      // o‘chirish amali ikkinchi serverning tekshiruvini tasodifan o‘tkazib yubormaydi.
      await db
        .update(authSessions)
        .set({ lastSeenAt: new Date(Date.now() - SESSION_IDLE_MS - 5000) })
        .where(byUser);
      checkDenied(await read(endpoint, subject.cookie, tag));
      expect(await stored()).toEqual([]);

      const expired = await loginAs(nest, subject.profile.user.username);
      await db
        .update(authSessions)
        .set({ expiresAt: new Date(Date.now() - 5000) })
        .where(byUser);
      checkDenied(await read(endpoint, expired, tag));
      expect(await stored()).toEqual([]);

      const disabled = await loginAs(nest, subject.profile.user.username);
      // Oddiy admin marshruti sessiyalarni darhol o‘chiradi. Eski tirik qatorni
      // qoldirib, /me ning o‘zi o‘chirilgan foydalanuvchini tekshirishini kuzatamiz.
      await db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, userId));
      checkDenied(await read(endpoint, disabled, tag));
      expect(await stored()).toEqual([]);
    }
  },
);
