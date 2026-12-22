import type { IncomingMessage } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { UpstreamDeviceRef } from '@netschool/domain';
import {
  AdapterError,
  loginPrincipal,
  MeshCentralDeviceManagement,
  MeshControlClient,
} from '@netschool/meshcentral-adapter';
import { tick, until } from '@netschool/test-support';
import { type BrowserContext, type Browser as Chromium, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import WebSocket from 'ws';
import type { Browser } from './harness/gateway.ts';
import { GoAdapter, type GoGatewayStack, goContractBinary, startGoGatewayStack } from './harness/go.ts';
import { freePort, type MeshCentralInstance, startMeshCentral } from './harness/meshcentral.ts';

// gateway.test.ts, viewer-upstream.test.ts va viewer-browser.test.ts holatlari Go shlyuzi va Go viewer siyosati bilan
// (`hub meshcentral-contract`, `-tags contract`), pinlangan haqiqiy MeshCentral’ga qarshi.

const CLIENT_IP = '127.0.0.1';
const OWN_REPLY_ACTION = 'powertimeline';
const NODE_ACTIONS = ['getsysinfo', 'getnetworkinfo', 'lastconnect', 'powertimeline'];
const scope = { meshInstanceId: 'mc-test', meshDomainId: '' };

let mc: MeshCentralInstance;
let admin: MeshControlClient;
let go: GoAdapter;
let stack: GoGatewayStack;
let panel: Server | undefined;
let panelOrigin: string;
let seq = 0;
const opened: string[] = [];

interface Started {
  sessionId: string;
  ticket: string;
  browser: Browser;
  nodeId: string;
  entryPath: string;
}

async function device(name: string): Promise<UpstreamDeviceRef> {
  const found = (await new MeshCentralDeviceManagement(admin, new Map([['site-a', scope]])).listDevices('site-a')).find(
    (d) => d.name === name,
  );
  if (!found) throw new Error(`${name} not found`);
  return found.upstream;
}
const nodeIdOf = (d: UpstreamDeviceRef) => `node/${d.meshDomainId}/${d.meshNodeId}`;

async function start(mode: 'view' | 'control' = 'view', name = 'pc-01'): Promise<Started> {
  const sessionId = `s-${++seq}`;
  const d = await device(name);
  const { ticket } = await stack.open(sessionId, d, mode);
  opened.push(sessionId);
  const browser = stack.browser();
  const redeemed = await browser.redeem(ticket);
  expect(redeemed.status).toBe(303);
  return { sessionId, ticket, browser, nodeId: nodeIdOf(d), entryPath: String(redeemed.headers.location) };
}

interface Tracked {
  ws: WebSocket;
  frames: string[];
}
function track(ws: WebSocket): Tracked {
  const tracked: Tracked = { ws, frames: [] };
  ws.on('message', (data) => tracked.frames.push(data.toString()));
  ws.on('error', () => {});
  return tracked;
}
function whenOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res: IncomingMessage) => reject(new Error(`upgrade ${res.statusCode}`)));
  });
}
function upgrade(ws: WebSocket): Promise<number | 'open'> {
  return new Promise((resolve) => {
    ws.once('open', () => resolve('open'));
    ws.once('unexpected-response', (_req, res: IncomingMessage) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.once('error', () => resolve(0));
  });
}
async function openControl(s: Started): Promise<Tracked> {
  const control = track(s.browser.socket('/control.ashx'));
  await whenOpen(control.ws);
  return control;
}
const relayPath = (nodeId: string, handle: string, extra = '') =>
  `/meshrelay.ashx?browser=1&p=2&nodeid=${encodeURIComponent(nodeId)}&id=abc&auth=${encodeURIComponent(handle)}${extra}`;

function loginOutcome(credentials: { username: string; password: string }): Promise<string> {
  const url = new URL(mc.url);
  return loginPrincipal({ origin: `https://${url.host}`, ca: mc.ca }, credentials, CLIENT_IP).then(
    () => 'resolved',
    (err: unknown) => (err instanceof AdapterError ? err.code : String(err)),
  );
}
function parsed(frames: string[]): Record<string, unknown>[] {
  return frames.flatMap((f) => {
    try {
      return [JSON.parse(f) as Record<string, unknown>];
    } catch {
      return [];
    }
  });
}
async function frameWhere(tracked: Tracked, pred: (f: Record<string, unknown>) => boolean, ms = 8_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const hit = parsed(tracked.frames).find(pred);
    if (hit) return hit;
    await tick(25);
  }
  throw new Error(`frame not received in ${ms} ms; got actions: ${parsed(tracked.frames).map((f) => f.action)}`);
}
async function noFrame(tracked: Tracked, pred: (f: Record<string, unknown>) => boolean, ms = 2_000) {
  await tick(ms);
  return !parsed(tracked.frames).some(pred);
}
const droppedFor = (sessionId: string) =>
  stack.events.filter((e) => e.type === 'frame_dropped' && e.sessionId === sessionId);
