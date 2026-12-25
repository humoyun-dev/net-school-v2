import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, opendir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  type DeclareRecordingRequest,
  type DeviceRecordings,
  EXAM_CONFIRM_MS,
  type Exam,
  type ExamRecordingList,
  type ExamRecordingRequest,
  type ExamRecordingResult,
  type LessonRecordings,
} from '@netschool/contracts';
import { authorize } from '@netschool/domain';
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, min, or, sql } from 'drizzle-orm';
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
import { type AuthenticatedDevice, SIGNATURE_WINDOW_MS } from '../devices/device-auth.guard.ts';
import { requireConfirmation, visibleSitesFilter } from '../power/power.service.ts';
import { authorizeScope, resolveScope, scopeSummary } from '../power/power-scope.ts';
import { type MediaKind, MergeCache, type MergedVideo } from './merge-cache.ts';

// E'lon qilingan, lekin baytlari kelmagan segment.
const PENDING_TTL_MS = 60 * 60_000;
const ARCHIVE_PAGE = 500;
const MERGE_MAX_MS = 30 * 60_000;

export interface MergeRange {
  from: Date;
  to: Date;
  lessonId: string | null;
  localFrom: string;
}

// Ekran yozuvi segmentlari. Media baytlari faqat diskda; DB'da metadata. Audit yozilmaydi (yuklash — heartbeat
// darajasidagi shovqin); faqat admin ko'rishi auditga tushadi (metadata, baytsiz).
// Saqlash muddati ichidagi darslar ko'rsatiladi; bu — xonaga bitta so'rovda qaytadigan darslarning yuqori chegarasi.
const MAX_LESSONS = 200;

// Arxivga rename va kvota tozalashi parallel qabul bilan bitta tartibda bajariladi.
const lockArchive = (tx: Db) => tx.execute(sql`select pg_advisory_xact_lock(7310002)`);

// ISO-BMFF `ftyp` — MP4 (.NET mijozi), qolgani WebM (Companion). Bazada tur ustuni yo'q.
async function kindOf(path: string): Promise<MediaKind> {
  const file = await open(path);
  try {
    const { buffer } = await file.read(Buffer.alloc(8), 0, 8, 0);
    return buffer.toString('latin1', 4) === 'ftyp' ? 'mp4' : 'webm';
  } finally {
    await file.close();
  }
}

