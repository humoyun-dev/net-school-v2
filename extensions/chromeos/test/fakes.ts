import { type DeviceCommand, type DevicePolicy, type HeartbeatLesson, policyReceiptSchema } from '@netschool/contracts';
import { vi } from 'vitest';
import {
  deviceSigningInput,
  parseDevicePublicKey,
  verifySignature,
} from '../../../apps/api/src/modules/devices/device-keys.ts';

// Testlar uchun soxta chrome.*, IndexedDB va hub (fetch). Har test `install()` bilan yangi to'plam oladi;
// "service worker qayta tug'ildi" — `vi.resetModules()` + qayta import, saqlangan ma'lumot shu obyektlarda qoladi.

export const ORIGIN = 'https://hub.school.example';
export const TOKEN = `nsk_${'t'.repeat(43)}`;
export const CONFIG = { hubOrigin: ORIGIN, enrollmentToken: TOKEN };
export const DEVICE_ID = '7d1f2a40-3c55-4b8e-9a61-0f2e8c4d5b6a';
export const SITE_ID = '0b9a7c1e-2f43-4d6a-8e15-3c7b9d0f1a2e';
export const LESSON_ID = '5e0c1d2b-8a7f-4c3e-9b6d-1f2a3b4c5d6e';
export const EXT_ID = 'nsextensionidnsextensionidnsexte';
export const REPORT = {
  protocolVersion: 1 as const,
  os: 'chromeos' as const,
  architecture: 'x64',
  desktopSession: null,
  capabilities: {},
};

type Attr = 'getDirectoryDeviceId' | 'getDeviceHostname' | 'getDeviceAssetId' | 'getDeviceSerialNumber';
const ATTRS: Attr[] = ['getDirectoryDeviceId', 'getDeviceHostname', 'getDeviceAssetId', 'getDeviceSerialNumber'];

function area(data: Record<string, unknown>) {
  return {
    data,
    get: async (keys?: string | string[]) =>
      Object.fromEntries([keys ?? Object.keys(data)].flat().flatMap((k) => (k in data ? [[k, data[k]]] : []))),
    set: async (items: Record<string, unknown>) => void Object.assign(data, structuredClone(items)),
    remove: async (keys: string | string[]) => {
      for (const k of [keys].flat()) delete data[k];
    },
  };
}

// IndexedDB'ning kengaytma ishlatadigan qismi (open/upgrade, bitta store, get/put). Qiymatlar structuredClone bilan
// saqlanadi — haqiqiy IDB kabi, shuning uchun CryptoKey nusxasi ham eksport qilinmaydigan bo'lib qoladi.
export function fakeIndexedDB() {
  const dbs = new Map<string, Map<string, Map<unknown, unknown>>>();
  const later = (fn: () => void) => queueMicrotask(fn);
  const indexedDB = {
    open(name: string) {
      const open: Record<string, unknown> & { onupgradeneeded?: () => void; onsuccess?: () => void } = {};
      later(() => {
        const fresh = !dbs.has(name);
        const stores = dbs.get(name) ?? new Map<string, Map<unknown, unknown>>();
        dbs.set(name, stores);
        open.result = {
          createObjectStore: (store: string) => stores.set(store, new Map()),
          close: () => undefined,
          transaction: (store: string) => {
            const tx: Record<string, unknown> & { oncomplete?: () => void } = {};
            const map = stores.get(store);
            if (!map) throw new Error(`no store ${store}`);
            const request = (run: () => unknown) => {
              const req: Record<string, unknown> & { onsuccess?: () => void } = {};
              later(() => {
                req.result = run();
                req.onsuccess?.();
                later(() => tx.oncomplete?.());
              });
              return req;
            };
            tx.objectStore = () => ({
              get: (key: unknown) => request(() => structuredClone(map.get(key))),
              put: (value: unknown, key: unknown) => request(() => map.set(key, structuredClone(value)) && key),
            });
            return tx;
          },
        };
        if (fresh) open.onupgradeneeded?.();
        open.onsuccess?.();
      });
      return open;
    },
  };
  return { indexedDB, dbs };
}

export const idbValues = (dbs: ReturnType<typeof fakeIndexedDB>['dbs']) =>
  [...dbs.values()].flatMap((stores) => [...stores.values()]).flatMap((store) => [...store.values()]);

