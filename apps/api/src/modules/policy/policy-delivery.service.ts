import { Inject, Injectable } from '@nestjs/common';
import type {
  BaselineRevision,
  DeviceApps,
  DevicePolicy,
  HelperPolicy,
  PolicyHint,
  PolicyReceipt,
  PolicyStatus,
} from '@netschool/contracts';
import {
  activeRules,
  type EffectiveBaseline,
  type LessonDocument,
  type PolicyReporter,
  type RuleKey,
  type RuleState,
  receiptStatus,
} from '@netschool/domain';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { Access } from '../../common/access.ts';
import { CLOCK, type Clock } from '../../common/clock.ts';
import { isUuid } from '../../common/db-errors.ts';
import { ApiError } from '../../common/errors.ts';
import type { RequestContext } from '../../common/request-context.ts';
import { API_CONFIG, type ApiConfig } from '../../config/config.ts';
import { DB, type Db } from '../../db/client.ts';
import {
  deviceApps,
  deviceCapabilities,
  devices,
  lessonDevices,
  lessons,
  policyAssignments,
  policyReceipts,
  rooms,
} from '../../db/schema.ts';
import { AuditWriter } from '../audit/audit.writer.ts';
import { PolicyService } from './policy.service.ts';
import { remainingSeconds, suspensionsOf } from './suspension.service.ts';

// Qurilma (Companion/Helper) identifikatsiyasi — imzo guard'idan; hech qachon so'rov maydonidan emas.
export interface PolicyDevice {
  id: string;
  organizationId: string;
  siteId: string;
}

// Spec §10: dars qatlami lease'i overlay bilan bir xil.
export const LESSON_POLICY_LEASE_SECONDS = 120;
// Shundan eski receipt holatni tasdiqlamaydi (Helper o'zgarmagan receipt'ni har 300 s, Companion har 60 s yuboradi).
export const RECEIPT_STALE_MS = 15 * 60_000;

type LayerStatus = 'applied' | 'partial' | 'failed' | 'pending';
type ReceiptRow = typeof policyReceipts.$inferSelect;
type Rules = Partial<Record<RuleKey, { state: 'applied' | 'failed' | 'unsupported'; code?: string }>>;

// Qurilmada OS helper bo'lishi mumkin emas (ChromeOS kengaytmasi: brauzer/OS qoidalarini Google Admin boshqaradi):
// capability hisobotida `os: chromeos` yoki `os.restrictions` `unsupported`. Hisobot yo'q — helper bor deb hisoblanadi.
function helperless(report: unknown): boolean {
  const r = report as { os?: string; capabilities?: Record<string, { state?: string }> } | undefined;
  return r?.os === 'chromeos' || r?.capabilities?.['os.restrictions']?.state === 'unsupported';
}

// Helper kutiladigan qoidalarni helper'siz qurilmada Companion receipt'i hal qiladi (kengaytma ularni halol
// `unsupported` deb yuboradi); `unsupported` qo'llangan hisoblanmaydi (receiptStatus), lekin `pending` ham emas.
function expectedRules(
  layer: 'baseline' | 'lesson',
  doc: EffectiveBaseline | LessonDocument,
  reporter: PolicyReporter,
  noHelper: boolean,
): RuleKey[] {
  if (!noHelper) return activeRules(layer, doc, reporter);
  return reporter === 'helper' ? [] : [...activeRules(layer, doc, 'companion'), ...activeRules(layer, doc, 'helper')];
}

const WORST: LayerStatus[] = ['failed', 'partial', 'pending', 'applied'];
const worst = (list: LayerStatus[]): LayerStatus => WORST.find((s) => list.includes(s)) ?? 'applied';

// Bazaviy revision orqaga ketmaydi: har komponent alohida monoton.
const olderBaseline = (next: BaselineRevision, stored: BaselineRevision) =>
  next.org < stored.org || next.site < stored.site;

