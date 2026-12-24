import { z } from 'zod';
import { powerScopeSchema } from './power.ts';

const timestamp = z.iso.datetime({ offset: true });

// Ekran yozuvi yo'riqnomasi: heartbeat orqali serverdan keladi; null — yozilmaydi.
export const recordingDirectiveSchema = z.object({
  segmentSeconds: z.int().positive().max(600),
  fps: z.int().min(1).max(10),
  maxWidth: z.int().min(320).max(1920),
  bitrateKbps: z.int().min(50).max(4000),
});
export const RECORDING_LEASE_MS = 20_000;
export const recordingLeaseSchema = recordingDirectiveSchema.extend({
  expiresAt: timestamp,
  leaseMs: z.int().positive().max(RECORDING_LEASE_MS),
});
// Imtihon ruxsati: `startedAt` — oyna ochilgan payt (`device_recordings.enabled_at`). Kompyuter har imtihonni shu bo'yicha alohida
// bitta faylga yig'adi: o'chib yonsa ham o'sha fayl davom etadi. Eski hub yubormaydi.
export const examRecordingLeaseSchema = recordingLeaseSchema.extend({ startedAt: timestamp.optional() });
export type RecordingDirective = z.infer<typeof recordingDirectiveSchema>;

// Qurilma segmentni e'lon qiladi (seq bo'yicha idempotent); baytlar keyin yuklanadi.
// `visible-lesson`: ruxsatli faol dars va a'zolik (lessonId bor). `exam`: darssiz doimiy yozuv (imtihon rejimi,
// admin qurilmaga yoqadi) — lessonId yo'q. Chegara — Postgres `integer` (int32): noto'g'ri qiymat 500 emas, aniq 400 bo'lsin.
const INT32_MAX = 2_147_483_647;
export const declareRecordingRequestSchema = z
  .strictObject({
    lessonId: z.uuid().optional(),
    captureMode: z.enum(['visible-lesson', 'exam']),
    seq: z.int().nonnegative().max(INT32_MAX),
    startedAt: timestamp,
    durationMs: z.int().positive().max(INT32_MAX),
    size: z.int().positive().max(INT32_MAX),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  // lessonId faqat darsli yozuvda, imtihon (exam) yozuvida yo'q.
  .refine((v) => (v.captureMode === 'visible-lesson') === (v.lessonId !== undefined), {
    error: 'lessonId is required for visible-lesson and forbidden for exam',
  });
export type DeclareRecordingRequest = z.infer<typeof declareRecordingRequestSchema>;

// E'lon javobi: baytlar `PUT /api/v1/device/recordings/:id/content`ga yuklanadi.
export const declareRecordingResponseSchema = z.object({ id: z.uuid() });

export const recordingSegmentSchema = z.object({
  id: z.uuid(),
  seq: z.int().nonnegative(),
  startedAt: timestamp,
  durationMs: z.int().positive(),
  size: z.int().positive(),
});
export type RecordingSegment = z.infer<typeof recordingSegmentSchema>;

// Admin ko'rinishi: dars -> yozuvi bor kompyuterlar. Bo'laklar ro'yxati yuborilmaydi: panel faqat bitta yaxlit videoni ochadi,
// 10 soniyalik bo'laklar esa xona bo'yicha yuz minglab qator bo'lardi.
export const lessonRecordingsSchema = z.object({
  lessonId: z.uuid(),
  title: z.string().nullable(),
  startedAt: timestamp,
  endedAt: timestamp.nullable(),
  devices: z.array(z.object({ deviceId: z.uuid(), hostname: z.string().nullable() })),
});
export type LessonRecordings = z.infer<typeof lessonRecordingsSchema>;

// Admin ko'rinishi: bitta kompyuterning vaqt oralig'idagi bo'laklari (darsdagi va darssiz), startedAt tartibida.
export const deviceRecordingsSchema = z.object({
  deviceId: z.uuid(),
  hostname: z.string().nullable(),
  segments: z.array(recordingSegmentSchema.extend({ lessonId: z.uuid().nullable() })),
});
export type DeviceRecordings = z.infer<typeof deviceRecordingsSchema>;

// Imtihon yozuvi (doimiy, darssiz): admin qamrovga (bino/xona/kompyuter) yoqadi yoki o'chiradi.
// Yoqilgan qurilma foydalanuvchi kirgan butun vaqt ekranni yozadi (dars shart emas); belgisiz.
export const examRecordingRequestSchema = z.strictObject({
  scope: powerScopeSchema,
  enabled: z.boolean(),
  confirmDeviceCount: z.int().min(0).optional(),
});
export type ExamRecordingRequest = z.infer<typeof examRecordingRequestSchema>;

export const examRecordingResultSchema = z.object({
  enabled: z.boolean(),
  devices: z.int().min(0),
});
export type ExamRecordingResult = z.infer<typeof examRecordingResultSchema>;

// Hozir imtihon yozuvi yoqilgan qurilmalar (admin ko'rinishi).
// `state` — hubga haqiqatan video kelyaptimi (qurilma onlaynligi yetarli isbot emas): `recording` — oxirgi bo'lak
// EXAM_CONFIRM_MS ichida tugagan; `starting` — hali bo'lak yo'q, lekin yoqilganiga EXAM_CONFIRM_MS bo'lmagan; `silent` — video kelmayapti.
export const EXAM_CONFIRM_MS = 180_000;
export const examRecordingDeviceSchema = z.object({
  deviceId: z.uuid(),
  hostname: z.string().nullable(),
  siteId: z.uuid(),
  enabledAt: timestamp,
  state: z.enum(['recording', 'starting', 'silent']),
});
// Bitta imtihon ("Yozuvni boshlash"dan "To'xtatish"gacha) va undagi videolar. `endedAt` null — hali ketmoqda. `from`/`to` — kompyuterning
// shu imtihondagi birinchi va oxirgi lahzasi: panel aynan shu oraliqni bitta video qilib ochadi.
export const examSchema = z.object({
  startedAt: timestamp,
  endedAt: timestamp.nullable(),
  devices: z.array(z.object({ deviceId: z.uuid(), hostname: z.string().nullable(), from: timestamp, to: timestamp })),
});
export type Exam = z.infer<typeof examSchema>;
export const examRecordingListSchema = z.object({
  devices: z.array(examRecordingDeviceSchema),
  // Videosi bor imtihonlar, yangisi birinchi.
  exams: z.array(examSchema),
});
export type ExamRecordingList = z.infer<typeof examRecordingListSchema>;
