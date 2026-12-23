// Go `meshcentral` viewer siyosati (ruxsat ro‘yxati) sinovlari uchun vektorlar: TS kodining o‘zidan hosil qilinadi.
// Yangilash: node scripts/migration/viewer-policy-vectors.ts
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CredentialHandles } from '../../packages/meshcentral-adapter/src/desktop/credential-handles.ts';
import {
  filterControlDown,
  filterControlUp,
  routeViewerHttp,
  routeViewerWs,
  type ViewerContext,
  viewerEntryPath,
} from '../../packages/meshcentral-adapter/src/desktop/viewer-policy.ts';

export const VECTORS_PATH = fileURLToPath(new URL('../../tests/migration/viewer-policy-vectors.json', import.meta.url));

const BASE = 'https://gw.example';
const NODE = 'node//abc';
const OTHER = 'node//xyz';
// Handle’lar qat’iy: Go sinovi ularni xuddi shunday eslab qoladi.
const HANDLES = {
  auth: [
    ['nsh_auth1', 'REALAUTH'],
    ['nsh_auth2', 'a&b=c d'],
  ],
  relay: [['nsh_relay1', 'REALRELAY']],
} as const;

function ctxOf(mode: 'view' | 'control', nodeId = NODE): ViewerContext {
  const handles = {
    resolve: (kind: 'auth' | 'relay', handle: string) => HANDLES[kind].find(([h]) => h === handle)?.[1],
    reals: () => [...HANDLES.auth, ...HANDLES.relay].map(([, real]) => real),
    remember: () => {
      throw new Error('remember is not used by the vectors');
    },
  } as unknown as CredentialHandles;
  return { nodeId, mode, handles };
}

const ENC = encodeURIComponent(NODE);
const entry = viewerEntryPath(NODE);
const HTTP = [
  ['GET', entry],
  ['HEAD', entry],
  ['GET', viewerEntryPath(OTHER)],
  ['GET', `${entry}&key=1`],
  ['POST', entry],
  ['GET', '/'],
  ['GET', '/?gotonode=abc&viewmode=11&hide=7'],
  ['GET', '/?gotonode=node%2F%2Fabc&viewmode=11&hide=31'],
  ['GET', '/?gotonode=abc&viewmode=1&hide=31'],
  ['GET', '/?gotonode=abc&viewmode=11&hide=abc'],
  ['GET', '/?gotonode=abc&viewmode=11&hide=12345'],
  ['GET', '/?gotonode=abc&viewmode=11'],
  ['GET', '/?gotonode=abc&gotonode=abc&viewmode=11&hide=31'],
  ['GET', '/?gotonode=abc&viewmode=11&viewmode=11&hide=31'],
  ['GET', '/?gotonode=a%62c&viewmode=11&hide=31'],
  ['GET', '/?gotonode=abc&viewmode=11&hide=31&'],
  ['GET', '/scripts/x.js'],
  ['GET', '/styles/a.css?1a2b'],
  ['GET', '/images/a.png'],
  ['GET', '/sounds/a.mp3'],
  ['GET', '/favicon.ico'],
  ['GET', '/manifest.json'],
  ['GET', '/logo.png'],
  ['GET', '/scripts/../meshcentral.db'],
  ['GET', '/scripts/%2e%2e/x'],
  ['GET', '/scripts/%2E%2e/x'],
  ['GET', '/scripts/..%2fx'],
  ['GET', '/scripts/a%5Cb'],
  ['GET', '/scripts/a%5cb'],
  ['GET', '/scripts/a%2Fb'],
  ['GET', '/scripts//x'],
  ['GET', '/devicefile.ashx'],
  ['GET', '/logout'],
  ['GET', '/webrelay/'],
  ['GET', '/scripts/'],
  ['GET', '/scripts'],
  ['GET', '/scriptsx/a.js'],
  ['GET', '/favicon.ico/x'],
  ['GET', '/scripts/a.js?foo=bar'],
  ['GET', '/scripts/a.js?x'],
  ['GET', '/favicon.ico?zz'],
  ['GET', '/scripts/a%00.js'],
  ['GET', '/scripts/a%20b.js'],
  ['GET', '/scripts/a@b~c_d-e.f.js'],
  ['POST', '/scripts/x.js'],
  ['PUT', '/scripts/x.js'],
  ['get', '/scripts/x.js'],
  ['OPTIONS', '/scripts/x.js'],
  ['', '/scripts/x.js'],
  ['GET', '/control.ashx'],
  ['GET', '/meshrelay.ashx'],
];

