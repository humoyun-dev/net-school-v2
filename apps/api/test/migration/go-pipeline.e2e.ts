import { loginAs } from '../support/login.ts';
import { seedOrg, seedUser } from '../support/seed.ts';
import { binary, migration, profileMigration, receiptPath } from './go-message-fixture.ts';
import { parity } from './parity.ts';

const tooLarge = 'a'.repeat(65_537);

profileMigration.skipIf(!binary)(
  'Go and Nest route, parse bodies and authenticate in the same order',
  async ({ hub: { nest, go } }) => {
    const { orgId, siteId } = await seedOrg(nest.db.db);
    await seedUser(nest.db.db, orgId, 'pipeline-reset', [{ role: 'teacher', siteId }], { mustChangePassword: true });
    const reset = await loginAs(nest, 'pipeline-reset');
    const tag = (await nest.request('GET', '/api/v1/me', { cookie: reset })).headers.get('etag') ?? '';
    const since = { 'if-modified-since': new Date().toUTCString() };
    await parity({ nest, go }, [
      // fresh@2: teglar faqat vergul bilan ajraladi va If-None-Match If-Modified-Since dan ustun.
      ...[
        { name: 'comma-separated tags', status: 304, headers: { 'if-none-match': `"x" ,  ${tag} ` } },
        { name: 'space-separated tags', status: 200, headers: { 'if-none-match': `"x" ${tag}` } },
        { name: 'tag wins over If-Modified-Since', status: 304, headers: { 'if-none-match': tag, ...since } },
        { name: 'If-Modified-Since alone', status: 200, headers: since },
      ].map(({ name, status, headers }) => ({
        name,
        method: 'GET',
        path: '/api/v1/me',
        cookie: reset,
        headers,
        expectStatus: status,
      })),
      { name: 'unknown route', method: 'GET', path: '/api/v1/no-such', expectStatus: 404 },
      { name: 'unknown route HEAD', method: 'HEAD', path: '/api/v1/no-such', expectStatus: 404 },
      {
        name: 'unknown route with a reset session',
        method: 'GET',
        path: '/api/v1/no-such',
        cookie: reset,
        expectStatus: 404,
      },
      { name: 'unregistered method', method: 'PUT', path: '/api/v1/me', expectStatus: 404 },
      // Yo‘l topilmasa Origin tekshiruvi ishlamaydi.
      {
        name: 'unregistered method without Origin',
        method: 'POST',
        path: '/api/v1/me',
        origin: null,
        expectStatus: 404,
      },
      { name: 'unclean path', method: 'GET', path: '/api/v1//me', cookie: reset, expectStatus: 404 },
      { name: 'trailing slash', method: 'GET', path: '/api/v1/me/', cookie: reset, expectStatus: 200 },
      { name: 'no session', method: 'GET', path: '/api/v1/me', expectStatus: 401 },
      { name: 'password change allowed on /me', method: 'GET', path: '/api/v1/me', cookie: reset, expectStatus: 200 },
      {
        name: 'cached /me',
        method: 'GET',
        path: '/api/v1/me',
        cookie: reset,
        headers: { 'if-none-match': '*' },
        expectStatus: 304,
      },
      {
        name: 'POST is never answered from cache',
        method: 'POST',
        path: '/api/v1/no-such',
        headers: { 'if-none-match': '*' },
        expectStatus: 404,
      },
      // NestJS JSON tanasini marshrutdan oldin o‘qiydi: tana xatosi 404, 403 va 401 dan ustun.
      { name: 'malformed JSON before routing', method: 'POST', path: '/api/v1/no-such', body: '{', expectStatus: 400 },
      {
        name: 'oversized JSON before routing',
        method: 'POST',
        path: '/api/v1/no-such',
        body: tooLarge,
        origin: null,
        expectStatus: 413,
      },
      {
        name: 'oversized JSON on a public route',
        method: 'GET',
        path: '/api/v1/healthz',
        body: tooLarge,
        expectStatus: 413,
      },
      { name: 'JSON scalar is rejected', method: 'PUT', path: '/api/v1/me', body: '"text"', expectStatus: 400 },
      { name: 'whitespace-only JSON', method: 'PUT', path: '/api/v1/me', body: ' \n', expectStatus: 400 },
      { name: 'empty JSON body', method: 'POST', path: '/api/v1/no-such', body: '', expectStatus: 404 },
      {
        name: 'malformed JSON before session',
        method: 'GET',
        path: '/api/v1/me',
        body: '[1,',
        cookie: reset,
        expectStatus: 400,
      },
      {
        name: 'non-JSON body is not parsed',
        method: 'GET',
        path: '/api/v1/me',
        body: '{',
        headers: { 'content-type': 'text/plain' },
        expectStatus: 401,
      },
      {
        name: 'unsupported JSON charset',
        method: 'POST',
        path: '/api/v1/no-such',
        body: '{}',
        headers: { 'content-type': 'application/json; charset=latin1' },
        expectStatus: 500,
      },
      // Origin sessiyadan oldin tekshiriladi: cookie ham, Origin ham yo‘q so‘rov 401 emas, 403 oladi.
      { name: 'logout without Origin', method: 'POST', path: '/api/v1/auth/logout', origin: null, expectStatus: 403 },
      {
        name: 'logout with a foreign Origin',
        method: 'POST',
        path: '/api/v1/auth/logout',
        cookie: reset,
        origin: 'https://evil.example',
        expectStatus: 403,
      },
      {
        name: 'password change without Origin and cookie',
        method: 'POST',
        path: '/api/v1/auth/password',
        body: { currentPassword: 'x', newPassword: 'y'.repeat(12) },
        origin: null,
        expectStatus: 403,
      },
      {
        name: 'login with a 65 537-byte body',
        method: 'POST',
        path: '/api/v1/auth/login',
        body: tooLarge,
        expectStatus: 413,
      },
      { name: 'login with body "{"', method: 'POST', path: '/api/v1/auth/login', body: '{', expectStatus: 400 },
      // Task 6: /sites Go’ga ko‘chdi, sessiya va parol talabi endi Go’ning o‘zida tekshiriladi.
      { name: 'sites without a cookie', method: 'GET', path: '/api/v1/sites', expectStatus: 401 },
      {
        name: 'sites as a mustChangePassword user',
        method: 'GET',
        path: '/api/v1/sites',
        cookie: reset,
        expectStatus: 403,
      },
    ]);
  },
);

migration.skipIf(!binary)(
  'Go and Nest skip Origin and session checks on device routes',
  async ({ hub: { nest, go } }) => {
    await parity({ nest, go }, [
      {
        name: 'unsigned receipt from a foreign Origin',
        method: 'POST',
        path: receiptPath('00000000-0000-4000-8000-000000000000'),
        body: {},
        origin: 'https://evil.example',
        expectStatus: 401,
      },
      { name: 'oversized receipt', method: 'POST', path: receiptPath('x'), body: tooLarge, expectStatus: 413 },
    ]);
  },
);
