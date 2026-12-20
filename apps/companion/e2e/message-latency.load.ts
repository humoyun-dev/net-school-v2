// A03: bitta haqiqiy React paneli va ro‘yxatdan o‘tgan bitta Electron Companion. Faqat ajratilgan Xvfb.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { type Browser, chromium, type ElectronApplication, type Page } from 'playwright';
import { expect, test } from 'vitest';
import { PASSWORD } from '../../api/test/support/seed.ts';
import { createWorld, eventually, launch, requireIsolatedXvfb, T, type World, windowOf } from './harness.ts';

const pollMs = 10;
const sampleTimeoutMs = 10_000;
const quietMs = 1_000;
type Span = { lo: number; hi: number };
type Sample = { index: number; text: string; click: Span; teacherDomMs: number };
type Receipt = { status: string; observed: Span };
type RenderEvent = { text: string; kind: 'text' | 'frame'; localMs: number; visible: boolean };
type Arrival = { event: RenderEvent; observedAt: number };
type MessageWindow = { page: Page; text: string; dom?: Arrival; frame?: Arrival; offset?: Span };
const now = () => performance.now();

function sampleCount() {
  const n = Number(process.env.NETSCHOOL_A03_SAMPLES ?? 20);
  if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error('NETSCHOOL_A03_SAMPLES: 1–100.');
  return n;
}

// Chromium uchun haqiqiy serverAuth sertifikati. Faqat ochiq ildiz sertifikati klientlarga beriladi.
function labTls() {
  const dir = mkdtempSync(join(tmpdir(), 'ns-a03-tls-'));
  const openssl = (...args: string[]) =>
    execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    openssl(
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-sha256',
      '-days',
      '2',
      '-subj',
      '/CN=NetSchool private A03 lab',
      '-addext',
      'basicConstraints=critical,CA:TRUE,pathlen:0',
      '-addext',
      'keyUsage=critical,keyCertSign,cRLSign',
      '-keyout',
      'ca.key',
      '-out',
      'ca.pem',
    );
    openssl(
      'req',
      '-new',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-sha256',
      '-subj',
      '/CN=localhost',
      '-keyout',
      'server.key',
      '-out',
      'server.csr',
    );
    writeFileSync(
      join(dir, 'extensions.cnf'),
      [
        'basicConstraints=critical,CA:FALSE',
        'keyUsage=critical,digitalSignature,keyEncipherment',
        'extendedKeyUsage=serverAuth',
        'subjectAltName=DNS:localhost,IP:127.0.0.1',
        '',
      ].join('\n'),
    );
    openssl(
      'x509',
      '-req',
      '-sha256',
      '-days',
      '1',
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-in',
      'server.csr',
      '-extfile',
      'extensions.cnf',
      '-out',
      'server.pem',
    );
    openssl('verify', '-CAfile', 'ca.pem', '-verify_hostname', 'localhost', '-purpose', 'sslserver', 'server.pem');
    const ca = readFileSync(join(dir, 'ca.pem'), 'utf8');
    return {
      ca,
      cert: readFileSync(join(dir, 'server.pem'), 'utf8') + ca,
      key: readFileSync(join(dir, 'server.key'), 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function teacherBrowser(world: World) {
  const home = join(world.root, 'browser-home');
  const data = join(home, '.local/share');
  const nss = join(data, 'pki/nssdb');
  mkdirSync(nss, { recursive: true, mode: 0o700 });
  // Eski va yangi Chromium talqinlari ayni sinov omborini ishlatadi.
  symlinkSync(join(data, 'pki'), join(home, '.pki'));
  execFileSync('certutil', ['-N', '-d', `sql:${nss}`, '--empty-password']);
  execFileSync('certutil', [
    '-A',
    '-d',
    `sql:${nss}`,
    '-n',
    'A03 hub',
    '-t',
    'C,,',
    '-i',
    join(world.root, 'hub-ca.pem'),
  ]);
  return chromium.launch({
    headless: true,
    chromiumSandbox: true,
    env: { ...process.env, HOME: home, XDG_DATA_HOME: data, XDG_CONFIG_HOME: join(home, '.config') },
  });
}

// Turli rendererlarning performance.now() boshlanishi boshqa. Qisqa RPC orqali soat farqi oralig‘ini olamiz.
async function clockOffset(page: Page): Promise<Span> {
  let best = { lo: -Infinity, hi: Infinity };
  for (let i = 0; i < 4; i++) {
    const before = now();
    const local = await page.evaluate(() => performance.now());
    const after = now();
    // Chromium taymerining aniqligini yaxlitlash uchun har tomonga 1 ms qo‘shiladi.
    const span = { lo: before - local - 1, hi: after - local + 1 };
    if (span.hi - span.lo < best.hi - best.lo) best = span;
  }
  return best;
}

async function observeWindows(electron: ElectronApplication, prefix: string) {
  const windows = new Map<Page, MessageWindow>();
  const context = electron.context();
  await context.exposeBinding('a03Observed', ({ page }, event: RenderEvent) => {
    if (!page.url().endsWith('/message.html') || !event.text.startsWith(prefix)) return;
    const win = windows.get(page) ?? { page, text: event.text };
    const arrival = { event, observedAt: now() };
    if (event.kind === 'text') win.dom ??= arrival;
    else win.frame ??= arrival;
    windows.set(page, win);
  });
  await context.addInitScript(() => {
    if (!location.pathname.endsWith('/message.html')) return;
    const emit = (window as unknown as { a03Observed(e: RenderEvent): Promise<void> }).a03Observed;
    const observer = new MutationObserver(() => {
      const node = document.querySelector<HTMLElement>('#root .text');
      if (!node?.textContent) return;
      observer.disconnect();
      const text = node.textContent;
      void emit({ kind: 'text', text, localMs: performance.now(), visible: document.visibilityState === 'visible' });
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const rect = node.getBoundingClientRect();
          // biome-ignore lint/performance/useDomNodeTextContent: aynan joylashuv hisoblangandan keyingi matn tekshiriladi.
          if (!node.isConnected || node.innerText !== text || rect.width <= 0 || rect.height <= 0) return;
          void emit({
            kind: 'frame',
            text,
            localMs: performance.now(),
            visible: document.visibilityState === 'visible',
          });
        });
      });
    });
    observer.observe(document, { subtree: true, childList: true, characterData: true });
  });
  return windows;
}

