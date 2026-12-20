import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  CampusActionResult,
  CampusAuditEvent,
  CampusAuditPage,
  CampusAuditQuery,
  CampusClaim,
  CampusClaimResult,
  CampusDeliveredAction,
  CampusHub,
  CampusHubDetail,
  CampusPairing,
  CampusSnapshot,
  CampusSync,
  CampusSyncResult,
  CreateCampusPairing,
} from '@netschool/contracts';
import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { Access } from '../../common/access.ts';
import { CLOCK, type Clock } from '../../common/clock.ts';
import { isUniqueViolation, isUuid } from '../../common/db-errors.ts';
import { ApiError } from '../../common/errors.ts';
import type { RequestContext } from '../../common/request-context.ts';
import { DB, type Db } from '../../db/client.ts';
import {
  campusActions,
  campusAuditEvents,
  campusHubs,
  campusPairings,
  campusSites,
  organizations,
  sites,
  users,
} from '../../db/schema.ts';
import { AuditWriter } from '../audit/audit.writer.ts';
import { parseDevicePublicKey } from '../devices/device-keys.ts';
import type { LoginThrottle } from '../identity/login-throttle.ts';
import type { AuthenticatedHub } from './campus-verifier.ts';

export const CAMPUS_CLAIM_THROTTLE = Symbol('CAMPUS_CLAIM_THROTTLE');
// Oxirgi sinxronlashdan shuncha vaqt o'tsa kampus "eskirgan".
export const STALE_MS = 180_000;
const PAIRING_TTL_MS = 24 * 3600_000;
// Bitta sync javobida ko'pi bilan shuncha amal.
const MAX_DELIVERED = 20;

type HubRow = typeof campusHubs.$inferSelect;

const hashToken = (token: string) => createHash('sha256').update(token).digest();

