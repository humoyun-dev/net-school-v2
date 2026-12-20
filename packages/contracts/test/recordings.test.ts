import { describe, expect, test } from 'vitest';
import { declareRecordingRequestSchema, heartbeatLessonSchema, recordingDirectiveSchema } from '../src/index.ts';

const directive = { segmentSeconds: 60, fps: 2, maxWidth: 1280, bitrateKbps: 250 };
const declare = {
  captureMode: 'visible-lesson',
  lessonId: '00000000-0000-4000-8000-000000000001',
  seq: 0,
  startedAt: '2026-12-17T10:00:00.000Z',
  durationMs: 60000,
  size: 1024,
  sha256: 'a'.repeat(64),
};

describe('recording contracts', () => {
  test('directive chegaralari', () => {
    expect(recordingDirectiveSchema.safeParse(directive).success).toBe(true);
    expect(recordingDirectiveSchema.safeParse({ ...directive, fps: 0 }).success).toBe(false);
    expect(recordingDirectiveSchema.safeParse({ ...directive, maxWidth: 100 }).success).toBe(false);
    expect(recordingDirectiveSchema.safeParse({ ...directive, segmentSeconds: 600 }).success).toBe(true);
    expect(recordingDirectiveSchema.safeParse({ ...directive, segmentSeconds: 601 }).success).toBe(false);
  });

  test('eski hub `recording` yubormasa ham heartbeat lesson o`qiladi', () => {
    const lesson = {
      id: '00000000-0000-4000-8000-000000000001',
      overlay: { locked: true, sequence: null, leaseExpiresAt: '2026-12-17T10:00:00.000Z', leaseSeconds: 120 },
      thumbnails: null,
      helpRequest: null,
    };
    const parsed = heartbeatLessonSchema.safeParse(lesson);
    expect(parsed.success).toBe(true);
    expect(parsed.data?.recordingLease).toBeUndefined();
    expect(heartbeatLessonSchema.parse({ ...lesson, recording: directive }).recordingLease).toBeUndefined();
  });

  test('declare: sha256 va qo`shimcha maydon', () => {
    expect(declareRecordingRequestSchema.safeParse(declare).success).toBe(true);
    expect(declareRecordingRequestSchema.safeParse({ ...declare, sha256: 'a'.repeat(63) }).success).toBe(false);
    expect(declareRecordingRequestSchema.safeParse({ ...declare, extra: 1 }).success).toBe(false);
  });

  // Darssiz (doimiy) yozuvda lessonId yo'q; berilsa uuid bo'lishi shart.
  test('declare: lessonId majburiy va uuid bo`lishi shart', () => {
    const { lessonId: _, ...withoutLesson } = declare;
    expect(declareRecordingRequestSchema.safeParse(withoutLesson).success).toBe(false);
    expect(declareRecordingRequestSchema.safeParse({ ...declare, lessonId: 'not-a-uuid' }).success).toBe(false);
    expect(declareRecordingRequestSchema.safeParse({ ...declare, lessonId: null }).success).toBe(false);
  });

  test('declare: int32 chegarasidan oshgan qiymat rad etiladi', () => {
    const max = 2_147_483_647;
    expect(declareRecordingRequestSchema.safeParse({ ...declare, seq: max, durationMs: max, size: max }).success).toBe(
      true,
    );
    for (const key of ['seq', 'durationMs', 'size'] as const) {
      expect(declareRecordingRequestSchema.safeParse({ ...declare, [key]: max + 1 }).success).toBe(false);
    }
  });
});