const relay = (q: string) => `/meshrelay.ashx?${q}`;
const okRelay = `browser=1&p=2&nodeid=${ENC}&id=abc123&auth=nsh_auth1`;
const WS = [
  '/control.ashx',
  '/control.ashx?auth=x',
  '/control.ashx/',
  '/other.ashx',
  '/scripts/x.js',
  relay(okRelay),
  relay(`browser=1&p=2&nodeid=${ENC}&id=x1&auth=nsh_auth2`),
  relay(okRelay.replace(ENC, encodeURIComponent(OTHER))),
  relay(`${okRelay}&tcpport=22`),
  relay(`${okRelay}&udpport=53`),
  relay(okRelay.replace('nsh_auth1', 'nsh_unknown')),
  relay(okRelay.replace('nsh_auth1', 'REALAUTH')),
  relay(okRelay.replace('nsh_auth1', 'nsh_relay1')),
  relay(okRelay.replace('p=2', 'p=1')),
  relay(okRelay.replace('browser=1', 'browser=0')),
  relay(okRelay.replace('abc123', 'ABC')),
  relay(okRelay.replace('abc123', 'a'.repeat(17))),
  relay(okRelay.replace('&auth=nsh_auth1', '')),
  relay(okRelay.replace('&id=abc123', '')),
  relay(`${okRelay}&p=1`),
  relay(okRelay.replace('p=2', 'p=2&p=1')),
  relay(`${okRelay}&nodeid=${encodeURIComponent(OTHER)}`),
  relay(`browser=1&p=2&nodeid=${NODE}&id=abc123&auth=nsh_auth1`),
  relay(okRelay.replace('browser=1', 'browser=1+')),
  relay(okRelay.replace('%2F%2F', '%2f%2f')),
];

const J = (v: unknown) => JSON.stringify(v);
const tunnel = (value: string, extra: Record<string, unknown> = {}) =>
  J({ action: 'msg', type: 'tunnel', nodeid: NODE, value, usage: 2, ...extra });