function pageValue(html: string, name: 'authCookie' | 'authRelayCookie'): string {
  const value = new RegExp(`var ${name} = '([^']+)';`).exec(html)?.[1];
  if (!value) throw new Error(`entry page has no ${name}`);
  return value;
}
function closeCodeWithin(ws: WebSocket, ms: number): Promise<number | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    ws.once('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}
function directSocket(path: string, headers: Record<string, string>): WebSocket {
  const url = new URL(mc.url);
  const options: WebSocket.ClientOptions & { servername: string } = { ca: mc.ca, servername: url.hostname, headers };
  return new WebSocket(`wss://${url.hostname}:${url.port}${path}`, options);
}
function directOutcome(ws: WebSocket, ms: number): Promise<'open' | 'not-open'> {
  return new Promise((resolve) => {
    let watch: NodeJS.Timeout | undefined;
    const finish = (result: 'open' | 'not-open') => {
      clearInterval(watch);
      resolve(result);
      ws.terminate();
    };
    ws.on('open', () => {
      const deadline = Date.now() + ms;
      watch = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) finish('not-open');
        else if (Date.now() >= deadline) finish('open');
      }, 20);
    });
    ws.on('error', () => finish('not-open'));
    ws.on('unexpected-response', () => finish('not-open'));
    ws.on('close', () => finish('not-open'));
  });
}

