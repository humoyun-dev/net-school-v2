import { Inject, Injectable } from '@nestjs/common';
import {
  type CapabilityReport,
  type HelperLockState,
  type HelperStatus,
  RECORDING_LEASE_MS,
} from '@netschool/contracts';
import { HEARTBEAT_INTERVAL_MS, THUMBNAIL_INTERVAL_MS, THUMBNAIL_MAX_WIDTH } from '@netschool/domain';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { canonical } from '../../common/canonical-json.ts';
import { CLOCK, type Clock } from '../../common/clock.ts';
import { API_CONFIG, type ApiConfig } from '../../config/config.ts';
import { DB, type Db } from '../../db/client.ts';
import {
  deviceCapabilities,
  deviceRecordings,
  devices,
  lessonDevices,
  lessonRecordingGrants,
  lessons,
} from '../../db/schema.ts';
import { pendingAccountActionOf } from '../accounts/accounts.service.ts';
import { AuditWriter } from '../audit/audit.writer.ts';
import { HelpRequestsService } from '../help-requests/help-requests.service.ts';
import { liveShow } from '../media/livekit.ts';
import { PolicyDeliveryService } from '../policy/policy-delivery.service.ts';
import { suspensionsOf } from '../policy/suspension.service.ts';
import { pendingSoftwareOf } from '../software/rollout.service.ts';
import { ThumbnailWatch } from '../thumbnails/thumbnail-watch.ts';
import { AgentStatus } from './agent-status.ts';
import type { AuthenticatedDevice } from './device-auth.guard.ts';

// O'zgargan capability kalitlari va yuqori darajadagi maydonlar (os, desktopSession, …).
function changedKeys(before: CapabilityReport | null, after: CapabilityReport): string[] {
  const changed = new Set<string>();
  const top = ['protocolVersion', 'os', 'architecture', 'desktopSession'] as const;
  for (const field of top) if (canonical(before?.[field]) !== canonical(after[field])) changed.add(field);
  const caps = new Set([...Object.keys(before?.capabilities ?? {}), ...Object.keys(after.capabilities)]);
  for (const name of caps) {
    if (canonical(before?.capabilities[name]) !== canonical(after.capabilities[name])) changed.add(name);
  }
  return [...changed].sort();
}

export const OVERLAY_LEASE_MS = 120_000;

// Ekran yozuvi (darsda ham, darssiz ham bir xil). Ekran o'z o'lchamida, 1080p qutisigacha: 720p'ga kichraytirish matnni
// xiralashtirardi. Haqiqiy oqim ~20 kbit/s (statik ekran, 2026-12-20 o'lchov); 600 — harakatli ekran uchun yuqori chegara.
// Bo'lak 10 s: dars erta tugatilsa ochiq bo'lak saqlanmaydi, shuning uchun yo'qotish ham ko'pi bilan ~10 s (ADR 0030).
export const RECORDING_DIRECTIVE = { segmentSeconds: 10, fps: 2, maxWidth: 1920, bitrateKbps: 600 } as const;

// Imtihon yozuvi (darssiz doimiy): bo'lak darsdagidek 10 s, chunki kompyuter o'chsa tugamagan bo'lak yo'qoladi.
export const EXAM_RECORDING_DIRECTIVE = { segmentSeconds: 10, fps: 2, maxWidth: 1920, bitrateKbps: 600 } as const;