const tq = (extra = '') => `p=2&nodeid=${NODE}&id=abc123&rauth=nsh_relay1${extra}`;
const UP = [
  ...[
    { action: 'ping' },
    { action: 'pong' },
    { action: 'authcookie' },
    { action: 'usergroups' },
    { action: 'meshes' },
    { action: 'nodes' },
    { action: 'loginTokens' },
    { action: 'files' },
    { action: 'nodes', responseid: 'r1' },
    { action: 'powertimeline', nodeid: NODE },
    { action: 'lastconnect', nodeid: NODE },
    { action: 'getsysinfo', nodeid: NODE, responseid: 'x' },
    { action: 'getnetworkinfo', nodeid: NODE },
    { action: 'deviceShares', nodeid: NODE },
    { action: 'getNotes', id: NODE },
    { action: 'nodes', id: '', skip: 0, filter: '' },
    { action: 'nodes', id: NODE, skip: 0, filter: 'pc' },
    { action: 'nodes', skip: 5 },
    { action: 'nodes', skip: 0, responseid: 'r' },
    { action: 'nodes', id: OTHER, skip: 0 },
    { action: 'nodes', id: 5 },
    { action: 'nodes', id: null },
    { action: 'nodes', skip: -1 },
    { action: 'nodes', skip: 1.5 },
    { action: 'nodes', skip: '0' },
    { action: 'nodes', filter: 'a'.repeat(257) },
    { action: 'nodes', filter: 'a'.repeat(256) },
    { action: 'nodes', filter: 5 },
    { action: 'nodes', skip: 0, meshid: 'mesh//x' },
    { action: 'msg', type: 'userSessions', nodeid: NODE },
    { action: 'msg', type: 'userSessions', nodeid: 'node//other' },
    { action: 'msg', type: 'userSessions' },
    { action: 'msg', type: 'userSessions', nodeid: NODE, value: 'x' },
    { action: 'msg', type: 'userSessions', nodeid: NODE, responseid: 'r' },
    { action: 'msg', type: 'pskill', nodeid: NODE, value: 'x', usage: 2 },
    { action: 'msg', type: 'console', nodeid: NODE, value: 'x', usage: 2 },
    { action: 'msg', nodeid: NODE },
    { action: 'getcookie' },
    { action: 'createLoginToken', name: 'x' },
    { action: 'adduser', username: 'a' },
    { action: 'removedevices', nodeids: [NODE] },
    { action: 'getsysinfo', nodeid: OTHER },
    { action: 'powertimeline' },
    { action: 'getNotes', id: OTHER },
    { action: 'getNotes', nodeid: NODE },
    { action: 'ping', extra: 1 },
    { action: 'ping', nodeid: NODE },
    { action: 'powertimeline', nodeid: NODE, extra: 1 },
    { action: 'nodes', responseid: 5 },
    { action: 'nodes', responseid: 'r'.repeat(129) },
    { action: 'nodes', responseid: 'r'.repeat(128) },
    { action: 1 },
    {},
  ].map(J),
  '[]',
  'null',
  '"ping"',
  'not json',
  '{"action":"ping","action":"pong"}',
  '{"action":"msg","type":"userSessions","nodeid":"node//abc","nodeid":"node//abc"}',
  tunnel(`*/meshrelay.ashx?${tq()}`),
  tunnel(`*/meshrelay.ashx?p=2&nodeid=${ENC}&id=abc123&rauth=nsh_relay1`),
  tunnel(`*/meshrelay.ashx?rauth=nsh_relay1&id=abc123&nodeid=${NODE}&p=2`),
  tunnel(`*/meshrelay.ashx?${tq()}`, { usage: 1 }),
  tunnel(`*/meshrelay.ashx?${tq()}`, { usage: '2' }),
  tunnel(`*/meshrelay.ashx?${tq()}`, { responseid: 'r' }),
  tunnel(`*/meshrelay.ashx?${tq()}`, { nodeid: OTHER }),
  tunnel(`*/meshrelay.ashx?p=2&nodeid=${NODE}&id=abc123&rauth=nsh_unknown`),
  tunnel(`*/meshrelay.ashx?p=2&nodeid=${NODE}&id=abc123&rauth=nsh_auth1`),
  tunnel(`*/meshrelay.ashx?p=2&nodeid=${NODE}&id=abc123`),
  tunnel(`*/meshrelay.ashx?${tq('&p=1')}`),
  tunnel(`*/meshrelay.ashx?${tq('&p=2')}`),
  tunnel(`*/meshrelay.ashx?${tq(`&nodeid=${OTHER}`)}`),
  tunnel(`*/meshrelay.ashx?${tq('&rauth=nsh_relay1')}`),
  tunnel(`*/meshrelay.ashx?${tq('&tcpport=22')}`),
  tunnel(`*/meshrelay.ashx?${tq('&udpport=53')}`),
  tunnel(`*/meshrelay.ashx?p=1&nodeid=${NODE}&id=abc123&rauth=nsh_relay1`),
  tunnel(`*/meshrelay.ashx?p=2&nodeid=${OTHER}&id=abc123&rauth=nsh_relay1`),
  tunnel(`*/meshrelay.ashx?${tq()}&`),
  tunnel(`*/meshrelay.ashx?&${tq()}`),
  tunnel(`*/meshrelay.ashx?${tq()}#x`),
  tunnel(`*/meshrelay.ashx?p=2&nodeid=${NODE}&id=ABC&rauth=nsh_relay1`),
  tunnel(`*/meshrelay.ashx?p=2&nodeid=${NODE}&id=&rauth=nsh_relay1`),
  tunnel(`*//meshrelay.ashx?${tq()}`),
  tunnel(`/meshrelay.ashx?${tq()}`),
  tunnel('*/meshrelay.ashx?'),
  tunnel('*/meshrelay.ashx'),
  tunnel(`*/meshrelay.ashx?p=2&nodeid=${NODE}&id=abc123&r%61uth=nsh_relay1`),
  J({ action: 'msg', type: 'tunnel', nodeid: NODE, value: 5, usage: 2 }),
];

const DOWN = [
  J({ action: 'serverinfo', serverinfo: {} }),
  J({ action: 'nodes', nodes: {} }),
  J({ action: 'event', event: { msg: 'REALAUTH' } }),
  '{"action":"event","x":"\\u0052EALAUTH"}',
  '{"action":"event","x":"\\u0052EALRELAY"}',
  'plain REALRELAY text',
  'not json',
  J({ action: 'authcookie', cookie: '' }),
  J({ action: 'authcookie', cookie: 5 }),
  J({ action: 'authcookie', rcookie: null }),
  J({ action: 'other', cookie: 'x' }),
];

