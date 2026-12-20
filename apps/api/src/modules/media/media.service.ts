import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { ShowAccess, StartedShow, WatchStatus } from '@netschool/contracts';
import { companionPresence, STALE_AFTER_MS } from '@netschool/domain';
import { and, eq, gt, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { Access } from '../../common/access.ts';
import { CLOCK, type Clock } from '../../common/clock.ts';
import { isUuid } from '../../common/db-errors.ts';
import { ApiError } from '../../common/errors.ts';
import type { RequestContext } from '../../common/request-context.ts';
import { API_CONFIG, type ApiConfig } from '../../config/config.ts';
import { DB, type Db } from '../../db/client.ts';
import { devices, lessonDevices, lessons } from '../../db/schema.ts';
import { AuditWriter } from '../audit/audit.writer.ts';
import type { AuthenticatedDevice } from '../devices/device-auth.guard.ts';
import { Outbox } from '../events/event-log.ts';
import { accessToken, liveShow, type MediaConfig, roomService, SHOW_LEASE_MS } from './livekit.ts';

type LessonRow = typeof lessons.$inferSelect;

const NO_SHOW = { showId: null, showSeenAt: null, showDeviceId: null };
const publishGrant = (room: string, sources: string[]) => ({
  room,
  roomJoin: true,
  canPublish: true,
  canSubscribe: false,
  canPublishData: false,
  canPublishSources: sources,
});
const watchGrant = (room: string) => ({
  room,
  roomJoin: true,
  canPublish: false,
  canSubscribe: true,
  canPublishData: false,
});

// Har ko'rsatuvning o'z xonasi (nomi — yangi id): qayta boshlash eskisi bilan aralashmaydi. LiveKit'da `auto_create: false`: o'chirilgan xonaga eski token bilan qayta kirib bo'lmaydi.
@Injectable()
export class MediaService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly now: Clock,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(Access) private readonly access: Access,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(Outbox) private readonly outbox: Outbox,
  ) {}

  get enabled(): boolean {
    return Boolean(this.config.media);
  }

  async start(ctx: RequestContext, lessonId: string, deviceId?: string): Promise<StartedShow> {
    const lesson = await this.#owned(ctx, lessonId);
    const media = this.#media();
    if (lesson.status !== 'active') throw new ApiError('conflict', 'Lesson has ended', 'lesson_ended');
    if (deviceId) await this.#presentable(lesson.id, deviceId);
    const showId = randomUUID();
    try {
      await roomService(media, 'CreateRoom', { name: showId, emptyTimeout: 600 }, this.now());
    } catch {
      throw new ApiError('upstream_unavailable', 'Media server is not available');
    }
    const live = await this.db.transaction(async (tx) => {
      const [before] = await tx
        .select({ showId: lessons.showId })
        .from(lessons)
        .where(eq(lessons.id, lesson.id))
        .for('update');
      const [row] = await tx
        .update(lessons)
        .set({ showId, showSeenAt: new Date(this.now()), showDeviceId: deviceId ?? null })
        .where(and(eq(lessons.id, lesson.id), eq(lessons.status, 'active')))
        .returning({ id: lessons.id });
      // Shu orada dars tugagan: yaratilgan xona o'chiriladi. Oldingi ko'rsatuv xonasi ham yopiladi.
      const stale = row ? before?.showId : showId;
      if (stale) await this.outbox.enqueue(tx, lesson.organizationId, 'media.close', { roomName: stale });
      if (row) await this.#audit(tx, ctx, lesson, 'lesson.show_start', deviceId ? { deviceId } : undefined);
      return Boolean(row);
    });
    this.outbox.kick();
    if (!live) throw new ApiError('conflict', 'Lesson has ended', 'lesson_ended');
    const identity = this.access.actor(ctx).userId;
    // O'quvchi taqdim etsa o'qituvchi faqat ko'radi.
    const access = deviceId
      ? this.#access(identity, 'watch', watchGrant(showId))
      : this.#access(identity, 'publish', publishGrant(showId, ['screen_share', 'screen_share_audio']));
    return { ...access, showId };
  }

  async renew(ctx: RequestContext, lessonId: string, showId: string): Promise<void> {
    const lesson = await this.#owned(ctx, lessonId);
    const [row] = await this.db
      .update(lessons)
      .set({ showSeenAt: new Date(this.now()) })
      .where(
        and(
          eq(lessons.id, lesson.id),
          eq(lessons.status, 'active'),
          eq(lessons.showId, showId),
          gt(lessons.showSeenAt, new Date(this.now() - SHOW_LEASE_MS)),
        ),
      )
      .returning({ id: lessons.id });
    if (!row) throw new ApiError('conflict', 'Nothing is being shown', 'not_showing');
  }

  async stop(ctx: RequestContext, lessonId: string, showId: string): Promise<void> {
    const lesson = await this.#owned(ctx, lessonId);
    await this.db.transaction(async (tx) => {
      const [stopped] = await tx
        .update(lessons)
        .set(NO_SHOW)
        .where(and(eq(lessons.id, lesson.id), eq(lessons.showId, showId)))
        .returning({ id: lessons.id });
      if (!stopped) return;
      await this.outbox.enqueue(tx, lesson.organizationId, 'media.close', { roomName: showId });
      await this.#audit(tx, ctx, lesson, 'lesson.show_stop');
    });
    this.outbox.kick();
  }

  // Yangilanmay qolgan (tab yopilgan, aloqa uzilgan) yoki taqdim etuvchi kompyuteri yo'qolgan ko'rsatuvlar.
  async expireShows(now: number): Promise<void> {
    if (!this.config.media) return;
    const gone = sql`exists (select 1 from ${devices} where ${devices.id} = ${lessons.showDeviceId}
      and (${devices.lastHeartbeatAt} is null or ${devices.lastHeartbeatAt} <= ${new Date(now - 2 * STALE_AFTER_MS).toISOString()}::timestamptz))`;
    const stale = or(lte(lessons.showSeenAt, new Date(now - SHOW_LEASE_MS)), gone);
    await this.db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: lessons.id, showId: lessons.showId, organizationId: lessons.organizationId })
        .from(lessons)
        .where(and(isNotNull(lessons.showId), stale))
        .for('update');
      for (const row of rows) {
        await tx.update(lessons).set(NO_SHOW).where(eq(lessons.id, row.id));
        await this.outbox.enqueue(tx, row.organizationId, 'media.close', { roomName: row.showId as string });
      }
    });
  }

  async #deviceShow(device: AuthenticatedDevice, teacherOnly: boolean) {
    this.#media();
    const [row] = await this.db
      .select({
        lessonId: lessons.id,
        showId: lessons.showId,
        showSeenAt: lessons.showSeenAt,
        presenter: lessons.showDeviceId,
        locked: lessonDevices.overlayLocked,
      })
      .from(lessonDevices)
      .innerJoin(lessons, eq(lessons.id, lessonDevices.lessonId))
      .where(
        and(
          eq(lessonDevices.deviceId, device.id),
          eq(lessons.organizationId, device.organizationId),
          eq(lessons.siteId, device.siteId),
          isNull(lessonDevices.releasedAt),
          eq(lessons.status, 'active'),
        ),
      );
    const showId = row && liveShow(row, this.now());
    if (!showId || (teacherOnly && (row.locked || row.presenter !== null))) {
      throw new ApiError('conflict', 'Nothing is being shown', 'not_showing');
    }
    return { lessonId: row.lessonId, showId, presenter: row.presenter };
  }

  // Tomoshabin dars holatini tekshirganda heartbeat yubormaydi va yangi token olmaydi.
  async watchStatus(device: AuthenticatedDevice): Promise<WatchStatus> {
    const { lessonId, showId } = await this.#deviceShow(device, true);
    return { lessonId, showId };
  }

  async watch(device: AuthenticatedDevice, expectedShowId?: string): Promise<ShowAccess> {
    const { showId, presenter } = await this.#deviceShow(device, expectedShowId !== undefined);
    if (expectedShowId !== undefined && expectedShowId !== showId) {
      throw new ApiError('conflict', 'Nothing is being shown', 'not_showing');
    }
    // Sinfdoshlar bir-birining qurilma id'sini ko'rmaydi: tomoshabin yashirin, taqdim etuvchi xona nomi bilan.
    if (presenter === device.id) {
      return this.#access(`presenter-${showId}`, 'publish', publishGrant(showId, ['screen_share']));
    }
    return this.#access(device.id, 'watch', { ...watchGrant(showId), hidden: true });
  }

  // Outbox orqali: media server javob bermasa qayta uriniladi.
  async closeRoom(roomName: string): Promise<void> {
    if (this.config.media) await roomService(this.config.media, 'DeleteRoom', { room: roomName }, this.now());
  }

  // Faqat shu darsda turgan va hozir online kompyuter taqdim eta oladi.
  async #presentable(lessonId: string, deviceId: string): Promise<void> {
    const [row] = await this.db
      .select({ lastHeartbeatAt: devices.lastHeartbeatAt })
      .from(lessonDevices)
      .innerJoin(devices, eq(devices.id, lessonDevices.deviceId))
      .where(
        and(
          eq(lessonDevices.lessonId, lessonId),
          eq(lessonDevices.deviceId, deviceId),
          isNull(lessonDevices.releasedAt),
        ),
      );
    if (!row) throw new ApiError('conflict', 'This computer is not in the lesson', 'not_in_lesson');
    if (companionPresence(row.lastHeartbeatAt?.getTime() ?? null, this.now()) !== 'online') {
      throw new ApiError('device_offline');
    }
  }

  #access(identity: string, role: ShowAccess['role'], video: Record<string, unknown>): ShowAccess {
    return {
      role,
      url: this.config.publicOrigin.replace(/^https:/, 'wss:'),
      token: accessToken(this.#media(), identity, video, this.now()),
    };
  }

  #media(): MediaConfig {
    if (!this.config.media) throw new ApiError('capability_unavailable', 'Screen sharing is not configured');
    return this.config.media;
  }

  async #owned(ctx: RequestContext, lessonId: string): Promise<LessonRow> {
    const actor = this.access.actor(ctx);
    const [lesson] = isUuid(lessonId)
      ? await this.db
          .select()
          .from(lessons)
          .where(and(eq(lessons.id, lessonId), eq(lessons.organizationId, actor.organizationId)))
      : [];
    if (!lesson) return this.access.deny(ctx, 'command.issue', { targetType: 'lesson', targetId: lessonId });
    await this.access.require(
      ctx,
      'command.issue',
      {
        organizationId: lesson.organizationId,
        siteId: lesson.siteId,
        roomId: lesson.roomId,
        ownerUserId: lesson.teacherUserId,
      },
      { targetType: 'lesson', targetId: lesson.id },
    );
    return lesson;
  }

  #audit(tx: Db, ctx: RequestContext, lesson: LessonRow, action: string, details?: Record<string, unknown>) {
    return this.audit.write(
      tx,
      {
        organizationId: lesson.organizationId,
        siteId: lesson.siteId,
        actorUserId: this.access.actor(ctx).userId,
        action,
        targetType: 'lesson',
        targetId: lesson.id,
        result: 'succeeded',
        details,
      },
      ctx.correlationId,
    );
  }
}
