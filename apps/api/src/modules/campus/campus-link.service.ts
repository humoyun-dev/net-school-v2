import { Inject, Injectable } from '@nestjs/common';
import {
  baselineDocumentSchema,
  type CampusAuditEvent,
  type CampusSnapshot,
  campusAuditEventSchema,
} from '@netschool/contracts';
import { companionPresence } from '@netschool/domain';
import { and, asc, count, eq, inArray, isNull, sql } from 'drizzle-orm';
import pkg from '../../../package.json' with { type: 'json' };
import { DB, type Db } from '../../db/client.ts';
import {
  auditEvents,
  centralLink,
  deviceCapabilities,
  devices,
  lessons,
  organizations,
  rooms,
  sites,
} from '../../db/schema.ts';
import { MAX_DETAILS_BYTES } from '../audit/audit.writer.ts';
import { PolicyService } from '../policy/policy.service.ts';
import { PolicyDeliveryService } from '../policy/policy-delivery.service.ts';
import { utcMicros } from './campus.service.ts';
import { ensureServiceUser } from './campus-executor.service.ts';

export const AUDIT_BATCH = 500;
// Shartnoma (campusSnapshotSchema) chegaralari: oshgani tashlanadi va last_error'da qayd etiladi — bitta ortiqcha
// qiymat butun sinxronlashni (audit bilan birga) to'xtatib qo'ymasin.
export const MAX_SNAPSHOT_SITES = 100;
export const MAX_SNAPSHOT_ROOMS = 2000;
export const MAX_SNAPSHOT_DEVICES = 5000;

export type CentralLink = typeof centralLink.$inferSelect;
type AuditRow = typeof auditEvents.$inferSelect;

// Kampus audit maydonlari cheklanmagan (masalan rad etilgan so'rovning yo'l parametri): markaz chegarasiga qisqartiriladi.
function toCampusEvent(row: AuditRow, at: string): CampusAuditEvent | null {
  const details =
    typeof row.details === 'object' &&
    row.details !== null &&
    !Array.isArray(row.details) &&
    Buffer.byteLength(JSON.stringify(row.details)) <= MAX_DETAILS_BYTES
      ? row.details
      : { truncated: true };
  const parsed = campusAuditEventSchema.safeParse({
    id: row.id,
    siteId: row.siteId,
    actorUserId: row.actorUserId,
    action: row.action.slice(0, 100),
    targetType: row.targetType?.slice(0, 100) ?? null,
    targetId: row.targetId?.slice(0, 200) ?? null,
    result: row.result,
    correlationId: row.correlationId.slice(0, 200),
    details,
    at,
  });
  return parsed.success ? parsed.data : null;
}

