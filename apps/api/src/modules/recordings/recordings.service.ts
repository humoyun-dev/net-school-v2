import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, opendir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type {
  DeclareRecordingRequest,
  DeviceRecordings,
  ExamRecordingList,
  ExamRecordingRequest,
  ExamRecordingResult,
  LessonRecordings,
} from '@netschool/contracts';
import { authorize } from '@netschool/domain';
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { Access } from '../../common/access.ts';
import { CLOCK, type Clock } from '../../common/clock.ts';
import { isUuid } from '../../common/db-errors.ts';
import { ApiError } from '../../common/errors.ts';
import { receiveFile } from '../../common/receive-file.ts';
import type { RequestContext } from '../../common/request-context.ts';
import { API_CONFIG, type ApiConfig } from '../../config/config.ts';
import { DB, type Db } from '../../db/client.ts';
import {
  deviceRecordings,
  devices,
  lessonDevices,
  lessonRecordingGrants,
  lessonRecordings,
  lessons,
  rooms,
} from '../../db/schema.ts';
import { AuditWriter } from '../audit/audit.writer.ts';
import type { AuthenticatedDevice } from '../devices/device-auth.guard.ts';
import { requireConfirmation, visibleSitesFilter } from '../power/power.service.ts';
import { authorizeScope, resolveScope, scopeSummary } from '../power/power-scope.ts';

// E'lon qilingan, lekin baytlari kelmagan segment.
const PENDING_TTL_MS = 60 * 60_000;
const ARCHIVE_PAGE = 500;

// Ekran yozuvi segmentlari. Media baytlari faqat diskda; DB'da metadata. Audit yozilmaydi (yuklash — heartbeat
// darajasidagi shovqin); faqat admin ko'rishi auditga tushadi (metadata, baytsiz).
// Saqlash muddati ichidagi darslar ko'rsatiladi; bu — xonaga bitta so'rovda qaytadigan darslarning yuqori chegarasi.
const MAX_LESSONS = 200;

// Kvota tekshiruvi va arxivga rename parallel qabul/tozalash bilan bitta tartibda bajariladi.
const lockArchive = (tx: Db) => tx.execute(sql`select pg_advisory_xact_lock(7310002)`);

