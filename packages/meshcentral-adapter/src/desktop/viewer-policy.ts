import type { RemoteMode } from '@netschool/domain';
import { AdapterError } from '../errors.ts';
import type { CredentialHandles } from './credential-handles.ts';
import { viewerEmbedHtml } from './viewer-embed.ts';

export type RouteVerdict = { ok: true; upstreamPath: string } | { ok: false; reason: string };
export type FrameVerdict = { ok: true; data: string | Buffer } | { ok: false; reason: string };
// Bitta WS ulanishiga bog'langan kadr filtri (holat closure ichida).
export type FrameFilter = (direction: 'up' | 'down', data: string | Buffer, isBinary: boolean) => FrameVerdict;
export type WsRouteVerdict = { ok: true; upstreamPath: string; filter: FrameFilter } | { ok: false; reason: string };

export interface ViewerContext {
  nodeId: string;
  mode: RemoteMode;
  handles: CredentialHandles;
}

const MAX_REASON = 64;
// Sabab audit hodisasiga tushadi: uzunligi doim cheklangan.
const deny = (reason: string): { ok: false; reason: string } => ({ ok: false, reason: reason.slice(0, MAX_REASON) });

const STATIC_PREFIXES = ['/scripts/', '/styles/', '/images/', '/sounds/'];
const STATIC_FILES = new Set(['/favicon.ico', '/manifest.json', '/logo.png']);
const STATIC_PATH = /^\/(?:scripts|styles|images|sounds)\/[A-Za-z0-9._~@-]+(?:\/[A-Za-z0-9._~@-]+)*$/;
const CACHE_BUSTER = /^\?[0-9a-fA-F]{1,64}$/;
const HIDE = /^\d{1,4}$/;
const TUNNEL_ID = /^[0-9a-z]{1,16}$/;
const TUNNEL_PREFIX = '*/meshrelay.ashx?';
const MAX_RESPONSE_ID = 128;
const MAX_NODES_FILTER = 256;

// Upstream sahifa `gotonode` ni 'node/' + domain + '/' + qiymat deb qidiradi: "node//" prefiksisiz qism kerak.
export function entryNodeKey(nodeId: string): string {
  return /^node\/[^/]*\/(.+)$/.exec(nodeId)?.[1] ?? nodeId;
}

// Sahifaning parseUriArgs'i '%' bor qiymatni tashlab yuboradi: node id'dagi '$' va '@' kodlanmaydi.
function encodeNodeKey(nodeId: string): string {
  return encodeURIComponent(entryNodeKey(nodeId)).replaceAll('%24', '$').replaceAll('%40', '@');
}

export function viewerEntryPath(nodeId: string): string {
  return `/?gotonode=${encodeNodeKey(nodeId)}&viewmode=11&hide=31`;
}

// Yo'lda ".." , "//", "\" yoki kodlangan nuqta/slash/backslash bo'lsa rad.
function hasUnsafePath(pathname: string): boolean {
  return /(?:\.\.|\/\/|\\|%2e|%2f|%5c)/i.test(pathname);
}

// Kalitlar aynan `keys` to'plami va har biri bir marta bo'lishi shart.
function hasExactKeys(params: URLSearchParams, keys: readonly string[]): boolean {
  const seen = [...params.keys()];
  if (seen.length !== keys.length) return false;
  return keys.every((key) => params.getAll(key).length === 1);
}

export function routeViewerHttp(method: string, url: URL, ctx: ViewerContext): RouteVerdict {
  if (method !== 'GET' && method !== 'HEAD') return deny('method');
  const { pathname, search } = url;
  if (hasUnsafePath(pathname)) return deny('path');

  if (pathname === '/') {
    if (!hasExactKeys(url.searchParams, ['gotonode', 'viewmode', 'hide'])) return deny('entry_query');
    const hide = url.searchParams.get('hide') ?? '';
    if (url.searchParams.get('gotonode') !== entryNodeKey(ctx.nodeId)) return deny('entry_node');
    if (url.searchParams.get('viewmode') !== '11') return deny('entry_viewmode');
    if (!HIDE.test(hide)) return deny('entry_hide');
    return {
      ok: true,
      upstreamPath: `/?gotonode=${encodeNodeKey(ctx.nodeId)}&viewmode=11&hide=${hide}`,
    };
  }

  const isStatic =
    STATIC_FILES.has(pathname) || (STATIC_PREFIXES.some((p) => pathname.startsWith(p)) && STATIC_PATH.test(pathname));
  if (!isStatic) return deny('route');
  if (search !== '' && !CACHE_BUSTER.test(search)) return deny('static_query');
  return { ok: true, upstreamPath: `${pathname}${search}` };
}