// Kampus tomoni: markaz bilan bog' qatori, snapshot va audit partiyasi.
@Injectable()
export class CampusLinkService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(PolicyDeliveryService) private readonly policy: PolicyDeliveryService,
    @Inject(PolicyService) private readonly policies: PolicyService,
  ) {}

  async current(): Promise<CentralLink | null> {
    const [row] = await this.db.select().from(centralLink);
    return row ?? null;
  }

  // 1-bo'lakda join qilingan kampus: xizmat foydalanuvchisi birinchi tick'da. Tashkilot hali yo'q (bootstrap
  // qilinmagan) — keyingi tick'da.
  async ensureServiceUser(link: CentralLink): Promise<void> {
    if (link.serviceUserId) return;
    const [org] = await this.db
      .select({ id: organizations.id })
      .from(organizations)
      .orderBy(asc(organizations.createdAt))
      .limit(1);
    if (!org) return;
    const serviceUserId = await ensureServiceUser(this.db, org.id);
    await this.db.update(centralLink).set({ serviceUserId }).where(eq(centralLink.id, 1));
  }

  // Binolar, xonalar va ro'yxatdan chiqarilmagan kompyuterlar shartnoma chegaralarigacha: binolar va xonalar nom
  // tartibida, kompyuterlar — eng oxirgi faollari. Xona va kompyuter faqat qolgan bino (va xona)da bo'lsa kiradi
  // (markaz boshqasini rad etadi). Matnlar shartnoma uzunligiga qisqartiriladi. `notes` — nima tashlangani.
  // Online va siyosat xulosasi panel qoidalari bilan (companionPresence, PolicyDeliveryService).
  async buildSnapshot(now: number): Promise<{ snapshot: CampusSnapshot; notes: string[] }> {
    const siteRows = await this.db
      .select({ id: sites.id, organizationId: sites.organizationId, name: sites.name })
      .from(sites)
      .orderBy(asc(sites.name), asc(sites.id));
    const keptSites = siteRows.slice(0, MAX_SNAPSHOT_SITES);
    const siteIds = new Set(keptSites.map((s) => s.id));
    const roomRows = await this.db
      .select({ id: rooms.id, siteId: rooms.siteId, name: rooms.name })
      .from(rooms)
      .orderBy(asc(rooms.name), asc(rooms.id));
    const keptRooms = roomRows.filter((r) => siteIds.has(r.siteId)).slice(0, MAX_SNAPSHOT_ROOMS);
    const roomIds = new Set(keptRooms.map((r) => r.id));
    const all = await this.db
      .select({
        id: devices.id,
        organizationId: devices.organizationId,
        siteId: devices.siteId,
        roomId: devices.roomId,
        hostname: devices.hostname,
        lastHeartbeatAt: devices.lastHeartbeatAt,
        helperVersion: sql<string | null>`${devices.helperStatus}->>'version'`,
        os: sql<string | null>`${deviceCapabilities.report}->>'os'`,
      })
      .from(devices)
      .leftJoin(deviceCapabilities, eq(deviceCapabilities.deviceId, devices.id))
      .where(isNull(devices.retiredAt))
      .orderBy(sql`${devices.lastHeartbeatAt} desc nulls last`, asc(devices.id));
    const kept = all
      .filter((d) => siteIds.has(d.siteId) && (d.roomId === null || roomIds.has(d.roomId)))
      .slice(0, MAX_SNAPSHOT_DEVICES);

    const bySite = new Map<string, { organizationId: string; ids: string[] }>();
    for (const d of kept) {
      const group = bySite.get(d.siteId) ?? { organizationId: d.organizationId, ids: [] };
      group.ids.push(d.id);
      bySite.set(d.siteId, group);
    }
    const policy = new Map<string, Record<'applied' | 'failed' | 'unsupported' | 'pending', number>>();
    for (const [siteId, group] of bySite) {
      for (const [id, counts] of await this.policy.baselineSummary(group.organizationId, siteId, group.ids)) {
        policy.set(id, counts);
      }
    }
    const [active] = await this.db.select({ n: count() }).from(lessons).where(eq(lessons.status, 'active'));
    // Bino qatlamining joriy versiyasi (markaz tahriri expectedVersion'i shu). Shartnomaga mos kelmagan eski hujjat —
    // null: bitta bino butun sinxronlashni to'xtatmasin.
    const baselines = await Promise.all(
      keptSites.map(async (s) => {
        const v = await this.policies.current(this.db, {
          organizationId: s.organizationId,
          siteId: s.id,
          layer: 'baseline',
          lessonId: null,
        });
        const doc = v ? baselineDocumentSchema.safeParse(v.document) : null;
        return v && doc?.success ? { version: v.version, document: doc.data } : null;
      }),
    );

    return {
      snapshot: {
        hubVersion: pkg.version.slice(0, 100),
        takenAt: new Date(now).toISOString(),
        sites: keptSites.map((s, i) => ({ id: s.id, name: s.name.slice(0, 200), baseline: baselines[i] ?? null })),
        rooms: keptRooms.map((r) => ({ id: r.id, siteId: r.siteId, name: r.name.slice(0, 200) })),
        devices: kept.map((d) => ({
          id: d.id,
          siteId: d.siteId,
          roomId: d.roomId,
          hostname: d.hostname.slice(0, 255),
          os: d.os?.slice(0, 200) ?? null,
          online: companionPresence(d.lastHeartbeatAt?.getTime() ?? null, now) === 'online',
          lastSeenAt: d.lastHeartbeatAt?.toISOString() ?? null,
          helperVersion: d.helperVersion?.slice(0, 100) ?? null,
          policy: policy.get(d.id) ?? null,
        })),
        activeLessons: active?.n ?? 0,
      },
      notes: [
        ['sites', siteRows.length - keptSites.length, MAX_SNAPSHOT_SITES] as const,
        ['rooms', roomRows.length - keptRooms.length, MAX_SNAPSHOT_ROOMS] as const,
        ['devices', all.length - kept.length, MAX_SNAPSHOT_DEVICES] as const,
      ]
        .filter(([, left]) => left > 0)
        .map(([what, left, limit]) => `${what} left out: ${left} (snapshot limit ${limit})`),
    };
  }

  // Yozuv o'z tranzaksiyasi bilan navbatga tushadi. Tanlash va tasdiqlash vaqt kursoriga bog'liq emas.
  async auditBatch(): Promise<{ audit: CampusAuditEvent[]; invalid: number }> {
    const audit: CampusAuditEvent[] = [];
    let invalid = 0;
    // Kursor faqat shu chaqiruv ichida: mos kelmagan eski qator navbatda qoladi, keyingilarga to'sqinlik qilmaydi.
    let after: { at: string; id: string } | undefined;
    while (audit.length < AUDIT_BATCH) {
      const rows = await this.db
        .select({ row: auditEvents, at: utcMicros(auditEvents.at) })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.campusPending, true),
            after
              ? sql`(${auditEvents.at}, ${auditEvents.id}) > (${after.at}::timestamptz, ${after.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(asc(auditEvents.at), asc(auditEvents.id))
        .limit(AUDIT_BATCH);
      for (const { row, at } of rows) {
        const event = toCampusEvent(row, at);
        if (event) audit.push(event);
        else invalid++;
        if (audit.length === AUDIT_BATCH) break;
      }
      const last = rows.at(-1);
      if (rows.length < AUDIT_BATCH || !last) break;
      after = { at: last.at, id: last.row.id };
    }
    return { audit, invalid };
  }

  async synced(hubId: string, now: number, batch: CampusAuditEvent[], note: string | null): Promise<void> {
    const last = batch.at(-1);
    await this.db.transaction(async (tx) => {
      const [link] = await tx
        .update(centralLink)
        .set({
          lastSyncAt: new Date(now),
          lastError: note,
          ...(last ? { auditCursorAt: last.at, auditCursorId: last.id } : {}),
        })
        .where(and(eq(centralLink.id, 1), eq(centralLink.hubId, hubId)))
        .returning({ id: centralLink.id });
      if (link && last) {
        await tx
          .update(auditEvents)
          .set({ campusPending: false })
          .where(
            inArray(
              auditEvents.id,
              batch.map((e) => e.id),
            ),
          );
      }
    });
  }

  async failed(message: string): Promise<void> {
    await this.db.update(centralLink).set({ lastError: message }).where(eq(centralLink.id, 1));
  }
}