function observeDb(world: World) {
  const commandIds = new Map<string, string[]>();
  const receipts = new Map<string, Map<string, Receipt>>();
  let running = true;
  let error: unknown;
  let lastQueryStart = now();
  let maxPollGapMs = 0;
  let pollCount = 0;
  const done = (async () => {
    while (running) {
      const commands = await world.app.db.db.query.commands.findMany({
        columns: { id: true, payload: true },
        where: (c, { and, eq }) => and(eq(c.lessonId, world.lessonId), eq(c.type, 'message.show')),
      });
      for (const command of commands) {
        const text = (command.payload as { text: string }).text;
        const ids = commandIds.get(text) ?? [];
        if (!ids.includes(command.id)) ids.push(command.id);
        commandIds.set(text, ids);
      }
      const start = now();
      const rows = await world.app.db.db.query.commandReceipts.findMany({
        columns: { id: true, status: true, commandId: true },
        where: (r, { eq }) => eq(r.deviceId, world.deviceId),
      });
      const end = now();
      maxPollGapMs = Math.max(maxPollGapMs, end - lastQueryStart);
      for (const row of rows) {
        const group = receipts.get(row.commandId) ?? new Map<string, Receipt>();
        // Avvalgi SELECT boshlanganda hali ko‘rinmagan, hozirgi SELECT qaytganda commit qilingan.
        if (!group.has(row.id)) group.set(row.id, { status: row.status, observed: { lo: lastQueryStart, hi: end } });
        receipts.set(row.commandId, group);
      }
      lastQueryStart = start;
      pollCount++;
      if (running) await sleep(pollMs);
    }
  })().catch((cause: unknown) => {
    error = cause;
  });
  return {
    commandIds,
    receipts,
    check() {
      if (error) throw error;
    },
    stats: () => ({ pollCount, maxPollGapMs }),
    async stop() {
      running = false;
      await done;
    },
  };
}