export interface HubRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

export const claimed = () => json(201, { deviceId: DEVICE_ID, siteId: SITE_ID, heartbeatIntervalSeconds: 10 });

function event<A extends unknown[]>() {
  const listeners: ((...args: A) => unknown)[] = [];
  return {
    listeners,
    addListener: (fn: (...args: A) => unknown) => void listeners.push(fn),
    emit: (...args: A) => listeners.map((fn) => fn(...args)),
  };
}

export interface FakeTab {
  id: number;
  windowId: number;
  url: string;
  active: boolean;
  history: string[];
}

interface Rule {
  id: number;
  priority?: number;
  action: { type: string; redirect?: { extensionPath: string } };
  condition: { resourceTypes?: string[]; urlFilter?: string };
}

// Brauzer: ikki oddiy oyna (1: a, b; 2: c), tablar, DNR session qoidalari, alarms va runtime xabarlari.
function fakeBrowser() {
  const getURL = (path: string) => `chrome-extension://${EXT_ID}/${path.replace(/^\//, '')}`;
  const onMessage = event<[unknown, { id?: string }, (response: unknown) => void]>();
  const runtime = {
    id: EXT_ID,
    getURL,
    onStartup: event<[]>(),
    onInstalled: event<[]>(),
    onMessage,
    // Kengaytma sahifasidan (popup) worker'ga; listener `true` qaytarsa javob `respond` orqali keyinroq keladi.
    sendMessage: (message: unknown) =>
      new Promise((resolve) => {
        if (!onMessage.emit(message, { id: EXT_ID }, resolve).includes(true)) resolve(undefined);
      }),
  };
  const alarms = {
    all: new Map<string, { periodInMinutes?: number; when?: number }>(),
    create: (name: string, info: { periodInMinutes?: number; when?: number }) => void alarms.all.set(name, info),
    clear: async (name: string) => alarms.all.delete(name),
    onAlarm: event<[{ name: string }]>(),
    fire: (name: string) => alarms.onAlarm.emit({ name }),
  };
  const session: Rule[] = [];
  // Dinamik qoidalar (brauzer qayta ishga tushsa ham qoladi): `limit` oshsa butun chaqiruv rad etiladi (atomik, Chrome kabi).
  const dynamic = { rules: [] as Rule[], updates: 0, limit: 30_000, silentDrop: false };
  const declarativeNetRequest = {
    session,
    dynamic,
    getDynamicRules: async () => structuredClone(dynamic.rules),
    updateDynamicRules: async ({
      removeRuleIds = [],
      addRules = [],
    }: {
      removeRuleIds?: number[];
      addRules?: Rule[];
    }) => {
      dynamic.updates++;
      const kept = dynamic.rules.filter((r) => !removeRuleIds.includes(r.id));
      if (addRules.some((r) => kept.some((k) => k.id === r.id))) throw new Error('duplicate rule id');
      if (kept.length + addRules.length > dynamic.limit) throw new Error('Rule count exceeded');
      // `silentDrop`: chaqiruv xatosiz tugaydi, lekin qoidalar yozilmaydi (read-back shuni ushlashi kerak).
      dynamic.rules = [...kept, ...(dynamic.silentDrop ? [] : structuredClone(addRules))];
    },
    updateSessionRules: async ({
      removeRuleIds = [],
      addRules = [],
    }: {
      removeRuleIds?: number[];
      addRules?: Rule[];
    }) => {
      const kept = session.filter((r) => !removeRuleIds.includes(r.id));
      if (addRules.some((r) => kept.some((k) => k.id === r.id))) throw new Error('duplicate rule id');
      session.splice(0, session.length, ...kept, ...structuredClone(addRules));
    },
  };
  const all: FakeTab[] = [
    { id: 10, windowId: 1, url: 'https://a.example/', active: true, history: [] },
    { id: 11, windowId: 1, url: 'https://b.example/', active: false, history: [] },
    { id: 20, windowId: 2, url: 'https://c.example/', active: true, history: [] },
  ];
  const windowIds = [1, 2];
  let nextTab = 100;
  const onActivated = event<[{ tabId: number; windowId: number }]>();
  const find = (id: number) => {
    const tab = all.find((t) => t.id === id);
    if (!tab) throw new Error(`No tab with id: ${id}`);
    return tab;
  };
  const activate = (tab: FakeTab) => {
    if (tab.active) return;
    for (const t of all) if (t.windowId === tab.windowId) t.active = t === tab;
    onActivated.emit({ tabId: tab.id, windowId: tab.windowId });
  };
  const view = (t: FakeTab) => ({ id: t.id, windowId: t.windowId, url: t.url, active: t.active });
  // Faol tab skrinshoti: sinov `capture.run`ni almashtiradi (rad etish — chrome:// kabi sahifa).
  const capture = {
    calls: 0,
    run: async (): Promise<string> => frameDataUrl(1920, 1080),
  };
  const tabs = {
    all,
    onActivated,
    capture,
    captureVisibleTab: async (_windowId: number | undefined, _options: object) => {
      capture.calls++;
      return capture.run();
    },
    query: async (_query: object) => all.map(view),
    create: async ({ windowId = 1, url, active = true }: { windowId?: number; url: string; active?: boolean }) => {
      const tab: FakeTab = { id: nextTab++, windowId, url, active: false, history: [] };
      all.push(tab);
      if (active) activate(tab);
      return view(tab);
    },
    update: async (id: number, { active }: { active?: boolean }) => {
      const tab = find(id);
      if (active) activate(tab);
      return view(tab);
    },
    remove: async (id: number) => {
      const tab = find(id);
      all.splice(all.indexOf(tab), 1);
      const next = all.find((t) => t.windowId === tab.windowId);
      if (tab.active && next) activate(next);
    },
    goBack: async (id: number) => {
      const tab = find(id);
      const back = tab.history.pop();
      if (!back) throw new Error('Cannot go back');
      tab.url = back;
    },
    // O'quvchi havolani bosdi: filtrsiz main_frame redirect qoidasi bo'lsa navigatsiya kengaytma sahifasiga ketadi.
    navigate: (id: number, url: string) => {
      const tab = find(id);
      const rule = session.find(
        (r) => r.action.type === 'redirect' && r.condition.resourceTypes?.includes('main_frame'),
      );
      tab.history.push(tab.url);
      tab.url = rule?.action.redirect && /^https?:/.test(url) ? getURL(rule.action.redirect.extensionPath) : url;
    },
  };
  // Bildirishnomalar: `shown` — yaratilganlar; `fail` — Chrome rad etdi (masalan, ikon yo'q).
  const notifications = {
    shown: [] as { id: string; options: Record<string, unknown> }[],
    fail: false,
    create: async (id: string, options: Record<string, unknown>) => {
      if (notifications.fail) throw new Error('Unable to download icon');
      notifications.shown.push({ id, options });
      return id;
    },
  };
  const windows = {
    getAll: async ({ windowTypes }: { windowTypes: string[] }) =>
      windowTypes.includes('normal') ? windowIds.map((id) => ({ id })) : [],
    onCreated: event<[]>(),
    // Yangi oyna yangi tab sahifasi bilan.
    open: () => {
      const id = Math.max(...windowIds) + 1;
      windowIds.push(id);
      const tab: FakeTab = { id: nextTab++, windowId: id, url: 'chrome://newtab/', active: false, history: [] };
      all.push(tab);
      windows.onCreated.emit();
      activate(tab);
      return id;
    },
  };
  const events = [runtime.onStartup, runtime.onInstalled, onMessage, alarms.onAlarm, onActivated, windows.onCreated];
  return {
    runtime,
    alarms,
    declarativeNetRequest,
    notifications,
    tabs,
    windows,
    i18n: { getUILanguage: () => 'uz' },
    events,
  };
}