@Injectable()
export class RecordingsService {
  readonly #log = new Logger('RecordingsService');
  readonly merged = new MergeCache();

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
    const { dir } = this.#captureStore();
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
      // Kvota shu yerda hisoblanmaydi (har yuklashda butun jadval yig'indisi edi): uni daqiqalik tozalash ushlab turadi.
      await this.db.transaction(async (tx) => {
        await lockArchive(tx);
        const [current] = await tx.select().from(lessonRecordings).where(eq(lessonRecordings.id, id)).for('update');
        if (current?.status === 'ready') return;
        if (current?.status !== 'pending') throw new ApiError('upstream_unavailable', 'Recording declaration expired');
        await this.#authorizedSegment(tx, device.id, row.lessonId, row.startedAt, row.durationMs);
        await tx.update(lessonRecordings).set({ status: 'ready' }).where(eq(lessonRecordings.id, id));
        await rename(temp, join(dir, id));
      });
    } finally {
      await rm(temp, { force: true });
    }
  }

  // Xonaning oxirgi darslari: har birida yozuvi bor kompyuterlar. Faqat admin.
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
    const pairs = await this.db
      .select({
        lessonId: lessonRecordings.lessonId,
        deviceId: lessonRecordings.deviceId,
        hostname: devices.hostname,
      })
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
      .groupBy(lessonRecordings.lessonId, lessonRecordings.deviceId, devices.hostname)
      // Bir xil nomli kompyuterlar tartibi: birinchi bo'lagi bo'yicha.
      .orderBy(min(lessonRecordings.seq), asc(lessonRecordings.deviceId));
    return recent
      .map((l) => ({
        lessonId: l.id,
        title: l.title,
        startedAt: l.startedAt.toISOString(),
        endedAt: l.endedAt?.toISOString() ?? null,
        devices: pairs
          .filter((p) => p.lessonId === l.id)
          .map(({ deviceId, hostname }) => ({ deviceId, hostname }))
          .sort((a, b) => (a.hostname ?? a.deviceId).localeCompare(b.hostname ?? b.deviceId)),
      }))
      .filter((l) => l.devices.length > 0);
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

  // [from, to) oralig'idagi tayyor bo'laklarni bitta videoga ffmpeg stream-copy bilan birlashtiradi. `lessonId` — faqat shu dars,
  // null — faqat darssiz (imtihon): dars va imtihon bitta videoga hech qachon qo'shilmaydi (egasi qarori, 2026-12-25)
  // (qayta kodlamaydi — sifat o'zgarmaydi). Ruxsat ofDevice'nikidek (recording.view), har so'rovda. Bo'lak yo'q — 404;
  // ffmpeg xatosi — 500. `signal` — so'rovni ochgan odam ketdi: birlashtirish ham to'xtaydi.
  async merge(ctx: RequestContext, deviceId: string, range: MergeRange, signal: AbortSignal) {
    const { from, to, lessonId, localFrom } = range;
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
    const pieces = await this.db
      .select({ id: lessonRecordings.id, durationMs: lessonRecordings.durationMs })
      .from(lessonRecordings)
      .where(
        and(
          eq(lessonRecordings.deviceId, deviceId),
          eq(lessonRecordings.organizationId, actor.organizationId),
          eq(lessonRecordings.status, 'ready'),
          gte(lessonRecordings.startedAt, from),
          lt(lessonRecordings.startedAt, to),
          lessonId ? eq(lessonRecordings.lessonId, lessonId) : isNull(lessonRecordings.lessonId),
        ),
      )
      .orderBy(asc(lessonRecordings.startedAt), asc(lessonRecordings.seq));
    if (!pieces.length) throw new ApiError('not_found');
    const ids = pieces.map((p) => p.id);
    const key = createHash('sha256').update(ids.join('\n')).digest('hex');
    const video = (await this.merged.find(key)) ?? (await this.#join(dir, pieces, key, signal));
    // Audit faqat birlashma muvaffaqiyatli bo'lsa (haqiqiy ko'rish): metadata, baytsiz.
    let audited = video.viewers.get(actor.userId);
    if (!audited) {
      audited = this.audit.write(
        this.db,
        {
          organizationId: actor.organizationId,
          siteId: device.siteId,
          actorUserId: actor.userId,
          action: 'recording.view',
          targetType: 'device',
          targetId: deviceId,
          result: 'succeeded',
          details: { deviceId, lessonId, from: from.toISOString(), to: to.toISOString(), segments: ids.length },
        },
        ctx.correlationId,
      );
      video.viewers.set(actor.userId, audited);
      audited.catch(() => video.viewers.delete(actor.userId));
    }
    await audited;
    return {
      path: video.path,
      name: `${device.hostname ?? deviceId}_${localFrom.slice(0, 16).replace('T', '_').replace(':', '-')}_${lessonId ? 'dars' : 'imtihon'}.${video.kind}`,
      contentType: `video/${video.kind}`,
      etag: `"${key}"`,
    };
  }

  // MP4 va WebM bitta faylga qayta kodlashsiz sig'maydi, shuning uchun aralash oraliq (navbat kutmasdan) rad etiladi.
  async #join(
    dir: string,
    pieces: { id: string; durationMs: number }[],
    key: string,
    signal: AbortSignal,
  ): Promise<MergedVideo> {
    let list = '';
    const kinds = new Set<MediaKind>();
    let size = 0;
    for (const { id, durationMs } of pieces) {
      const path = join(dir, id);
      try {
        const kind = await kindOf(path);
        size += (await stat(path)).size;
        kinds.add(kind);
        // concat demuxer ro'yxati: har yo'l bitta qo'shtirnoqda, ichidagi ' ekranlanadi.
        list += `file '${path.replaceAll("'", "'\\''")}'\n`;
        // Davomiyliksiz ffmpeg har bo'lakning oxirgi kadrini deyarli 0 ms qiladi: video qisqaradi (5:31 o'rniga 5:10).
        if (kind === 'mp4') list += `duration ${(durationMs / 1000).toFixed(3)}\n`;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    const [kind] = kinds;
    if (!kind) throw new ApiError('not_found');
    if (kinds.size > 1)
      throw new ApiError(
        'capability_unavailable',
        'Recordings in this range use different video formats and cannot be joined',
      );
    const limit = AbortSignal.any([signal, AbortSignal.timeout(MERGE_MAX_MS)]);
    return this.merged.add(key, kind, size, limit, async (out) => {
      const listFile = `${out}.txt`;
      try {
        await writeFile(listFile, list);
        await this.#ffmpegConcat(listFile, out, kind, limit);
      } finally {
        await rm(listFile, { force: true });
      }
    });
  }

  #ffmpegConcat(list: string, out: string, kind: MediaKind, signal: AbortSignal): Promise<void> {
    // WebM'ga tasodifiy UID yozilmasin (bitexact): ETag qayta birlashtirilgan faylga ham mos qoladi.
    const container = kind === 'mp4' ? ['-movflags', '+faststart'] : ['-fflags', '+bitexact'];
    const args = ['-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy'];
    return new Promise((resolve, reject) => {
      const proc = spawn('ffmpeg', [...args, ...container, '-f', kind, out], {
        stdio: 'ignore',
        signal,
        killSignal: 'SIGKILL',
      });
      // Ishga tushmasa ham, to'xtatilsa ham `close` keladi: fayl faqat jarayon tugagach o'chiriladi.
      proc.on('error', () => {});
      proc.on('close', (code) => (code === 0 ? resolve() : reject(new ApiError('internal', 'Recording merge failed'))));
    });
  }

  // Admin qamrovga imtihon yozuvini yoqadi/o'chiradi. Ruxsat va qurilmalar power moduli bilan (power.manage), ko'p qurilmada
  // tasdiq soni (409) power/software kabi. Yoqish yangi oyna ochadi, o'chirish oynani yopadi (o'chirmaydi): kompyuterda qolgan
  // bo'laklar keyin ham qabul qilinadi. Ochiq oyna o'zgarmaydi, aks holda navbatdagi bo'laklar undan tashqarida qolardi.
  async setExam(ctx: RequestContext, input: ExamRecordingRequest): Promise<ExamRecordingResult> {
    const actor = this.access.actor(ctx);
    const siteIds = await authorizeScope(this.db, this.access, ctx, input.scope, {
      targetType: 'recording_scope',
      targetId: input.scope.kind,
    });
    if (input.enabled) this.#captureStore();
    const found = await resolveScope(this.db, actor.organizationId, input.scope);
    requireConfirmation(found.length, input.confirmDeviceCount);
    await this.db.transaction(async (tx) => {
      if (found.length) {
        // Bir vaqtda bosgan ikki admin navbat bilan ishlaydi; id tartibi — o'zaro qulflanib qolmaslik uchun.
        const locked = await tx
          .select({ id: devices.id, siteId: devices.siteId })
          .from(devices)
          .where(
            and(
              inArray(
                devices.id,
                found.map((d) => d.id),
              ),
              isNull(devices.retiredAt),
            ),
          )
          .orderBy(asc(devices.id))
          .for('update');
        const now = new Date(this.now());
        const open = and(
          inArray(
            deviceRecordings.deviceId,
            locked.map((d) => d.id),
          ),
          isNull(deviceRecordings.disabledAt),
        );
        if (input.enabled) {
          const rows = await tx.select({ deviceId: deviceRecordings.deviceId }).from(deviceRecordings).where(open);
          const on = new Set(rows.map((r) => r.deviceId));
          const off = locked.filter((d) => !on.has(d.id));
          if (off.length)
            await tx
              .insert(deviceRecordings)
              .values(
                off.map((d) => ({
                  deviceId: d.id,
                  organizationId: actor.organizationId,
                  siteId: d.siteId,
                  enabledAt: now,
                  enabledBy: actor.userId,
                })),
              )
              // Shu millisekundda ochilib yopilgan oyna qayta ochiladi.
              .onConflictDoUpdate({
                target: [deviceRecordings.deviceId, deviceRecordings.enabledAt],
                set: { disabledAt: null, enabledBy: actor.userId },
              });
        } else {
          await tx.update(deviceRecordings).set({ disabledAt: now }).where(open);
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

  // Hozir imtihon yozuvi yoqilgan qurilmalar (ruxsat power.manage, power.list kabi filtr) va videosi bor imtihonlar
  // (recording.view).
  async examRecordings(ctx: RequestContext): Promise<ExamRecordingList> {
    const actor = this.access.actor(ctx);
    const visible = visibleSitesFilter(actor); // null — org admin (hammasi)
    if (visible !== null && visible.length === 0) return { devices: [], exams: [] };
    // Oyna ochilgandan beri kelgan eng yangi bo'lak (lesson_recordings_device_time indeksi bo'yicha oxiridan bitta qator).
    const newest = this.db
      .select({
        startedAt: lessonRecordings.startedAt,
        durationMs: lessonRecordings.durationMs,
        createdAt: lessonRecordings.createdAt,
      })
      .from(lessonRecordings)
      .where(
        and(
          eq(lessonRecordings.deviceId, deviceRecordings.deviceId),
          eq(lessonRecordings.status, 'ready'),
          gte(lessonRecordings.startedAt, deviceRecordings.enabledAt),
        ),
      )
      .orderBy(desc(lessonRecordings.startedAt))
      .limit(1)
      .as('newest');
    const rows = await this.db
      .select({
        deviceId: deviceRecordings.deviceId,
        hostname: devices.hostname,
        siteId: deviceRecordings.siteId,
        enabledAt: deviceRecordings.enabledAt,
        lastStartedAt: newest.startedAt,
        lastDurationMs: newest.durationMs,
        lastCreatedAt: newest.createdAt,
      })
      .from(deviceRecordings)
      .innerJoin(devices, eq(devices.id, deviceRecordings.deviceId))
      .leftJoinLateral(newest, sql`true`)
      .where(
        and(
          eq(deviceRecordings.organizationId, actor.organizationId),
          isNull(deviceRecordings.disabledAt),
          isNull(devices.retiredAt),
          visible === null ? undefined : inArray(deviceRecordings.siteId, visible),
        ),
      )
      .orderBy(asc(devices.hostname), asc(deviceRecordings.deviceId));
    const since = this.now() - EXAM_CONFIRM_MS;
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
          state:
            // Uzilishdan keyin zaxira eskisidan boshlab keladi: hozir qabul qilingan eski bo'lak ham "video kelmoqda".
            r.lastStartedAt &&
            Math.max(r.lastStartedAt.getTime() + (r.lastDurationMs ?? 0), r.lastCreatedAt?.getTime() ?? 0) >= since
              ? 'recording'
              : r.enabledAt.getTime() >= since
                ? 'starting'
                : 'silent',
        })),
      exams: await this.#exams(actor, visible),
    };
  }

  // Videosi bor imtihonlar, yangisi birinchi. Birga yoqilgan kompyuterlarda enabled_at bir xil: ular bitta imtihon. Kompyuterning
  // birinchi va oxirgi bo'lagi lesson_recordings_device_time indeksidan bittadan qator. Boshi, qabuldagidek (#authorizedDevice),
  // 30 soniyagacha oldin bo'lishi mumkin, lekin oldingi imtihonga tegishli bo'lsa emas.
  async #exams(actor: ReturnType<Access['actor']>, visible: string[] | null): Promise<Exam[]> {
    const piece = (name: string, order: typeof asc | typeof desc) =>
      this.db
        .select({ startedAt: lessonRecordings.startedAt, durationMs: lessonRecordings.durationMs })
        .from(lessonRecordings)
        .where(
          and(
            eq(lessonRecordings.deviceId, deviceRecordings.deviceId),
            eq(lessonRecordings.status, 'ready'),
            isNull(lessonRecordings.lessonId),
            sql`${lessonRecordings.startedAt} >= ${deviceRecordings.enabledAt} - interval '30 seconds'`,
            sql`${lessonRecordings.startedAt} > coalesce((select max(p.disabled_at) from device_recordings p where p.device_id = ${deviceRecordings.deviceId} and p.enabled_at < ${deviceRecordings.enabledAt}), '-infinity')`,
            or(isNull(deviceRecordings.disabledAt), lte(lessonRecordings.startedAt, deviceRecordings.disabledAt)),
          ),
        )
        .orderBy(order(lessonRecordings.startedAt))
        .limit(1)
        .as(name);
    const first = piece('first', asc);
    const last = piece('last', desc);
    const rows = await this.db
      .select({
        startedAt: deviceRecordings.enabledAt,
        endedAt: deviceRecordings.disabledAt,
        deviceId: deviceRecordings.deviceId,
        hostname: devices.hostname,
        siteId: deviceRecordings.siteId,
        from: first.startedAt,
        lastStartedAt: last.startedAt,
        lastDurationMs: last.durationMs,
      })
      .from(deviceRecordings)
      .innerJoin(devices, eq(devices.id, deviceRecordings.deviceId))
      .innerJoinLateral(first, sql`true`)
      .innerJoinLateral(last, sql`true`)
      .where(
        and(
          eq(deviceRecordings.organizationId, actor.organizationId),
          visible === null ? undefined : inArray(deviceRecordings.siteId, visible),
        ),
      )
      .orderBy(desc(deviceRecordings.enabledAt), asc(devices.hostname), asc(deviceRecordings.deviceId));
    const exams: Exam[] = [];
    for (const r of rows) {
      if (!authorize(actor, 'recording.view', { organizationId: actor.organizationId, siteId: r.siteId }).allowed)
        continue;
      const startedAt = r.startedAt.toISOString();
      const endedAt = r.endedAt?.toISOString() ?? null;
      const video = {
        deviceId: r.deviceId,
        hostname: r.hostname,
        from: r.from.toISOString(),
        to: new Date(r.lastStartedAt.getTime() + r.lastDurationMs).toISOString(),
      };
      const exam = exams.at(-1);
      if (exam?.startedAt !== startedAt) exams.push({ startedAt, endedAt, devices: [video] });
      else {
        exam.devices.push(video);
        // Kompyuterlar alohida to'xtatilgan bo'lsa imtihon oxirgisi bilan tugaydi.
        if (endedAt === null || (exam.endedAt !== null && endedAt > exam.endedAt)) exam.endedAt = endedAt;
      }
    }
    return exams;
  }

  async #authorizedLesson(db: Db, deviceId: string, lessonId: string | null, start: Date, durationMs: number) {
    const end = new Date(start.getTime() + durationMs);
    const now = this.now();
    // Bir necha soniya oldinda yuradigan kompyuter soati videoni yo'qotmasin: imzo oynasi bilan bir xil bardosh.
    if (
      !lessonId ||
      end.getTime() > now + SIGNATURE_WINDOW_MS ||
      start.getTime() < now - this.#store().retentionDays * 86_400_000
    )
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

  // Imtihon (darssiz) segmenti: qaysidir yozuv oynasi ichida boshlangan (yopilgan oyna ham: o'chirish paytida ochiq turgan yoki
  // yuborilmay qolgan bo'lak keyin keladi), saqlash muddatidan eski emas. org_id/site_id o'sha oynadan.
  async #authorizedDevice(db: Db, deviceId: string, start: Date, durationMs: number) {
    const end = new Date(start.getTime() + durationMs);
    const now = this.now();
    if (end.getTime() > now + SIGNATURE_WINDOW_MS || start.getTime() < now - this.#store().retentionDays * 86_400_000)
      throw new ApiError('scope_denied');
    const [row] = await db
      .select({ organizationId: deviceRecordings.organizationId, siteId: deviceRecordings.siteId })
      .from(deviceRecordings)
      .where(
        and(
          eq(deviceRecordings.deviceId, deviceId),
          // Soati shuncha orqada qolgan kompyuterning birinchi bo'lagi yo'qolmasin.
          lte(deviceRecordings.enabledAt, new Date(start.getTime() + SIGNATURE_WINDOW_MS)),
          or(isNull(deviceRecordings.disabledAt), gte(deviceRecordings.disabledAt, start)),
        ),
      )
      .orderBy(desc(deviceRecordings.enabledAt))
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
      const cutoff = new Date(now - retentionDays * 86_400_000);
      await tx.delete(lessonRecordingGrants).where(lt(lessonRecordingGrants.expiresAt, cutoff));
      await tx.delete(deviceRecordings).where(lt(deviceRecordings.disabledAt, cutoff));
      await tx
        .update(lessonRecordings)
        .set({ status: 'deleting' })
        .where(
          or(
            lt(lessonRecordings.startedAt, cutoff),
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

  async #queueOverQuota(tx: Db, limit: number): Promise<void> {
    const [ready] = await tx
      .select({ bytes: sql<number>`sum(${lessonRecordings.size})`.mapWith(Number) })
      .from(lessonRecordings)
      .where(eq(lessonRecordings.status, 'ready'));
    if ((ready?.bytes ?? 0) <= limit) return;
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
