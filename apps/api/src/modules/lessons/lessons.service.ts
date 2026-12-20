import { Inject, Injectable } from '@nestjs/common';
import type { EndLessonRequest, Lesson, RoomRestart, StartLessonRequest } from '@netschool/contracts';
import { authorize } from '@netschool/domain';
import { and, desc, eq, gt, inArray, isNull } from 'drizzle-orm';
import { Access } from '../../common/access.ts';
import { CLOCK, type Clock } from '../../common/clock.ts';
import { isUniqueViolation, isUuid } from '../../common/db-errors.ts';
import { ApiError } from '../../common/errors.ts';
import { Idempotency } from '../../common/idempotency.ts';
import type { RequestContext } from '../../common/request-context.ts';
import { API_CONFIG, type ApiConfig } from '../../config/config.ts';
import { DB, type Db } from '../../db/client.ts';
import { commands, commandTargets, devices, lessonDevices, lessons, powerActions, rooms } from '../../db/schema.ts';
import { AuditWriter } from '../audit/audit.writer.ts';
import { EventLog, Outbox } from '../events/event-log.ts';
import { HelpRequestsService } from '../help-requests/help-requests.service.ts';
import { closeRemoteSessions } from '../remote-sessions/closing.ts';
import { cancelRestarts, scheduleRestart, warnRestart, withdrawWarnings } from './lesson-restart.ts';

export type LessonRow = typeof lessons.$inferSelect;
export type EndReason = 'teacher' | 'admin' | 'timeout';

const DEFAULT_DURATION_MINUTES = 90;
const TIMEOUT_RESTART_WINDOW_MS = 5 * 60_000;
const OPEN_STATUSES = ['pending', 'sent', 'acknowledged'];

@Injectable()
export class LessonsService {
  constructor(
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly now: Clock,
    @Inject(Access) private readonly access: Access,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(Idempotency) private readonly idempotency: Idempotency,
    @Inject(EventLog) private readonly events: EventLog,
    @Inject(Outbox) private readonly outbox: Outbox,
    @Inject(HelpRequestsService) private readonly help: HelpRequestsService,
  ) {}