// Soxta JPEG: FF D8 FF + kenglik/balandlik (2 bayt) + to'ldirgich. `OffscreenCanvas` va `createImageBitmap` shuni o'qiydi/yozadi.
export function fakeFrame(width: number, height: number, size = 64): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(Math.max(size, 7));
  bytes.set([0xff, 0xd8, 0xff, width >> 8, width & 0xff, height >> 8, height & 0xff]);
  return bytes;
}
export const frameSize = (bytes: Uint8Array) => ({
  width: ((bytes[3] ?? 0) << 8) | (bytes[4] ?? 0),
  height: ((bytes[5] ?? 0) << 8) | (bytes[6] ?? 0),
});
export const frameDataUrl = (width: number, height: number) =>
  `data:image/jpeg;base64,${Buffer.from(fakeFrame(width, height)).toString('base64')}`;

// Brauzer tasvir API'lari (Node'da yo'q): kichraytirilgan kadr hajmi `imaging.scaledBytes`.
export function fakeImaging() {
  const imaging = { scaledBytes: 2_000 };
  vi.stubGlobal('createImageBitmap', async (blob: Blob) => ({
    ...frameSize(new Uint8Array(await blob.arrayBuffer())),
    close: () => undefined,
  }));
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      constructor(
        readonly width: number,
        readonly height: number,
      ) {}
      getContext = () => ({ drawImage: () => undefined });
      convertToBlob = async () =>
        new Blob([fakeFrame(this.width, this.height, imaging.scaledBytes)], { type: 'image/jpeg' });
    },
  );
  return imaging;
}

