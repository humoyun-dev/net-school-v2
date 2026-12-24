import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { and, eq, inArray, isNotNull, lte } from 'drizzle-orm';
import { CLOCK, type Clock } from '../../common/clock.ts';
import { ApiError } from '../../common/errors.ts';
import { DB, type Db } from '../../db/client.ts';
import { authSessions, commands, commandTargets, events, idempotencyKeys, lessons, outbox } from '../../db/schema.ts';
import { AccountsService } from '../accounts/accounts.service.ts';
import { AuditWriter } from '../audit/audit.writer.ts';
import { CampusActionsService } from '../campus/campus-actions.service.ts';
import { EventLog, Outbox } from '../events/event-log.ts';
import { LessonFilesService } from '../lesson-files/lesson-files.service.ts';
import { LessonsService } from '../lessons/lessons.service.ts';
import { MediaService } from '../media/media.service.ts';
import { SuspensionService } from '../policy/suspension.service.ts';
import { RecordingsService } from '../recordings/recordings.service.ts';
import { closeRemoteSessions } from '../remote-sessions/closing.ts';
import { CatalogService } from '../software/catalog.service.ts';
import { RolloutService } from '../software/rollout.service.ts';
import { WORKERS_ENABLED } from './outbox.worker.ts';

const DAY = 24 * 60 * 60 * 1000;
export const RETENTION = { idempotencyMs: DAY, outboxMs: DAY, eventsMs: 7 * DAY } as const;
const INTERVAL_MS = 1_000;
const PURGE_EVERY_MS = 60_000;
const ARCHIVE_SCAN_MS = 60 * PURGE_EVERY_MS;
const OPEN = ['pending', 'sent', 'acknowledged'];

