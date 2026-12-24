import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  type CreateSoftwareActionRequest,
  type HelperSoftwareAction,
  type HelperSoftwareResult,
  helperStatusSchema,
  type PowerScope,
  type PreviewSoftwareActionRequest,
  type SoftwareAction,
  type SoftwarePreview,
  type SoftwareTargetStatus,
  softwareTargetStatusSchema,
} from '@netschool/contracts';
import { and, asc, count, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { Access } from '../../common/access.ts';
import { CLOCK, type Clock } from '../../common/clock.ts';
import { isUuid } from '../../common/db-errors.ts';
import { ApiError } from '../../common/errors.ts';
import { Idempotency } from '../../common/idempotency.ts';
import type { RequestContext } from '../../common/request-context.ts';
import { API_CONFIG, type ApiConfig } from '../../config/config.ts';
import { DB, type Db } from '../../db/client.ts';
import {
  campusActionReceipts,
  deviceCapabilities,
  deviceRecordings,
  devices,
  lessonDevices,
  softwareActions,
  softwareActionTargets,
  softwarePackages,
} from '../../db/schema.ts';
import { AuditWriter } from '../audit/audit.writer.ts';
import type { AuthenticatedDevice } from '../devices/device-auth.guard.ts';
import { HELPER_STATUS_FRESH_MS } from '../devices/enforcement.ts';
import { requireConfirmation, visibleSitesFilter } from '../power/power.service.ts';
import { authorizeScope, canManage, resolveScope, scopeSummary } from '../power/power-scope.ts';
import { packageFile, packageKind } from './catalog.service.ts';

// Helper amalni shuncha vaqtda olib ketmasa (oflayn) yoki olib ketib natija bermasa, partiya uni kutmaydi.
export const FETCH_WAIT_MS = 15 * 60_000;
export const RESULT_WAIT_MS = 60 * 60_000;
// Oflayn kompyuter shu muddatda olmasa `expired`.
export const TARGET_TTL_MS = 24 * 60 * 60_000;
const INSERT_CHUNK = 1_000;

type ActionRow = typeof softwareActions.$inferSelect;
type Summary = Record<SoftwareTargetStatus, number>;

// Hisobot bergan, lekin `software`ni bilmaydigan helper amalni hech qachon olmaydi. Hisobot bermagan kompyuter
// (hali yoqilmagan) kutiladi.
const outdated = (helperStatus: unknown, type: string): boolean => {
  const parsed = helperStatusSchema.safeParse(helperStatus);
  return parsed.success && !parsed.data.features?.includes(type === 'update' ? 'update' : 'software');
};

// Companion hisobotidagi OS -> paket OS'i. Hisobot yo'q yoki noma'lum OS: aniqlanmagan (helper o'zi ham tekshiradi).
const PACKAGE_OS: Record<string, string> = { windows: 'windows', macos: 'darwin', linux: 'linux' };
const osDiffers = (reportOs: string | null, packageOs: string): boolean => {
  const device = reportOs === null ? undefined : PACKAGE_OS[reportOs];
  return device !== undefined && device !== packageOs;
};

// Companion `architecture` (Node process.arch) -> paket manifestidagi `arch`. Paket `arch`i yo'q (msi/deb/rpm/pkg/eski nsu)
// yoki qurilma protsessori noma'lum: filtr qo'llanmaydi.
const PACKAGE_ARCH: Record<string, string> = { x64: 'amd64', arm64: 'arm64' };
const archDiffers = (reportArch: string | null, packageArch: string | null): boolean => {
  const device = reportArch === null ? undefined : PACKAGE_ARCH[reportArch];
  return packageArch !== null && device !== undefined && device !== packageArch;
};

const emptySummary = () => Object.fromEntries(softwareTargetStatusSchema.options.map((s) => [s, 0])) as Summary;

type PendingSoftware = Omit<NonNullable<HelperSoftwareAction['action']>, 'publishers'>;

const examOn = sql`exists (select 1 from ${deviceRecordings}
  where ${deviceRecordings.deviceId} = ${softwareActionTargets.deviceId} and ${deviceRecordings.disabledAt} is null)`;

// Yangilanish Companion'ni qayta ishga tushiradi: darsda bloklangan ekran ochilardi, imtihonda yozuv uzilardi.
const updateHeld = sql`(exists (select 1 from ${lessonDevices}
  where ${lessonDevices.deviceId} = ${softwareActionTargets.deviceId} and ${lessonDevices.releasedAt} is null)
  or ${examOn})`;

// Qurilmaga yetkaziladigan eng eski amal.
export async function pendingSoftwareOf(db: Db, deviceId: string): Promise<PendingSoftware | null> {
  const [row] = await db
    .select({
      id: softwareActions.id,
      type: softwareActions.type,
      format: softwarePackages.format,
      sha256: softwarePackages.sha256,
      size: softwarePackages.size,
    })
    .from(softwareActionTargets)
    .innerJoin(softwareActions, eq(softwareActions.id, softwareActionTargets.actionId))
    .innerJoin(softwarePackages, eq(softwarePackages.id, softwareActions.packageId))
    .where(
      and(
        eq(softwareActionTargets.deviceId, deviceId),
        eq(softwareActionTargets.status, 'pending'),
        sql`not (${softwareActions.type} = 'update' and ${updateHeld})`,
      ),
    )
    .orderBy(asc(softwareActions.createdAt), asc(softwareActions.id))
    .limit(1);
  return (row as PendingSoftware | undefined) ?? null;
}

@Injectable()
export class RolloutService {
  readonly #log = new Logger('RolloutService');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly now: Clock,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(Access) private readonly access: Access,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(Idempotency) private readonly idempotency: Idempotency,
  ) {}

  async preview(ctx: RequestContext, input: PreviewSoftwareActionRequest): Promise<SoftwarePreview> {
    await this.#authorize(ctx, input.scope);
    const pkg = await this.#requireDeployable(ctx, input);
    const rows = await this.#candidates(ctx, input, pkg);
    return {
      deviceCount: rows.length,
      eligibleCount: rows.filter((r) => r.code === null).length,
      osMismatch: rows.filter((r) => r.code === 'os_mismatch').length,
      archMismatch: rows.filter((r) => r.code === 'arch_mismatch').length,
      noHelper: rows.filter((r) => r.code === 'no_helper').length,
      outdated: rows.filter((r) => r.code === 'outdated').length,
      offline: rows.filter((r) => r.helperPublicKey && !this.#online(r.helperStatusAt)).length,
    };
  }

  async create(
    ctx: RequestContext,
    input: CreateSoftwareActionRequest,
    key: string,
  ): Promise<{ status: number; body: SoftwareAction }> {
    const actor = this.access.actor(ctx);
    const siteIds = await this.#authorize(ctx, input.scope);
    const route = 'POST /software/actions';
    const stored = await this.idempotency.replay<SoftwareAction>(ctx, route, key, input);
    if (stored) return stored;
    const pkg = await this.#requireDeployable(ctx, input);
    const rows = await this.#candidates(ctx, input, pkg);
    if (rows.length === 0) throw new ApiError('conflict', 'No devices in scope');
    requireConfirmation(rows.length, input.confirmDeviceCount);
    const at = new Date(this.now());
    // Hozir yoqiq kompyuterlar oldin: birinchi partiya haqiqiy sinov bo'lsin.
    const keyed = rows
      .filter((r) => r.code === null)
      .sort((a, b) => Number(this.#online(b.helperStatusAt)) - Number(this.#online(a.helperStatusAt)));
    if (!keyed.length) throw new ApiError('conflict', 'No eligible devices in scope', 'no_eligible_devices');
    const unable = rows.filter((r) => r.code !== null);

    return this.idempotency.run(ctx, route, key, input, 202, async (tx) => {
      const [action] = await tx
        .insert(softwareActions)
        .values({
          organizationId: actor.organizationId,
          packageId: pkg.id,
          type: input.type,
          scope: input.scope,
          siteIds,
          batchSize: input.batchSize,
          status: 'running',
          requestedBy: actor.userId,
          createdAt: at,
          updatedAt: at,
        })
        .returning();
      if (!action) throw new Error('software action insert failed');
      const base = { actionId: action.id, organizationId: actor.organizationId, updatedAt: at };
      const targets = [
        ...keyed.map((d, i) => ({
          ...base,
          deviceId: d.id,
          siteId: d.siteId,
          batch: Math.floor(i / input.batchSize),
          status: i < input.batchSize ? 'pending' : 'queued',
          releasedAt: i < input.batchSize ? at : null,
        })),
        ...unable.map((d) => ({
          ...base,
          deviceId: d.id,
          siteId: d.siteId,
          status: 'failed',
          code: d.code,
          finishedAt: at,
        })),
      ];
      for (let i = 0; i < targets.length; i += INSERT_CHUNK) {
        await tx.insert(softwareActionTargets).values(targets.slice(i, i + INSERT_CHUNK));
      }
      await this.#ok(tx, ctx, 'software.request', action, {
        type: input.type,
        package: `${pkg.name} ${pkg.version}`,
        sha256: pkg.sha256,
        scope: scopeSummary(input.scope),
        deviceCount: rows.length,
        unable: unable.length,
        batchSize: input.batchSize,
        ...(ctx.centralActor ? { centralActor: ctx.centralActor } : {}),
      });
      return this.view(tx, action.id);
    });
  }

  async list(ctx: RequestContext): Promise<SoftwareAction[]> {
    const actor = this.access.actor(ctx);
    const allowed = visibleSitesFilter(actor);
    if (allowed !== null && allowed.length === 0) {
      return this.access.deny(ctx, 'software.deploy', { targetType: 'software_action', targetId: 'list' });
    }
    const rows = await this.db
      .select()
      .from(softwareActions)
      .where(
        and(
          eq(softwareActions.organizationId, actor.organizationId),
          allowed === null
            ? undefined
            : sql`${softwareActions.scope} ->> 'kind' <> 'organization' and ${softwareActions.siteIds} <@ ${JSON.stringify(allowed)}::jsonb`,
        ),
      )
      .orderBy(desc(softwareActions.createdAt), desc(softwareActions.id))
      .limit(100);
    const visible = rows.filter((r) =>
      canManage(actor, r.organizationId, r.scope as PowerScope, r.siteIds, 'software.deploy'),
    );
    return this.#views(this.db, visible);
  }

  async get(ctx: RequestContext, id: string): Promise<SoftwareAction> {
    const action = await this.#manageable(ctx, id);
    return this.view(this.db, action.id, true);
  }

  async resume(ctx: RequestContext, id: string): Promise<SoftwareAction> {
    const found = await this.#changeable(ctx, id);
    return this.db.transaction(async (tx) => {
      const action = await this.#lock(tx, found.id);
      if (action.status !== 'paused') throw new ApiError('conflict', 'Action is not paused', 'action_not_paused');
      const at = new Date(this.now());
      await this.#release(tx, action, at);
      await this.#ok(tx, ctx, 'software.resume', action);
      return this.view(tx, action.id);
    });
  }

  async cancel(ctx: RequestContext, id: string): Promise<SoftwareAction> {
    const found = await this.#changeable(ctx, id);
    return this.db.transaction(async (tx) => {
      const action = await this.#lock(tx, found.id);
      if (action.status !== 'running' && action.status !== 'paused') {
        throw new ApiError('conflict', 'Action is already finished', 'action_finished');
      }
      const at = new Date(this.now());
      await tx
        .update(softwareActionTargets)
        .set({ status: 'cancelled', finishedAt: at, updatedAt: at })
        .where(
          and(
            eq(softwareActionTargets.actionId, action.id),
            inArray(softwareActionTargets.status, ['queued', 'pending']),
          ),
        );
      await this.#setStatus(tx, action.id, 'cancelled', at);
      await this.#ok(tx, ctx, 'software.cancel', action);
      return this.view(tx, action.id);
    });
  }

  // Helper amalni olib ketdi.
  async fetch(device: AuthenticatedDevice): Promise<HelperSoftwareAction> {
    const action = await pendingSoftwareOf(this.db, device.id);
    if (action) {
      await this.db
        .update(softwareActionTargets)
        .set({ fetchedAt: new Date(this.now()) })
        .where(
          and(
            eq(softwareActionTargets.actionId, action.id),
            eq(softwareActionTargets.deviceId, device.id),
            isNull(softwareActionTargets.fetchedAt),
          ),
        );
    }
    // Ro'yxat har gal sozlamadan: undan olib tashlangan noshir navbatdagi amallarda ham o'tmaydi.
    // Noshir ro'yxati faqat Windows (Authenticode); deb/rpm/pkg uchun bo'sh.
    const publishers = action && ['msi', 'nsu'].includes(action.format) ? (this.config.software?.publishers ?? []) : [];
    return { action: action && { ...action, publishers } };
  }

  // Faqat shu qurilmada kutilayotgan amalning paketi.
  async download(device: AuthenticatedDevice, sha256: string) {
    const [row] = await this.db
      .select({ size: softwarePackages.size, format: softwarePackages.format })
      .from(softwareActionTargets)
      .innerJoin(softwareActions, eq(softwareActions.id, softwareActionTargets.actionId))
      .innerJoin(softwarePackages, eq(softwarePackages.id, softwareActions.packageId))
      .where(
        and(
          eq(softwareActionTargets.deviceId, device.id),
          eq(softwareActionTargets.status, 'pending'),
          eq(softwarePackages.sha256, sha256),
        ),
      )
      .limit(1);
    if (!row || !this.config.software) throw new ApiError('scope_denied');
    return { size: row.size, stream: createReadStream(packageFile(this.config.software.dir, sha256, row.format)) };
  }

  // Kech kelgan natija (bekor qilingan, muddati o'tgan) ham yoziladi: amal bajarib bo'lingan. Yakunlangani o'zgarmaydi.
  async report(
    device: AuthenticatedDevice,
    actionId: string,
    result: HelperSoftwareResult,
    correlationId: string,
  ): Promise<void> {
    if (!isUuid(actionId)) throw new ApiError('scope_denied');
    const mine = and(eq(softwareActionTargets.actionId, actionId), eq(softwareActionTargets.deviceId, device.id));
    // Natija faqat o'z qatorini qulflaydi: yuzlab kompyuter bir vaqtda javob bersa ham amal qatorida navbat
    // bo'lmaydi va baza ulanishlari (dars bloklash so'rovlari ham shulardan) tugamaydi.
    const written = await this.db.transaction(async (tx) => {
      const [target] = await tx.select().from(softwareActionTargets).where(mine).for('update');
      if (!target || target.status === 'queued') throw new ApiError('scope_denied');
      if (target.status === 'done' || target.status === 'failed') return null;
      const at = new Date(this.now());
      await tx
        .update(softwareActionTargets)
        .set({
          status: result.outcome,
          code: result.code ?? null,
          rebootRequired: result.rebootRequired ?? false,
          finishedAt: at,
          updatedAt: at,
        })
        .where(mine);
      if (target.status === 'cancelled' || target.status === 'expired') {
        // Kampus yopilgan rollout sonlarini ham qayta yuboradi. Eski hisob shu versiyani tasdiqlay olmaydi.
        await tx
          .update(campusActionReceipts)
          .set({ needsRefresh: true, resultVersion: sql`${campusActionReceipts.resultVersion} + 1` })
          .where(eq(campusActionReceipts.localRef, actionId));
      }
      await this.audit.write(
        tx,
        {
          organizationId: target.organizationId,
          siteId: target.siteId,
          actorUserId: null,
          action: 'software.result',
          targetType: 'device',
          targetId: device.id,
          result: result.outcome === 'done' ? 'succeeded' : 'failed',
          details: { actionId, ...result },
        },
        correlationId,
      );
      return { batch: target.batch };
    });
    if (written && written.batch !== null) await this.#advanceIfSettled(actionId, written.batch);
  }

  // Amal faqat natija kelgan partiyada kutilayotgan kompyuter qolmaganda qulflanadi (oldingi partiyadagi oflayn
  // kompyuter bunga xalaqit bermaydi). Vaqtga bog'liq o'tishlar va muddat — fon tsiklida (1 s).
  async #advanceIfSettled(actionId: string, batch: number): Promise<void> {
    const [waiting] = await this.db
      .select({ id: softwareActionTargets.deviceId })
      .from(softwareActionTargets)
      .where(
        and(
          eq(softwareActionTargets.actionId, actionId),
          eq(softwareActionTargets.batch, batch),
          eq(softwareActionTargets.status, 'pending'),
        ),
      )
      .limit(1);
    if (waiting) return;
    await this.db.transaction(async (tx) => {
      await this.#advance(tx, await this.#lock(tx, actionId), new Date(this.now()));
    });
  }

  // Vaqtga bog'liq o'tishlar: muddati o'tgan target'lar va tinchlangan partiyalar.
  async advanceAll(now: number): Promise<void> {
    const at = new Date(now);
    const running = await this.db
      .select({ id: softwareActions.id })
      .from(softwareActions)
      .where(eq(softwareActions.status, 'running'));
    const stale = await this.db
      .selectDistinct({ id: softwareActionTargets.actionId })
      .from(softwareActionTargets)
      .where(
        and(
          eq(softwareActionTargets.status, 'pending'),
          sql`${softwareActionTargets.releasedAt} <= ${new Date(now - TARGET_TTL_MS).toISOString()}::timestamptz`,
        ),
      );
    for (const id of new Set([...running, ...stale].map((r) => r.id))) {
      // Bitta buzilgan amal fon tsiklining qolgan ishlarini (darslarni yopish) to'xtatmasin.
      try {
        await this.db.transaction(async (tx) => {
          const action = await this.#lock(tx, id);
          if (action.type === 'update') {
            // Darsdagi yoki imtihon yozuvidagi kompyuter "javob bermadi" hisoblanmaydi: kutish vaqti u tugagach boshlanadi. Paketni
            // olib bo'lib band bo'lgani ham o'rnatmaydi (mijoz oldin qayta so'raydi), u ham boshidan kutiladi. Yaqinda olgani esa
            // allaqachon o'rnatayotgan bo'lishi mumkin: natijasi shu partiyada sanalsin.
            await tx
              .update(softwareActionTargets)
              .set({
                releasedAt: at,
                fetchedAt: sql`CASE WHEN ${softwareActionTargets.fetchedAt} > ${new Date(now - FETCH_WAIT_MS).toISOString()}::timestamptz THEN ${softwareActionTargets.fetchedAt} END`,
              })
              .where(
                and(
                  eq(softwareActionTargets.actionId, action.id),
                  eq(softwareActionTargets.status, 'pending'),
                  updateHeld,
                ),
              );
          }
          await this.#expire(tx, action, at);
          await this.#advance(tx, action, at);
        });
      } catch (err) {
        this.#log.warn(`Software action ${id} was not advanced: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  async #expire(tx: Db, action: ActionRow, at: Date): Promise<void> {
    const expired = await tx
      .update(softwareActionTargets)
      .set({ status: 'expired', finishedAt: at, updatedAt: at })
      .where(
        and(
          eq(softwareActionTargets.actionId, action.id),
          eq(softwareActionTargets.status, 'pending'),
          sql`${softwareActionTargets.releasedAt} <= ${new Date(at.getTime() - TARGET_TTL_MS).toISOString()}::timestamptz`,
        ),
      )
      .returning();
    for (const t of expired) {
      await this.audit.write(
        tx,
        {
          organizationId: t.organizationId,
          siteId: t.siteId,
          actorUserId: null,
          action: 'software.result',
          targetType: 'device',
          targetId: t.deviceId,
          result: 'failed',
          details: { actionId: action.id, outcome: 'expired' },
        },
        `maintenance-${randomUUID()}`,
      );
    }
  }

  // Chaqiruvchi amal qatorini qulflagan: partiya ikki marta ochilmaydi.
  async #advance(tx: Db, action: ActionRow, at: Date): Promise<void> {
    if (action.status !== 'running') return;
    const mine = eq(softwareActionTargets.actionId, action.id);
    const targets = await tx.select().from(softwareActionTargets).where(mine);
    // Dars jadval bilan tugaydi, imtihon esa qo'lda o'chiriladi: unutilgan bitta kompyuter keyingi partiyalarni to'smasin.
    const unfetched = and(mine, eq(softwareActionTargets.status, 'pending'), isNull(softwareActionTargets.fetchedAt));
    const inExam =
      action.type === 'update'
        ? await tx
            .select({ id: softwareActionTargets.deviceId })
            .from(softwareActionTargets)
            .where(and(unfetched, examOn))
        : [];
    const exam = new Set(inExam.map((t) => t.id));
    const released = targets.filter((t) => t.releasedAt !== null && t.batch !== null);
    const current = Math.max(...released.map((t) => t.batch as number), 0);
    const batch = released.filter((t) => t.batch === current);
    const waiting = batch.some(
      (t) =>
        t.status === 'pending' &&
        !exam.has(t.deviceId) &&
        at.getTime() - (t.fetchedAt ?? t.releasedAt ?? at).getTime() < (t.fetchedAt ? RESULT_WAIT_MS : FETCH_WAIT_MS),
    );
    const done = batch.filter((t) => t.status === 'done').length;
    const failed = batch.filter((t) => t.status === 'failed').length;
    // Birinchi partiyada natija hali yo'q, kutilayotgani faqat imtihondagilar: isbotsiz davom ham etmaydi, to'xtamaydi ham.
    if (waiting || (current === 0 && done + failed === 0 && batch.some((t) => exam.has(t.deviceId)))) return;
    const queued = targets.some((t) => t.status === 'queued');
    if (!queued) {
      if (!targets.some((t) => t.status === 'pending')) await this.#setStatus(tx, action.id, 'completed', at);
      return;
    }
    // Birinchi partiya hech narsani isbotlamasa ham to'xtaydi.
    if (failed > done || (current === 0 && done === 0)) {
      await this.#setStatus(tx, action.id, 'paused', at);
      await this.audit.write(
        tx,
        {
          organizationId: action.organizationId,
          actorUserId: null,
          action: 'software.pause',
          targetType: 'software_action',
          targetId: action.id,
          result: 'succeeded',
          details: { batch: current, done, failed },
        },
        `maintenance-${randomUUID()}`,
      );
      return;
    }
    await this.#release(tx, action, at);
  }

  async #release(tx: Db, action: ActionRow, at: Date): Promise<void> {
    const [next] = await tx
      .select({ batch: softwareActionTargets.batch })
      .from(softwareActionTargets)
      .where(and(eq(softwareActionTargets.actionId, action.id), eq(softwareActionTargets.status, 'queued')))
      .orderBy(asc(softwareActionTargets.batch))
      .limit(1);
    if (!next || next.batch === null) {
      await this.#setStatus(tx, action.id, 'completed', at);
      return;
    }
    await tx
      .update(softwareActionTargets)
      .set({ status: 'pending', releasedAt: at, updatedAt: at })
      .where(
        and(
          eq(softwareActionTargets.actionId, action.id),
          eq(softwareActionTargets.batch, next.batch),
          eq(softwareActionTargets.status, 'queued'),
        ),
      );
    await this.#setStatus(tx, action.id, 'running', at);
  }

  #setStatus(tx: Db, id: string, status: ActionRow['status'], at: Date) {
    return tx.update(softwareActions).set({ status, updatedAt: at }).where(eq(softwareActions.id, id));
  }

  async #lock(tx: Db, id: string): Promise<ActionRow> {
    const [row] = await tx.select().from(softwareActions).where(eq(softwareActions.id, id)).for('update');
    if (!row) throw new Error('software action missing');
    return row;
  }

  // NetSchool yangilanishini davom ettirish va bekor qilish ham faqat bosh administratorda.
  async #changeable(ctx: RequestContext, id: string): Promise<ActionRow> {
    const action = await this.#manageable(ctx, id);
    if (action.type === 'update') {
      await this.access.require(
        ctx,
        'software.publish',
        { organizationId: action.organizationId, siteId: null },
        { targetType: 'software_action', targetId: action.id },
      );
    }
    return action;
  }

  async #manageable(ctx: RequestContext, id: string): Promise<ActionRow> {
    const actor = this.access.actor(ctx);
    const [action] = isUuid(id)
      ? await this.db
          .select()
          .from(softwareActions)
          .where(and(eq(softwareActions.id, id), eq(softwareActions.organizationId, actor.organizationId)))
      : [];
    if (
      !action ||
      !canManage(actor, action.organizationId, action.scope as PowerScope, action.siteIds, 'software.deploy')
    ) {
      return this.access.deny(ctx, 'software.deploy', { targetType: 'software_action', targetId: id });
    }
    return action;
  }

  // O'rnatish: noshirlar ro'yxati. O'zini yangilash: faqat bosh administrator, ro'yxat o'rniga reliz imzosi.
  async #requireDeployable(ctx: RequestContext, input: PreviewSoftwareActionRequest) {
    const { organizationId } = this.access.actor(ctx);
    if (input.type === 'update') {
      await this.access.require(
        ctx,
        'software.publish',
        { organizationId, siteId: null },
        { targetType: 'software_package', targetId: input.packageId },
      );
    }
    const pkg = await this.#package(organizationId, input.packageId);
    if ((input.type === 'update') !== (packageKind(pkg.format) === 'netschool')) {
      throw new ApiError('conflict', 'This package cannot be used for this action', 'package_kind');
    }
    if (input.type !== 'update' && pkg.format === 'msi') this.#requirePublishers();
    return pkg;
  }

  #requirePublishers(): void {
    if (!this.config.software?.publishers.length) {
      throw new ApiError('conflict', 'No allowed publishers are configured', 'publishers_not_configured');
    }
  }

  async #package(organizationId: string, id: string) {
    const [row] = await this.db
      .select()
      .from(softwarePackages)
      .where(
        and(
          eq(softwarePackages.id, id),
          eq(softwarePackages.organizationId, organizationId),
          isNull(softwarePackages.retiredAt),
        ),
      );
    if (!row) throw new ApiError('not_found', 'Package not found');
    return row;
  }

  #authorize(ctx: RequestContext, scope: PowerScope): Promise<string[]> {
    const on = { targetType: 'software_scope', targetId: scope.kind };
    return authorizeScope(this.db, this.access, ctx, scope, on, 'software.deploy');
  }

  async #candidates(
    ctx: RequestContext,
    input: PreviewSoftwareActionRequest,
    pkg: { os: string; arch: string | null },
  ) {
    const found = await resolveScope(this.db, this.access.actor(ctx).organizationId, input.scope);
    const rows = await this.db
      .select({
        os: sql<string | null>`${deviceCapabilities.report} ->> 'os'`,
        architecture: sql<string | null>`${deviceCapabilities.report} ->> 'architecture'`,
        id: devices.id,
        siteId: devices.siteId,
        helperPublicKey: devices.helperPublicKey,
        helperStatusAt: devices.helperStatusAt,
        helperStatus: devices.helperStatus,
      })
      .from(devices)
      .leftJoin(deviceCapabilities, eq(deviceCapabilities.deviceId, devices.id))
      .where(
        inArray(
          devices.id,
          found.map((d) => d.id),
        ),
      )
      .orderBy(asc(devices.hostname), asc(devices.id));
    return rows.map((r) => {
      let code: string | null = null;
      if (!r.helperPublicKey) code = 'no_helper';
      else if (osDiffers(r.os, pkg.os)) code = 'os_mismatch';
      else if (archDiffers(r.architecture, pkg.arch)) code = 'arch_mismatch';
      else if (outdated(r.helperStatus, input.type)) code = 'outdated';
      return { ...r, code };
    });
  }

  #online(helperStatusAt: Date | null): boolean {
    return helperStatusAt !== null && this.now() - helperStatusAt.getTime() <= HELPER_STATUS_FRESH_MS;
  }

  // Ro'yxatda target'lar yuklanmaydi (minglab qurilma), faqat holat sonlari.
  async #views(db: Db, actions: ActionRow[]): Promise<SoftwareAction[]> {
    if (actions.length === 0) return [];
    const ids = actions.map((a) => a.id);
    const counts = await db
      .select({ actionId: softwareActionTargets.actionId, status: softwareActionTargets.status, devices: count() })
      .from(softwareActionTargets)
      .where(inArray(softwareActionTargets.actionId, ids))
      .groupBy(softwareActionTargets.actionId, softwareActionTargets.status);
    const packages = await db
      .select()
      .from(softwarePackages)
      .where(
        inArray(
          softwarePackages.id,
          actions.map((a) => a.packageId),
        ),
      );
    return actions.map((a) => {
      const summary = emptySummary();
      for (const c of counts) if (c.actionId === a.id) summary[c.status as SoftwareTargetStatus] = c.devices;
      const pkg = packages.find((p) => p.id === a.packageId);
      return {
        id: a.id,
        type: a.type as SoftwareAction['type'],
        status: a.status as SoftwareAction['status'],
        packageName: pkg?.name ?? '',
        packageOs: pkg?.os ?? null,
        packageArch: pkg?.arch ?? null,
        packageVersion: pkg?.version ?? '',
        batchSize: a.batchSize,
        createdAt: a.createdAt.toISOString(),
        summary,
      };
    });
  }

  // Kampus executor'i ham o'qiydi (markaz amali natijasi).
  async view(db: Db, id: string, withTargets = false): Promise<SoftwareAction> {
    const [row] = await db.select().from(softwareActions).where(eq(softwareActions.id, id));
    const [view] = row ? await this.#views(db, [row]) : [];
    if (!view) throw new Error('software action view missing');
    if (!withTargets) return view;
    const targets = await db
      .select({ t: softwareActionTargets, hostname: devices.hostname })
      .from(softwareActionTargets)
      .innerJoin(devices, eq(devices.id, softwareActionTargets.deviceId))
      .where(eq(softwareActionTargets.actionId, id))
      .orderBy(asc(devices.hostname), asc(softwareActionTargets.deviceId));
    return {
      ...view,
      targets: targets.map(({ t, hostname }) => ({
        deviceId: t.deviceId,
        hostname,
        siteId: t.siteId,
        status: t.status as SoftwareTargetStatus,
        code: t.code,
        rebootRequired: t.rebootRequired,
        finishedAt: t.finishedAt?.toISOString() ?? null,
      })),
    };
  }

  #ok(tx: Db, ctx: RequestContext, action: string, row: ActionRow, details?: Record<string, unknown>) {
    const actor = this.access.actor(ctx);
    return this.audit.write(
      tx,
      {
        organizationId: row.organizationId,
        siteId: row.siteIds.length === 1 ? (row.siteIds[0] ?? null) : null,
        actorUserId: actor.userId,
        action,
        targetType: 'software_action',
        targetId: row.id,
        result: 'succeeded',
        details,
      },
      ctx.correlationId,
    );
  }
}