export function routeViewerWs(url: URL, ctx: ViewerContext): WsRouteVerdict {
  const { pathname, search, searchParams } = url;
  if (hasUnsafePath(pathname)) return deny('path');

  if (pathname === '/control.ashx') {
    if (search !== '') return deny('control_query');
    return { ok: true, upstreamPath: '/control.ashx', filter: controlFilter(ctx) };
  }
  if (pathname !== '/meshrelay.ashx') return deny('route');

  if (!hasExactKeys(searchParams, ['browser', 'p', 'nodeid', 'id', 'auth'])) return deny('relay_query');
  if (searchParams.get('browser') !== '1') return deny('relay_browser');
  if (searchParams.get('p') !== '2') return deny('relay_protocol');
  if (searchParams.get('nodeid') !== ctx.nodeId) return deny('relay_node');
  const id = searchParams.get('id') ?? '';
  if (!TUNNEL_ID.test(id)) return deny('relay_id');
  const real = ctx.handles.resolve('auth', searchParams.get('auth') ?? '');
  if (real === undefined) return deny('relay_auth');
  const query = `browser=1&p=2&nodeid=${encodeURIComponent(ctx.nodeId)}&id=${id}&auth=${encodeURIComponent(real)}`;
  return { ok: true, upstreamPath: `/meshrelay.ashx?${query}`, filter: relayFilter(ctx.mode) };
}

function controlFilter(ctx: ViewerContext): FrameFilter {
  return (direction, data, isBinary) => {
    if (isBinary) return deny('control_binary');
    const text = typeof data === 'string' ? data : data.toString('utf8');
    return direction === 'up' ? filterControlUp(text, ctx) : filterControlDown(text, ctx);
  };
}

// Relay ulanishi: agent protokolni birinchi ma'lumot kadridan tanlaydi (meshcore.js parseInt),
// shuning uchun '2' dan oldin faqat options/lock va aynan '2' o'tadi. Pastga: o'zgarishsiz.
function relayFilter(mode: RemoteMode): FrameFilter {
  let desktop = false;
  return (direction, data, isBinary) => {
    if (direction === 'down') return { ok: true, data };
    if (isBinary) {
      if (typeof data === 'string') return deny('binary_string');
      return desktop ? filterDesktopBinary(data, mode) : deny('relay_protocol');
    }
    const text = typeof data === 'string' ? data : data.toString('utf8');
    if (text === '2') {
      if (desktop) return deny('relay_protocol');
      desktop = true;
      return { ok: true, data };
    }
    return filterRelayText(text, data, mode, desktop);
  };
}

type Frame = Record<string, unknown>;

function parseObject(text: string): Frame | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as Frame;
  } catch {
    return undefined;
  }
}

// Kalitlar `required` + ixtiyoriy `optional` dan iborat bo'lishi shart.
function keysMatch(frame: Frame, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(frame);
  if (!required.every((key) => Object.hasOwn(frame, key))) return false;
  return keys.every((key) => required.includes(key) || optional.includes(key));
}

const PLAIN_ACTIONS = new Set(['ping', 'pong', 'authcookie', 'usergroups', 'meshes', 'loginTokens', 'files']);
const NODE_ACTIONS = new Set(['powertimeline', 'lastconnect', 'getsysinfo', 'getnetworkinfo', 'deviceShares']);
const KNOWN_ACTIONS: ReadonlySet<string> = new Set([...PLAIN_ACTIONS, ...NODE_ACTIONS, 'nodes', 'getNotes']);

function validResponseId(frame: Frame): boolean {
  if (!Object.hasOwn(frame, 'responseid')) return true;
  const id = frame.responseid;
  return typeof id === 'string' && id.length <= MAX_RESPONSE_ID;
}

// Brauzerning `nodes` so'rovi: id bo'sh yoki sessiya node'i, skip >= 0 butun son, filter qisqa matn.
function validNodesRequest(frame: Frame, ctx: ViewerContext): boolean {
  if (!keysMatch(frame, ['action'], ['responseid', 'id', 'skip', 'filter']) || !validResponseId(frame)) return false;
  const { id, skip, filter } = frame;
  if (id !== undefined && id !== '' && id !== ctx.nodeId) return false;
  if (skip !== undefined && !(typeof skip === 'number' && Number.isInteger(skip) && skip >= 0)) return false;
  return filter === undefined || (typeof filter === 'string' && filter.length <= MAX_NODES_FILTER);
}