  async start(ctx: RequestContext, roomId: string, input: StartLessonRequest, key: string) {
    const actor = this.access.actor(ctx);
    const [room] = isUuid(roomId)
      ? await this.db
          .select()
          .from(rooms)
          .where(and(eq(rooms.id, roomId), eq(rooms.organizationId, actor.organizationId)))
      : [];
    if (!room) return this.access.deny(ctx, 'lesson.start', { targetType: 'room', targetId: roomId });
    await this.access.require(
      ctx,
      'lesson.start',
      { organizationId: room.organizationId, siteId: room.siteId, roomId: room.id },
      { targetType: 'room', targetId: room.id },
    );
    return this.idempotency.run(ctx, `POST /rooms/${room.id}/lessons`, key, input, 201, async (tx) => {
      const now = this.now();
      if (input.recordingAuthorized && !this.config.recordings?.captureEnabled)
        throw new ApiError('capability_unavailable', 'Recording is disabled');
      let lesson: LessonRow | undefined;
      try {
        [lesson] = await tx
          .insert(lessons)
          .values({
            organizationId: room.organizationId,
            siteId: room.siteId,
            roomId: room.id,
            teacherUserId: actor.userId,
            recordingAuthorized: input.recordingAuthorized === true,
            title: input.title ?? null,
            startedAt: new Date(now),
            scheduledEndAt: new Date(now + (input.durationMinutes ?? DEFAULT_DURATION_MINUTES) * 60_000),
          })
          .returning();
      } catch (err) {
        if (isUniqueViolation(err)) throw new ApiError('conflict', 'Room already has an active lesson');
        throw err;
      }
      if (!lesson) throw new Error('lesson insert failed');
      const inRoom = await tx
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.roomId, room.id), isNull(devices.retiredAt)));
      // Boshqa faol darsdagi qurilma (masalan dars davomida ko'chirilgan) o'tkazib yuboriladi.
      const joined = inRoom.length
        ? await tx
            .insert(lessonDevices)
            .values(
              inRoom.map((d) => ({
                lessonId: lesson.id,
                deviceId: d.id,
                organizationId: room.organizationId,
                siteId: room.siteId,
                joinedAt: new Date(now),
              })),
            )
            .onConflictDoNothing()
            .returning({ deviceId: lessonDevices.deviceId })
        : [];
      const deviceIds = joined.map((j) => j.deviceId).sort();
      // Dars paytida kompyuter o'z-o'zidan qayta yuklanmasin.
      await cancelRestarts(
        tx,
        room,
        inRoom.map((d) => d.id),
        now,
      );
      await this.events.append(tx, {
        organizationId: lesson.organizationId,
        siteId: lesson.siteId,
        roomId: lesson.roomId,
        lessonId: lesson.id,
        type: 'lesson.started',
        data: { teacherUserId: lesson.teacherUserId, deviceIds },
      });
      await this.#notify(tx, lesson, deviceIds);
      await this.#audit(tx, lesson, actor.userId, 'lesson.start', ctx.correlationId, {
        deviceCount: deviceIds.length,
        recordingAuthorized: lesson.recordingAuthorized,
      });
      return this.#view(lesson, deviceIds);
    });
  }

  async active(ctx: RequestContext, roomId: string): Promise<Lesson | null> {
    const actor = this.access.actor(ctx);
    const [room] = isUuid(roomId)
      ? await this.db
          .select()
          .from(rooms)
          .where(and(eq(rooms.id, roomId), eq(rooms.organizationId, actor.organizationId)))
      : [];
    if (!room) return this.access.deny(ctx, 'lesson.read', { targetType: 'room', targetId: roomId });
    await this.access.require(
      ctx,
      'lesson.read',
      { organizationId: room.organizationId, siteId: room.siteId, roomId: room.id },
      { targetType: 'room', targetId: room.id },
    );
    const [lesson] = await this.db
      .select()
      .from(lessons)
      .where(and(eq(lessons.roomId, room.id), eq(lessons.status, 'active')));
    return lesson ? this.view(this.db, lesson) : null;
  }

  async get(ctx: RequestContext, lessonId: string): Promise<Lesson> {
    const lesson = await this.readable(ctx, lessonId, 'lesson.read');
    return this.view(this.db, lesson);
  }

  async end(ctx: RequestContext, lessonId: string, input: EndLessonRequest, key: string) {
    const actor = this.access.actor(ctx);
    const lesson = await this.#find(ctx, lessonId, 'lesson.end');
    await this.#requireOwner(ctx, 'lesson.end', lesson);
    if (input.restart) await this.#requireOwner(ctx, 'lesson.restart', lesson);
    const reason: EndReason = actor.userId === lesson.teacherUserId ? 'teacher' : 'admin';
    const result = await this.idempotency.run(ctx, `POST /lessons/${lesson.id}/end`, key, input, 200, (tx) =>
      this.endLesson(tx, lesson.id, reason, actor.userId, ctx.correlationId, input.restart),
    );
    this.outbox.kick();
    return result;
  }

  async roomRestart(ctx: RequestContext, roomId: string): Promise<RoomRestart> {
    const actor = this.access.actor(ctx);
    const [room] = isUuid(roomId)
      ? await this.db
          .select()
          .from(rooms)
          .where(and(eq(rooms.id, roomId), eq(rooms.organizationId, actor.organizationId)))
      : [];
    if (!room) return this.access.deny(ctx, 'lesson.read', { targetType: 'room', targetId: roomId });
    await this.access.require(
      ctx,
      'lesson.read',
      { organizationId: room.organizationId, siteId: room.siteId, roomId: room.id },
      { targetType: 'room', targetId: room.id },
    );
    const [row] = await this.db
      .select({ action: powerActions, teacherUserId: lessons.teacherUserId })
      .from(powerActions)
      .innerJoin(lessons, eq(lessons.id, powerActions.lessonId))
      .where(and(eq(lessons.roomId, room.id), eq(powerActions.status, 'scheduled')))
      .orderBy(desc(powerActions.runAt))
      .limit(1);
    if (!row) return { restart: null };
    // Rad etishni auditga yozmaydigan tekshiruv: tugmalarni ko'rsatish uchun.
    const { allowed } = authorize(actor, 'lesson.restart', {
      organizationId: room.organizationId,
      siteId: room.siteId,
      roomId: room.id,
      ownerUserId: row.teacherUserId,
    });
    return { restart: restartView(row.action, allowed) };
  }

  async restartNow(ctx: RequestContext, lessonId: string, key: string) {
    const { actor, lesson } = await this.#restartable(ctx, lessonId);
    const result = await this.idempotency.run(ctx, `POST /lessons/${lesson.id}/restart`, key, {}, 200, async (tx) => {
      const now = this.now();
      // `scheduled` sharti: PowerWorker boshlab yuborgan amal o'zgartirilmaydi.
      const scheduled = and(eq(powerActions.lessonId, lesson.id), eq(powerActions.status, 'scheduled'));
      const soon = new Date(now + 60_000);
      // Faqat oldinga suriladi: takror bosish qayta yuklashni kechiktirmaydi va qayta ogohlantirmaydi.
      const [action] = await tx
        .update(powerActions)
        .set({ runAt: soon })
        .where(and(scheduled, gt(powerActions.runAt, soon)))
        .returning();
      if (!action) {
        const [pending] = await tx.select().from(powerActions).where(scheduled);
        if (!pending) throw new ApiError('conflict', 'No pending restart');
        return { restart: restartView(pending, true) };
      }
      const { deviceIds } = action.scope as { deviceIds: string[] };
      await withdrawWarnings(tx, [lesson.id], now);
      await warnRestart(tx, lesson, deviceIds, now, 1, actor.userId);
      await this.outbox.enqueue(tx, lesson.organizationId, 'notify.devices', { deviceIds });
      await this.#audit(tx, lesson, actor.userId, 'lesson.restart', ctx.correlationId, {
        deviceCount: deviceIds.length,
      });
      return { restart: restartView(action, true) };
    });
    this.outbox.kick();
    return result;
  }

  async restartCancel(ctx: RequestContext, lessonId: string): Promise<void> {
    const { actor, lesson } = await this.#restartable(ctx, lessonId);
    await this.db.transaction(async (tx) => {
      const [action] = await tx
        .update(powerActions)
        .set({ status: 'cancelled', completedAt: new Date(this.now()) })
        .where(and(eq(powerActions.lessonId, lesson.id), eq(powerActions.status, 'scheduled')))
        .returning({ id: powerActions.id });
      if (!action) throw new ApiError('conflict', 'No pending restart');
      await withdrawWarnings(tx, [lesson.id], this.now());
      await this.#audit(tx, lesson, actor.userId, 'lesson.restart_cancel', ctx.correlationId, {});
    });
  }

  async #restartable(ctx: RequestContext, lessonId: string) {
    const actor = this.access.actor(ctx);
    const lesson = await this.#find(ctx, lessonId, 'lesson.restart');
    await this.#requireOwner(ctx, 'lesson.restart', lesson);
    return { actor, lesson };
  }

  #requireOwner(ctx: RequestContext, action: 'lesson.end' | 'lesson.restart', lesson: LessonRow) {
    return this.access.require(
      ctx,
      action,
      {
        organizationId: lesson.organizationId,
        siteId: lesson.siteId,
        roomId: lesson.roomId,
        ownerUserId: lesson.teacherUserId,
      },
      { targetType: 'lesson', targetId: lesson.id },
    );
  }

  // Bitta tranzaksiyada: dars yopiladi, qurilmalar bo'shaydi, ochiq buyruq target'lari, yordam so'rovlari va masofaviy sessiyalar yopiladi.
  // Chaqiruvchi commit'dan keyin Outbox.kick() qiladi (remote.revoke).
  async endLesson(
    tx: Db,
    lessonId: string,
    reason: EndReason,
    endedBy: string | null,
    correlationId: string,
    restart = false,
  ) {
    const at = new Date(this.now());
    const [lesson] = await tx
      .update(lessons)
      .set({ status: 'ended', endedAt: at, endReason: reason, endedBy })
      .where(and(eq(lessons.id, lessonId), eq(lessons.status, 'active')))
      .returning();
    if (!lesson) throw new ApiError('conflict', 'Lesson has already ended');
    const released = await tx
      .update(lessonDevices)
      .set({ releasedAt: at })
      .where(and(eq(lessonDevices.lessonId, lesson.id), isNull(lessonDevices.releasedAt)))
      .returning({ deviceId: lessonDevices.deviceId });
    const lessonCommands = tx.select({ id: commands.id }).from(commands).where(eq(commands.lessonId, lesson.id));
    const cancelled = await tx
      .update(commandTargets)
      .set({ status: 'cancelled', updatedAt: at, finishedAt: at })
      .where(and(inArray(commandTargets.commandId, lessonCommands), inArray(commandTargets.status, OPEN_STATUSES)))
      .returning({ commandId: commandTargets.commandId });
    const deviceIds = released.map((r) => r.deviceId).sort();
    // Xona voqeasidan oldin: qator lock'lari (yordam, sessiya) xona lock'idan oldin olinadi (closing.ts dagi lock tartibi);
    // yordam voqealari sessiyalardan keyin.
    const clearedHelp = await this.help.clearOpen(tx, { lessonId: lesson.id }, 'lesson_ended', endedBy);
    // P2a: SFU sessiyasi alohida bekor qilinadi (spec §5).
    if (lesson.showId) {
      await this.outbox.enqueue(tx, lesson.organizationId, 'media.close', { roomName: lesson.showId });
    }
    await closeRemoteSessions(tx, { lessonId: lesson.id }, 'lesson_ended', at, endedBy, correlationId, {
      events: this.events,
      outbox: this.outbox,
      audit: this.audit,
    });
    await this.help.announceCleared(tx, clearedHelp);
    await this.events.append(tx, {
      organizationId: lesson.organizationId,
      siteId: lesson.siteId,
      roomId: lesson.roomId,
      lessonId: lesson.id,
      type: 'lesson.ended',
      data: { reason, cancelledTargets: cancelled.length },
    });
    // Vaqt tugab yopilsa o'qituvchiga qaror uchun 10 daqiqa beriladi; o'zi tanlasa 1 daqiqa.
    // Kech topilgan dars (hub o'chiq turgan) qayta yuklanmaydi: o'sha paytda xonada boshqa dars bo'lishi mumkin.
    const fresh = this.now() - lesson.scheduledEndAt.getTime() <= TIMEOUT_RESTART_WINDOW_MS;
    const restartInMinutes = reason === 'timeout' ? (fresh ? 10 : null) : restart ? 1 : null;
    if (restartInMinutes) {
      await scheduleRestart(tx, lesson, deviceIds, this.now(), restartInMinutes, endedBy ?? lesson.teacherUserId);
    }
    await this.#notify(tx, lesson, deviceIds);
    await this.#audit(tx, lesson, endedBy, 'lesson.end', correlationId, {
      reason,
      cancelledTargets: cancelled.length,
      restartInMinutes,
    });
    return this.view(tx, lesson);
  }

  // lesson.read yoki boshqa action uchun: topilmasa/begona — bir xil 403.
  async readable(ctx: RequestContext, lessonId: string, action: 'lesson.read' | 'command.read'): Promise<LessonRow> {
    const lesson = await this.#find(ctx, lessonId, action);
    await this.access.require(
      ctx,
      action,
      { organizationId: lesson.organizationId, siteId: lesson.siteId, roomId: lesson.roomId },
      { targetType: 'lesson', targetId: lesson.id },
    );
    return lesson;
  }

  async view(db: Db, lesson: LessonRow): Promise<Lesson> {
    const joined = await db
      .select({ deviceId: lessonDevices.deviceId })
      .from(lessonDevices)
      .where(eq(lessonDevices.lessonId, lesson.id));
    return this.#view(
      lesson,
      joined.map((j) => j.deviceId),
    );
  }

  async #find(
    ctx: RequestContext,
    lessonId: string,
    action: 'lesson.read' | 'lesson.end' | 'lesson.restart' | 'command.read',
  ) {
    const actor = this.access.actor(ctx);
    const [row] = isUuid(lessonId)
      ? await this.db
          .select()
          .from(lessons)
          .where(and(eq(lessons.id, lessonId), eq(lessons.organizationId, actor.organizationId)))
      : [];
    return row ?? this.access.deny(ctx, action, { targetType: 'lesson', targetId: lessonId });
  }

  #view(lesson: LessonRow, deviceIds: string[]): Lesson {
    return {
      id: lesson.id,
      siteId: lesson.siteId,
      roomId: lesson.roomId,
      teacherUserId: lesson.teacherUserId,
      title: lesson.title,
      status: lesson.status as Lesson['status'],
      startedAt: lesson.startedAt.toISOString(),
      scheduledEndAt: lesson.scheduledEndAt.toISOString(),
      endedAt: lesson.endedAt?.toISOString() ?? null,
      endReason: (lesson.endReason as EndReason | null) ?? null,
      deviceIds: [...deviceIds].sort(),
    };
  }

  async #notify(tx: Db, lesson: LessonRow, deviceIds: string[]) {
    await this.outbox.enqueue(tx, lesson.organizationId, 'notify.rooms', { roomIds: [lesson.roomId] });
    if (deviceIds.length) await this.outbox.enqueue(tx, lesson.organizationId, 'notify.devices', { deviceIds });
  }

  #audit(
    tx: Db,
    lesson: LessonRow,
    actorUserId: string | null,
    action: string,
    correlationId: string,
    details: Record<string, unknown>,
  ) {
    return this.audit.write(
      tx,
      {
        organizationId: lesson.organizationId,
        siteId: lesson.siteId,
        actorUserId,
        action,
        targetType: 'lesson',
        targetId: lesson.id,
        result: 'succeeded',
        details,
      },
      correlationId,
    );
  }
}

function restartView(action: typeof powerActions.$inferSelect, canManage: boolean) {
  const { deviceIds } = action.scope as { deviceIds: string[] };
  // Dars-tugashi amalida lessonId doim bor (shart bilan tanlanadi).
  return {
    lessonId: action.lessonId as string,
    runAt: action.runAt.toISOString(),
    deviceCount: deviceIds.length,
    canManage,
  };
}
