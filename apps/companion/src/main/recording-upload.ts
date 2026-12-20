import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { declareRecordingResponseSchema } from '@netschool/contracts';
import type { HubClient } from '../core/hub-client.ts';
import type { RecordingSegment, RecordingUploader } from '../core/recording.ts';

// Bo'lakni hub'ga yuklaydi: avval imzolangan e'lon (seq bo'yicha idempotent), so'ng baytlar PUT. Hub tayyor bo'lakning
// takroriy PUT'ini e'tiborsiz qoldiradi, shuning uchun yo'qolgan javobdan keyingi qayta urinish xavfsiz.
// Muddatlar HubClient'niki: e'lon 10 s, PUT'da 60 s ma'lumot kelmasa uziladi (HubError 'timeout' — vaqtinchalik, qayta uriniladi).
// Doimiy rad (4xx) HubError(http, status) sifatida tashlanadi: SpoolUploader uni isPermanentUploadError bilan ajratadi.
export class HubRecordingUploader implements RecordingUploader {
  readonly #hub: Pick<HubClient, 'json' | 'upload'>;
  readonly #dir: string;

  // `dir` — ilovaning o'z katalogi (ekran kadrlari tizim temp'iga tarqalmasin); ishga tushganda tozalanishi main'ning ishi.
  constructor(deps: { hub: Pick<HubClient, 'json' | 'upload'>; dir: string }) {
    this.#hub = deps.hub;
    this.#dir = deps.dir;
  }

  async upload(seg: RecordingSegment, signal?: AbortSignal): Promise<void> {
    if (seg.lessonId === null) throw Object.assign(new Error('Lesson required'), { permanent: true });
    const started = new Date(seg.startedAt);
    if (Number.isNaN(started.getTime())) throw new Error('invalid recording startedAt');
    const { id } = await this.#hub.json(
      'POST',
      '/api/v1/device/recordings',
      {
        lessonId: seg.lessonId,
        captureMode: 'visible-lesson',
        seq: seg.seq,
        startedAt: started.toISOString(),
        durationMs: seg.durationMs,
        size: seg.bytes.length,
        sha256: createHash('sha256').update(seg.bytes).digest('hex'),
      },
      declareRecordingResponseSchema,
      signal ? { signal } : {},
    );
    // HubClient.upload fayldan oqim qiladi; baytlar faqat shu qisqa muddatli faylda (0600) turadi (spool fayli tegilmaydi).
    await mkdir(this.#dir, { recursive: true });
    const temp = join(this.#dir, `netschool-rec-${randomUUID()}.webm`);
    try {
      await writeFile(temp, seg.bytes, { mode: 0o600 });
      await this.#hub.upload(
        `/api/v1/device/recordings/${id}/content`,
        temp,
        seg.bytes.length,
        signal ? { signal } : {},
      );
    } finally {
      await rm(temp, { force: true }).catch(() => undefined);
    }
  }
}