export function install(
  opts: {
    managed?: Record<string, unknown>;
    // null — `chrome.enterprise` umuman yo'q (boshqarilmagan qurilma yoki oddiy Chromium).
    attributes?: Partial<Record<Attr, string>> | null;
    hub?: (req: HubRequest) => Response | Promise<Response>;
  } = {},
) {
  const local = area({});
  const sync = area({});
  const managed = area(opts.managed ?? {});
  const attributes = opts.attributes === undefined ? { getDirectoryDeviceId: 'dir-device-1' } : opts.attributes;
  const { events, ...browser } = fakeBrowser();
  const onChanged = event<[Record<string, unknown>, string]>();
  const chrome = {
    ...browser,
    storage: { managed, local, sync, session: area({}), onChanged },
    enterprise:
      attributes === null
        ? undefined
        : {
            deviceAttributes: Object.fromEntries(
              ATTRS.map((n) => [n, (cb: (value: string) => void) => queueMicrotask(() => cb(attributes[n] ?? ''))]),
            ),
          },
  };
  const idb = fakeIndexedDB();
  const requests: HubRequest[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    const req: HubRequest = {
      method: init.method ?? 'GET',
      url,
      headers: { ...(init.headers as Record<string, string>) }, // kengaytma kichik harfli Record yuboradi
      body: (init.body as Uint8Array | undefined) ?? new Uint8Array(),
    };
    requests.push(req);
    if (!opts.hub) throw new TypeError('network');
    return opts.hub(req);
  });
  vi.stubGlobal('chrome', chrome);
  vi.stubGlobal('indexedDB', idb.indexedDB);
  vi.stubGlobal('fetch', fetch);
  // Chrome service worker'ni o'ldirdi: taymerlar, listener'lar va modul xotirasi yo'q; storage, IndexedDB,
  // DNR session qoidalari, alarms va tablar qoladi. Keyingi `import()` — SW qayta tug'ildi.
  const restartWorker = () => {
    for (const e of [...events, onChanged]) e.listeners.length = 0;
    vi.clearAllTimers();
    vi.resetModules();
  };
  return { chrome, local: local.data, idb: idb.dbs, requests, restartWorker };
}

export function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`missing ${what}`);
  return value;
}

export const bodyOf = (req: HubRequest | undefined) =>
  JSON.parse(new TextDecoder().decode(must(req, 'request').body)) as Record<string, unknown>;

// Hub'ning o'z tekshiruvi (device-keys.ts): kanonik Ed25519 SPKI va imzo.
export function hubVerifies(publicKey: string, input: Buffer, signature: string | undefined): boolean {
  const key = parseDevicePublicKey(publicKey);
  return key !== null && signature !== undefined && verifySignature(key, input, signature);
}

// Hub'ning DeviceVerifier qoidasi: imzo `deviceSigningInput` ustida, timestamp qat'iy o'sadi.
export function hubAccepts(req: HubRequest, publicKey: string, last: number): boolean {
  const url = new URL(req.url);
  const input = deviceSigningInput(
    req.method,
    url.pathname + url.search,
    req.headers['x-ns-timestamp'] ?? '',
    Buffer.from(req.body),
  );
  return (
    req.headers['x-ns-device-id'] === DEVICE_ID &&
    Number(req.headers['x-ns-timestamp']) > last &&
    hubVerifies(publicKey, input, req.headers['x-ns-signature'])
  );
}

