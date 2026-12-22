import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect } from 'vitest';
import type { TestApp, TestResponse } from '../support/app.ts';
import { binary, migration } from './go-message-fixture.ts';

// Panel (C07): Go va NestJS bir xil papkadan panel beradi. Har so'rov ikkalasiga yuboriladi va butun javob
// (holat, `date`/`connection`/`keep-alive`dan boshqa HAR sarlavha, bayt) solishtiriladi: NestJS (Express static + send) oracle.
const dir = mkdtempSync(join(tmpdir(), 'ns-go-web-'));
const outside = mkdtempSync(join(tmpdir(), 'ns-go-web-out-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const INDEX = '<!doctype html><html><head><title>NetSchool</title></head><body><div id="root"></div></body></html>';
const JS = 'console.log(1)';
const write = (name: string, body: string | Buffer) => {
  const path = join(dir, name);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body);
  return path;
};
writeFileSync(join(outside, 'secret.txt'), 'secret');
write('index.html', INDEX);
write('assets/app-abc123.js', JS);
// Node stat.mtime ms ga yaxlitlaydi (qirqmaydi): ...999.6 ms keyingi soniyaga o'tadi, ETag va Last-Modified shundan.
utimesSync(join(dir, 'assets/app-abc123.js'), 1700000000.9996, 1700000000.9996);
write('assets/app-abc123.js.map', '{"version":3}');
write('assets/style.css', 'a{color:red}');
write('assets/sub/inner.css', 'b{}');
write('assets/.hidden', 'x');
write('assets/empty.txt', '');
write('assets/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
write('assets/font.woff2', Buffer.alloc(100, 1));
write('assets/data.xyz', 'unknown');
write('assets/UPPER.JS', JS);
write('assets/big.js', 'x'.repeat(300_000));
write('assets/utf8-ß.txt', 'ß');
symlinkSync(join(dir, 'assets/app-abc123.js'), join(dir, 'assets/alias.js'));
symlinkSync(join(outside, 'secret.txt'), join(dir, 'assets/leak.txt'));
symlinkSync(join(dir, 'assets/sub'), join(dir, 'assets/subalias'));

const run = migration.extend({ web: { dir } }).skipIf(!binary);
const runGateway = migration.extend({ web: { dir, gatewayOrigin: 'https://localhost:8444' } }).skipIf(!binary);

const DROP = new Set(['date', 'connection', 'keep-alive']);
// Nonce har javobda tasodifiy: sarlavha va tanada belgilanadi; sahifa ETag'i tana (nonce) xeshi, faqat uzunligi solishtiriladi.
function shape(res: TestResponse) {
  const headers: Record<string, string> = {};
  for (const [name, value] of res.headers) {
    if (DROP.has(name)) continue;
    headers[name] = value.replace(/'nonce-[A-Za-z0-9+/=]{24}'/, "'nonce-<n>'");
  }
  let body = res.bytes.toString('latin1');
  body = body.replace(/(<meta name="csp-nonce" content=")[A-Za-z0-9+/=]{24}/, '$1<n>');
  if ((headers['content-security-policy'] ?? '').includes('nonce-') && headers.etag) {
    headers.etag = headers.etag.replace(/-[^"]+"$/, '-<hash>"');
  }
  return { status: res.status, headers, body };
}

interface Case {
  method?: string;
  path: string;
  headers?: Record<string, string>;
  status: number;
  body?: string;
  raw?: Buffer;
}

async function same(hub: { nest: TestApp; go: Pick<TestApp, 'request'> }, c: Case) {
  const send = (endpoint: Pick<TestApp, 'request'>) =>
    endpoint.request(c.method ?? 'GET', c.path, {
      headers: { 'x-correlation-id': 'parity-check', ...c.headers },
      origin: null,
      ...(c.raw ? { raw: c.raw } : {}),
    });
  const nest = await send(hub.nest);
  const label = `${c.method ?? 'GET'} ${c.path} ${JSON.stringify(c.headers ?? {})}`;
  expect(nest.status, `NestJS: ${label}`).toBe(c.status);
  expect(shape(await send(hub.go)), label).toEqual(shape(nest));
  return nest;
}

run('Go serves the web panel exactly like NestJS', async ({ hub }) => {
  const nest = hub.nest;
  const go = hub.go;
  const h = { nest, go };
  // SPA: har yo'l (navigatsiyaga o'xshamaganlari ham), no-store, nonce'li CSP.
  for (const path of [
    '/',
    '/rooms/123',
    '/power',
    '/login?next=%2F',
    '/favicon.ico',
    '/assets',
    '/apix',
    '/API/v1/x',
    '/%61pi/v1/x',
  ]) {
    const page = await same(h, { path, status: 200 });
    expect(page.headers.get('cache-control'), path).toBe('no-store');
  }
  await same(h, { path: '//api/v1/x', status: 200 });
  await same(h, { path: '/..%2f..%2foutside', status: 200 });
  await same(h, { method: 'HEAD', path: '/rooms/1', status: 200 });
  await same(h, { path: '/', headers: { 'accept-encoding': 'gzip, br' }, status: 200 });
  await same(h, { path: '/', headers: { 'if-none-match': '*' }, status: 304 });
  await same(h, { path: '/', headers: { 'if-none-match': 'W/"nope"' }, status: 200 });
  await same(h, { path: '/', headers: { 'if-modified-since': 'Wed, 01 Jan 2031 00:00:00 GMT' }, status: 200 });
  await same(h, { path: '/', headers: { 'cache-control': 'no-cache', 'if-none-match': '*' }, status: 200 });
  // Nest nonce har javobda yangi; Go ham (ikki javob farqli).
  const [a, b] = [await go.request('GET', '/'), await go.request('GET', '/')];
  expect(a.bytes.toString()).not.toBe(b.bytes.toString());

  // API yo'llari panelga tushmaydi; GET bo'lmagan so'rovlar Nest'ga (JSON 404).
  await same(h, { path: '/api/v1/nope', status: 404 });
  await same(h, { path: '/api', status: 404 });
  await same(h, { path: '/api/', status: 404 });
  await same(h, { method: 'POST', path: '/', status: 404 });
  await same(h, { method: 'PUT', path: '/rooms/1', status: 404 });
  await same(h, { method: 'OPTIONS', path: '/', status: 404 });
  await same(h, { method: 'DELETE', path: '/assets/app-abc123.js', status: 404 });
  // WebSocket bo'lmagan /rtc ham panel (Nest'da upgrade hodisasi Express'dan oldin ushlanadi).
  await same(h, { path: '/rtc', status: 200 });
  await same(h, { path: '/rtc/x', status: 200 });
  await same(h, { path: '/api/v1/healthz', status: 200 });
});

run('Go serves hashed assets and refuses traversal like NestJS', async ({ hub }) => {
  const h = { nest: hub.nest, go: hub.go };
  // Normal aktivlar: o'zgarmas kesh, send sarlavhalari, mime jadvali, ETag va Last-Modified.
  for (const path of [
    '/assets/app-abc123.js',
    '/assets/app-abc123.js?v=1',
    '/assets/app-abc123.js.map',
    '/assets/style.css',
    '/assets/logo.svg',
    '/assets/font.woff2',
    '/assets/data.xyz',
    '/assets/UPPER.JS',
    '/assets/empty.txt',
    '/assets/big.js',
    '/assets/utf8-%C3%9F.txt',
    '/assets/alias.js',
    '/assets/subalias/inner.css',
    '/assets/sub/inner.css',
    '/assets/sub/../app-abc123.js',
    '/assets//app-abc123.js',
    '/assets/%61pp-abc123.js',
    '/assets/./app-abc123.js',
  ]) {
    await same(h, { path, status: 200 });
    await same(h, { method: 'HEAD', path, status: 200 });
  }
  const asset = await same(h, { path: '/assets/app-abc123.js', status: 200 });
  expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
  expect(asset.headers.get('etag')).toBe(`W/"e-${(1700000001000).toString(16)}"`);
  expect(asset.headers.get('last-modified')).toBe('Tue, 14 Nov 2023 22:13:21 GMT');
  // Symlink papka ichida: Nest ergashadi, Go ham (parity; qattiqlashtirish egasi ro'yxatida).
  const leak = await same(h, { path: '/assets/leak.txt', status: 200 });
  expect(leak.bytes.toString()).toBe('secret');

  // Topilmaganlar, dotfile, papka ro'yxati yo'q, traversal: hammasi 404 "Not found" (text/plain, panel sarlavhalari bilan).
  for (const path of [
    '/assets/nope.js',
    '/assets/',
    '/assets/sub/',
    '/assets/subalias/',
    '/assets/app-abc123.js/',
    '/assets/app-abc123.js/x',
    '/assets/.hidden',
    '/assets/%2ehidden',
    '/assets/sub/.%2e/.hidden',
    '/assets/..%2f..%2findex.html',
    '/assets/..%2findex.html',
    '/assets/%2e%2e/index.html',
    '/assets/%2e%2e%2findex.html',
    '/assets/../index.html',
    '/assets/..%5cindex.html',
    '/assets/%2e%2e%5cindex.html',
    '/assets/sub/..%2f..%2findex.html',
    `/assets/${'a'.repeat(300)}`,
  ]) {
    const res = await same(h, { path, status: 404 });
    expect(res.bytes.toString(), path).toBe('Not found');
    expect(res.headers.get('content-type'), path).toBe('text/plain; charset=utf-8');
  }
  // Yaroqsiz kodlash va NUL: 400 (holat saqlanadi, tana "Not found").
  for (const path of ['/assets/%ff', '/assets/%c0%af', '/assets/a%00b', '/assets/%ed%a0%80']) {
    const res = await same(h, { path, status: 400 });
    expect(res.bytes.toString(), path).toBe('Not found');
  }
  // Ma'lum farq: noto'g'ri foiz-kodlash (`%zz`, yolg'iz `%`) so'rov qatorida Go serverining o'zida 400 "Bad Request" (matn, panel
  // sarlavhalarisiz) bo'ladi, ishlovchigacha yetmaydi; Nest aktivda 400 "Not found", boshqa yo'lda panelni beradi (README).
  for (const path of ['/assets/%', '/assets/%zz', '/%zz']) {
    const goRes = await hub.go.request('GET', path, { origin: null });
    expect(goRes.status, path).toBe(400);
  }
  expect((await hub.nest.request('GET', '/assets/%zz', { origin: null })).status).toBe(400);
  // Papka oxirgi "/"siz: serve-static 301 (o'z HTML hujjati, CSP default-src 'none').
  const redirect = await same(h, { path: '/assets/sub', status: 301 });
  expect(redirect.headers.get('location')).toBe('/assets/sub/');
  await same(h, { path: '/assets/sub?x=1', status: 301 });
  await same(h, { path: '/assets/subalias', status: 301 });
  await same(h, { method: 'HEAD', path: '/assets/sub', status: 301 });
  await same(h, { path: '/assets//sub', status: 301 });
  await same(h, { path: '/assets/.', status: 301 });
});

run('Go answers conditional and range requests on assets like NestJS', async ({ hub }) => {
  const h = { nest: hub.nest, go: hub.go };
  const path = '/assets/app-abc123.js';
  const etag = `W/"e-${(1700000001000).toString(16)}"`;
  const lm = 'Tue, 14 Nov 2023 22:13:21 GMT';
  const conditionals: { headers: Record<string, string>; status: number }[] = [
    { headers: { 'if-none-match': etag }, status: 304 },
    { headers: { 'if-none-match': `"x", ${etag}` }, status: 304 },
    { headers: { 'if-none-match': etag.slice(2) }, status: 304 },
    { headers: { 'if-none-match': '*' }, status: 304 },
    { headers: { 'if-none-match': 'W/"nope"' }, status: 200 },
    { headers: { 'if-modified-since': lm }, status: 304 },
    { headers: { 'if-modified-since': 'Mon, 01 Jan 2001 00:00:00 GMT' }, status: 200 },
    { headers: { 'if-modified-since': 'garbage' }, status: 200 },
    { headers: { 'if-none-match': etag, 'cache-control': 'no-cache' }, status: 200 },
    { headers: { 'if-none-match': 'W/"nope"', 'if-modified-since': lm }, status: 200 },
    { headers: { 'if-match': etag }, status: 200 },
    { headers: { 'if-match': '*' }, status: 200 },
    { headers: { 'if-match': '"nope"' }, status: 412 },
    { headers: { 'if-unmodified-since': lm }, status: 200 },
    { headers: { 'if-unmodified-since': 'Mon, 01 Jan 2001 00:00:00 GMT' }, status: 412 },
    { headers: { range: 'bytes=0-6' }, status: 206 },
    { headers: { range: 'bytes=-3' }, status: 206 },
    { headers: { range: 'bytes=7-' }, status: 206 },
    { headers: { range: 'bytes=0-3,2-6' }, status: 206 },
    { headers: { range: 'bytes=0-1,5-6' }, status: 200 },
    { headers: { range: 'bytes=0-999' }, status: 206 },
    { headers: { range: 'bytes=99-' }, status: 416 },
    { headers: { range: 'bytes=5-2' }, status: 416 },
    { headers: { range: 'bytes=abc' }, status: 200 },
    { headers: { range: 'bytes=-' }, status: 200 },
    { headers: { range: 'bytes' }, status: 200 },
    { headers: { range: 'items=0-3' }, status: 200 },
    { headers: { range: ' bytes=0-3' }, status: 206 },
    { headers: { range: 'bytes=0-6', 'if-range': etag }, status: 206 },
    { headers: { range: 'bytes=0-6', 'if-range': '"other"' }, status: 200 },
    { headers: { range: 'bytes=0-6', 'if-range': lm }, status: 206 },
    { headers: { range: 'bytes=0-6', 'if-range': 'Mon, 01 Jan 2001 00:00:00 GMT' }, status: 200 },
    { headers: { range: 'bytes=0-6', 'if-none-match': etag }, status: 304 },
  ];
  for (const c of conditionals) {
    await same(h, { path, ...c });
    await same(h, { method: 'HEAD', path, ...c });
  }
  await same(h, { path: '/assets/empty.txt', headers: { range: 'bytes=0-1' }, status: 416 });
  await same(h, { path: '/assets/big.js', headers: { range: 'bytes=100000-100999' }, status: 206 });
  await same(h, { path: '/assets/big.js', headers: { range: 'bytes=-5' }, status: 206 });
  await same(h, { path: '/assets/nope.js', headers: { 'if-none-match': '*' }, status: 404 });
});

runGateway('Go panel CSP names the gateway origin like NestJS', async ({ hub }) => {
  const h = { nest: hub.nest, go: hub.go };
  const page = await same(h, { path: '/', status: 200 });
  expect(page.headers.get('content-security-policy')).toContain('frame-src https://localhost:8444;');
  await same(h, { path: '/assets/app-abc123.js', status: 200 });
  await same(h, { path: '/assets/nope.js', status: 404 });
});

// Tana xatosi Nest'da panel'dan oldin (body-parser): GET'ga buzilgan JSON 400 oladi.
run('Go keeps the body-parser order for a GET with a malformed JSON body', async ({ hub }) => {
  const h = { nest: hub.nest, go: hub.go };
  const bad = { headers: { 'content-type': 'application/json' }, raw: Buffer.from('{') };
  const nest = await hub.nest.request('GET', '/', { ...bad, origin: null });
  const go = await hub.go.request('GET', '/', { ...bad, origin: null });
  expect(go.status).toBe(nest.status);
  await same(h, { path: '/', status: 200 });
});