@Injectable()
export class PolicyDeliveryService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly now: Clock,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(Access) private readonly access: Access,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(PolicyService) private readonly policies: PolicyService,
  ) {}

  // Faqat versiya raqamlari (hujjatsiz): heartbeat va lock-state har 5–10 s chaqiradi.
  async baselineRevision(organizationId: string, siteId: string): Promise<BaselineRevision> {
    const rows = await this.db
      .select({ siteId: policyAssignments.siteId, version: policyAssignments.version })
      .from(policyAssignments)
      .where(
        and(
          eq(policyAssignments.organizationId, organizationId),
          eq(policyAssignments.layer, 'baseline'),
          isNull(policyAssignments.lessonId),
        ),
      );
    return {
      org: rows.find((r) => r.siteId === null)?.version ?? 0,
      site: rows.find((r) => r.siteId === siteId)?.version ?? 0,
    };
  }

  async hintOf(device: PolicyDevice, lessonId: string | null): Promise<PolicyHint> {
    const baseline = await this.baselineRevision(device.organizationId, device.siteId);
    const lesson = lessonId ? await this.policies.lessonLayerOf(device.organizationId, device.siteId, lessonId) : null;
    return { baseline, lesson: lesson && lessonId ? { lessonId, version: lesson.version } : null };
  }

  async devicePolicy(device: PolicyDevice): Promise<DevicePolicy> {
    const baseline = await this.policies.effectiveBaseline(device.organizationId, device.siteId);
    return { baseline, lesson: await this.#lessonPolicyOf(device) };
  }

  async #lessonPolicyOf(device: PolicyDevice): Promise<DevicePolicy['lesson']> {
    const lessonId = await this.#activeLessonOf(device.id);
    const layer = lessonId ? await this.policies.lessonLayerOf(device.organizationId, device.siteId, lessonId) : null;
    return layer && lessonId
      ? {
          lessonId,
          version: layer.version,
          hash: layer.contentHash,
          document: layer.document,
          leaseSeconds: LESSON_POLICY_LEASE_SECONDS,
        }
      : null;
  }

  async helperPolicy(device: PolicyDevice): Promise<HelperPolicy> {
    const baseline = await this.policies.effectiveBaseline(device.organizationId, device.siteId);
    const now = this.now();
    const suspension = (await suspensionsOf(this.db, [device.id], now)).get(device.id);
    return {
      baseline,
      extensions: this.config.extensionIds ?? { chrome: null, edge: null },
      appBlockSuspension: suspension
        ? { id: suspension.id, remainingSeconds: remainingSeconds(suspension.endsAt, now) }
        : null,
      lesson: await this.#lessonPolicyOf(device),
    };
  }

  // Receipt saqlanadi (xabar beruvchi bo'yicha alohida); eski versiya natijasi yangisini bosmaydi.
  // Faqat oxirgi ro'yxat saqlanadi, audit yozilmaydi (helper status kabi).
  async recordApps(device: PolicyDevice, { apps }: DeviceApps): Promise<void> {
    const values = { apps, reportedAt: new Date(this.now()) };
    await this.db
      .insert(deviceApps)
      .values({ deviceId: device.id, organizationId: device.organizationId, ...values })
      .onConflictDoUpdate({ target: deviceApps.deviceId, set: values });
  }

  async recordReceipt(
    device: PolicyDevice,
    reporter: PolicyReporter,
    receipt: PolicyReceipt,
    correlationId: string,
  ): Promise<void> {
    const applied =
      receipt.layer === 'baseline' ? receipt.revision : { lessonId: receipt.lessonId, version: receipt.version };
    const at = new Date(this.now());
    await this.db.transaction(async (tx) => {
      const key = and(
        eq(policyReceipts.deviceId, device.id),
        eq(policyReceipts.layer, receipt.layer),
        eq(policyReceipts.reporter, reporter),
      );
      const [stored] = await tx.select().from(policyReceipts).where(key).for('update');
      if (stored && this.#isOlder(receipt, stored)) return;
      const values = {
        applied,
        contentHash: receipt.hash,
        rules: receipt.rules,
        repaired: receipt.layer === 'baseline' ? (receipt.repaired ?? []) : [],
        reportedAt: at,
      };
      if (stored) await tx.update(policyReceipts).set(values).where(key);
      else
        await tx.insert(policyReceipts).values({
          organizationId: device.organizationId,
          siteId: device.siteId,
          deviceId: device.id,
          layer: receipt.layer,
          reporter,
          ...values,
        });
      if (receipt.layer === 'baseline' && receipt.repaired && receipt.repaired.length > 0) {
        await this.audit.write(
          tx,
          {
            organizationId: device.organizationId,
            siteId: device.siteId,
            actorUserId: null,
            action: 'policy.drift_repaired',
            targetType: 'device',
            targetId: device.id,
            result: 'succeeded',
            details: { reporter, rules: receipt.repaired, revision: receipt.revision },
          },
          correlationId,
        );
      }
    });
  }

  // Panel: xona yoki site qurilmalari bo'yicha desired/applied (spec §8: "30 tadan 29" umumlashtirilmaydi).
  async status(ctx: RequestContext, query: { roomId: string | null; siteId: string | null }): Promise<PolicyStatus> {
    const actor = this.access.actor(ctx);
    const target = await this.#statusTarget(ctx, actor.organizationId, query);
    const rows = await this.db
      .select({ id: devices.id, siteId: devices.siteId })
      .from(devices)
      .where(
        and(
          eq(devices.organizationId, actor.organizationId),
          eq(devices.siteId, target.siteId),
          target.roomId ? eq(devices.roomId, target.roomId) : undefined,
          isNull(devices.retiredAt),
        ),
      );
    if (rows.length === 0) return { devices: [] };
    const baseline = await this.policies.effectiveBaseline(actor.organizationId, target.siteId);
    const ids = rows.map((r) => r.id);
    const receipts = await this.db.select().from(policyReceipts).where(inArray(policyReceipts.deviceId, ids));
    const lessonsOf = await this.#activeLessonsOf(ids);
    const suspended = await suspensionsOf(this.db, ids, this.now());
    const noHelper = await this.#helperless(ids);
    const layers = new Map<string, Awaited<ReturnType<PolicyService['lessonLayerOf']>>>();
    for (const lessonId of new Set(lessonsOf.values())) {
      layers.set(lessonId, await this.policies.lessonLayerOf(actor.organizationId, target.siteId, lessonId));
    }
    return {
      devices: rows.map((d) => {
        const mine = receipts.filter((r) => r.deviceId === d.id);
        const pick = (layer: string, reporter: string) =>
          mine.find((r) => r.layer === layer && r.reporter === reporter) ?? null;
        const companion = pick('baseline', 'companion');
        const helper = pick('baseline', 'helper');
        const none = noHelper.has(d.id);
        const baselineStatus = worst([
          this.#layerStatus(baseline.document, 'baseline', 'companion', baseline.hash, companion, () => true, none),
          this.#layerStatus(baseline.document, 'baseline', 'helper', baseline.hash, helper, () => true, none),
        ]);
        const lessonId = lessonsOf.get(d.id);
        const layer = lessonId ? layers.get(lessonId) : null;
        const lessonReceipt = pick('lesson', 'companion');
        const lessonHelper = pick('lesson', 'helper');
        // Bir xil allowlist'li yangi dars eski darsning receipt'ini meros qilmaydi.
        const sameLesson = (applied: unknown) => {
          const a = applied as { lessonId?: string; version?: number };
          return a.lessonId === lessonId && a.version === layer?.version;
        };
        return {
          deviceId: d.id,
          baseline: {
            desired: baseline.revision,
            companion: view(companion, baseline.document, 'baseline', 'companion', none),
            helper: view(helper, baseline.document, 'baseline', 'helper', none),
            status: baselineStatus,
          },
          lesson:
            layer && lessonId
              ? {
                  desired: { lessonId, version: layer.version },
                  companion: view(lessonReceipt, layer.document, 'lesson', 'companion', none),
                  helper: view(lessonHelper, layer.document, 'lesson', 'helper', none),
                  status: worst([
                    this.#layerStatus(
                      layer.document,
                      'lesson',
                      'companion',
                      layer.contentHash,
                      lessonReceipt,
                      sameLesson,
                      none,
                    ),
                    this.#layerStatus(
                      layer.document,
                      'lesson',
                      'helper',
                      layer.contentHash,
                      lessonHelper,
                      sameLesson,
                      none,
                    ),
                  ]),
                }
              : null,
          suspendedUntil: suspended.get(d.id)?.endsAt.toISOString() ?? null,
        };
      }),
    };
  }

  // P3c kampus snapshot'i: qurilma bo'yicha bazaviy qoidalar holati soni (status() bilan bir xil qoida, ruxsatsiz —
  // chaqiruvchi worker). Tasdiqlanmagan receipt'ning qoidalari — pending; receipt'da yo'q qoida qo'llanmagan — failed.
  async baselineSummary(
    organizationId: string,
    siteId: string,
    deviceIds: string[],
  ): Promise<Map<string, Record<RuleState | 'pending', number>>> {
    const baseline = await this.policies.effectiveBaseline(organizationId, siteId);
    const receipts =
      deviceIds.length === 0
        ? []
        : await this.db
            .select()
            .from(policyReceipts)
            .where(and(inArray(policyReceipts.deviceId, deviceIds), eq(policyReceipts.layer, 'baseline')));
    const byKey = new Map(receipts.map((r) => [`${r.deviceId}/${r.reporter}`, r]));
    const noHelper = await this.#helperless(deviceIds);
    return new Map(
      deviceIds.map((id) => {
        const counts = { applied: 0, failed: 0, unsupported: 0, pending: 0 };
        for (const reporter of ['companion', 'helper'] as const) {
          const receipt = byKey.get(`${id}/${reporter}`) ?? null;
          const confirmed = this.#confirms(receipt, baseline.hash, () => true) ? (receipt.rules as Rules) : null;
          for (const rule of expectedRules('baseline', baseline.document, reporter, noHelper.has(id))) {
            counts[confirmed ? (confirmed[rule]?.state ?? 'failed') : 'pending'] += 1;
          }
        }
        return [id, counts];
      }),
    );
  }

  #layerStatus(
    doc: EffectiveBaseline | LessonDocument,
    layer: 'baseline' | 'lesson',
    reporter: PolicyReporter,
    desiredHash: string,
    receipt: ReceiptRow | null,
    matches: (applied: unknown) => boolean,
    noHelper = false,
  ): LayerStatus {
    const expected = expectedRules(layer, doc, reporter, noHelper);
    if (expected.length === 0) return 'applied';
    if (!this.#confirms(receipt, desiredHash, matches)) return 'pending';
    return receiptStatus(expected, receipt.rules as Rules);
  }

  async #helperless(deviceIds: string[]): Promise<Set<string>> {
    if (deviceIds.length === 0) return new Set();
    const rows = await this.db
      .select({ deviceId: deviceCapabilities.deviceId, report: deviceCapabilities.report })
      .from(deviceCapabilities)
      .where(inArray(deviceCapabilities.deviceId, deviceIds));
    return new Set(rows.filter((r) => helperless(r.report)).map((r) => r.deviceId));
  }

  // Receipt joriy versiyani tasdiqlaydi: xesh va qatlam mos, eskirmagan.
  #confirms(
    receipt: ReceiptRow | null,
    desiredHash: string,
    matches: (applied: unknown) => boolean,
  ): receipt is ReceiptRow {
    return (
      receipt !== null &&
      receipt.contentHash === desiredHash &&
      matches(receipt.applied) &&
      this.now() - receipt.reportedAt.getTime() <= RECEIPT_STALE_MS
    );
  }

  #isOlder(receipt: PolicyReceipt, stored: ReceiptRow): boolean {
    if (receipt.layer === 'baseline') return olderBaseline(receipt.revision, stored.applied as BaselineRevision);
    const prev = stored.applied as { lessonId: string; version: number };
    return prev.lessonId === receipt.lessonId && receipt.version < prev.version;
  }

  async #statusTarget(
    ctx: RequestContext,
    organizationId: string,
    query: { roomId: string | null; siteId: string | null },
  ): Promise<{ siteId: string; roomId: string | null }> {
    const on = { targetType: query.roomId ? 'room' : 'site', targetId: query.roomId ?? query.siteId ?? '' };
    if (query.roomId) {
      const [room] = isUuid(query.roomId)
        ? await this.db
            .select({ siteId: rooms.siteId })
            .from(rooms)
            .where(and(eq(rooms.id, query.roomId), eq(rooms.organizationId, organizationId)))
        : [];
      if (!room) return this.access.deny(ctx, 'policy.read', on);
      await this.access.require(ctx, 'policy.read', { organizationId, siteId: room.siteId, roomId: query.roomId }, on);
      return { siteId: room.siteId, roomId: query.roomId };
    }
    if (!query.siteId || !isUuid(query.siteId)) throw new ApiError('validation_failed');
    await this.access.require(ctx, 'policy.read', { organizationId, siteId: query.siteId }, on);
    return { siteId: query.siteId, roomId: null };
  }

  async #activeLessonOf(deviceId: string): Promise<string | null> {
    return (await this.#activeLessonsOf([deviceId])).get(deviceId) ?? null;
  }

  // Lesson qatlami qurilma faol dars a'zosi bo'lsa amalda (overlay qulfiga bog'liq emas).
  async #activeLessonsOf(deviceIds: string[]): Promise<Map<string, string>> {
    const rows = await this.db
      .select({ deviceId: lessonDevices.deviceId, lessonId: lessonDevices.lessonId })
      .from(lessonDevices)
      .innerJoin(lessons, eq(lessons.id, lessonDevices.lessonId))
      .where(
        and(inArray(lessonDevices.deviceId, deviceIds), isNull(lessonDevices.releasedAt), eq(lessons.status, 'active')),
      );
    return new Map(rows.map((r) => [r.deviceId, r.lessonId]));
  }
}

function view(
  row: ReceiptRow | null,
  doc: EffectiveBaseline | LessonDocument,
  layer: 'baseline' | 'lesson',
  reporter: PolicyReporter,
  noHelper: boolean,
) {
  if (!row) return null;
  const rules = row.rules as Rules;
  return {
    applied: row.applied,
    status: receiptStatus(expectedRules(layer, doc, reporter, noHelper), rules),
    rules,
    reportedAt: row.reportedAt.toISOString(),
  };
}
