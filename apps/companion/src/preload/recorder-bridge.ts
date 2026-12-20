// Ekran yozuvi oynasining yagona yuzasi: yozishni boshlash buyrug'i va tayyor bo'laklarni main'ga berish.
export interface RecorderStart {
  sourceId: string;
  fps: number;
  maxWidth: number;
  maxHeight: number;
  bitrateKbps: number;
  segmentSeconds: number;
}
export interface NetschoolRecorderBridge {
  onStop(cb: () => void): void;
  stopped(): void;
  onStart(cb: (opts: RecorderStart) => void): void;
  // Ekran oqimi ochildi va birinchi bo'lak yozilmoqda.
  started(): void;
  // Ekran olinmadi, oqim uzildi yoki MediaRecorder yo'q. `reason` — qisqa kod (masalan `gum_NotReadableError`).
  failed(reason: string): void;
  segment(seg: { startedAt: number; durationMs: number; bytes: ArrayBuffer }): void;
}