describe.skipIf(!goContractBinary)('Go session gateway against pinned MeshCentral', () => {
  beforeAll(async () => {
    mc = await startMeshCentral();
    admin = new MeshControlClient({ url: mc.url, ca: mc.ca, username: mc.admin.username, password: mc.admin.password });
    await admin.connect();
    const meshid = (await admin.request<{ meshid: string }>('createmesh', { meshname: 'contract', meshtype: 3 }))
      .meshid;
    for (const name of ['pc-01', 'pc-02']) {
      await admin.request('addlocaldevice', { meshid, devicename: name, hostname: `${name}.lan`, type: 4 });
    }
    go = new GoAdapter(goContractBinary as string);
    const created = await go.call('client', {
      client: 'admin',
      options: { URL: mc.url, CA: mc.ca, Username: mc.admin.username, Password: mc.admin.password },
    });
    if (!created.ok || !(await go.call('connect', { client: 'admin' })).ok) throw new Error('Go admin client');
    // Panel o‘rnida: boshqa portdagi (same-site) sahifa viewer’ni iframe’da ochadi (viewer-browser.test.ts).
    const panelPort = await freePort();
    panelOrigin = `https://localhost:${panelPort}`;
    stack = await startGoGatewayStack(go, 'admin', mc, { frameAncestor: panelOrigin });
    panel = createServer({ key: stack.tls.key, cert: stack.tls.cert }, (req, res) => {
      const src = new URL(req.url ?? '/', panelOrigin).searchParams.get('src') ?? '';
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        `<!doctype html><iframe id="viewer" width="1024" height="768" src="${src.replace(/"/g, '&quot;')}"></iframe>`,
      );
    });
    await new Promise<void>((resolve) => panel?.listen(panelPort, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    for (const id of opened) await stack?.close(id).catch(() => {});
    await stack?.stop().catch(() => {});
    await new Promise<void>((resolve) => (panel ? panel.close(() => resolve()) : resolve()));
    await go?.close();
    await admin?.close();
    await mc?.stop();
  });

  test('scoped identity: viewer session lists only the session node', async () => {
    const s = await start();
    await s.browser.get(s.entryPath);
    const control = await openControl(s);
    control.ws.send(JSON.stringify({ action: 'nodes', responseid: 'n1' }));
    const reply = await frameWhere(control, (f) => f.action === 'nodes');
    const groups = Object.values((reply.nodes ?? {}) as Record<string, { name: string }[]>);
    expect(groups.flat().map((n) => n.name)).toEqual(['pc-01']);
    control.ws.close();
  });

  test('cookie and websocket routing work end to end; the upstream login jar has xid and xid.sig', async () => {
    const s = await start();
    const page = await s.browser.get(s.entryPath);
    expect(page.status).toBe(200);
    expect(page.body).toMatch(/var authCookie = 'nsh_/);
    const control = await openControl(s);
    expect((await frameWhere(control, (f) => f.action === 'serverinfo')).action).toBe('serverinfo');
    control.ws.close();
    expect((await stack.credentialsOf(s.sessionId)).upstreamCookies).toHaveLength(2);
  });

  test('no MeshCentral credential reaches the browser', async () => {
    const s = await start();
    const seen: string[] = [];
    const page = await s.browser.get(s.entryPath);
    expect(page.status).toBe(200);
    seen.push(JSON.stringify(page.headers), page.body);
    const assetPath = /(?:src|href)="\/?((?:scripts|styles)\/[A-Za-z0-9._~@/-]+)"/.exec(page.body)?.[1];
    expect(assetPath).toBeDefined();
    const asset = await s.browser.get(`/${assetPath}`);
    expect(asset.status).toBe(200);
    seen.push(JSON.stringify(asset.headers), asset.body);
    const control = await openControl(s);
    control.ws.send(JSON.stringify({ action: 'authcookie', responseid: 'a1' }));
    await frameWhere(control, (f) => f.action === 'authcookie');
    seen.push(...control.frames);
    control.ws.close();

    expect(s.browser.redeemSetCookie).toHaveLength(1);
    expect(s.browser.redeemSetCookie[0]).toMatch(/^__Host-ns_rs=[A-Za-z0-9_-]{43};/);
    expect(page.headers['set-cookie']).toBeUndefined();
    expect(asset.headers['set-cookie']).toBeUndefined();

    const real = await stack.credentialsOf(s.sessionId);
    expect(real.password.length).toBeGreaterThanOrEqual(16);
    expect(await loginOutcome(real)).toBe('resolved');
    expect(real.upstreamCookies.length).toBeGreaterThanOrEqual(2);
    expect(real.pageCookies.length).toBe(2);
    expect(real.controlCookies.length).toBeGreaterThanOrEqual(1);
    const visible = [...seen, ...s.browser.redeemHeaders].join('\n');
    for (const secret of [real.password, ...real.upstreamCookies, ...real.pageCookies, ...real.controlCookies]) {
      expect(secret.length).toBeGreaterThan(8);
      expect(visible).not.toContain(secret);
      expect(visible).not.toContain(encodeURIComponent(secret));
    }
  });

  test('direct relay bypass with browser-visible values fails', async () => {
    const s = await start();
    const page = await s.browser.get(s.entryPath);
    const handle = pageValue(page.body, 'authCookie');
    const real = (await stack.credentialsOf(s.sessionId)).pageCookies[0] ?? '';
    const xff = { 'x-forwarded-for': CLIENT_IP };
    expect(await directOutcome(directSocket(relayPath(s.nodeId, real), xff), 1_000)).toBe('open');
    expect(await directOutcome(directSocket(relayPath(s.nodeId, handle), xff), 2_000)).toBe('not-open');
    expect(await directOutcome(directSocket(`/control.ashx?auth=${encodeURIComponent(real)}`, xff), 1_000)).toBe(
      'open',
    );
    expect(await directOutcome(directSocket(`/control.ashx?auth=${encodeURIComponent(handle)}`, xff), 2_000)).toBe(
      'not-open',
    );
    expect(
      await directOutcome(directSocket('/control.ashx', { ...xff, cookie: s.browser.cookieHeader() }), 2_000),
    ).toBe('not-open');
  });

  test('node swap attempts are denied', async () => {
    const s = await start();
    const other = nodeIdOf(await device('pc-02'));
    const page = await s.browser.get(s.entryPath);
    const handle = pageValue(page.body, 'authCookie');
    const otherKey = other.replace(/^node\/[^/]*\//, '');
    expect((await s.browser.get(`/?gotonode=${encodeURIComponent(otherKey)}&viewmode=11&hide=31`)).status).toBe(403);
    expect(await upgrade(s.browser.socket(relayPath(other, handle)))).toBe(403);
    const control = await openControl(s);
    control.ws.send(JSON.stringify({ action: OWN_REPLY_ACTION, nodeid: s.nodeId }));
    await frameWhere(control, (f) => f.action === OWN_REPLY_ACTION && f.nodeid === s.nodeId);
    for (const action of NODE_ACTIONS) control.ws.send(JSON.stringify({ action, nodeid: other }));
    control.ws.send(JSON.stringify({ action: 'getNotes', id: other }));
    await until(() => droppedFor(s.sessionId).length >= NODE_ACTIONS.length + 1, 3_000);
    expect(droppedFor(s.sessionId).map((e) => e.reason)).toEqual([
      ...NODE_ACTIONS.map((a) => `action:${a}`),
      'action:getNotes',
    ]);
    expect(await noFrame(control, (f) => f.nodeid === other || f.id === other)).toBe(true);
    control.ws.close();
  });

  test('view-only session cannot send agent msg commands', async () => {
    const s = await start('view');
    await s.browser.get(s.entryPath);
    const control = await openControl(s);
    const commands = [
      { type: 'pskill', pid: 4 },
      { type: 'serviceStop', serviceName: 'x' },
      { type: 'openUrl', url: 'https://example.com' },
    ];
    for (const command of commands) control.ws.send(JSON.stringify({ action: 'msg', nodeid: s.nodeId, ...command }));
    await until(() => droppedFor(s.sessionId).length >= commands.length, 3_000);
    expect(droppedFor(s.sessionId).map((e) => e.reason)).toEqual(['msg:<other>', 'msg:<other>', 'msg:<other>']);
    control.ws.send(JSON.stringify({ action: 'ping' }));
    await frameWhere(control, (f) => f.action === 'pong');
    control.ws.close();
  });

  test('tcp tunnel requests are denied', async () => {
    const s = await start();
    const page = await s.browser.get(s.entryPath);
    const handle = pageValue(page.body, 'authCookie');
    const relayHandle = pageValue(page.body, 'authRelayCookie');
    expect(await upgrade(s.browser.socket(relayPath(s.nodeId, handle, '&tcpport=22')))).toBe(403);
    expect(
      await upgrade(
        s.browser.socket(
          `/meshrelay.ashx?nodeid=${encodeURIComponent(s.nodeId)}&tcpport=22&id=abc&p=2&browser=1&auth=${handle}`,
        ),
      ),
    ).toBe(403);
    const control = await openControl(s);
    const tunnel = (query: string) =>
      JSON.stringify({ action: 'msg', type: 'tunnel', nodeid: s.nodeId, usage: 2, value: `*/meshrelay.ashx?${query}` });
    const nodeQuery = `nodeid=${encodeURIComponent(s.nodeId)}`;
    control.ws.send(tunnel(`p=2&${nodeQuery}&id=abc&rauth=${relayHandle}&tcpport=22`));
    control.ws.send(tunnel(`p=2&tcpport=22&${nodeQuery}&id=abc&rauth=${relayHandle}`));
    await until(() => droppedFor(s.sessionId).length >= 2, 3_000);
    expect(droppedFor(s.sessionId).every((e) => e.reason === 'msg:tunnel')).toBe(true);
    const before = droppedFor(s.sessionId).length;
    control.ws.send(tunnel(`p=2&${nodeQuery}&id=abc&rauth=${relayHandle}`));
    await tick(500);
    expect(droppedFor(s.sessionId)).toHaveLength(before);
    control.ws.close();
  });

  test('stale and replayed tickets are rejected', async () => {
    const sessionId = `s-${++seq}`;
    const { ticket } = await stack.open(sessionId, await device('pc-01'), 'view');
    opened.push(sessionId);
    await stack.clock(31_000);
    try {
      expect((await stack.browser().redeem(ticket)).status).toBe(403);
    } finally {
      await stack.clock(0);
    }
    expect(stack.events).toContainEqual({ type: 'ticket_rejected', reason: 'expired' });
    const s = await start();
    const again = stack.browser();
    expect((await again.redeem(s.ticket)).status).toBe(403);
    expect(again.cookieHeader()).toBe('');
    expect(stack.events).toContainEqual({ type: 'ticket_rejected', reason: 'unknown' });
  });

  test('attach from a different client IP is denied', async () => {
    const s = await start();
    expect((await stack.attach(s.sessionId, CLIENT_IP)).ok).toBe(true);
    expect((await stack.attach(s.sessionId, '10.20.30.41')).code).toBe('scope_denied');
  });

  test('revoke closes active control and relay sockets and the principal can no longer log in', async () => {
    const s = await start();
    const page = await s.browser.get(s.entryPath);
    const handle = pageValue(page.body, 'authCookie');
    const credentials = await stack.credentialsOf(s.sessionId);
    expect(credentials.password.length).toBeGreaterThanOrEqual(16);
    expect(await loginOutcome(credentials)).toBe('resolved');
    const control = await openControl(s);
    await frameWhere(control, (f) => f.action === 'serverinfo');
    const relay = track(s.browser.socket(relayPath(s.nodeId, handle)));
    await whenOpen(relay.ws);
    await tick(500);
    expect(relay.ws.readyState).toBe(WebSocket.OPEN);
    // Principal’ning shlyuzni chetlab, to‘g‘ridan-to‘g‘ri ochilgan control sessiyasi ham deleteuser bilan uziladi.
    const [xid, sig] = credentials.upstreamCookies;
    const direct = track(
      directSocket('/control.ashx', { 'x-forwarded-for': CLIENT_IP, cookie: `xid=${xid}; xid.sig=${sig}` }),
    );
    await frameWhere(direct, (f) => f.action === 'serverinfo');
    const directClosed = closeCodeWithin(direct.ws, 10_000);
    const closing = Promise.all([closeCodeWithin(control.ws, 2_000), closeCodeWithin(relay.ws, 2_000)]);
    expect((await stack.close(s.sessionId)).ok).toBe(true);
    expect(await closing).toEqual([1008, 1008]);
    expect(await directClosed).toBeDefined();
    expect((await s.browser.get('/scripts/x.js')).status).toBe(401);
    expect(await upgrade(s.browser.socket('/control.ashx'))).toBe(401);
    expect(await loginOutcome(credentials)).toBe('upstream_auth_failed');
  });

  describe('upstream viewer in a real browser', () => {
    let browser: Chromium | undefined;
    let context: BrowserContext | undefined;

    beforeAll(async () => {
      browser = await chromium.launch({ args: [`--ignore-certificate-errors-spki-list=${stack.spki}`] });
      context = await browser.newContext();
    });
    afterAll(async () => {
      await context?.close().catch(() => {});
      await browser?.close().catch(() => {});
    });

    test('upstream viewer loads through the Go gateway in a real browser', async () => {
      const tab = await context?.newPage();
      if (!tab || !context) throw new Error('browser not started');
      const { ticket } = await stack.open('s-browser', await device('pc-01'), 'view');
      opened.push('s-browser');
      const entry = await tab.goto(`${stack.gatewayOrigin}/rs/redeem?ticket=${encodeURIComponent(ticket)}`);
      const entryUrl = new URL(entry?.url() ?? '');
      expect(entryUrl.origin).toBe(stack.gatewayOrigin);
      expect(entryUrl.pathname).toBe('/');
      expect(entryUrl.searchParams.get('viewmode')).toBe('11');
      expect(entry?.request().redirectedFrom()?.url()).toContain('/rs/redeem');
      expect(entry?.status()).toBe(200);
      expect(entry?.headers()['x-frame-options']).toBeUndefined();
      expect(entry?.headers()['content-security-policy']).toContain(`frame-ancestors ${panelOrigin}`);
      try {
        await expect.poll(() => tab.getByText('pc-01').count(), { timeout: 30_000 }).toBeGreaterThan(0);
      } finally {
        const rejected = stack.events.filter((e) => e.type === 'route_denied' || e.type === 'frame_dropped');
        console.log(`Go gateway rejected events (${rejected.length}):\n${JSON.stringify(rejected, null, 2)}`);
      }
      const cookies = await context.cookies();
      expect(cookies.map((c) => c.name)).toEqual(['__Host-ns_rs']);
      expect(cookies[0]).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Strict' });
      const handles = await tab.evaluate(() => [
        (globalThis as unknown as { authCookie: string }).authCookie,
        (globalThis as unknown as { authRelayCookie: string }).authRelayCookie,
      ]);
      for (const handle of handles) expect(handle.startsWith('nsh_')).toBe(true);
      await tab.close();
    });

    test('the viewer loads inside an iframe on the panel origin', async () => {
      const tab = await context?.newPage();
      if (!tab) throw new Error('browser not started');
      try {
        await stack.close('s-browser');
        const { ticket } = await stack.open('s-frame', await device('pc-02'), 'view');
        opened.push('s-frame');
        const src = `${stack.gatewayOrigin}/rs/redeem?ticket=${encodeURIComponent(ticket)}`;
        await tab.goto(`${panelOrigin}/?src=${encodeURIComponent(src)}`);
        const frame = tab.frameLocator('#viewer');
        await expect.poll(() => frame.getByText('pc-02').count(), { timeout: 30_000 }).toBeGreaterThan(0);
      } finally {
        await tab.close();
      }
    });
  });
});