// Muddat va tozalash: eskirgan target'lar (buyruq va hisob amali), tugagan taqiq istisnolari va yetkazilmagan kampus amallari (audit), vaqti tugagan darslar, yangilanmagan masofaviy sessiyalar, eski yozuvlar.
@Injectable()
export class MaintenanceWorker implements OnApplicationBootstrap, OnModuleDestroy {
  readonly #log = new Logger('MaintenanceWorker');
  #timer: NodeJS.Timeout | undefined;
  #running = false;
  #lastPurge: number | undefined;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly now: Clock,
    @Inject(WORKERS_ENABLED) private readonly enabled: boolean,
    @Inject(LessonsService) private readonly lessons: LessonsService,
    @Inject(EventLog) private readonly events: EventLog,
    @Inject(Outbox) private readonly outbox: Outbox,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(RolloutService) private readonly rollout: RolloutService,
    @Inject(CatalogService) private readonly catalog: CatalogService,
    @Inject(LessonFilesService) private readonly files: LessonFilesService,
    @Inject(RecordingsService) private readonly recordings: RecordingsService,
    @Inject(MediaService) private readonly media: MediaService,
    @Inject(SuspensionService) private readonly suspensions: SuspensionService,
    @Inject(CampusActionsService) private readonly campusActions: CampusActionsService,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.enabled) return;
    this.#timer = setInterval(() => void this.#safeTick(), INTERVAL_MS);
  }

  onModuleDestroy(): void {
    clearInterval(this.#timer);
  }

  async tick(now: number): Promise<{
    expiredTargets: number;
    expiredAccountTargets: number;
    endedLessons: number;
    expiredSessions: number;
    purged: number;
  }> {
    const expiredTargets = await this.#expire(now);
    // Yordamchi muddat qadamlari bir-birini to'xtatmaydi: biri doimiy xato bersa ham dars tugashi, sessiya muddati va
    // tozalash ishlayveradi; xato oxirida qayta tashlanadi (worker tick'ni muvaffaqiyatsiz deb biladi).
    const failures: unknown[] = [];
    const settle = async <T>(step: string, run: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await run();
      } catch (err) {
        failures.push(err);
        this.#log.warn(`Maintenance step ${step} failed: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      }
    };
    const expiredAccountTargets = (await settle('accounts', () => this.accounts.expireDue(now))) ?? 0;
    await settle('rollout', () => this.rollout.advanceAll(now));
    await settle('suspensions', () => this.suspensions.expireDue(now));
    await settle('campus', () => this.campusActions.expireDue(now));
    await settle('media', () => this.media.expireShows(now));
    const endedLessons = await this.#endOverdue(now);
    const expiredSessions = await this.#expireSessions(now);
    // Tozalash og'ir: daqiqada bir marta.
    let purged = 0;
    // Soat orqaga ketsa (now < oxirgi) ham tozalash to'xtab qolmaydi.
    const last = this.#lastPurge;
    if (last === undefined || now < last || now - last >= PURGE_EVERY_MS) {
      const scanArchive =
        last === undefined || now < last || Math.floor(last / ARCHIVE_SCAN_MS) !== Math.floor(now / ARCHIVE_SCAN_MS);
      purged = (await settle('packages', () => this.catalog.purge(now))) ?? 0;
      purged += await this.#purge(now);
      try {
        purged += await this.files.purge(now);
      } finally {
        // Yozuv hajmi chegarasini faqat shu tozalash ushlaydi: dars fayllaridagi xato uni to'xtatib qo'ymasin.
        purged += await this.recordings.purge(now, scanArchive);
      }
      this.#lastPurge = now;
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, `${failures.length} maintenance steps failed`);
    return { expiredTargets, expiredAccountTargets, endedLessons, expiredSessions, purged };
  }

  // Shartli: receipt yoki dars tugashi bilan terminal bo'lgan target'ga tegilmaydi.
  async #expire(now: number): Promise<number> {
    const at = new Date(now);
    return this.db.transaction(async (tx) => {
      // Ochiq target'lar (partial indeks) → buyruq muddati; butun commands tarixi skanerlanmaydi.
      const expired = await tx
        .update(commandTargets)
        .set({ status: 'expired', updatedAt: at, finishedAt: at })
        .from(commands)
        .where(
          and(
            eq(commands.id, commandTargets.commandId),
            inArray(commandTargets.status, OPEN),
            lte(commands.expiresAt, at),
          ),
        )
        .returning({ commandId: commandTargets.commandId, deviceId: commandTargets.deviceId });
      if (expired.length === 0) return 0;
      const owners = await tx
        .select({ command: commands, roomId: lessons.roomId })
        .from(commands)
        .innerJoin(lessons, eq(lessons.id, commands.lessonId))
        .where(
          inArray(
            commands.id,
            expired.map((e) => e.commandId),
          ),
        );
      const byId = new Map(owners.map((o) => [o.command.id, o]));
      await this.events.lockRooms(
        tx,
        owners.map((o) => o.roomId),
      );
      const rooms = new Map<string, string>();
      for (const e of expired) {
        const owner = byId.get(e.commandId);
        if (!owner) continue;
        await this.events.append(tx, {
          organizationId: owner.command.organizationId,
          siteId: owner.command.siteId,
          roomId: owner.roomId,
          lessonId: owner.command.lessonId,
          type: 'command.target_updated',
          data: { commandId: e.commandId, deviceId: e.deviceId, status: 'expired' },
        });
        rooms.set(owner.roomId, owner.command.organizationId);
      }
      for (const [roomId, organizationId] of rooms) {
        await this.outbox.enqueue(tx, organizationId, 'notify.rooms', { roomIds: [roomId] });
      }
      return expired.length;
    });
  }

  async #endOverdue(now: number): Promise<number> {
    const overdue = await this.db
      .select({ id: lessons.id })
      .from(lessons)
      .where(and(eq(lessons.status, 'active'), lte(lessons.scheduledEndAt, new Date(now))));
    let ended = 0;
    for (const { id } of overdue) {
      try {
        await this.db.transaction((tx) =>
          this.lessons.endLesson(tx, id, 'timeout', null, `maintenance-${randomUUID()}`),
        );
        ended += 1;
      } catch (err) {
        // Shu orada teacher yopgan bo'lsa — o'tkazib yuboriladi.
        if (!(err instanceof ApiError && err.code === 'conflict')) throw err;
      }
    }
    if (ended > 0) this.outbox.kick();
    return ended;
  }

  // Renew qilinmagan sessiya (control'da lease ham) muddati tugagach yopiladi. Takeover qilingan eski sessiya ham shu
  // yerda yopiladi: uning muddati lease bilan birga o'tgan.
  async #expireSessions(now: number): Promise<number> {
    const at = new Date(now);
    const closed = await this.db.transaction((tx) =>
      closeRemoteSessions(tx, { expiredAt: at }, 'lease_expired', at, null, `maintenance-${randomUUID()}`, {
        events: this.events,
        outbox: this.outbox,
        audit: this.audit,
      }),
    );
    if (closed.length > 0) this.outbox.kick();
    return closed.length;
  }

  async #purge(now: number): Promise<number> {
    const keys = await this.db
      .delete(idempotencyKeys)
      .where(lte(idempotencyKeys.createdAt, new Date(now - RETENTION.idempotencyMs)))
      .returning({ key: idempotencyKeys.key });
    const done = await this.db
      .delete(outbox)
      .where(and(isNotNull(outbox.processedAt), lte(outbox.processedAt, new Date(now - RETENTION.outboxMs))))
      .returning({ id: outbox.id });
    const old = await this.db
      .delete(events)
      .where(lte(events.at, new Date(now - RETENTION.eventsMs)))
      .returning({ seq: events.seq });
    // Brauzer yopilgach cookie qaytib kelmaydi: muddati o'tgan sessiyani boshqa hech kim o'chirmaydi.
    const sessions = await this.db
      .delete(authSessions)
      .where(lte(authSessions.expiresAt, new Date(now)))
      .returning({ id: authSessions.id });
    return keys.length + done.length + old.length + sessions.length;
  }

  async #safeTick(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      await this.tick(this.now());
    } catch (err) {
      this.#log.warn(`Maintenance tick failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.#running = false;
    }
  }
}