type Frame = { text?: string; hex?: string; dir?: 'down' };
const frame = (data: number[]) => ({ hex: Buffer.from(data).toString('hex') });
const desk = (cmd: number) => frame([0, cmd, 0, 6, 0, 65]);
const RELAY_SEQUENCES: { mode: 'view' | 'control'; frames: Frame[] }[] = [];
for (const mode of ['view', 'control'] as const) {
  RELAY_SEQUENCES.push(
    {
      mode,
      frames: [
        desk(1),
        { text: '2' },
        desk(1),
        desk(2),
        desk(10),
        desk(12),
        desk(85),
        desk(87),
        desk(3),
        frame([0, 6, 0, 4]),
      ],
    },
    { mode, frames: [{ text: J({ type: 'options', autolock: true, file: 'x' }) }, { text: '2' }, { text: '2' }] },
    {
      mode,
      frames: [
        { text: J({ ctrlChannel: '102938', type: 'lock' }) },
        { text: J({ ctrlChannel: '102938', type: 'autolock' }) },
      ],
    },
    {
      mode,
      frames: [{ text: J({ ctrlChannel: '102938', type: 'unlock' }) }, { text: '1' }, { text: ' 2' }, { text: '{bad' }],
    },
    {
      mode,
      frames: [{ text: '2' }, { text: '{bad' }, { text: 'x' }, frame([1, 0, 0, 4]), frame([0, 1, 0, 5]), frame([0, 1])],
    },
    {
      mode,
      frames: [
        { text: 'anything', dir: 'down' },
        { hex: '00ff', dir: 'down' },
      ],
    },
    {
      // cmd 5 (siqish): upstream standarti, chegaradan tashqari, past qiymatlar, qisqa kadr, noma’lum tur.
      mode,
      frames: [
        { text: '2' },
        ...[
          '0005000a042804000032',
          '0005000a016408000001',
          '0005000a040100000064',
          '0005000804280400',
          '0005000a024b04000032',
        ].map((hex) => ({ hex })),
      ],
    },
  );
}

const verdict = (v: { ok: boolean; upstreamPath?: string; data?: unknown; reason?: string }) =>
  v.ok
    ? {
        ok: true,
        ...(v.upstreamPath !== undefined ? { upstreamPath: v.upstreamPath } : {}),
        ...(v.data !== undefined ? dataOf(v.data) : {}),
      }
    : { ok: false, reason: v.reason };
const dataOf = (d: unknown) => (typeof d === 'string' ? { text: d } : { hex: (d as Buffer).toString('hex') });

// WHATWG URL yo‘lni normallashtirgan holat: Go xom yo‘lni ko‘radi va rad etadi, sabab solishtirilmaydi.
function target(path: string) {
  const [p = '', q] = path.split(/\?(.*)/s);
  const url = new URL(path, BASE);
  const normalized = url.pathname !== p || url.search !== (q ? `?${q}` : '');
  return { url, path: p, query: q ?? '', normalized };
}

const vectors = {
  node: NODE,
  handles: HANDLES,
  http: HTTP.map(([method = '', path = '']) => {
    const t = target(path);
    const v = routeViewerHttp(method, t.url, ctxOf('view'));
    if (t.normalized && v.ok) throw new Error(`normalized path is allowed: ${path}`);
    return { method, path: t.path, query: t.query, normalized: t.normalized, verdict: verdict(v) };
  }),
  ws: WS.map((path) => {
    const t = target(path);
    const v = routeViewerWs(t.url, ctxOf('view'));
    if (t.normalized && v.ok) throw new Error(`normalized path is allowed: ${path}`);
    return { path: t.path, query: t.query, normalized: t.normalized, verdict: verdict(v) };
  }),
  controlUp: UP.flatMap((text) =>
    (['view', 'control'] as const).map((mode) => ({
      mode,
      text,
      verdict: verdict(filterControlUp(text, ctxOf(mode))),
    })),
  ),
  controlDown: DOWN.map((text) => ({ text, verdict: verdict(filterControlDown(text, ctxOf('view'))) })),
  relay: RELAY_SEQUENCES.map(({ mode, frames }) => {
    const t = target(relay(okRelay));
    const route = routeViewerWs(t.url, ctxOf(mode));
    if (!route.ok) throw new Error('relay route');
    return {
      mode,
      frames: frames.map((f) => {
        const data = f.hex !== undefined ? Buffer.from(f.hex, 'hex') : (f.text ?? '');
        const v = route.filter(f.dir ?? 'up', data, f.hex !== undefined);
        return { ...f, verdict: verdict(v) };
      }),
    };
  }),
};

writeFileSync(VECTORS_PATH, `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`yozildi: ${VECTORS_PATH}`);