export function lesson(
  overlay: { locked: boolean; sequence: string | null },
  thumbnails: HeartbeatLesson['thumbnails'] = null,
): HeartbeatLesson {
  return {
    id: LESSON_ID,
    overlay: { ...overlay, leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(), leaseSeconds: 120 },
    thumbnails,
    helpRequest: null,
    show: null,
  };
}

const HASH = (c: string) => c.repeat(64);

// Hub'ning `GET /device/policy` javobi: bazaviy qatlam (effective) va ixtiyoriy dars qatlami.
export function devicePolicy(
  opts: {
    blocked?: string[];
    revision?: { org: number; site: number };
    hash?: string;
    browser?: Partial<{ managed: boolean; incognito: 'allowed' | 'disabled'; devTools: 'allowed' | 'disabled' }>;
    os?: Partial<{
      standardUser: boolean;
      blockAppInstall: boolean;
      lockWallpaper: boolean;
      allowedApps: { name: string; publisher: string; product: string }[];
    }>;
    lesson?: { mode: 'off' | 'allowlist' | 'blocklist'; patterns: string[]; version?: number; hash?: string } | null;
  } = {},
): DevicePolicy {
  return {
    baseline: {
      revision: opts.revision ?? { org: 1, site: 0 },
      hash: HASH(opts.hash ?? 'a'),
      document: {
        web: { blocked: opts.blocked ?? [] },
        browser: { managed: false, incognito: 'allowed', devTools: 'allowed', ...opts.browser },
        os: {
          standardUser: false,
          blockAppInstall: false,
          lockWallpaper: false,
          allowedApps: [],
          wallpaperImage: null,
          ...opts.os,
        },
      },
    },
    lesson: opts.lesson
      ? {
          lessonId: LESSON_ID,
          version: opts.lesson.version ?? 1,
          hash: HASH(opts.lesson.hash ?? 'b'),
          document: { schemaVersion: 1, web: { mode: opts.lesson.mode, patterns: opts.lesson.patterns } },
          leaseSeconds: 120,
        }
      : null,
  };
}

export function overlayCommand(
  type: 'overlay.lock' | 'overlay.unlock' | 'message.show',
  sequence: string,
  payload: Record<string, unknown> = {},
): DeviceCommand {
  return {
    commandId: crypto.randomUUID(),
    sequence,
    targetDeviceId: DEVICE_ID,
    lessonId: LESSON_ID,
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    type,
    payload,
  };
}

const noContent = () => new Response(null, { status: 204 });

