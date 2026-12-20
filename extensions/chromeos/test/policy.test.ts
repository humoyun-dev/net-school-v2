import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { toDnrRules } from '../../browser/src/rules.ts';
import { CONFIG, devicePolicy, fakeHub, install, json, lesson, must, settle, until } from './fakes.ts';

const T = 1_800_000_000_000;
const BLOCKED = ['bad.example', '*.evil.example', 'games.example/play'];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T });
});

afterEach(async () => {
  await until(() => vi.getTimerCount() > 0, 'drain', 300).catch(() => undefined);
  await settle();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

const wake = () => import('../src/background.ts');

function setup(policy: ReturnType<typeof devicePolicy> | null = devicePolicy({ blocked: BLOCKED })) {
  const hub = fakeHub();
  hub.policy = policy;
  const fx = install({ managed: CONFIG, hub: hub.handle });
  const beats = () => hub.accepted.filter((r) => r === 'POST /api/v1/device/heartbeat').length;
  return { hub, fx, beats, dnr: fx.chrome.declarativeNetRequest };
}

// Receipt'lar heartbeat tugamasdan keladi: settle bo'lmasa test taymerni siklning keyingi taymeri qo'yilmasdan suradi.
const receipts = async (hub: ReturnType<typeof fakeHub>, n = 1) => {
  await until(() => hub.policyReceipts.length >= n, `${n} policy receipts`);
  await settle();
};

// Qoida id'lari (kengaytma o'zi surgan diapazonda), P2c `toDnrRules` bilan bir xil sonda.
const ids = (rules: { id: number }[]) => rules.map((r) => r.id);

describe('web policy', () => {
  test('applies hub web rules as dynamic DNR rules and reports applied after reading them back', async () => {
    const { hub, dnr } = setup();
    await wake();
    await receipts(hub);

    const expected = toDnrRules({ block: [...BLOCKED].sort(), allowOnly: null });
    expect(dnr.dynamic.rules).toHaveLength(expected.length);
    expect(dnr.dynamic.rules.filter((r) => r.action.type === 'redirect')).not.toHaveLength(0);
    for (const r of dnr.dynamic.rules.filter((r) => r.action.type === 'redirect')) {
      expect(r.action.redirect?.extensionPath).toBe('/blocked.html');
    }
    expect(hub.policyFetches).toBe(1);
    expect(hub.policyReceipts[0]).toEqual({
      layer: 'baseline',
      revision: { org: 1, site: 0 },
      hash: 'a'.repeat(64),
      rules: { 'web.blocked': { state: 'applied' } },
    });
  });

  test('does not report applied when the rules are not there after writing', async () => {
    const { hub, dnr } = setup();
    dnr.dynamic.silentDrop = true;
    await wake();
    await receipts(hub);

    expect(hub.policyReceipts[0]?.rules).toEqual({ 'web.blocked': { state: 'failed', code: 'not_applied' } });
  });

  test('browser and os items are reported unsupported', async () => {
    const { hub } = setup(
      devicePolicy({
        blocked: BLOCKED,
        browser: { incognito: 'disabled', devTools: 'disabled' },
        os: {
          standardUser: true,
          blockAppInstall: true,
          allowedApps: [
            { name: 'Telegram', publisher: 'O=TELEGRAM FZ-LLC, L=DUBAI, C=AE', product: 'TELEGRAM DESKTOP' },
          ],
        },
      }),
    );
    await wake();
    await receipts(hub);

    const unsupported = { state: 'unsupported', code: 'chromeos' };
    expect(must(hub.policyReceipts[0], 'receipt').rules).toEqual({
      'web.blocked': { state: 'applied' },
      'browser.incognito': unsupported,
      'browser.devTools': unsupported,
      'os.standardUser': unsupported,
      'os.blockAppInstall': unsupported,
    });
  });

  test('rule ids never collide with the lock redirect', async () => {
    const { hub, dnr, beats } = setup();
    hub.lesson = lesson({ locked: true, sequence: '1' });
    await wake();
    await receipts(hub);
    await until(() => dnr.session.length === 1, 'lock rule');

    const lockIds = ids(dnr.session);
    expect(dnr.dynamic.rules.length).toBeGreaterThan(0);
    expect(ids(dnr.dynamic.rules).filter((id) => lockIds.includes(id))).toEqual([]);
    const lockPriority = must(dnr.session[0]?.priority, 'lock priority');
    expect(Math.max(...dnr.dynamic.rules.map((r) => r.priority ?? 0))).toBeLessThan(lockPriority);

    // Siyosat blok faol paytida o'zgaradi: faqat o'z diapazonimiz almashadi, blok qoidasi tegilmaydi.
    const before = beats();
    hub.policy = devicePolicy({ blocked: ['other.example'], revision: { org: 2, site: 0 }, hash: 'c' });
    vi.advanceTimersByTime(10_000);
    await receipts(hub, 2);
    expect(beats()).toBeGreaterThan(before);
    expect(ids(dnr.session)).toEqual(lockIds);
    expect(dnr.dynamic.rules).toHaveLength(toDnrRules({ block: ['other.example'], allowOnly: null }).length);
  });

  test('a worker restart keeps the rules and does not rewrite them for the same revision', async () => {
    const { hub, fx, beats, dnr } = setup();
    await wake();
    await receipts(hub);
    const rules = structuredClone(dnr.dynamic.rules);
    expect(dnr.dynamic.updates).toBe(1);

    fx.restartWorker();
    await wake();
    await until(() => beats() === 2, 'heartbeat after restart');
    await settle();

    expect(dnr.dynamic.updates).toBe(1);
    expect(dnr.dynamic.rules).toEqual(rules);
    expect(hub.policyFetches).toBe(1);
  });

  test.each(['hub', 'device', 'site', 'legacy', 'claim'])(
    'drops old DNR rules and receipts across a %s change',
    async (change) => {
      const { hub, fx, dnr, beats } = setup();
      await wake();
      await receipts(hub);
      const rule = must(dnr.dynamic.rules[0], 'old policy rule');
      const unrelated = { ...rule, id: 42 };
      dnr.dynamic.rules.push(unrelated);
      if (change === 'hub') fx.chrome.storage.managed.data.hubOrigin = 'https://new.school.example';
      if (change === 'claim') delete fx.local.enrollment;
      if (change === 'legacy') delete fx.local.policyOwner;
      if (change === 'site' || change === 'device') {
        const enrollment = fx.local.enrollment as { hubOrigin: string; siteId: string; deviceId: string };
        const old = { ...enrollment, [change === 'site' ? 'siteId' : 'deviceId']: crypto.randomUUID() };
        fx.local.policyOwner = `${old.hubOrigin}/${old.siteId}/${old.deviceId}`;
      }
      const previous = hub.policy;
      hub.policy = null;
      vi.advanceTimersByTime(10_000);
      await until(() => beats() === 2, 'heartbeat without policy');
      await settle();
      expect(dnr.dynamic.rules).toEqual([unrelated]);
      expect(fx.local).not.toHaveProperty('policyApplied');
      expect(fx.local).not.toHaveProperty('policySent');
      expect(fx.local).not.toHaveProperty('policy');

      hub.policy = previous;
      vi.advanceTimersByTime(10_000);
      await receipts(hub, 2);
      expect(hub.policyFetches).toBe(2);
      expect(hub.policyReceipts[1]).toEqual(hub.policyReceipts[0]);
      expect(dnr.dynamic.rules).toContainEqual(rule);
    },
  );

  test('rewrites the rules when the browser lost them', async () => {
    const { hub, fx, beats, dnr } = setup();
    await wake();
    await receipts(hub);

    dnr.dynamic.rules = [];
    fx.restartWorker();
    await wake();
    await until(() => beats() === 2, 'heartbeat after restart');
    await until(() => dnr.dynamic.rules.length > 0, 'rules restored');
    expect(dnr.dynamic.updates).toBe(2);
  });

  test('too many patterns is a failed receipt, not a crash', async () => {
    const many = Array.from({ length: 200 }, (_, i) => `site${i}.example`);
    const { hub, dnr, beats } = setup(devicePolicy({ blocked: many }));
    dnr.dynamic.limit = 10;
    await wake();
    await receipts(hub);

    expect(hub.policyReceipts[0]?.rules).toEqual({ 'web.blocked': { state: 'failed', code: 'dnr_rejected' } });
    expect(dnr.dynamic.rules).toEqual([]);
    // Sikl davom etadi.
    vi.advanceTimersByTime(10_000);
    await until(() => beats() === 2, 'next heartbeat');
  });

  test('a lesson allowlist is enforced and removed when the hub stops sending it', async () => {
    const { hub, dnr } = setup(
      devicePolicy({ blocked: ['bad.example'], lesson: { mode: 'allowlist', patterns: ['ok.example'] } }),
    );
    await wake();
    await receipts(hub, 2);

    expect(dnr.dynamic.rules.some((r) => r.condition.urlFilter === '|http')).toBe(true);
    const lessonReceipt = must(
      hub.policyReceipts.find((r) => r.layer === 'lesson'),
      'lesson receipt',
    );
    expect(lessonReceipt.rules).toEqual({ 'web.lesson': { state: 'applied' } });

    hub.policy = devicePolicy({ blocked: ['bad.example'] });
    vi.advanceTimersByTime(10_000);
    await until(() => !dnr.dynamic.rules.some((r) => r.condition.urlFilter === '|http'), 'allowlist removed');
    expect(dnr.dynamic.rules).toHaveLength(toDnrRules({ block: ['bad.example'], allowOnly: null }).length);
  });

  test('an expired lesson lease falls back to the baseline while the hub is unreachable', async () => {
    const { hub, dnr } = setup(
      devicePolicy({ blocked: ['bad.example'], lesson: { mode: 'allowlist', patterns: ['ok.example'] } }),
    );
    await wake();
    await receipts(hub, 2);
    expect(dnr.dynamic.rules.some((r) => r.condition.urlFilter === '|http')).toBe(true);

    hub.down = true;
    vi.setSystemTime(T + 121_000);
    vi.advanceTimersByTime(10_000);
    await until(() => !dnr.dynamic.rules.some((r) => r.condition.urlFilter === '|http'), 'lease expiry');
  });

  test('a rejected lesson update drops the stale allowlist but keeps the school blocklist', async () => {
    const { hub, dnr, beats } = setup(
      devicePolicy({ blocked: ['bad.example'], lesson: { mode: 'allowlist', patterns: ['ok.example'] } }),
    );
    await wake();
    await receipts(hub, 2);
    expect(dnr.dynamic.rules.some((r) => r.condition.urlFilter === '|http')).toBe(true);

    // Yangi dars versiyasi brauzer limitidan oshadi: yangilash rad etiladi, eski allowlist qolmasligi kerak,
    // maktab blok ro'yxati esa joyida turishi kerak (ADR 0015).
    const many = Array.from({ length: 200 }, (_, i) => `ok${i}.example`);
    dnr.dynamic.limit = 10;
    hub.policy = devicePolicy({
      blocked: ['bad.example'],
      lesson: { mode: 'allowlist', patterns: many, version: 2, hash: 'd' },
    });
    vi.advanceTimersByTime(10_000);
    await until(() => hub.policyReceipts.some((r) => r.layer === 'lesson' && r.version === 2), 'v2 lesson receipt');

    expect(dnr.dynamic.rules).toHaveLength(toDnrRules({ block: ['bad.example'], allowOnly: null }).length);
    expect(dnr.dynamic.rules.some((r) => r.condition.urlFilter === '|http')).toBe(false);
    const last = (layer: string) =>
      must(hub.policyReceipts.filter((r) => r.layer === layer).at(-1), `${layer} receipt`);
    expect(last('lesson').rules).toEqual({ 'web.lesson': { state: 'failed', code: 'dnr_rejected' } });
    expect(last('baseline').rules).toEqual({ 'web.blocked': { state: 'applied' } });
    const attempts = beats();
    const writes = dnr.dynamic.updates;
    vi.advanceTimersByTime(10_000);
    await until(() => beats() > attempts, 'next heartbeat');
    await settle();
    // Bir xil rad har heartbeat'da qayta urinilmaydi.
    expect(dnr.dynamic.updates).toBe(writes);
    expect(dnr.dynamic.rules).toHaveLength(toDnrRules({ block: ['bad.example'], allowOnly: null }).length);
  });

  test('when even the baseline is rejected the own rules are cleared and both layers report failed', async () => {
    const many = Array.from({ length: 200 }, (_, i) => `site${i}.example`);
    const { hub, dnr } = setup(
      devicePolicy({ blocked: many, lesson: { mode: 'allowlist', patterns: ['ok.example'] } }),
    );
    dnr.dynamic.limit = 10;
    await wake();
    await receipts(hub, 2);

    expect(dnr.dynamic.rules).toEqual([]);
    const failed = { state: 'failed', code: 'dnr_rejected' };
    expect(
      must(
        hub.policyReceipts.find((r) => r.layer === 'baseline'),
        'baseline receipt',
      ).rules,
    ).toEqual({ 'web.blocked': failed });
    expect(
      must(
        hub.policyReceipts.find((r) => r.layer === 'lesson'),
        'lesson receipt',
      ).rules,
    ).toEqual({ 'web.lesson': failed });
  });

  test('a lesson lease expires even when the loop is backing off after a 401', async () => {
    const { hub, fx, dnr, beats } = setup(
      devicePolicy({ blocked: ['bad.example'], lesson: { mode: 'allowlist', patterns: ['ok.example'] } }),
    );
    await wake();
    await receipts(hub, 2);

    // Hub bu kalitni tanimaydi: heartbeat 401 -> rekey, sikl kutish rejimida (taymer yo'q, alarm uyg'otadi).
    hub.key = 'other-key';
    const before = beats();
    vi.advanceTimersByTime(10_000);
    // `backoff()` rekey'ni `clearState('enrollment')`dan oldin yozadi: sikl to'liq tugagach tekshiramiz.
    await until(() => 'rekey' in fx.local && !('enrollment' in fx.local), 'rekey backoff');
    await settle();
    expect(beats()).toBe(before);
    expect(dnr.dynamic.rules.some((r) => r.condition.urlFilter === '|http')).toBe(true);

    // Qayta claim ham rad etiladi: sikl heartbeat'siz kutishda qoladi.
    hub.claimReject = () => json(403, { error: { code: 'forbidden' } });
    vi.setSystemTime(T + 121_000);
    fx.chrome.alarms.fire('netschool-policy-lease');
    await until(() => !dnr.dynamic.rules.some((r) => r.condition.urlFilter === '|http'), 'lease expiry');
    expect(dnr.dynamic.rules).toHaveLength(toDnrRules({ block: ['bad.example'], allowOnly: null }).length);
  });
});