function arrivalSpan(arrival: Arrival | undefined, offset: Span | undefined, click: Span): Span | null {
  if (!arrival) return null;
  // Oyna namuna olinmasdan yopilgan bo‘lsa ham kuzatilgan yuqori chegarani saqlaymiz.
  return {
    lo: offset ? Math.max(click.lo, arrival.event.localMs + offset.lo) : click.lo,
    hi: offset ? Math.min(arrival.observedAt, arrival.event.localMs + offset.hi) : arrival.observedAt,
  };
}

function latency(click: Span, event: Span | undefined | null) {
  return event ? { lo: Math.max(0, event.lo - click.hi), hi: Math.max(0, event.hi - click.lo) } : null;
}

function stats(values: (Span | null)[]) {
  const upper = values.flatMap((v) => (v ? [v.hi] : [])).sort((a, b) => a - b);
  const percentile = (p: number) => upper[Math.ceil(upper.length * p) - 1] ?? null;
  return { n: upper.length, p50: percentile(0.5), p95: percentile(0.95), max: upper.at(-1) ?? null };
}

test.skipIf(process.env.NETSCHOOL_A03_MESSAGE_LATENCY !== '1')(
  'A03 teacher click to Companion message',
  async () => {
    requireIsolatedXvfb();
    const count = sampleCount();
    const visible = process.env.NETSCHOOL_A03_VISIBLE === '1';
    const world = await createWorld({
      teacherOwned: true,
      tls: labTls(),
      webDistDir: join(import.meta.dirname, '../../web/dist'),
    });
    let electron: ElectronApplication | undefined;
    let browser: Browser | undefined;
    let db: ReturnType<typeof observeDb> | undefined;
    try {
      electron = await launch(world, [], { isolatedXvfb: true, visibleInXvfb: visible });
      const status = await windowOf(electron, 'status.html');
      await eventually(async () => (await status.textContent('#root'))?.includes(T.hubOnline));
      await eventually(async () => {
        const devices = (
          await world.app.request('GET', `/api/v1/sites/${world.siteId}/devices`, { cookie: world.admin })
        ).json;
        return JSON.stringify(devices).includes('classroom.message');
      });

      const prefix = `A03-${randomUUID()}-`;
      const windows = await observeWindows(electron, prefix);
      browser = await teacherBrowser(world);
      const panel = await browser.newPage({ locale: 'uz-UZ' });
      await panel.goto(`${world.app.origin}/login`);
      await panel.getByLabel('Login').fill('teacher1');
      await panel.getByLabel('Parol').fill(PASSWORD);
      await panel.getByRole('button', { name: 'Kirish' }).click();
      await panel.getByRole('main').getByRole('link', { name: '101' }).click();
      db = observeDb(world);
      const samples: Sample[] = [];
      const observers = db;
      for (let index = 1; index <= count; index++) {
        const text = prefix + index;
        await panel.getByLabel('Xabar matni').fill(text);
        const button = panel.getByRole('button', { name: 'Xabar yuborish' });
        await expect.poll(() => button.isEnabled()).toBe(true);
        const offset = await clockOffset(panel);
        const before = now();
        const teacherDomMs = await button.evaluate((el) => {
          let at: number | null = null;
          el.addEventListener(
            'click',
            () => {
              at = performance.now();
            },
            { once: true, capture: true },
          );
          (el as HTMLButtonElement).click();
          if (at === null) throw new Error('Click hodisasi kuzatilmadi.');
          return at as number;
        });
        const click = { lo: Math.max(before, teacherDomMs + offset.lo), hi: Math.min(now(), teacherDomMs + offset.hi) };
        samples.push({ index, text, teacherDomMs, click });
        const deadline = click.hi + sampleTimeoutMs;
        while (now() < deadline) {
          observers.check();
          const id = observers.commandIds.get(text)?.[0];
          const receipts = id ? [...(observers.receipts.get(id)?.values() ?? [])] : [];
          const matches = [...windows.values()].filter((w) => w.text === text);
          if (
            matches.some((w) => w.frame) &&
            receipts.some((r) => r.status === 'acknowledged') &&
            receipts.some((r) => r.status === 'succeeded' || r.status === 'failed')
          )
            break;
          await sleep(pollMs);
        }
        for (const win of windows.values()) {
          if (win.text !== text || win.page.isClosed()) continue;
          win.offset = await clockOffset(win.page);
          await win.page.getByRole('button', { name: T.messageOk }).evaluate((el) => (el as HTMLButtonElement).click());
        }
      }
      // Oxirgi namunalarning kechikkan nusxalari uchun kuzatishni darhol yopmaymiz.
      await sleep(quietMs);
      await observers.stop();
      observers.check();
      const rows = samples.map(({ text, index, teacherDomMs, click }) => {
        const ids = observers.commandIds.get(text) ?? [];
        const receipts = ids.flatMap((id) => [...(observers.receipts.get(id)?.values() ?? [])]);
        const ack = receipts.filter((r) => r.status === 'acknowledged');
        const terminal = receipts.filter((r) => r.status === 'succeeded' || r.status === 'failed');
        const matched = [...windows.values()].filter((w) => w.text === text);
        const first = matched[0];
        return {
          index,
          commandId: ids[0] ?? null,
          commandIds: ids,
          teacherDomMs,
          click,
          ackMs: latency(click, ack[0]?.observed),
          terminalMs: latency(click, terminal[0]?.observed),
          terminalStatus: terminal[0]?.status ?? null,
          textMs: latency(click, arrivalSpan(first?.dom, first?.offset, click)),
          frameMs: latency(click, arrivalSpan(first?.frame, first?.offset, click)),
          frameVisible: first?.frame?.event.visible ?? null,
          counts: {
            commands: ids.length,
            acknowledged: ack.length,
            terminal: terminal.length,
            windows: matched.length,
          },
        };
      });
      const duplicate = (key: keyof (typeof rows)[number]['counts']) =>
        rows.reduce((n, r) => n + Math.max(0, r.counts[key] - 1), 0);
      const lost = {
        command: rows.filter((r) => !r.commandId).length,
        acknowledged: rows.filter((r) => !r.ackMs).length,
        terminal: rows.filter((r) => !r.terminalMs).length,
        text: rows.filter((r) => !r.textMs).length,
        frame: rows.filter((r) => !r.frameMs).length,
      };
      const duplicates = {
        commands: duplicate('commands'),
        acknowledged: duplicate('acknowledged'),
        terminal: duplicate('terminal'),
        windows: duplicate('windows'),
      };
      console.log(
        'A03_MESSAGE_LATENCY ' +
          JSON.stringify({
            samples: count,
            devices: 1,
            db: world.app.db.driver,
            visible,
            pollMs,
            sampleTimeoutMs,
            quietMs,
            ...observers.stats(),
            clock: 'runner performance.now() ms; renderer offsets bracketed by fastest of 4 round trips +/- 1 ms',
            start: 'HTMLButtonElement.click() capture listener in real React send form',
            receipts:
              'first SELECT seeing persisted per-device receipt; previous SELECT start to positive SELECT return',
            text: 'MutationObserver on exact synthetic message text in message.html',
            frame: 'same connected text with layout at second requestAnimationFrame; no physical scanout measurement',
            percentiles: 'nearest rank of observed upper latency bounds in ms, missing endpoints excluded',
            summary: {
              ackMs: stats(rows.map((r) => r.ackMs)),
              terminalMs: stats(rows.map((r) => r.terminalMs)),
              textMs: stats(rows.map((r) => r.textMs)),
              frameMs: stats(rows.map((r) => r.frameMs)),
            },
            lost,
            duplicates,
            rows,
          }),
      );
      expect(Object.values(lost)).toEqual([0, 0, 0, 0, 0]);
      expect(Object.values(duplicates)).toEqual([0, 0, 0, 0]);
      expect(rows.every((r) => r.terminalStatus === 'succeeded' && (!visible || r.frameVisible))).toBe(true);
    } finally {
      await db?.stop();
      await electron?.close().catch(() => {});
      await browser?.close().catch(() => {});
      await world.app.close();
      rmSync(world.root, { recursive: true, force: true });
    }
  },
  120_000 + sampleCount() * (sampleTimeoutMs + 5_000),
);
