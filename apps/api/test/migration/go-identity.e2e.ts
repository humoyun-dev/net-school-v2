import { randomUUID } from 'node:crypto';
import { and, eq, like } from 'drizzle-orm';
import { expect } from 'vitest';
import { auditEvents, authSessions, roleAssignments, users } from '../../src/db/schema.ts';
import type { TestApp } from '../support/app.ts';
import { loginAs } from '../support/login.ts';
import { cookieFrom, PASSWORD, seedOrg, seedUser } from '../support/seed.ts';
import { binary, profileMigration } from './go-message-fixture.ts';
import { parity } from './parity.ts';

const run = profileMigration.skipIf(!binary);
const tooLarge = 'a'.repeat(65_537);
const NEW_PASSWORD = 'Yangi-uzun-parol-1';
// Kirishda ikki cookie (sessiya birinchi), parol almashganda faqat brauzer belgisi.
const COOKIE =
  /^(__Host-ns_sid=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict, )?__Host-ns_browser=[\w-]{22}\.[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=31536000$/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

const login = (ep: Pick<TestApp, 'request'>, username: string, password = PASSWORD) =>
  ep.request('POST', '/api/v1/auth/login', { body: { username, password } });

// Ikkala serverga bir xil so‘rov: javob baytlari, ETag va sarlavhalar mos. Mutatsiyalar ikkala serverda ham xato bilan tugaydi,
// shuning uchun bitta umumiy bazada holat o‘zgarmaydi (poydevor: audit qatorlari ikki marta yoziladi, xolos).
run('Go and Nest answer auth and user routes with identical bytes for errors and reads', async ({ hub }) => {
  const { nest, go } = hub;
  const db = nest.db.db;
  const a = await seedOrg(db, 'A');
  const b = await seedOrg(db, 'B');
  const adminId = await seedUser(db, a.orgId, 'a-admin', [{ role: 'school_admin', siteId: null }]);
  const siteAdminId = await seedUser(db, a.orgId, 'a-site-admin', [{ role: 'school_admin', siteId: a.siteId }]);
  const teacherId = await seedUser(db, a.orgId, 'a-teacher', [{ role: 'teacher', siteId: a.siteId }]);
  await seedUser(db, a.orgId, 'a-disabled', [{ role: 'teacher', siteId: a.siteId }]);
  const foreignId = await seedUser(db, b.orgId, 'b-admin', [{ role: 'school_admin', siteId: null }]);
  await seedUser(db, a.orgId, 'a-reset', [{ role: 'teacher', siteId: a.siteId }], { mustChangePassword: true });
  // JSON.stringify U+2028 va U+2029 ni xom UTF-8 yozadi, "\u2028" matni esa o‘zgarmaydi.
  await db.update(users).set({ displayName: 'Ali\u2028Vali\u2029' }).where(eq(users.id, teacherId));
  await db.update(users).set({ displayName: String.raw`x\u2028y<&>` }).where(eq(users.id, siteAdminId));
  await db.update(users).set({ disabledAt: new Date() }).where(eq(users.username, 'a-disabled'));
  const admin = await loginAs(nest, 'a-admin');
  const siteAdmin = await loginAs(nest, 'a-site-admin');
  const teacher = await loginAs(nest, 'a-teacher');
  const reset = await loginAs(nest, 'a-reset');
  const foreign = await loginAs(nest, 'b-admin');
  const [adminRole] = await db.select().from(roleAssignments).where(eq(roleAssignments.userId, adminId));
  const [teacherRole] = await db.select().from(roleAssignments).where(eq(roleAssignments.userId, teacherId));
  const list = await nest.request('GET', '/api/v1/users', { cookie: admin });
  const stranger = randomUUID();

  type Case = Parameters<typeof parity>[1][number];
  const get = (
    name: string,
    path: string,
    cookie: string | undefined,
    expectStatus: number,
    headers?: Case['headers'],
  ) => ({ name, method: 'GET', path, cookie, expectStatus, headers }) satisfies Case;
  const send = (
    name: string,
    method: string,
    path: string,
    cookie: string | undefined,
    body: unknown,
    expectStatus: number,
  ) => ({ name, method, path, cookie, body, expectStatus }) satisfies Case;
  const newUser = (over: Record<string, unknown>) => ({
    username: 'created1',
    displayName: 'Yangi',
    password: 'Boshlangich-parol-1',
    roles: [{ role: 'teacher', siteId: a.siteId }],
    ...over,
  });

  await parity({ nest, go }, [
    // Login: tana, tur va Origin tekshiruvi (Nest body-parser va guard tartibi).
    send('login: oversized body', 'POST', '/api/v1/auth/login', undefined, tooLarge, 413),
    send('login: malformed JSON', 'POST', '/api/v1/auth/login', undefined, '{', 400),
    send('login: empty body', 'POST', '/api/v1/auth/login', undefined, '', 400),
    send('login: missing password', 'POST', '/api/v1/auth/login', undefined, { username: 'a-teacher' }, 400),
    send(
      'login: empty password',
      'POST',
      '/api/v1/auth/login',
      undefined,
      { username: 'a-teacher', password: '' },
      400,
    ),
    send('login: extra key', 'POST', '/api/v1/auth/login', undefined, { username: 'a', password: 'b', x: 1 }, 400),
    send('login: numeric username', 'POST', '/api/v1/auth/login', undefined, { username: 1, password: 'b' }, 400),
    send(
      'login: 65-unit username',
      'POST',
      '/api/v1/auth/login',
      undefined,
      { username: 'a'.repeat(65), password: 'b' },
      400,
    ),
    send(
      'login: 257-unit password',
      'POST',
      '/api/v1/auth/login',
      undefined,
      { username: 'a', password: 'b'.repeat(257) },
      400,
    ),
    send(
      'login: 256 astral characters are 256 code points',
      'POST',
      '/api/v1/auth/login',
      undefined,
      { username: 'a', password: '😀'.repeat(256) },
      401,
    ),
    send(
      'login: 257 astral characters are too many',
      'POST',
      '/api/v1/auth/login',
      undefined,
      { username: 'a', password: '😀'.repeat(257) },
      400,
    ),
    send('login: array body', 'POST', '/api/v1/auth/login', undefined, '[]', 400),
    {
      ...send(
        'login: no Origin',
        'POST',
        '/api/v1/auth/login',
        undefined,
        { username: 'a-teacher', password: PASSWORD },
        403,
      ),
      origin: null,
    },
    {
      ...send(
        'login: foreign Origin',
        'POST',
        '/api/v1/auth/login',
        undefined,
        { username: 'a-teacher', password: PASSWORD },
        403,
      ),
      origin: 'https://evil.example',
    },
    {
      ...send(
        'login: text/plain body is not parsed',
        'POST',
        '/api/v1/auth/login',
        undefined,
        '{"username":"a","password":"b"}',
        400,
      ),
      headers: { 'content-type': 'text/plain' },
    },
    send(
      'login: unknown user',
      'POST',
      '/api/v1/auth/login',
      undefined,
      { username: 'ghost', password: 'x-x-x-x-x-x' },
      401,
    ),
    send(
      'login: wrong password',
      'POST',
      '/api/v1/auth/login',
      undefined,
      { username: 'A-Teacher', password: 'x-x-x-x-x-x' },
      401,
    ),
    send(
      'login: disabled account',
      'POST',
      '/api/v1/auth/login',
      undefined,
      { username: 'a-disabled', password: PASSWORD },
      401,
    ),

    // Logout va parol: Origin sessiyadan oldin tekshiriladi (403 scope_denied), keyin 401.
    { ...send('logout: no Origin, no cookie', 'POST', '/api/v1/auth/logout', undefined, undefined, 403), origin: null },
    {
      ...send('logout: foreign Origin', 'POST', '/api/v1/auth/logout', teacher, undefined, 403),
      origin: 'https://evil.example',
    },
    send('logout: no cookie', 'POST', '/api/v1/auth/logout', undefined, undefined, 401),
    {
      ...send(
        'password: no Origin, no cookie',
        'POST',
        '/api/v1/auth/password',
        undefined,
        { currentPassword: 'a', newPassword: 'b'.repeat(12) },
        403,
      ),
      origin: null,
    },
    {
      ...send(
        'password: no Origin with cookie',
        'POST',
        '/api/v1/auth/password',
        teacher,
        { currentPassword: 'a', newPassword: 'b'.repeat(12) },
        403,
      ),
      origin: null,
    },
    send(
      'password: no cookie',
      'POST',
      '/api/v1/auth/password',
      undefined,
      { currentPassword: 'a', newPassword: 'b'.repeat(12) },
      401,
    ),
    send('password: malformed JSON before session', 'POST', '/api/v1/auth/password', undefined, '{', 400),
    send(
      'password: new password 11 units',
      'POST',
      '/api/v1/auth/password',
      teacher,
      { currentPassword: PASSWORD, newPassword: 'b'.repeat(11) },
      400,
    ),
    send(
      'password: extra key',
      'POST',
      '/api/v1/auth/password',
      teacher,
      { currentPassword: PASSWORD, newPassword: 'b'.repeat(12), x: 1 },
      400,
    ),
    send(
      'password: validation while a change is required',
      'POST',
      '/api/v1/auth/password',
      reset,
      { currentPassword: PASSWORD },
      400,
    ),
    get('route is blocked while a password change is required', '/api/v1/users', reset, 403),

    // Foydalanuvchilar ro‘yxati.
    get('users: no cookie', '/api/v1/users', undefined, 401),
    get('users: teacher', '/api/v1/users', teacher, 403),
    get('users: org admin (U+2028 and U+2029 in display names)', '/api/v1/users', admin, 200),
    get('users: cached', '/api/v1/users', admin, 304, { 'if-none-match': list.headers.get('etag') ?? '' }),
    get('users: site admin without siteId', '/api/v1/users', siteAdmin, 403),
    get('users: site admin for the own site', `/api/v1/users?siteId=${a.siteId}`, siteAdmin, 200),
    get('users: site admin for another site', `/api/v1/users?siteId=${a.otherSiteId}`, siteAdmin, 403),
    get('users: org admin, upper-case site id', `/api/v1/users?siteId=${a.siteId.toUpperCase()}`, admin, 200),
    get('users: org admin, site without roles', `/api/v1/users?siteId=${a.otherSiteId}`, admin, 200),
    get('users: foreign org site', `/api/v1/users?siteId=${b.siteId}`, admin, 200),
    get('users: foreign admin for a site of A is an empty list', `/api/v1/users?siteId=${a.siteId}`, foreign, 200),
    get('users: malformed siteId', '/api/v1/users?siteId=nope', admin, 403),
    get('users: empty siteId', '/api/v1/users?siteId=', admin, 403),

    // Yaratish: sxema va ruxsat tartibi.
    send('create: no cookie', 'POST', '/api/v1/users', undefined, newUser({}), 401),
    send('create: malformed JSON', 'POST', '/api/v1/users', admin, '{', 400),
    send(
      'create: missing roles',
      'POST',
      '/api/v1/users',
      admin,
      { username: 'created1', displayName: 'Y', password: 'Boshlangich-parol-1' },
      400,
    ),
    send('create: empty roles', 'POST', '/api/v1/users', admin, newUser({ roles: [] }), 400),
    send(
      'create: 11 roles',
      'POST',
      '/api/v1/users',
      admin,
      newUser({ roles: Array(11).fill({ role: 'school_admin', siteId: null }) }),
      400,
    ),
    send('create: short username', 'POST', '/api/v1/users', admin, newUser({ username: 'ab' }), 400),
    send('create: username with a space', 'POST', '/api/v1/users', admin, newUser({ username: 'a b c' }), 400),
    send(
      'create: username with a trailing newline',
      'POST',
      '/api/v1/users',
      admin,
      newUser({ username: 'abc\n' }),
      400,
    ),
    send('create: Kelvin sign in username', 'POST', '/api/v1/users', admin, newUser({ username: 'Kabc' }), 400),
    send('create: blank display name', 'POST', '/api/v1/users', admin, newUser({ displayName: ' \u2003﻿ ' }), 400),
    send(
      'create: NEL is not trimmed',
      'POST',
      '/api/v1/users',
      admin,
      newUser({ displayName: '\u0085', roles: [{ role: 'teacher', siteId: stranger }] }),
      403,
    ),
    send(
      'create: 101-unit display name',
      'POST',
      '/api/v1/users',
      admin,
      newUser({ displayName: 'x'.repeat(101) }),
      400,
    ),
    send('create: short password', 'POST', '/api/v1/users', admin, newUser({ password: 'a'.repeat(11) }), 400),
    send(
      'create: teacher without a site',
      'POST',
      '/api/v1/users',
      admin,
      newUser({ roles: [{ role: 'teacher', siteId: null }] }),
      400,
    ),
    send(
      'create: unknown role',
      'POST',
      '/api/v1/users',
      admin,
      newUser({ roles: [{ role: 'root', siteId: null }] }),
      400,
    ),
    send(
      'create: role with an extra key',
      'POST',
      '/api/v1/users',
      admin,
      newUser({ roles: [{ role: 'teacher', siteId: a.siteId, x: 1 }] }),
      400,
    ),
    send(
      'create: role without siteId',
      'POST',
      '/api/v1/users',
      admin,
      newUser({ roles: [{ role: 'school_admin' }] }),
      400,
    ),
    send(
      'create: non-RFC site id',
      'POST',
      '/api/v1/users',
      admin,
      newUser({ roles: [{ role: 'teacher', siteId: '11111111-1111-1111-1111-111111111111' }] }),
      400,
    ),
    send(
      'create: unknown site',
      'POST',
      '/api/v1/users',
      admin,
      newUser({ roles: [{ role: 'teacher', siteId: stranger }] }),
      403,
    ),
    send(
      'create: site of another organization',
      'POST',
      '/api/v1/users',
      admin,
      newUser({ roles: [{ role: 'teacher', siteId: b.siteId }] }),
      403,
    ),
    send('create: teacher caller', 'POST', '/api/v1/users', teacher, newUser({}), 403),
    send(
      'create: site admin escalates to organization admin',
      'POST',
      '/api/v1/users',
      siteAdmin,
      newUser({ roles: [{ role: 'school_admin', siteId: null }] }),
      403,
    ),
    send(
      'create: site admin assigns a second site',
      'POST',
      '/api/v1/users',
      siteAdmin,
      newUser({
        roles: [
          { role: 'teacher', siteId: a.siteId },
          { role: 'it_support', siteId: a.otherSiteId },
        ],
      }),
      403,
    ),
    send(
      'create: username taken (case-insensitive)',
      'POST',
      '/api/v1/users',
      admin,
      newUser({ username: 'A-Teacher' }),
      409,
    ),

    // O‘chirish/yoqish.
    send('disable: no cookie', 'PATCH', `/api/v1/users/${teacherId}`, undefined, { disabled: true }, 401),
    send('disable: missing field', 'PATCH', `/api/v1/users/${teacherId}`, admin, {}, 400),
    send('disable: string value', 'PATCH', `/api/v1/users/${teacherId}`, admin, { disabled: 'yes' }, 400),
    send('disable: extra key', 'PATCH', `/api/v1/users/${teacherId}`, admin, { disabled: true, x: 1 }, 400),
    send('disable: malformed id', 'PATCH', '/api/v1/users/not-a-uuid', admin, { disabled: true }, 403),
    send('disable: unknown id', 'PATCH', `/api/v1/users/${stranger}`, admin, { disabled: true }, 403),
    send('disable: foreign organization user', 'PATCH', `/api/v1/users/${foreignId}`, admin, { disabled: true }, 403),
    send('disable: teacher caller', 'PATCH', `/api/v1/users/${siteAdminId}`, teacher, { disabled: true }, 403),
    send(
      'disable: site admin on an organization admin',
      'PATCH',
      `/api/v1/users/${adminId}`,
      siteAdmin,
      { disabled: true },
      403,
    ),
    send('disable: self', 'PATCH', `/api/v1/users/${adminId}`, admin, { disabled: true }, 409),
    send('enable: self is idempotent', 'PATCH', `/api/v1/users/${adminId}`, admin, { disabled: false }, 200),

    // Parol tiklash (Cache-Control: no-store xato javobida ham qoladi).
    send('reset: no cookie', 'POST', `/api/v1/users/${teacherId}/password-reset`, undefined, undefined, 401),
    send('reset: malformed id', 'POST', '/api/v1/users/not-a-uuid/password-reset', admin, undefined, 403),
    send(
      'reset: foreign organization user',
      'POST',
      `/api/v1/users/${foreignId}/password-reset`,
      admin,
      undefined,
      403,
    ),
    send('reset: teacher caller', 'POST', `/api/v1/users/${adminId}/password-reset`, teacher, undefined, 403),
    send('reset: self', 'POST', `/api/v1/users/${adminId}/password-reset`, admin, undefined, 409),

    // Rollar.
    send('role add: malformed JSON', 'POST', `/api/v1/users/${teacherId}/roles`, admin, '{', 400),
    send(
      'role add: validation before the user lookup',
      'POST',
      '/api/v1/users/not-a-uuid/roles',
      admin,
      { role: 'teacher' },
      400,
    ),
    send(
      'role add: teacher without a site',
      'POST',
      `/api/v1/users/${teacherId}/roles`,
      admin,
      { role: 'teacher', siteId: null },
      400,
    ),
    send(
      'role add: malformed id',
      'POST',
      '/api/v1/users/not-a-uuid/roles',
      admin,
      { role: 'school_admin', siteId: null },
      403,
    ),
    send(
      'role add: foreign organization user',
      'POST',
      `/api/v1/users/${foreignId}/roles`,
      admin,
      { role: 'school_admin', siteId: null },
      403,
    ),
    send(
      'role add: unknown site',
      'POST',
      `/api/v1/users/${teacherId}/roles`,
      admin,
      { role: 'teacher', siteId: stranger },
      403,
    ),
    send(
      'role add: site admin escalates',
      'POST',
      `/api/v1/users/${teacherId}/roles`,
      siteAdmin,
      { role: 'school_admin', siteId: null },
      403,
    ),
    send(
      'role add: duplicate role',
      'POST',
      `/api/v1/users/${teacherId}/roles`,
      admin,
      { role: 'teacher', siteId: a.siteId },
      409,
    ),
    send(
      'role remove: malformed assignment id',
      'DELETE',
      `/api/v1/users/${teacherId}/roles/nope`,
      admin,
      undefined,
      403,
    ),
    send(
      'role remove: another user’s assignment',
      'DELETE',
      `/api/v1/users/${teacherId}/roles/${adminRole?.id}`,
      admin,
      undefined,
      403,
    ),
    send(
      'role remove: teacher caller',
      'DELETE',
      `/api/v1/users/${teacherId}/roles/${teacherRole?.id}`,
      teacher,
      undefined,
      403,
    ),
    send(
      'role remove: malformed user id',
      'DELETE',
      `/api/v1/users/nope/roles/${teacherRole?.id}`,
      admin,
      undefined,
      403,
    ),
    send(
      'role remove: the last organization admin',
      'DELETE',
      `/api/v1/users/${adminId}/roles/${adminRole?.id}`,
      admin,
      undefined,
      409,
    ),
  ]);
});

// Bitta stsenariy bitta serverda yuradi (har serverga o‘z tashkiloti): javoblar, sarlavhalar va audit qatorlari
// serverlar o‘rtasida UUID va tag nomlarigacha bir xil bo‘lishi kerak. `other` — kesishgan tekshiruvlar uchun ikkinchi server.
type Endpoint = Pick<TestApp, 'request'>;

async function scenario(tag: string, ep: Endpoint, other: Endpoint, nest: TestApp) {
  const db = nest.db.db;
  const org = await seedOrg(db, `Org ${tag}`);
  const adminName = `adm-${tag}`;
  const adminId = await seedUser(db, org.orgId, adminName, [{ role: 'school_admin', siteId: null }]);
  const known = new Map<string, string>([
    [org.orgId, '<org>'],
    [org.siteId, '<site1>'],
    [org.otherSiteId, '<site2>'],
    [adminId, '<admin>'],
  ]);
  const norm = (value: unknown): string =>
    JSON.stringify(value)
      .replaceAll(tag, 'T')
      .replace(UUID, (id) => {
        if (!known.has(id)) known.set(id, `<id${known.size}>`);
        return known.get(id) ?? id;
      });
  const log: string[] = [];
  const call = async (
    target: Endpoint,
    step: string,
    method: string,
    path: string,
    init: { cookie?: string; body?: unknown } = {},
  ) => {
    const res = await target.request(method, path, { ...init, headers: { 'x-correlation-id': `${tag}-${step}` } });
    const setCookie = res.headers.get('set-cookie');
    log.push(
      norm({
        step,
        status: res.status,
        body: res.json?.password ? { ...res.json, password: `<${res.json.password.length} chars>` } : res.json,
        cacheControl: res.headers.get('cache-control'),
        cookie: setCookie?.replace(/=[\w-]{43};/, '=<token>;').replace(/=[\w-]{22}\.[\w-]{43};/, '=<belgi>;') ?? null,
      }),
    );
    if (setCookie && !setCookie.includes('Max-Age=0')) expect(setCookie, step).toMatch(COOKIE);
    return res;
  };

  const adminLogin = await call(ep, 'login', 'POST', '/api/v1/auth/login', {
    body: { username: adminName.toUpperCase(), password: PASSWORD },
  });
  const admin = cookieFrom(adminLogin.headers.get('set-cookie'));
  await call(ep, 'login-bad', 'POST', '/api/v1/auth/login', {
    body: { username: adminName, password: 'bad-bad-bad-bad' },
  });
  const name = `usr-${tag}`;
  const created = await call(ep, 'create', 'POST', '/api/v1/users', {
    cookie: admin,
    body: {
      username: name.toUpperCase(),
      displayName: '  Yangi\u00a0foydalanuvchi \u2028',
      password: 'Boshlangich-parol-1',
      roles: [
        { role: 'teacher', siteId: org.siteId },
        { role: 'it_support', siteId: org.siteId },
        { role: 'teacher', siteId: org.otherSiteId },
      ],
    },
  });
  expect(created.status).toBe(201);
  const userId: string = created.json.id;
  // Nest yaratgan xesh Go’da, Go yaratgani Nest’da tekshiriladi: boshlang‘ich parol bilan kirish `other` da ham o‘tadi.
  const first = await call(other, 'first-login', 'POST', '/api/v1/auth/login', {
    body: { username: name, password: 'Boshlangich-parol-1' },
  });
  const firstCookie = cookieFrom(first.headers.get('set-cookie'));
  await call(ep, 'blocked', 'GET', '/api/v1/users', { cookie: firstCookie });
  await call(ep, 'me-while-reset', 'GET', '/api/v1/me', { cookie: firstCookie });
  const second = await call(ep, 'second-login', 'POST', '/api/v1/auth/login', {
    body: { username: name, password: 'Boshlangich-parol-1' },
  });
  const secondCookie = cookieFrom(second.headers.get('set-cookie'));
  await call(ep, 'password-wrong', 'POST', '/api/v1/auth/password', {
    cookie: firstCookie,
    body: { currentPassword: 'bad-bad-bad-bad', newPassword: NEW_PASSWORD },
  });
  await call(ep, 'password', 'POST', '/api/v1/auth/password', {
    cookie: firstCookie,
    body: { currentPassword: 'Boshlangich-parol-1', newPassword: NEW_PASSWORD },
  });
  await call(other, 'me-first-kept', 'GET', '/api/v1/me', { cookie: firstCookie });
  await call(other, 'me-second-revoked', 'GET', '/api/v1/me', { cookie: secondCookie });
  const renewed = await call(other, 'login-new-password', 'POST', '/api/v1/auth/login', {
    body: { username: name, password: NEW_PASSWORD },
  });
  const renewedCookie = cookieFrom(renewed.headers.get('set-cookie'));
  await call(ep, 'login-old-password', 'POST', '/api/v1/auth/login', {
    body: { username: name, password: 'Boshlangich-parol-1' },
  });
  await call(ep, 'list', 'GET', '/api/v1/users', { cookie: admin });
  await call(ep, 'list-site', 'GET', `/api/v1/users?siteId=${org.otherSiteId}`, { cookie: admin });

  const extra = await call(ep, 'role-add', 'POST', `/api/v1/users/${userId}/roles`, {
    cookie: admin,
    body: { role: 'it_support', siteId: org.otherSiteId },
  });
  expect(extra.status).toBe(201);
  await call(ep, 'role-add-again', 'POST', `/api/v1/users/${userId}/roles`, {
    cookie: admin,
    body: { role: 'it_support', siteId: org.otherSiteId },
  });
  await call(ep, 'role-remove', 'DELETE', `/api/v1/users/${userId}/roles/${extra.json.id}`, { cookie: admin });
  await call(other, 'me-after-role-remove', 'GET', '/api/v1/me', { cookie: renewedCookie });
  await call(ep, 'role-remove-again', 'DELETE', `/api/v1/users/${userId}/roles/${extra.json.id}`, { cookie: admin });
  const stillThere = await db
    .select()
    .from(roleAssignments)
    .where(and(eq(roleAssignments.userId, userId), eq(roleAssignments.siteId, org.otherSiteId)));
  expect(stillThere).toHaveLength(1);

  const again = await call(other, 'login-before-reset', 'POST', '/api/v1/auth/login', {
    body: { username: name, password: NEW_PASSWORD },
  });
  const reset = await call(ep, 'reset', 'POST', `/api/v1/users/${userId}/password-reset`, { cookie: admin });
  expect(reset.status).toBe(201);
  await call(other, 'me-after-reset', 'GET', '/api/v1/me', { cookie: cookieFrom(again.headers.get('set-cookie')) });
  const afterReset = await call(other, 'login-after-reset', 'POST', '/api/v1/auth/login', {
    body: { username: name, password: reset.json.password },
  });
  expect(afterReset.json.user.mustChangePassword).toBe(true);
  await call(ep, 'login-reset-old', 'POST', '/api/v1/auth/login', { body: { username: name, password: NEW_PASSWORD } });

  const resumed = await call(other, 'login-before-disable', 'POST', '/api/v1/auth/login', {
    body: { username: name, password: reset.json.password },
  });
  await call(ep, 'disable', 'PATCH', `/api/v1/users/${userId}`, { cookie: admin, body: { disabled: true } });
  await call(other, 'me-disabled', 'GET', '/api/v1/me', { cookie: cookieFrom(resumed.headers.get('set-cookie')) });
  await call(ep, 'login-disabled', 'POST', '/api/v1/auth/login', {
    body: { username: name, password: reset.json.password },
  });
  await call(ep, 'enable', 'PATCH', `/api/v1/users/${userId}`, { cookie: admin, body: { disabled: false } });
  await call(ep, 'login-enabled', 'POST', '/api/v1/auth/login', {
    body: { username: name, password: reset.json.password },
  });

  // `other` bergan brauzer belgisi `ep` da ham tan olinadi: hisob qulflangan paytda faqat shu brauzer kiradi.
  const browser = /__Host-ns_browser=[^;]*/.exec(resumed.headers.get('set-cookie') ?? '')?.[0] ?? '';
  await db
    .update(users)
    .set({ failedLoginCount: 10, lockedUntil: new Date(Date.now() + 900_000) })
    .where(eq(users.id, userId));
  const credentials = { username: name, password: reset.json.password };
  const stranger = await call(ep, 'login-locked', 'POST', '/api/v1/auth/login', { body: credentials });
  expect(stranger.status).toBe(401);
  const owner = await call(ep, 'login-known', 'POST', '/api/v1/auth/login', { cookie: browser, body: credentials });
  expect(owner.status).toBe(200);

  const [adminRole] = await db.select().from(roleAssignments).where(eq(roleAssignments.userId, adminId));
  await call(ep, 'disable-self', 'PATCH', `/api/v1/users/${adminId}`, { cookie: admin, body: { disabled: true } });
  await call(ep, 'remove-last-admin', 'DELETE', `/api/v1/users/${adminId}/roles/${adminRole?.id}`, { cookie: admin });
  const out = await call(ep, 'logout', 'POST', '/api/v1/auth/logout', { cookie: admin });
  expect(out.status).toBe(204);
  expect(out.headers.get('set-cookie')).toBe('__Host-ns_sid=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0');
  await call(other, 'me-after-logout', 'GET', '/api/v1/me', { cookie: admin });

  const rows = await db
    .select()
    .from(auditEvents)
    .where(like(auditEvents.correlationId, `${tag}-%`));
  const audit = rows
    .map((r) =>
      norm({
        c: r.correlationId,
        action: r.action,
        result: r.result,
        org: r.organizationId === org.orgId ? 'org' : r.organizationId,
        site: r.siteId,
        actor: r.actorUserId,
        targetType: r.targetType,
        targetId: r.targetType === 'session' ? '<session>' : r.targetId,
        details: r.details,
      }),
    )
    .sort();
  const state = await db.select().from(users).where(eq(users.organizationId, org.orgId));
  const sessions = await db.select().from(authSessions);
  return {
    log,
    audit,
    users: state
      .map((u) =>
        norm({
          n: u.username,
          d: u.displayName,
          m: u.mustChangePassword,
          x: u.disabledAt !== null,
          f: u.failedLoginCount,
          l: u.lockedUntil,
        }),
      )
      .sort(),
    sessionCount: sessions.filter((s) => state.some((u) => u.id === s.userId)).length,
  };
}

run(
  'Go and Nest run the same login, password and user-management scenario with the same audit trail',
  async ({ hub }) => {
    const { nest, go } = hub;
    // Har serverning o‘z tashkiloti; kesishgan so‘rovlar (`other`) sessiya va xeshlar ikkala yo‘nalishda ishlashini isbotlaydi.
    const viaNest = await scenario('nestrun', nest, go, nest);
    const viaGo = await scenario('gorun', go, nest, nest);
    expect(viaGo.log).toEqual(viaNest.log);
    expect(viaGo.audit).toEqual(viaNest.audit);
    expect(viaGo.users).toEqual(viaNest.users);
    expect(viaGo.sessionCount).toBe(viaNest.sessionCount);
    expect(viaNest.audit.some((row) => row.includes('"auth.password_reset"'))).toBe(true);
    expect(viaNest.audit.filter((row) => row.includes('"user.create"'))).toHaveLength(2);
  },
);

// 10 xatodan keyin hisob qulflanadi (to‘g‘ri parol ham o‘tmaydi), qulf auditi bir marta; keyin IP bo‘yicha 30 urinish chegarasi.
run('Go and Nest lock an account after 10 failures and rate-limit logins per IP', async ({ hub }) => {
  const { nest, go } = hub;
  const db = nest.db.db;
  const { orgId, siteId } = await seedOrg(db);
  const transcripts: Record<string, string[]> = {};
  for (const [label, ep] of [
    ['nest', nest],
    ['go', go],
  ] as const) {
    await seedUser(db, orgId, `lock-${label}`, [{ role: 'teacher', siteId }]);
    const seen: string[] = [];
    const attempt = async (username: string, password: string) => {
      const res = await login(ep, username, password);
      seen.push(`${res.status} ${res.json?.error?.code ?? res.json?.user?.username}`.replaceAll(label, 'T'));
    };
    for (let i = 0; i < 10; i++) await attempt(`lock-${label}`, 'nope-nope-nope');
    await attempt(`lock-${label}`, PASSWORD);
    const [row] = await db
      .select()
      .from(users)
      .where(eq(users.username, `lock-${label}`));
    expect(row?.failedLoginCount).toBe(10);
    expect(row?.lockedUntil && row.lockedUntil.getTime() > Date.now()).toBe(true);
    const lockouts = await db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.action, 'auth.lockout'), eq(auditEvents.targetId, row?.id ?? '')));
    expect(lockouts).toHaveLength(1);
    // Yuqorida 11 urinish bo‘ldi: oynada 19 ta qoldi, 20-urinishdan 30-gacha o‘tadi, 31-urinish 429.
    for (let i = 0; i < 19; i++) await attempt('ghost', 'x-x-x-x-x-x');
    await attempt('ghost', 'x-x-x-x-x-x');
    await attempt(`lock-${label}`, PASSWORD);
    transcripts[label] = seen;
  }
  expect(transcripts.go).toEqual(transcripts.nest);
  expect(transcripts.go?.slice(-2)).toEqual(['429 rate_limited', '429 rate_limited']);
  expect(transcripts.go?.[10]).toBe('401 unauthenticated');
});
