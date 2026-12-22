import { devicePolicySchema, type PolicyReceipt } from '@netschool/contracts';
import { expect } from 'vitest';
import { PolicyState } from '../../../../extensions/browser/src/state.ts';
import { ExtensionSync } from '../../../../extensions/browser/src/sync.ts';
import { PolicySync, type WebPolicyPush } from '../../../companion/src/core/policy-sync.ts';
import { deviceRequest } from '../support/device.ts';
import { endLesson, startLesson } from '../support/lesson.ts';
import { binary, classroom, migration } from './go-message-fixture.ts';

const run = migration.skipIf(!binary);

class MemKV {
  data: Record<string, unknown> = {};
  async get(k: string) {
    return this.data[k];
  }
  async set(k: string, v: unknown) {
    this.data[k] = v;
  }
  async remove(k: string) {
    delete this.data[k];
  }
}

// P2c zanjiri Go hub'ga qarshi: hub web siyosatini beradi (`GET /device/policy`, heartbeat ishorasi) -> Companion `PolicySync`
// -> brauzer kengaytmasi (`PolicyState` + `ExtensionSync`: DNR qoidalari) -> kengaytma tasdig'i -> Go'ga `PUT /device/policy/receipt`.
// Kengaytma va Companion kodi o'zgarmagan: ular faqat hub javoblarini iste'mol qiladi.
run(
  'the Companion and the browser extension apply the web policy served by the Go hub',
  async ({ hub: { nest, go } }) => {
    const { admin, teacher, room, siteId, enroll, stamp } = await classroom(nest);
    const pc = await enroll('ext-pc');
    const device = (method: string, path: string, body?: unknown) =>
      deviceRequest(go, pc.key, pc.id, method, path, body, stamp());

    const baseline = await go.request('PUT', `/api/v1/policies/baseline?siteId=${siteId}`, {
      cookie: admin,
      headers: { 'if-match': '0' },
      body: { schemaVersion: 1, web: { blocked: ['Game.com', 'https://x.org/'] }, browser: { managed: true } },
    });
    expect(baseline.status).toBe(201);
    const lessonId: string = (await startLesson(go as never, teacher, room)).json.id;
    const lessonPolicy = await go.request('PUT', `/api/v1/lessons/${lessonId}/policy`, {
      cookie: teacher,
      headers: { 'if-match': '0' },
      body: { schemaVersion: 1, web: { mode: 'allowlist', patterns: ['Docs.example.com'] } },
    });
    expect(lessonPolicy.status).toBe(201);

    const receipts: { receipt: PolicyReceipt; status: number }[] = [];
    const pushes: WebPolicyPush[] = [];
    const companion = new PolicySync({
      fetch: async () => {
        const res = await device('GET', '/api/v1/device/policy');
        expect(res.status).toBe(200);
        return devicePolicySchema.parse(res.json);
      },
      sendReceipt: async (receipt) => {
        const res = await device('PUT', '/api/v1/device/policy/receipt', receipt);
        receipts.push({ receipt, status: res.status });
      },
      store: { load: () => null, save: () => {} },
      clock: { nowMs: () => Date.now() },
      onChange: (push) => pushes.push(push),
    });
    const posted: { baselineHash: string | null; lessonHash: string | null; browser: 'chrome' | 'edge' }[] = [];
    let rules: { id: number }[] = [];
    const extension = new ExtensionSync({
      state: new PolicyState({ local: new MemKV(), session: new MemKV() }, () => Date.now()),
      dnr: {
        get: async () => rules,
        update: async (o) => {
          rules = (o.addRules as { id: number }[]) ?? [];
        },
      },
      post: (m) => posted.push(m as never),
      browser: 'chrome',
      version: '0.1.0',
    });
    // Companion -> kengaytma: har push helper'ning native host'i orqali `type: 'policy'` xabari bo'ladi.
    const deliver = async () => {
      const push = pushes.at(-1);
      expect(push).toBeDefined();
      await extension.onPolicy({ type: 'policy', ...(push as WebPolicyPush) });
      const ack = posted.at(-1);
      expect(ack).toBeDefined();
      companion.onExtensionReport({
        browser: 'chrome',
        extensionVersion: '0.1.0',
        baselineHash: ack?.baselineHash ?? null,
        lessonHash: ack?.lessonHash ?? null,
      });
      await companion.tick();
    };

    // Dars paytida: ishora heartbeat'dan, siyosat `GET /device/policy`dan; dars qatlami (ruxsat ro'yxati) bazaviyni bosadi.
    const during = await device('POST', '/api/v1/device/heartbeat', {});
    expect(during.json.policy).toEqual({ baseline: { org: 0, site: 1 }, lesson: { lessonId, version: 1 } });
    await companion.onHint(during.json.policy);
    await deliver();
    expect(pushes.at(-1)?.baseline?.blocked).toEqual(['game.com', 'x.org']);
    expect(pushes.at(-1)?.lesson?.web).toEqual({ mode: 'allowlist', patterns: ['docs.example.com'] });
    expect(rules.length).toBeGreaterThan(0);
    expect(extension.blocked('https://docs.example.com/page')).toBe(false);
    expect(extension.blocked('https://other.example.org/')).toBe(true);
    expect(receipts.map((r) => [r.receipt.layer, r.status])).toEqual(
      expect.arrayContaining([
        ['baseline', 204],
        ['lesson', 204],
      ]),
    );

    // Dars tugadi: ishorada dars yo'q, faqat bazaviy taqiq qoladi.
    expect((await endLesson(go as never, teacher, lessonId)).status).toBe(200);
    const after = await device('POST', '/api/v1/device/heartbeat', {});
    expect(after.json.policy).toEqual({ baseline: { org: 0, site: 1 }, lesson: null });
    await companion.onHint(after.json.policy);
    await deliver();
    expect(pushes.at(-1)?.lesson).toBeNull();
    expect(extension.blocked('https://game.com/a')).toBe(true);
    expect(extension.blocked('https://x.org/p')).toBe(true);
    expect(extension.blocked('https://other.example.org/')).toBe(false);

    // Go qabul qilgan tasdiq admin holatida ko'rinadi.
    const status = await go.request('GET', `/api/v1/policies/status?roomId=${room}`, { cookie: admin });
    expect(status.status).toBe(200);
    expect(JSON.stringify(status.json)).toContain('applied');
  },
);