export function filterControlUp(text: string, ctx: ViewerContext): FrameVerdict {
  const frame = parseObject(text);
  if (!frame) return deny('not_object');
  const action = frame.action;
  if (typeof action !== 'string') return deny('action:');

  if (action === 'msg') return filterMsg(frame, ctx);

  // Sababda faqat ruxsat etilgan nom; boshqasi (hujumchi matni) `<other>`.
  const reason = deny(`action:${KNOWN_ACTIONS.has(action) ? action : '<other>'}`);
  if (PLAIN_ACTIONS.has(action)) {
    return keysMatch(frame, ['action'], ['responseid']) && validResponseId(frame) ? { ok: true, data: text } : reason;
  }
  if (action === 'nodes') return validNodesRequest(frame, ctx) ? { ok: true, data: text } : reason;
  if (NODE_ACTIONS.has(action)) {
    const ok = keysMatch(frame, ['action', 'nodeid'], ['responseid']) && validResponseId(frame);
    return ok && frame.nodeid === ctx.nodeId ? { ok: true, data: text } : reason;
  }
  if (action === 'getNotes') {
    const ok = keysMatch(frame, ['action', 'id'], ['responseid']) && validResponseId(frame);
    return ok && frame.id === ctx.nodeId ? { ok: true, data: text } : reason;
  }
  return reason;
}

// Faqat userSessions so'rovi yoki TCP/UDP'siz, node'ga bog'langan relay tunnel; rauth handle real qiymatga almashtiriladi.
function filterMsg(frame: Frame, ctx: ViewerContext): FrameVerdict {
  const type = frame.type;
  // Windows'da Connect avval agentdan foydalanuvchi sessiyalarini so'raydi (faqat ro'yxat; javob tsid tanlashga ketadi).
  if (type === 'userSessions') {
    return keysMatch(frame, ['action', 'type', 'nodeid']) && frame.nodeid === ctx.nodeId
      ? { ok: true, data: JSON.stringify(frame) }
      : deny('msg:userSessions');
  }
  if (type !== 'tunnel') return deny('msg:<other>');
  const reason = deny('msg:tunnel');
  if (!keysMatch(frame, ['action', 'type', 'nodeid', 'value', 'usage'])) return reason;
  if (frame.nodeid !== ctx.nodeId || frame.usage !== 2) return reason;

  const value = frame.value;
  if (typeof value !== 'string' || !value.startsWith(TUNNEL_PREFIX)) return reason;
  const query = value.slice(TUNNEL_PREFIX.length);
  const segments = query.split('&');
  const params = new URLSearchParams(query);
  if (segments.length !== 4 || !hasExactKeys(params, ['p', 'nodeid', 'id', 'rauth'])) return reason;
  if (params.get('p') !== '2' || params.get('nodeid') !== ctx.nodeId) return reason;
  if (!TUNNEL_ID.test(params.get('id') ?? '')) return reason;
  const real = ctx.handles.resolve('relay', params.get('rauth') ?? '');
  if (real === undefined) return reason;

  // Tartib va format saqlanadi, faqat rauth qiymati almashadi.
  const rewritten = segments
    .map((segment) => (new URLSearchParams(segment).has('rauth') ? `rauth=${real}` : segment))
    .join('&');
  return { ok: true, data: JSON.stringify({ ...frame, value: `${TUNNEL_PREFIX}${rewritten}` }) };
}

export function filterControlDown(text: string, ctx: ViewerContext): FrameVerdict {
  const frame = parseObject(text);
  let out = text;
  if (frame?.action === 'authcookie') {
    for (const [field, kind] of [
      ['cookie', 'auth'],
      ['rcookie', 'relay'],
    ] as const) {
      const real = frame[field];
      if (real === undefined) continue;
      if (typeof real !== 'string' || real === '') return deny('invalid_authcookie');
      frame[field] = ctx.handles.remember(kind, real);
    }
    out = JSON.stringify(frame);
  }
  // JSON escape (R...) orqali yashirilgan qiymatni ham ushlash uchun normalizatsiya qilingan matn ham tekshiriladi.
  const normalized = frame ? JSON.stringify(frame) : out;
  for (const real of ctx.handles.reals()) {
    if (real !== '' && (out.includes(real) || normalized.includes(real))) return deny('credential_leak');
  }
  return { ok: true, data: out };
}

// Ko'rish rejimida agent tomoni ham rad etadigan desktop kiritish buyruqlari (klaviatura, sichqoncha, ...).
export const VIEW_ONLY_INPUT_COMMANDS: ReadonlySet<number> = new Set([1, 2, 10, 12, 85, 87]);

const LOCK_CHANNEL = '102938';
const LOCK_TYPES = new Set(['lock', 'autolock']);
const HEADER_BYTES = 4;
const MAX_DESKTOP_COMMAND = 0xff;
const COMPRESSION_COMMAND = 5;
const VIEW_QUALITY = 75;
const MIN_SCALING = 128;
const MAX_SCALING = 1024;
const MIN_FRAME_TIMER_MS = 50;