@Injectable()
export class RecordingsService {
  readonly #log = new Logger('RecordingsService');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly now: Clock,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(Access) private readonly access: Access,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
  ) {}

  // Takroriy e'lon (ack yo'qolganda) o'sha qatorning id'sini qaytaradi.
  async declare(device: AuthenticatedDevice, input: DeclareRecordingRequest): Promise<{ id: string }> {
    const { dir, maxSegmentBytes, quotaBytes } = this.#captureStore();
    if (input.size > Math.min(maxSegmentBytes, quotaBytes))
      throw new ApiError('validation_failed', 'Segment is too large');
    // Imtihon (exam) rejimida lessonId yo'q — darssiz ruxsat (authorizedDevice).
    const lesson = await this.#authorizedSegment(
      this.db,
      device.id,
      input.lessonId ?? null,
      new Date(input.startedAt),
      input.durationMs,
    );
    try {
      await stat(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      const [existing] = await this.db.select({ id: lessonRecordings.id }).from(lessonRecordings).limit(1);
      // Ulanmagan arxiv o'rniga bo'sh katalog yaratish pending fayllarning ham hisobini buzadi.
      if (existing) throw new ApiError('upstream_unavailable', 'Recording archive unavailable');
      await mkdir(dir, { recursive: true });
    }
    await this.db
      .insert(lessonRecordings)
      .values({
        id: randomUUID(),
        organizationId: lesson.organizationId,
        siteId: lesson.siteId,
        lessonId: lesson.lessonId,
        deviceId: device.id,
        seq: input.seq,
        startedAt: new Date(input.startedAt),
        durationMs: input.durationMs,
        size: input.size,
        sha256: input.sha256,
        status: 'pending',
        createdAt: new Date(this.now()),
      })
      .onConflictDoNothing();
    const [row] = await this.db
      .select({ id: lessonRecordings.id })
      .from(lessonRecordings)
      .where(
        and(
          // Imtihon segmentida lesson_id NULL (qisman unique indeks device_id, seq WHERE lesson_id IS NULL).
          lesson.lessonId ? eq(lessonRecordings.lessonId, lesson.lessonId) : isNull(lessonRecordings.lessonId),
          eq(lessonRecordings.deviceId, device.id),
          eq(lessonRecordings.seq, input.seq),
        ),
      );
    if (!row) throw new Error('recording insert failed');
    return { id: row.id };
  }

  async receive(device: AuthenticatedDevice, id: string, length: number, body: Readable): Promise<void> {
    const { dir, quotaBytes } = this.#captureStore();
    const [row] = isUuid(id)
      ? await this.db
          .select()
          .from(lessonRecordings)
          .where(and(eq(lessonRecordings.id, id), eq(lessonRecordings.deviceId, device.id)))
      : [];
    if (!row) throw new ApiError('scope_denied');
    await this.#authorizedSegment(this.db, device.id, row.lessonId, row.startedAt, row.durationMs);
    if (row.status === 'ready') return;
    if (row.status !== 'pending') throw new ApiError('upstream_unavailable');
    // Uzunlik oldindan aniq bo'lishi shart (chunked rad etiladi).
    if (length !== row.size) throw new ApiError('validation_failed', 'Size does not match the declaration');
    await stat(dir).catch(() => {
      throw new ApiError('upstream_unavailable', 'Recording archive unavailable');
    });
    const temp = join(dir, `.upload-${randomUUID()}`);
    try {
      const got = await receiveFile(body, temp, row.size);
      if (got.tooLarge || got.size !== row.size || got.sha256 !== row.sha256) {
        throw new ApiError('validation_failed', 'Content does not match the declaration');
      }
      // Joy yetishmasa avval o'chirish navbati commit qilinadi. Keyingi urinish kvotani qayta tekshiradi.
      const finish = () =>
        this.db.transaction(async (tx) => {
          await lockArchive(tx);
          const [current] = await tx.select().from(lessonRecordings).where(eq(lessonRecordings.id, id)).for('update');
          if (current?.status === 'ready') return true;
          if (current?.status !== 'pending')
            throw new ApiError('upstream_unavailable', 'Recording declaration expired');
          await this.#authorizedSegment(tx, device.id, row.lessonId, row.startedAt, row.durationMs);
          if (await this.#queueOverQuota(tx, quotaBytes - row.size)) return false;
          await tx.update(lessonRecordings).set({ status: 'ready' }).where(eq(lessonRecordings.id, id));
          await rename(temp, join(dir, id));
          return true;
        });
      if (!(await finish())) {
        await this.#drain(dir);
        if (!(await finish())) throw new ApiError('upstream_unavailable', 'Recording quota exceeded');
      }
    } finally {
      await rm(temp, { force: true });
    }
  }

  // Xonaning oxirgi darslari yozuvlari: kompyuter bo'yicha, seq tartibida (seq bo'shlig'i — uzilgan oraliq). Faqat admin.
  async ofRoom(ctx: RequestContext, roomId: string): Promise<LessonRecordings[]> {
    const actor = this.access.actor(ctx);
    const on = { targetType: 'room', targetId: roomId };
    const [room] = isUuid(roomId)
      ? await this.db
          .select({ siteId: rooms.siteId })
          .from(rooms)
          .where(and(eq(rooms.id, roomId), eq(rooms.organizationId, actor.organizationId)))
      : [];
    if (!room) return this.access.deny(ctx, 'recording.view', on);
    await this.access.require(ctx, 'recording.view', { organizationId: actor.organizationId, siteId: room.siteId }, on);
    if (!this.config.recordings) return [];
    const since = new Date(this.now() - this.config.recordings.retentionDays * 86_400_000);
    const recent = await this.db
      .select()
      .from(lessons)
      .where(
        and(
          eq(lessons.roomId, roomId),
          eq(lessons.organizationId, actor.organizationId),
          gte(lessons.startedAt, since),
        ),
      )
      .orderBy(desc(lessons.startedAt))
      .limit(MAX_LESSONS);
    if (recent.length === 0) return [];
    const rows = await this.db
      .select({ rec: lessonRecordings, hostname: devices.hostname })
      .from(lessonRecordings)
      .leftJoin(devices, eq(devices.id, lessonRecordings.deviceId))
      .where(
        and(
          inArray(
            lessonRecordings.lessonId,
            recent.map((l) => l.id),
          ),
          eq(lessonRecordings.status, 'ready'),
        ),
      )
      .orderBy(asc(lessonRecordings.seq));
    const out: LessonRecordings[] = [];
    for (const l of recent) {
      const devs = new Map<string, LessonRecordings['devices'][number]>();
      for (const { rec, hostname } of rows) {
        if (rec.lessonId !== l.id) continue;
        const d = devs.get(rec.deviceId) ?? { deviceId: rec.deviceId, hostname, segments: [] };
        devs.set(rec.deviceId, d);
        d.segments.push({
          id: rec.id,
          seq: rec.seq,
          startedAt: rec.startedAt.toISOString(),
          durationMs: rec.durationMs,
          size: rec.size,
        });
      }
      if (devs.size === 0) continue;
      out.push({
        lessonId: l.id,
        title: l.title,
        startedAt: l.startedAt.toISOString(),
        endedAt: l.endedAt?.toISOString() ?? null,
        devices: [...devs.values()].sort((a, b) => (a.hostname ?? a.deviceId).localeCompare(b.hostname ?? b.deviceId)),
      });
    }
    return out;
  }

  // Bitta kompyuterning [from, to) oralig'idagi tayyor bo'laklari (darsdagi va darssiz), vaqt tartibida. Faqat admin.
  async ofDevice(ctx: RequestContext, deviceId: string, from: Date, to: Date): Promise<DeviceRecordings> {
    const actor = this.access.actor(ctx);
    const on = { targetType: 'device', targetId: deviceId };
    const [device] = isUuid(deviceId)
      ? await this.db
          .select({ siteId: devices.siteId, hostname: devices.hostname })
          .from(devices)
          .where(and(eq(devices.id, deviceId), eq(devices.organizationId, actor.organizationId)))
      : [];
    if (!device) return this.access.deny(ctx, 'recording.view', on);
    await this.access.require(
      ctx,
      'recording.view',
      { organizationId: actor.organizationId, siteId: device.siteId },
      on,
    );
    const out: DeviceRecordings = { deviceId, hostname: device.hostname, segments: [] };
    if (!this.config.recordings) return out;
    const rows = await this.db
      .select()
      .from(lessonRecordings)
      .where(
        and(
          eq(lessonRecordings.deviceId, deviceId),
          eq(lessonRecordings.organizationId, actor.organizationId),
          eq(lessonRecordings.status, 'ready'),
          gte(lessonRecordings.startedAt, from),
          lt(lessonRecordings.startedAt, to),
        ),
      )
      .orderBy(asc(lessonRecordings.startedAt), asc(lessonRecordings.seq));
    for (const r of rows) {
      out.segments.push({
        id: r.id,
        seq: r.seq,
        startedAt: r.startedAt.toISOString(),
        durationMs: r.durationMs,
        size: r.size,
        lessonId: r.lessonId,
      });
    }
    return out;
  }

  // Admin ko'rishi/yuklab olishi: audit (metadata, baytsiz) va oqim.
  async view(ctx: RequestContext, id: string) {
    const actor = this.access.actor(ctx);
    const on = { targetType: 'recording', targetId: id };
    const [found] = isUuid(id)
      ? await this.db
          .select({ rec: lessonRecordings, hostname: devices.hostname, title: lessons.title })
          .from(lessonRecordings)
          .leftJoin(devices, eq(devices.id, lessonRecordings.deviceId))
          // Darssiz bo'lak ham ko'riladi.
          .leftJoin(lessons, eq(lessons.id, lessonRecordings.lessonId))
          .where(
            and(
              eq(lessonRecordings.id, id),
              eq(lessonRecordings.organizationId, actor.organizationId),
              eq(lessonRecordings.status, 'ready'),
            ),
          )
      : [];
    if (!found) return this.access.deny(ctx, 'recording.view', on);
    const { rec } = found;
    await this.access.require(ctx, 'recording.view', { organizationId: rec.organizationId, siteId: rec.siteId }, on);
    // Audit faqat haqiqiy oqim berilsa yoziladi; fayl yo'q bo'lsa yo'l oshkor qilinmaydi.
    const path = join(this.#store().dir, rec.id);
    await stat(path).catch(() => {
      throw new ApiError('not_found');
    });
    await this.audit.write(
      this.db,
      {
        organizationId: rec.organizationId,
        siteId: rec.siteId,
        actorUserId: actor.userId,
        action: 'recording.view',
        targetType: 'recording',
        targetId: rec.id,
        result: 'succeeded',
        details: { recordingId: rec.id, lessonId: rec.lessonId, deviceId: rec.deviceId, seq: rec.seq },
      },
      ctx.correlationId,
    );
    return {
      name: `${[found.hostname ?? rec.deviceId, found.title ?? rec.lessonId, rec.seq].filter((p) => p !== null).join('-')}.webm`,
      size: rec.size,
      stream: createReadStream(path),
    };
  }

  // [from, to) oralig'idagi tayyor bo'laklarni (darsli va darssiz) bitta lossless MP4 ga ffmpeg stream-copy bilan birlashtiradi
  // (qayta kodlamaydi — sifat o'zgarmaydi). Ruxsat ofDevice'nikidek (recording.view). Bo'lak yo'q — 404; ffmpeg xatosi — 500.
  async merge(ctx: RequestContext, deviceId: string, from: Date, to: Date) {
    const actor = this.access.actor(ctx);
    const on = { targetType: 'device', targetId: deviceId };
    const [device] = isUuid(deviceId)
      ? await this.db
          .select({ siteId: devices.siteId, hostname: devices.hostname })
          .from(devices)
          .where(and(eq(devices.id, deviceId), eq(devices.organizationId, actor.organizationId)))
      : [];
    if (!device) return this.access.deny(ctx, 'recording.view', on);
    await this.access.require(
      ctx,
      'recording.view',
      { organizationId: actor.organizationId, siteId: device.siteId },
      on,
    );
    const { dir } = this.#store();
    const rows = await this.db
      .select({ id: lessonRecordings.id })
      .from(lessonRecordings)
      .where(
        and(
          eq(lessonRecordings.deviceId, deviceId),
          eq(lessonRecordings.organizationId, actor.organizationId),
          eq(lessonRecordings.status, 'ready'),
          gte(lessonRecordings.startedAt, from),
          lt(lessonRecordings.startedAt, to),
        ),
      )
      .orderBy(asc(lessonRecordings.startedAt), asc(lessonRecordings.seq));
    const paths: string[] = [];
    for (const r of rows) {
      const path = join(dir, r.id);
      try {
        await stat(path);
        paths.push(path);
      } catch {}
    }
    if (!paths.length) throw new ApiError('not_found');
    // Vaqtinchalik fayllar arxiv katalogidan tashqarida (tozalash skaneri .merge- nomlarini bilmaydi).
    // concat demuxer ro'yxati: har yo'l bitta qo'shtirnoqda, ichidagi ' ekranlanadi.
    const listPath = join(tmpdir(), `ns-merge-${randomUUID()}`);
    const out = join(tmpdir(), `ns-merge-${randomUUID()}.mp4`);
    await writeFile(listPath, paths.map((p) => `file '${p.replaceAll("'", "'\\''")}'\n`).join(''));
    try {
      await this.#ffmpegConcat(listPath, out);
    } catch {
      await rm(out, { force: true });
      await rm(listPath, { force: true });
      throw new ApiError('internal', 'Recording merge failed');
    }
    await rm(listPath, { force: true });
    const info = await stat(out);
    // Audit faqat birlashma muvaffaqiyatli bo'lsa (haqiqiy ko'rish): metadata, baytsiz.
    await this.audit.write(
      this.db,
      {
        organizationId: actor.organizationId,
        siteId: device.siteId,
        actorUserId: actor.userId,
        action: 'recording.view',
        targetType: 'device',
        targetId: deviceId,
        result: 'succeeded',
        details: { deviceId, from: from.toISOString(), to: to.toISOString(), segments: paths.length },
      },
      ctx.correlationId,
    );
    const stream = createReadStream(out);
    const cleanup = () => {
      rm(out, { force: true }).catch(() => {});
    };
    stream.on('close', cleanup);
    stream.on('error', cleanup);
    return { name: `${device.hostname ?? deviceId}.mp4`, size: info.size, stream };
  }

  #ffmpegConcat(listPath: string, out: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const proc = spawn(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'concat',
          '-safe',
          '0',
          '-i',
          listPath,
          '-c',
          'copy',
          '-movflags',
          '+faststart',
          out,
        ],
        { stdio: 'ignore' },
      );
      proc.on('error', reject);
      proc.on('close', (codeNum) => (codeNum === 0 ? resolve() : reject(new Error(`ffmpeg exited ${codeNum}`))));
    });
  }

  // Admin qamrovga imtihon yozuvini yoqadi/o'chiradi. Ruxsat va qurilmalar power moduli bilan (power.manage), ko'p qurilmada
  // tasdiq soni (409) power/software kabi. Yoqilganda device_recordings qatori upsert (enabled_at=now), o'chirilganda o'chadi.
  async setExam(ctx: RequestContext, input: ExamRecordingRequest): Promise<ExamRecordingResult> {
    const actor = this.access.actor(ctx);
    const siteIds = await authorizeScope(this.db, this.access, ctx, input.scope, {
      targetType: 'recording_scope',
      targetId: input.scope.kind,
    });
    const found = await resolveScope(this.db, actor.organizationId, input.scope);
    requireConfirmation(found.length, input.confirmDeviceCount);
    const now = new Date(this.now());
    await this.db.transaction(async (tx) => {
      if (found.length) {
        if (input.enabled) {
          await tx
            .insert(deviceRecordings)
            .values(
              found.map((d) => ({
                deviceId: d.id,
                organizationId: actor.organizationId,
                siteId: d.siteId,
                enabledAt: now,
                enabledBy: actor.userId,
              })),
            )
            .onConflictDoUpdate({
              target: deviceRecordings.deviceId,
              set: {
                organizationId: sql`excluded.organization_id`,
                siteId: sql`excluded.site_id`,
                enabledAt: sql`excluded.enabled_at`,
                enabledBy: sql`excluded.enabled_by`,
              },
            });
        } else {
          await tx.delete(deviceRecordings).where(
            and(
              eq(deviceRecordings.organizationId, actor.organizationId),
              inArray(
                deviceRecordings.deviceId,
                found.map((d) => d.id),
              ),
            ),
          );
        }
      }
      await this.audit.write(
        tx,
        {
          organizationId: actor.organizationId,
          siteId: siteIds.length === 1 ? siteIds[0] : null,
          actorUserId: actor.userId,
          action: 'recording.exam',
          targetType: 'recording_scope',
          targetId: input.scope.kind,
          result: 'succeeded',
          details: {
            enabled: input.enabled,
            scope: scopeSummary(input.scope),
            deviceCount: found.length,
            ...(ctx.centralActor ? { centralActor: ctx.centralActor } : {}),
          },
        },
        ctx.correlationId,
      );
    });
    return { enabled: input.enabled, devices: found.length };
  }

  // Hozir imtihon yozuvi yoqilgan qurilmalar (ruxsat power.manage, power.list kabi filtr).
  async examRecordings(ctx: RequestContext): Promise<ExamRecordingList> {
    const actor = this.access.actor(ctx);
    const visible = visibleSitesFilter(actor); // null — org admin (hammasi)
    if (visible !== null && visible.length === 0) return { devices: [] };
    const rows = await this.db
      .select({
        deviceId: deviceRecordings.deviceId,
        hostname: devices.hostname,
        siteId: deviceRecordings.siteId,
        enabledAt: deviceRecordings.enabledAt,
      })
      .from(deviceRecordings)
      .innerJoin(devices, eq(devices.id, deviceRecordings.deviceId))
      .where(
        and(
          eq(deviceRecordings.organizationId, actor.organizationId),
          visible === null ? undefined : inArray(deviceRecordings.siteId, visible),
        ),
      )
      .orderBy(asc(devices.hostname), asc(deviceRecordings.deviceId));
    return {
      devices: rows
        // SQL filtri ustidan ikkinchi himoya (power.list `manageable` kabi).
        .filter(
          (r) => authorize(actor, 'power.manage', { organizationId: actor.organizationId, siteId: r.siteId }).allowed,
        )
        .map((r) => ({
          deviceId: r.deviceId,
          hostname: r.hostname,
          siteId: r.siteId,
          enabledAt: r.enabledAt.toISOString(),
        })),
    };
  }

  async #authorizedLesson(db: Db, deviceId: string, lessonId: string | null, start: Date, durationMs: number) {
    const end = new Date(start.getTime() + durationMs);
    const now = this.now();
    if (!lessonId || end.getTime() > now || start.getTime() < now - this.#store().retentionDays * 86_400_000)
      throw new ApiError('scope_denied');
    const [lesson] = await db
      .select({ lessonId: lessons.id, organizationId: lessons.organizationId, siteId: lessons.siteId })
      .from(lessonDevices)
      .innerJoin(lessons, eq(lessons.id, lessonDevices.lessonId))
      .innerJoin(
        lessonRecordingGrants,
        and(eq(lessonRecordingGrants.lessonId, lessons.id), eq(lessonRecordingGrants.deviceId, lessonDevices.deviceId)),
      )
      .where(
        and(
          eq(lessons.id, lessonId),
          eq(lessonDevices.deviceId, deviceId),
          eq(lessons.recordingAuthorized, true),
          lte(lessonRecordingGrants.startsAt, start),
          gte(lessonRecordingGrants.expiresAt, end),
          lte(lessonDevices.joinedAt, start),
          or(isNull(lessonDevices.releasedAt), gte(lessonDevices.releasedAt, end)),
          lte(lessons.startedAt, start),
          gte(lessons.scheduledEndAt, end),
          or(isNull(lessons.endedAt), gte(lessons.endedAt, end)),
        ),
      )
      .limit(1);
    if (!lesson) throw new ApiError('scope_denied');
    return lesson;
  }

  // Imtihon (darssiz) segmenti: device_recordings qatori bor, boshlanishi enabled_at dan keyin, [start, start+durationMs]
  // hozirdan oshmaydi va saqlash muddatidan eski emas. org_id/site_id device_recordings qatoridan.
  async #authorizedDevice(db: Db, deviceId: string, start: Date, durationMs: number) {
    const end = new Date(start.getTime() + durationMs);
    const now = this.now();
    if (end.getTime() > now || start.getTime() < now - this.#store().retentionDays * 86_400_000)
      throw new ApiError('scope_denied');
    const [row] = await db
      .select({ organizationId: deviceRecordings.organizationId, siteId: deviceRecordings.siteId })
      .from(deviceRecordings)
      .where(and(eq(deviceRecordings.deviceId, deviceId), lte(deviceRecordings.enabledAt, start)))
      .limit(1);
    if (!row) throw new ApiError('scope_denied');
    return { lessonId: null as string | null, organizationId: row.organizationId, siteId: row.siteId };
  }

  // Darsli (lessonId) bo'lsa #authorizedLesson, aks holda darssiz #authorizedDevice.
  #authorizedSegment(db: Db, deviceId: string, lessonId: string | null, start: Date, durationMs: number) {
    return lessonId
      ? this.#authorizedLesson(db, deviceId, lessonId, start, durationMs)
      : this.#authorizedDevice(db, deviceId, start, durationMs);
  }

  // Avval o'chirish niyati commit qilinadi. Fayl yo'qolgani tasdiqlanmaguncha qator va hajm qoladi.
  async purge(now: number, scanArchive = true): Promise<number> {
    if (!this.config.recordings) return 0;
    const { dir, retentionDays, quotaBytes } = this.config.recordings;
    await this.db.transaction(async (tx) => {
      await lockArchive(tx);
      await tx
        .delete(lessonRecordingGrants)
        .where(lt(lessonRecordingGrants.expiresAt, new Date(now - retentionDays * 86_400_000)));
      await tx
        .update(lessonRecordings)
        .set({ status: 'deleting' })
        .where(
          or(
            lt(lessonRecordings.startedAt, new Date(now - retentionDays * 86_400_000)),
            and(eq(lessonRecordings.status, 'pending'), lt(lessonRecordings.createdAt, new Date(now - PENDING_TTL_MS))),
          ),
        );
      await this.#queueOverQuota(tx, quotaBytes);
    });
    const removed = await this.#drain(dir);
    const orphans = scanArchive ? await this.#reconcile(dir, now, retentionDays) : 0;
    this.#log.log({ checkedAt: new Date(now).toISOString(), removed, orphans });
    return removed + orphans;
  }

  async #queueOverQuota(tx: Db, limit: number): Promise<boolean> {
    const usage = await tx
      .select({ status: lessonRecordings.status, bytes: sql<number>`sum(${lessonRecordings.size})`.mapWith(Number) })
      .from(lessonRecordings)
      .where(inArray(lessonRecordings.status, ['ready', 'deleting']))
      .groupBy(lessonRecordings.status);
    if (usage.reduce((sum, r) => sum + r.bytes, 0) <= limit) return false;
    if ((usage.find((r) => r.status === 'ready')?.bytes ?? 0) <= limit) return true;
    // Yangisidan boshlab sig'adigan bo'laklar qoladi. ID ro'yxati bazadan chiqmaydi.
    const ranked = tx
      .select({
        id: lessonRecordings.id,
        bytes:
          sql<number>`sum(${lessonRecordings.size}) over (order by ${lessonRecordings.createdAt} desc, ${lessonRecordings.id} desc)`.as(
            'bytes',
          ),
      })
      .from(lessonRecordings)
      .where(eq(lessonRecordings.status, 'ready'))
      .as('ranked');
    const over = tx.select({ id: ranked.id }).from(ranked).where(gt(ranked.bytes, limit));
    await tx.update(lessonRecordings).set({ status: 'deleting' }).where(inArray(lessonRecordings.id, over));
    return true;
  }

  async #drain(dir: string): Promise<number> {
    let after: string | undefined;
    let removed = 0;
    for (;;) {
      const queued: { id: string }[] = await this.db
        .select({ id: lessonRecordings.id })
        .from(lessonRecordings)
        .where(and(eq(lessonRecordings.status, 'deleting'), after ? gt(lessonRecordings.id, after) : undefined))
        .orderBy(asc(lessonRecordings.id))
        .limit(ARCHIVE_PAGE);
      for (const { id } of queued) {
        const done = await this.db.transaction(async (tx) => {
          const match = and(eq(lessonRecordings.id, id), eq(lessonRecordings.status, 'deleting'));
          const [row] = await tx.select({ id: lessonRecordings.id }).from(lessonRecordings).where(match).for('update');
          if (!row) return false;
          try {
            // Katalog ulanmagan bo'lsa ENOENT faylning o'chganini isbotlamaydi.
            try {
              await rm(join(dir, id));
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
              if (!(await stat(dir)).isDirectory()) throw err;
            }
          } catch (err) {
            this.#log.warn({ recordingId: id, retry: true, code: (err as NodeJS.ErrnoException).code });
            return false;
          }
          await tx.delete(lessonRecordings).where(match);
          return true;
        });
        if (done) removed++;
      }
      if (queued.length < ARCHIVE_PAGE) return removed;
      after = queued.at(-1)?.id;
    }
  }

  // Eski versiya qatorsiz qoldirgan UUID fayllari va uzilgan yuklashning vaqtinchalik fayllari.
  async #reconcile(dir: string, now: number, retentionDays: number): Promise<number> {
    const files = await opendir(dir).catch((err) => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    });
    if (!files) return 0;
    let removed = 0;
    const batch: string[] = [];
    const checkBatch = async () => {
      const ids = batch.filter(isUuid);
      const rows = ids.length
        ? await this.db
            .select({ id: lessonRecordings.id })
            .from(lessonRecordings)
            .where(inArray(lessonRecordings.id, ids))
        : [];
      const known = new Set(rows.map((r) => r.id));
      for (const name of batch) {
        if (known.has(name)) continue;
        const temp = name.startsWith('.upload-');
        try {
          const path = join(dir, name);
          const info = await stat(path);
          if (!temp) this.#log.warn({ orphan: name });
          if (now - info.mtimeMs < (temp ? PENDING_TTL_MS : retentionDays * 86_400_000)) continue;
          await rm(path);
          removed++;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
            this.#log.warn({ file: name, retry: true, code: (err as NodeJS.ErrnoException).code });
        }
      }
      batch.length = 0;
    };
    for await (const file of files) {
      if (!file.isFile() || !(isUuid(file.name) || (file.name.startsWith('.upload-') && isUuid(file.name.slice(8)))))
        continue;
      batch.push(file.name);
      if (batch.length === ARCHIVE_PAGE) await checkBatch();
    }
    if (batch.length) await checkBatch();
    return removed;
  }

  #captureStore() {
    const store = this.#store();
    if (!store.captureEnabled) throw new ApiError('capability_unavailable', 'Recording is disabled');
    return store;
  }

  #store() {
    if (!this.config.recordings) throw new ApiError('capability_unavailable', 'Recording storage is not configured');
    return this.config.recordings;
  }
}
