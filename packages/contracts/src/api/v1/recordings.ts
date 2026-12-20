import { z } from 'zod';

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
export type RecordingDirective = z.infer<typeof recordingDirectiveSchema>;

// Qurilma segmentni e'lon qiladi (seq bo'yicha idempotent); baytlar keyin yuklanadi.
// Faqat indikatorli Companion, ruxsat berilgan faol dars va a'zolik uchun.
// Chegara — Postgres `integer` (int32): noto'g'ri qiymat 500 emas, aniq 400 bo'lsin.
const INT32_MAX = 2_147_483_647;
export const declareRecordingRequestSchema = z.strictObject({
  lessonId: z.uuid(),
  captureMode: z.literal('visible-lesson'),
  seq: z.int().nonnegative().max(INT32_MAX),
  startedAt: timestamp,
  durationMs: z.int().positive().max(INT32_MAX),
  size: z.int().positive().max(INT32_MAX),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type DeclareRecordingRequest = z.infer<typeof declareRecordingRequestSchema>;

// E'lon javobi: baytlar `PUT /api/v1/device/recordings/:id/content`ga yuklanadi.
export const declareRecordingResponseSchema = z.object({ id: z.uuid() });

// Admin ko'rinishi: dars -> qurilma -> segmentlar.
export const recordingSegmentSchema = z.object({
  id: z.uuid(),
  seq: z.int().nonnegative(),
  startedAt: timestamp,
  durationMs: z.int().positive(),
  size: z.int().positive(),
});
export type RecordingSegment = z.infer<typeof recordingSegmentSchema>;

export const lessonRecordingsSchema = z.object({
  lessonId: z.uuid(),
  title: z.string().nullable(),
  startedAt: timestamp,
  endedAt: timestamp.nullable(),
  devices: z.array(
    z.object({
      deviceId: z.uuid(),
      hostname: z.string().nullable(),
      segments: z.array(recordingSegmentSchema),
    }),
  ),
});
export type LessonRecordings = z.infer<typeof lessonRecordingsSchema>;

// Admin ko'rinishi: bitta kompyuterning vaqt oralig'idagi bo'laklari (darsdagi va darssiz), startedAt tartibida.
export const deviceRecordingsSchema = z.object({
  deviceId: z.uuid(),
  hostname: z.string().nullable(),
  segments: z.array(recordingSegmentSchema.extend({ lessonId: z.uuid().nullable() })),
});
export type DeviceRecordings = z.infer<typeof deviceRecordingsSchema>;