// Relay matn kadrlari: '{' bilan boshlanuvchi options yoki (faqat control) lock/autolock; qolgani rad.
function filterRelayText(text: string, data: string | Buffer, mode: RemoteMode, desktop: boolean): FrameVerdict {
  // '{' bilan boshlanmagan matnni agent protokol raqami deb o'qiydi.
  if (!text.startsWith('{')) return deny('relay_protocol');
  const frame = parseObject(text);
  if (!frame) return deny(desktop ? 'relay_text' : 'relay_protocol');
  if (frame.type === 'options') {
    if (mode === 'control' || !Object.hasOwn(frame, 'autolock')) return { ok: true, data };
    // Ko'rish rejimida agentda autolock yoqilmasligi uchun kalit olib tashlanadi.
    delete frame.autolock;
    return { ok: true, data: JSON.stringify(frame) };
  }
  if (mode === 'control' && frame.ctrlChannel === LOCK_CHANNEL && typeof frame.type === 'string') {
    if (LOCK_TYPES.has(frame.type)) return { ok: true, data };
  }
  return deny('relay_text');
}

// Desktop buyrug'i: to'g'ri sarlavha (uzunlik mos, buyruq < 256, ya'ni birinchi bayt 0); view'da kiritish rad.
function filterDesktopBinary(data: Buffer, mode: RemoteMode): FrameVerdict {
  if (data.length < HEADER_BYTES || data.readUInt16BE(2) !== data.length) return deny('relay_malformed');
  const cmd = data.readUInt16BE(0);
  if (cmd > MAX_DESKTOP_COMMAND) return deny('relay_malformed');
  if (mode === 'view' && VIEW_ONLY_INPUT_COMMANDS.has(cmd)) return deny('relay_input');
  if (cmd === COMPRESSION_COMMAND) return boundedCompression(data);
  return { ok: true, data };
}

// cmd 5 (siqish): tur (1 JPEG, 4 WebP), sifat, masshtab (1024 = 100%), kadr oralig'i (ms). Upstream sahifasi sifat 40
// yuboradi — matn xira, shuning uchun sifat shlyuzda qat'iy belgilanadi, qolgani chegaralanadi.
function boundedCompression(data: Buffer): FrameVerdict {
  const type = data[4];
  if (data.length !== 10 || (type !== 1 && type !== 4)) return deny('relay_malformed');
  const out = Buffer.from(data);
  out[5] = VIEW_QUALITY;
  out.writeUInt16BE(Math.min(Math.max(out.readUInt16BE(6), MIN_SCALING), MAX_SCALING), 6);
  out.writeUInt16BE(Math.max(out.readUInt16BE(8), MIN_FRAME_TIMER_MS), 8);
  return { ok: true, data: out };
}

const AUTH_LINE = /var authCookie = '([^']*)';/g;
const RELAY_LINE = /var authRelayCookie = '([^']*)';/g;
const HOST_LINE = /var serverPublicNamePort = '([^']*)';/g;
const PUBLIC_HOST = /^[A-Za-z0-9.-]+(?::\d{1,5})?$/;

function invalidPage(message: string): AdapterError {
  return new AdapterError('invalid_upstream_message', message);
}

// Har bir qator aynan bir marta va bo'sh bo'lmagan qiymat bilan bo'lishi shart.
function singleValue(html: string, pattern: RegExp, name: string): void {
  const matches = [...html.matchAll(pattern)];
  if (matches.length !== 1) throw invalidPage(`Viewer page: ${name} must appear exactly once`);
  if ((matches[0]?.[1] ?? '') === '') throw invalidPage(`Viewer page: ${name} is empty`);
}

// Sahifadagi real cookie'lar opaque handle'ga, upstream host gateway hostiga almashtiriladi.
// panelOrigin berilsa: MeshCentral sahifasiga panel ko'prigi qo'shiladi (viewer-embed.ts).
export function rewriteViewerHtml(html: string, ctx: ViewerContext, publicHost: string, panelOrigin?: string): string {
  if (!PUBLIC_HOST.test(publicHost)) throw invalidPage('Viewer page: invalid public host');
  singleValue(html, AUTH_LINE, 'authCookie');
  singleValue(html, RELAY_LINE, 'authRelayCookie');
  singleValue(html, HOST_LINE, 'serverPublicNamePort');

  const out = html
    .replace(AUTH_LINE, (_line, real: string) => `var authCookie = '${ctx.handles.remember('auth', real)}';`)
    .replace(RELAY_LINE, (_line, real: string) => `var authRelayCookie = '${ctx.handles.remember('relay', real)}';`)
    .replace(HOST_LINE, () => `var serverPublicNamePort = '${publicHost}';`);

  for (const real of ctx.handles.reals()) {
    if (real !== '' && out.includes(real)) throw invalidPage('Viewer page: credential left in page');
  }
  if (panelOrigin === undefined) return out;
  const end = out.lastIndexOf('</body>');
  if (end < 0) throw invalidPage('Viewer page: no </body> for the panel bridge');
  return `${out.slice(0, end)}${viewerEmbedHtml(panelOrigin)}${out.slice(end)}`;
}