// Soxta hub: claim kalitni yozadi, qolgan yo'llar faqat shu kalit imzosi va o'suvchi timestamp bilan (aks holda 401).
// `key`ni boshqasiga almashtirish — shu machineId bilan boshqa profil claim qildi; `claimReject` — claim rad javobi.
export function fakeHub() {
  const hub = {
    key: null as string | null,
    claimReject: null as (() => Response) | null,
    lastTs: 0,
    down: false,
    lesson: null as HeartbeatLesson | null,
    // Darssiz admin kuzatuvi: heartbeat'ning yuqori darajadagi yo'riqnomasi.
    thumbnails: undefined as HeartbeatLesson['thumbnails'] | undefined,
    commands: [] as DeviceCommand[],
    receipts: [] as { commandId: string; status: string }[],
    capabilities: [] as unknown[],
    help: 0,
    // Qabul qilingan miniaturalar; `thumbnailStatus` — hub shu kod bilan rad etadi.
    frames: [] as { bytes: Uint8Array; contentType: string | undefined }[],
    thumbnailStatus: 204,
    // Siyosat: heartbeat ishorasi shundan olinadi; `null` — eski hub (ishora yo'q).
    policy: null as DevicePolicy | null,
    policyFetches: 0,
    policyReceipts: [] as Record<string, unknown>[],
    // Imzosi qabul qilingan so'rovlar: `METHOD /path`.
    accepted: [] as string[],
    handle: (req: HubRequest): Response => {
      if (hub.down) throw new TypeError('network');
      const { pathname } = new URL(req.url);
      if (pathname === '/api/v1/enrollments/claim') {
        if (hub.claimReject) return hub.claimReject();
        hub.key = bodyOf(req).publicKey as string;
        return claimed();
      }
      if (hub.key === null || !hubAccepts(req, hub.key, hub.lastTs)) {
        return json(401, { error: { code: 'unauthenticated' } });
      }
      hub.lastTs = Number(req.headers['x-ns-timestamp']);
      const route = `${req.method} ${pathname}`;
      hub.accepted.push(route);
      const receipt = /^\/api\/v1\/device\/commands\/([^/]+)\/receipt$/.exec(pathname);
      if (receipt) {
        hub.receipts.push({ commandId: receipt[1] ?? '', status: bodyOf(req).status as string });
        return noContent();
      }
      switch (route) {
        case 'POST /api/v1/device/heartbeat':
          return json(200, {
            heartbeatIntervalSeconds: 10,
            lesson: hub.lesson,
            thumbnails: hub.thumbnails ?? undefined,
            policy: hub.policy
              ? {
                  baseline: hub.policy.baseline.revision,
                  lesson: hub.policy.lesson
                    ? { lessonId: hub.policy.lesson.lessonId, version: hub.policy.lesson.version }
                    : null,
                }
              : undefined,
          });
        case 'GET /api/v1/device/policy':
          hub.policyFetches++;
          return json(200, hub.policy);
        case 'PUT /api/v1/device/policy/receipt':
          // Haqiqiy schema bilan: contract o'zgarsa test yiqiladi.
          hub.policyReceipts.push(policyReceiptSchema.parse(bodyOf(req)));
          return noContent();
        case 'GET /api/v1/device/commands': {
          // Natijasi (succeeded/failed) kelmagan buyruqlar qayta yetkaziladi.
          const done = new Set(hub.receipts.filter((r) => r.status !== 'acknowledged').map((r) => r.commandId));
          return json(200, { commands: hub.commands.filter((c) => !done.has(c.commandId)) });
        }
        case 'PUT /api/v1/device/capabilities':
          hub.capabilities.push(bodyOf(req));
          return noContent();
        case 'POST /api/v1/device/thumbnails':
          if (hub.thumbnailStatus !== 204) return json(hub.thumbnailStatus, { error: { code: 'conflict' } });
          hub.frames.push({ bytes: req.body, contentType: req.headers['content-type'] });
          return noContent();
        case 'POST /api/v1/device/help-request':
          if (!hub.lesson) return json(409, { error: { code: 'conflict' } });
          hub.help++;
          return json(200, {
            id: crypto.randomUUID(),
            lessonId: hub.lesson.id,
            deviceId: DEVICE_ID,
            raisedAt: new Date().toISOString(),
            clearedAt: null,
            clearReason: null,
          });
        default:
          return json(404, { error: { code: 'not_found' } });
      }
    },
  };
  return hub;
}

export interface FakeElement {
  textContent: string;
  disabled: boolean;
  addEventListener(type: string, fn: () => unknown): void;
  click(): unknown;
}

// Popup va blok sahifasi uchun minimal DOM: `getElementById` va `click` (handler natijasi qaytadi).
export function fakeDocument() {
  const elements = new Map<string, FakeElement>();
  const el = (id: string): FakeElement => {
    const found = elements.get(id);
    if (found) return found;
    const listeners = new Map<string, () => unknown>();
    const created: FakeElement = {
      textContent: '',
      disabled: false,
      addEventListener: (type, fn) => void listeners.set(type, fn),
      click: () => listeners.get('click')?.(),
    };
    elements.set(id, created);
    return created;
  };
  vi.stubGlobal('document', { title: '', getElementById: el });
  return { el };
}

// Soxta taymerlar ostida ham haqiqiy vaqt bilan kutish (WebCrypto thread pool'da ishlaydi).
const realSetTimeout = globalThis.setTimeout;
export const settle = (ms = 30) => new Promise<void>((resolve) => realSetTimeout(resolve, ms));

export async function until(check: () => boolean, what = 'condition', ms = 3_000): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await settle(2);
  }
}