// Kursor `at`i mikrosekund aniqligida, UTC `Z` ko'rinishida (JS Date millisekundga qisqartirib qator tashlardi).
export const utcMicros = (column: AnyPgColumn) =>
  sql<string>`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const auditAt = utcMicros(campusAuditEvents.at);
const siteConflict = () => new ApiError('conflict', 'Site belongs to another hub', 'site_conflict');

@Injectable()
export class CampusService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly now: Clock,
    @Inject(Access) private readonly access: Access,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(CAMPUS_CLAIM_THROTTLE) private readonly throttle: LoginThrottle,
  ) {}

  // Faqat butun tashkilot bo'yicha IT admin: site.create faqat shunday adminda.
  async #admin(ctx: RequestContext, targetId: string) {
    const actor = this.access.actor(ctx);
    return this.access.require(
      ctx,
      'site.create',
      { organizationId: actor.organizationId, siteId: null },
      { targetType: 'campus_hub', targetId },
    );
  }

  async createPairing(ctx: RequestContext, input: CreateCampusPairing): Promise<CampusPairing> {
    const actor = await this.#admin(ctx, input.name);
    const token = `nsc_${randomBytes(32).toString('base64url')}`;
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(campusPairings)
        .values({
          organizationId: actor.organizationId,
          name: input.name,
          tokenHash: hashToken(token),
          createdBy: actor.userId,
          createdAt: new Date(this.now()),
          expiresAt: new Date(this.now() + PAIRING_TTL_MS),
        })
        .returning();
      if (!row) throw new Error('campus pairing insert failed');
      await this.audit.write(
        tx,
        {
          organizationId: row.organizationId,
          actorUserId: actor.userId,
          action: 'campus.pairing_created',
          targetType: 'campus_pairing',
          targetId: row.id,
          result: 'succeeded',
          details: { name: row.name, expiresAt: row.expiresAt.toISOString() },
        },
        ctx.correlationId,
      );
      return { id: row.id, name: row.name, token, expiresAt: row.expiresAt.toISOString() };
    });
  }

  // Kampus tomoni: token bir martalik; shartli update parallel claim'dan bittasini o'tkazadi.
  async claim(input: CampusClaim, clientIp: string, correlationId: string): Promise<CampusClaimResult> {
    if (!this.throttle.hit(clientIp)) throw new ApiError('rate_limited');
    // Kalit tokenni sarflashdan oldin tekshiriladi.
    const key = parseDevicePublicKey(input.publicKey);
    if (!key) throw new ApiError('validation_failed');
    const der = key.export({ type: 'spki', format: 'der' });
    const now = new Date(this.now());
    try {
      const result = await this.db.transaction(async (tx) => {
        const [pairing] = await tx
          .update(campusPairings)
          .set({ usedAt: now })
          .where(
            and(
              eq(campusPairings.tokenHash, hashToken(input.token)),
              isNull(campusPairings.usedAt),
              gt(campusPairings.expiresAt, now),
            ),
          )
          .returning();
        if (!pairing) return null;
        const [hub] = await tx
          .insert(campusHubs)
          .values({
            organizationId: pairing.organizationId,
            name: pairing.name,
            publicKey: der,
            createdBy: pairing.createdBy,
            claimedAt: now,
          })
          .returning();
        if (!hub) throw new Error('campus hub insert failed');
        await tx.update(campusPairings).set({ hubId: hub.id }).where(eq(campusPairings.id, pairing.id));
        await this.audit.write(
          tx,
          {
            organizationId: hub.organizationId,
            actorUserId: null,
            action: 'campus.claimed',
            targetType: 'campus_hub',
            targetId: hub.id,
            result: 'succeeded',
            details: { pairingId: pairing.id, name: hub.name },
          },
          correlationId,
        );
        const [org] = await tx
          .select({ name: organizations.name })
          .from(organizations)
          .where(eq(organizations.id, hub.organizationId));
        return { hubId: hub.id, organizationName: org?.name ?? '' };
      });
      if (!result) throw new ApiError('unauthenticated');
      return result;
    } catch (err) {
      // Kalit allaqachon boshqa hub'da: tranzaksiya qaytdi, token sarflanmadi.
      if (isUniqueViolation(err)) throw new ApiError('conflict', 'Hub key is already paired');
      throw err;
    }
  }

  async list(ctx: RequestContext): Promise<CampusHub[]> {
    const actor = await this.#admin(ctx, 'list');
    const rows = await this.db
      .select()
      .from(campusHubs)
      .where(eq(campusHubs.organizationId, actor.organizationId))
      .orderBy(asc(campusHubs.name), asc(campusHubs.id));
    return rows.map((r) => this.#view(r));
  }

  async revoke(ctx: RequestContext, hubId: string): Promise<CampusHub> {
    const actor = await this.#admin(ctx, hubId);
    const id = await this.#hub(ctx, actor.organizationId, hubId);
    const revoked = await this.db.transaction(async (tx) => {
      const [revoked] = await tx
        .update(campusHubs)
        .set({ revokedAt: new Date(this.now()), revokedBy: actor.userId })
        .where(and(eq(campusHubs.id, id), isNull(campusHubs.revokedAt)))
        .returning();
      // Allaqachon bekor qilingan: idempotent, qayta audit yozilmaydi.
      if (!revoked) return null;
      await this.audit.write(
        tx,
        {
          organizationId: revoked.organizationId,
          actorUserId: actor.userId,
          action: 'campus.revoked',
          targetType: 'campus_hub',
          targetId: revoked.id,
          result: 'succeeded',
          details: { name: revoked.name },
        },
        ctx.correlationId,
      );
      return revoked;
    });
    return this.#view(revoked ?? (await this.#row(id)));
  }

  async detail(ctx: RequestContext, hubId: string): Promise<CampusHubDetail> {
    const actor = await this.#admin(ctx, hubId);
    const row = await this.#row(await this.#hub(ctx, actor.organizationId, hubId));
    return {
      ...this.#view(row),
      snapshot: row.snapshot as CampusSnapshot | null,
      snapshotAt: row.snapshotAt?.toISOString() ?? null,
    };
  }

  // Yangidan eskiga, (at, id) kursori bilan.
  async auditPage(ctx: RequestContext, hubId: string, query: CampusAuditQuery): Promise<CampusAuditPage> {
    const actor = await this.#admin(ctx, hubId);
    const id = await this.#hub(ctx, actor.organizationId, hubId);
    const rows = await this.db
      .select({ event: campusAuditEvents, at: auditAt })
      .from(campusAuditEvents)
      .where(
        and(
          eq(campusAuditEvents.hubId, id),
          query.before
            ? sql`(${campusAuditEvents.at}, ${campusAuditEvents.id}) < (${query.before[0]}::timestamptz, ${query.before[1]}::uuid)`
            : undefined,
        ),
      )
      .orderBy(desc(campusAuditEvents.at), desc(campusAuditEvents.id))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      events: page.map(({ event: e, at }) => ({
        id: e.id,
        siteId: e.siteId,
        actorUserId: e.actorUserId,
        action: e.action,
        targetType: e.targetType,
        targetId: e.targetId,
        result: e.result as CampusAuditEvent['result'],
        correlationId: e.correlationId,
        details: e.details as Record<string, unknown>,
        at,
      })),
      next: rows.length > query.limit && last ? { at: last.at, id: last.event.id } : null,
    };
  }

  // Kampus tomoni (imzo CampusAuthGuard'da tekshirilgan). Bitta tranzaksiya: bino egaligi, snapshot, audit nusxasi,
  // amal natijalari va yetkaziladigan amallar. Bino markazniki yoki boshqa hub'niki bo'lsa — site_conflict va hech
  // narsa yozilmaydi.
  async sync(hub: AuthenticatedHub, input: CampusSync, correlationId: string): Promise<CampusSyncResult> {
    const now = new Date(this.now());
    // Takror ID'lar bitta INSERT ... ON CONFLICT DO UPDATE'da xato beradi.
    const siteIds = [...new Set(input.snapshot.sites.map((s) => s.id.toLowerCase()))];
    return this.db.transaction(async (tx) => {
      if (siteIds.length > 0) {
        const central = await tx.select({ id: sites.id }).from(sites).where(inArray(sites.id, siteIds)).limit(1);
        if (central.length > 0) throw siteConflict();
        // Egalik faqat shu tashkilotning bekor qilingan hub'idan o'tadi (qayta juftlangan kampus); jonli egasi yoki
        // boshqa tashkilot — pastdagi tekshiruvda site_conflict. Tushib qolgan bino egasidan hech qachon olinmaydi.
        // Parallel da'vo: kech qolgan tranzaksiya birinchisining qatorini kutadi va shartni yangi egasiga qayta tekshiradi.
        await tx
          .insert(campusSites)
          .values(siteIds.map((siteId) => ({ siteId, hubId: hub.id, organizationId: hub.organizationId })))
          .onConflictDoUpdate({
            target: campusSites.siteId,
            set: { hubId: hub.id },
            setWhere: sql`${campusSites.organizationId} = ${hub.organizationId} and ${campusSites.hubId} in (select ${campusHubs.id} from ${campusHubs} where ${campusHubs.revokedAt} is not null)`,
          });
        const foreign = await tx
          .select({ id: campusSites.siteId })
          .from(campusSites)
          .where(and(inArray(campusSites.siteId, siteIds), ne(campusSites.hubId, hub.id)))
          .limit(1);
        if (foreign.length > 0) throw siteConflict();
      }
      // Guard'dan keyin bekor qilingan bo'lsa ham hech narsa yozilmaydi.
      const updated = await tx
        .update(campusHubs)
        .set({ snapshot: input.snapshot, snapshotAt: now, lastSyncAt: now })
        .where(and(eq(campusHubs.id, hub.id), isNull(campusHubs.revokedAt)))
        .returning({ id: campusHubs.id });
      if (updated.length !== 1) throw new ApiError('unauthenticated');
      let auditCursor: CampusSyncResult['auditCursor'] = null;
      if (input.audit.length > 0) {
        await tx
          .insert(campusAuditEvents)
          .values(
            input.audit.map((e) => ({ ...e, hubId: hub.id, organizationId: hub.organizationId, receivedAt: now })),
          )
          .onConflictDoNothing();
        const [last] = await tx
          .select({ at: auditAt, id: campusAuditEvents.id })
          .from(campusAuditEvents)
          .where(
            and(
              eq(campusAuditEvents.hubId, hub.id),
              inArray(
                campusAuditEvents.id,
                input.audit.map((e) => e.id),
              ),
            ),
          )
          .orderBy(desc(campusAuditEvents.at), desc(campusAuditEvents.id))
          .limit(1);
        auditCursor = last ?? null;
      }
      await this.#applyResults(tx, hub, input.actionResults, now, correlationId);
      return { auditCursor, actions: await this.#deliver(tx, hub, now) };
    });
  }

  // Natija faqat shu hub'ning yetkazilgan (yoki javobsiz deb yopilgan — amal baribir bajarilgan bo'lishi mumkin)
  // amaliga qo'llanadi. running — oraliq summary, holat delivered, audit yo'q.
  async #applyResults(tx: Db, hub: AuthenticatedHub, results: CampusActionResult[], now: Date, correlationId: string) {
    for (const r of results) {
      const terminal = r.status !== 'running';
      const mine = and(eq(campusActions.id, r.id), eq(campusActions.hubId, hub.id));
      const newer =
        r.version === undefined ? eq(campusActions.resultVersion, 0) : lt(campusActions.resultVersion, r.version);
      const [row] = await tx
        .update(campusActions)
        .set({
          status: terminal ? r.status : 'delivered',
          resultVersion: r.version ?? 0,
          result: { code: r.code, summary: r.summary },
          updatedAt: now,
        })
        .where(
          and(
            mine,
            newer,
            or(
              eq(campusActions.status, 'delivered'),
              and(eq(campusActions.status, 'expired'), sql`${campusActions.result}->>'code' = 'no_answer'`),
            ),
          ),
        )
        .returning({ id: campusActions.id });
      // Yopilgan rollout uchun faqat shu yakunning yangiroq sonlari qabul qilinadi. Audit bir marta yoziladi.
      if (
        !row &&
        r.version !== undefined &&
        (r.status === 'done' || (r.status === 'failed' && r.code === 'cancelled'))
      ) {
        await tx
          .update(campusActions)
          .set({ result: { code: r.code, summary: r.summary }, resultVersion: r.version, updatedAt: now })
          .where(
            and(
              mine,
              newer,
              eq(campusActions.kind, 'software'),
              eq(campusActions.status, r.status),
              sql`${campusActions.result}->>'code' is not distinct from ${r.code}::text`,
            ),
          );
      }
      if (!row || !terminal) continue;
      await this.audit.write(
        tx,
        {
          organizationId: hub.organizationId,
          actorUserId: null,
          action: 'campus.action_result',
          targetType: 'campus_action',
          targetId: row.id,
          result: r.status === 'done' ? 'succeeded' : 'failed',
          details: { hubId: hub.id, status: r.status, code: r.code },
        },
        correlationId,
      );
    }
  }

  // Eskisidan boshlab ko'pi bilan 20 ta: muddati o'tmagan pending'lar va kampus hali hech narsa demagan delivered'lar
  // (javob yo'qolgan bo'lishi mumkin; kampus ID bo'yicha takrorlamaydi). pending → delivered shartli: parallel bekor
  // qilingan amal javobga tushmaydi. delivered_at — birinchi yetkazish vaqti.
  async #deliver(tx: Db, hub: AuthenticatedHub, now: Date): Promise<CampusDeliveredAction[]> {
    const open = await tx
      .select({ action: campusActions, name: users.displayName })
      .from(campusActions)
      .innerJoin(users, eq(users.id, campusActions.requestedBy))
      .where(
        and(
          eq(campusActions.hubId, hub.id),
          or(
            and(eq(campusActions.status, 'pending'), gt(campusActions.expiresAt, now)),
            and(eq(campusActions.status, 'delivered'), isNull(campusActions.result)),
          ),
        ),
      )
      .orderBy(asc(campusActions.createdAt), asc(campusActions.id))
      .limit(MAX_DELIVERED);
    const pending = open.filter((o) => o.action.status === 'pending').map((o) => o.action.id);
    const taken = new Set(
      pending.length === 0
        ? []
        : (
            await tx
              .update(campusActions)
              .set({ status: 'delivered', deliveredAt: now, updatedAt: now })
              .where(and(inArray(campusActions.id, pending), eq(campusActions.status, 'pending')))
              .returning({ id: campusActions.id })
          ).map((r) => r.id),
    );
    return open
      .filter((o) => o.action.status === 'delivered' || taken.has(o.action.id))
      .map(({ action: a, name }) => ({
        id: a.id,
        kind: a.kind,
        payload: a.payload,
        requestedBy: { id: a.requestedBy, name },
        expiresAt: a.expiresAt.toISOString(),
      }));
  }

  // Topilmagan yoki begona hub — ruxsatsizlik kabi (mavjudlik oshkor bo'lmaydi). Faqat id: snapshot ko'p MB.
  async #hub(ctx: RequestContext, organizationId: string, hubId: string): Promise<string> {
    const [row] = isUuid(hubId)
      ? await this.db
          .select({ id: campusHubs.id })
          .from(campusHubs)
          .where(and(eq(campusHubs.id, hubId), eq(campusHubs.organizationId, organizationId)))
      : [];
    return row?.id ?? this.access.deny(ctx, 'site.create', { targetType: 'campus_hub', targetId: hubId });
  }

  // Hub o'chirilmaydi (faqat revoke), shuning uchun #hub topgan qator bor.
  async #row(id: string): Promise<HubRow> {
    const [row] = await this.db.select().from(campusHubs).where(eq(campusHubs.id, id));
    if (!row) throw new Error('campus hub row vanished');
    return row;
  }

  #view(row: HubRow): CampusHub {
    const devices = (row.snapshot as CampusSnapshot | null)?.devices ?? [];
    return {
      id: row.id,
      name: row.name,
      claimedAt: row.claimedAt.toISOString(),
      revokedAt: row.revokedAt?.toISOString() ?? null,
      lastSyncAt: row.lastSyncAt?.toISOString() ?? null,
      stale: row.lastSyncAt === null || this.now() - row.lastSyncAt.getTime() > STALE_MS,
      devices: { total: devices.length, online: devices.filter((d) => d.online).length },
      policyFailed: devices.reduce((sum, d) => sum + (d.policy?.failed ?? 0), 0),
    };
  }
}