@Injectable()
export class PresenceService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly now: Clock,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(HelpRequestsService) private readonly help: HelpRequestsService,
    @Inject(PolicyDeliveryService) private readonly policy: PolicyDeliveryService,
    @Inject(AgentStatus) private readonly agents: AgentStatus,
    @Inject(ThumbnailWatch) private readonly watch: ThumbnailWatch,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
  ) {}

  // Qurilmaning faol darsi va uning overlay holati (yo'q bo'lsa null). Heartbeat va helper lock-state bitta so'rovdan foydalanadi.
  async #activeLock(deviceId: string): Promise<
    | (Omit<
        HelperLockState,
        'baseline' | 'lesson' | 'accountAction' | 'softwareAction' | 'appBlockSuspension' | 'meshAgentOnline'
      > & {
        lessonId: string;
        show: string | null;
      })
    | null
  > {
    const [joined] = await this.db
      .select({
        lessonId: lessonDevices.lessonId,
        locked: lessonDevices.overlayLocked,
        seq: lessonDevices.overlaySeq,
        showId: lessons.showId,
        showSeenAt: lessons.showSeenAt,
      })
      .from(lessonDevices)
      .innerJoin(lessons, eq(lessons.id, lessonDevices.lessonId))
      .where(and(eq(lessonDevices.deviceId, deviceId), isNull(lessonDevices.releasedAt), eq(lessons.status, 'active')));
    if (!joined) return null;
    return {
      lessonId: joined.lessonId,
      show: liveShow(joined, this.now()),
      locked: joined.locked,
      sequence: joined.seq === null ? null : String(joined.seq),
      // Qurilma lease'ni monoton taymer bilan hisoblaydi; absolyut vaqt faqat ma'lumot uchun (spec §10).
      leaseSeconds: OVERLAY_LEASE_MS / 1000,
    };
  }

  // OS helper uchun bloklash holati: faol dars overlay'ining ko'zgusi, dars yo'q bo'lsa ochiq. Holat yaratmaydi va presence'ni yangilamaydi.
  async lockStateOf(device: AuthenticatedDevice): Promise<HelperLockState> {
    const active = await this.#activeLock(device.id);
    const hint = await this.policy.hintOf(device, active?.lessonId ?? null);
    return {
      locked: active?.locked ?? false,
      sequence: active?.sequence ?? null,
      leaseSeconds: OVERLAY_LEASE_MS / 1000,
      baseline: hint.baseline,
      lesson: hint.lesson,
      accountAction: (await pendingAccountActionOf(this.db, device.id, this.now()))?.id ?? null,
      softwareAction: (await pendingSoftwareOf(this.db, device.id))?.id ?? null,
      appBlockSuspension: (await suspensionsOf(this.db, [device.id], this.now())).get(device.id)?.id ?? null,
      meshAgentOnline: await this.agents.online(device.id),
    };
  }

  // Helper holati faqat oxirgisi saqlanadi (qabul vaqti bilan); har hisobotga audit yozilmaydi.
  async reportHelperStatus(device: AuthenticatedDevice, status: HelperStatus): Promise<void> {
    await this.db
      .update(devices)
      .set({ helperStatus: status, helperStatusAt: new Date(this.now()) })
      .where(and(eq(devices.id, device.id), isNull(devices.retiredAt)));
  }

  // Faqat tutash ruxsatlarni uzaytiramiz. Oflayn bo‘shliq bitta ruxsatga qo‘shilib ketmaydi.
  async #grantRecording(deviceId: string, lessonId: string) {
    return this.db.transaction(async (tx) => {
      const [member] = await tx
        .select({ org: lessons.organizationId, site: lessons.siteId, end: lessons.scheduledEndAt })
        .from(lessonDevices)
        .innerJoin(lessons, eq(lessons.id, lessonDevices.lessonId))
        .where(
          and(
            eq(lessonDevices.deviceId, deviceId),
            eq(lessons.id, lessonId),
            isNull(lessonDevices.releasedAt),
            eq(lessons.status, 'active'),
            eq(lessons.recordingAuthorized, true),
          ),
        )
        .for('update', { of: lessonDevices });
      const now = this.now();
      if (!member || member.end.getTime() <= now) return undefined;
      const expires = Math.min(now + RECORDING_LEASE_MS, member.end.getTime());
      const at = new Date(now);
      const expiresAt = new Date(expires);
      const pair = and(eq(lessonRecordingGrants.lessonId, lessonId), eq(lessonRecordingGrants.deviceId, deviceId));
      const [last] = await tx
        .select()
        .from(lessonRecordingGrants)
        .where(pair)
        .orderBy(desc(lessonRecordingGrants.startsAt))
        .limit(1);
      if (last && last.startsAt <= at && last.expiresAt >= at) {
        await tx
          .update(lessonRecordingGrants)
          .set({ expiresAt })
          .where(and(pair, eq(lessonRecordingGrants.startsAt, last.startsAt)));
      } else {
        // Hub soati orqaga sakrasa ruxsatlar muddati chalkashmasligi uchun kutamiz.
        if (last && last.startsAt > at) return undefined;
        await tx
          .insert(lessonRecordingGrants)
          .values({ organizationId: member.org, siteId: member.site, lessonId, deviceId, startsAt: at, expiresAt });
      }
      return { ...RECORDING_DIRECTIVE, leaseMs: expires - now, expiresAt: expiresAt.toISOString() };
    });
  }

  // Javob qurilmaning faol darsini va overlay lease'ini beradi: lease yangilanmasa overlay o'zi tushadi (spec §10).
  async heartbeat(device: AuthenticatedDevice, visibleRecorder = false) {
    const now = this.now();
    await this.db
      .update(devices)
      .set({ lastHeartbeatAt: new Date(now) })
      .where(eq(devices.id, device.id));
    const joined = await this.#activeLock(device.id);
    const lease =
      joined && visibleRecorder && this.config.recordings?.captureEnabled
        ? await this.#grantRecording(device.id, joined.lessonId)
        : undefined;
    // Imtihon lease'i darsdan mustaqil: admin shu qurilmaga yoqqan bo'lsa, dars bo'lmasa ham beriladi (mijoz dars lease'ini afzal ko'radi).
    const examLease =
      visibleRecorder && this.config.recordings?.captureEnabled ? await this.#examLease(device.id, now) : undefined;
    return {
      heartbeatIntervalSeconds: HEARTBEAT_INTERVAL_MS / 1000,
      lesson: joined
        ? {
            id: joined.lessonId,
            overlay: {
              locked: joined.locked,
              sequence: joined.sequence,
              leaseExpiresAt: new Date(now + OVERLAY_LEASE_MS).toISOString(),
              leaseSeconds: joined.leaseSeconds,
            },
            thumbnails: { intervalMs: THUMBNAIL_INTERVAL_MS, maxWidth: THUMBNAIL_MAX_WIDTH },
            ...(lease ? { recordingLease: lease } : {}),
            helpRequest: await this.help.openOfDevice(this.db, joined.lessonId, device.id),
            show: joined.show,
          }
        : null,
      ...(examLease ? { recordingLease: examLease } : {}),
      // Darsda yo'riqnoma `lesson.thumbnails`da; darssiz faqat admin kuzatayotgan qurilmaga.
      ...(!joined && this.watch.isWatched(device.id)
        ? { thumbnails: { intervalMs: THUMBNAIL_INTERVAL_MS, maxWidth: THUMBNAIL_MAX_WIDTH } }
        : {}),
      policy: await this.policy.hintOf(device, joined?.lessonId ?? null),
    };
  }

  // Ochiq device_recordings oynasi bo'lsa (admin yoqqan) imtihon lease'i; grant jadvalisiz, har heartbeat'da qayta beriladi.
  async #examLease(deviceId: string, now: number) {
    const [row] = await this.db
      .select({ enabledAt: deviceRecordings.enabledAt })
      .from(deviceRecordings)
      .where(and(eq(deviceRecordings.deviceId, deviceId), isNull(deviceRecordings.disabledAt)))
      .limit(1);
    if (!row) return undefined;
    return {
      ...EXAM_RECORDING_DIRECTIVE,
      leaseMs: RECORDING_LEASE_MS,
      expiresAt: new Date(now + RECORDING_LEASE_MS).toISOString(),
      startedAt: row.enabledAt.toISOString(),
    };
  }

  // Har hisobot saqlanadi; audit faqat haqiqiy o'zgarishda (heartbeat shovqini yo'q).
  async reportCapabilities(device: AuthenticatedDevice, report: CapabilityReport, correlationId: string) {
    const reportedAt = new Date(this.now());
    await this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(deviceCapabilities)
        .where(eq(deviceCapabilities.deviceId, device.id))
        .for('update');
      const changed = changedKeys((existing?.report as CapabilityReport | undefined) ?? null, report);
      if (existing && changed.length === 0) {
        await tx.update(deviceCapabilities).set({ reportedAt }).where(eq(deviceCapabilities.deviceId, device.id));
        return;
      }
      await tx
        .insert(deviceCapabilities)
        .values({ deviceId: device.id, organizationId: device.organizationId, report, reportedAt })
        .onConflictDoUpdate({ target: deviceCapabilities.deviceId, set: { report, reportedAt } });
      await this.audit.write(
        tx,
        {
          organizationId: device.organizationId,
          siteId: device.siteId,
          actorUserId: null,
          action: 'device.capabilities_changed',
          targetType: 'device',
          targetId: device.id,
          result: 'succeeded',
          details: { changed },
        },
        correlationId,
      );
    });
  }
}
