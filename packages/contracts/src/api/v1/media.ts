import { z } from 'zod';

// P2a: o'qituvchi ekranini sinfga uzatish. `url` — hub'ning o'zi (signalizatsiya /rtc orqali), token qisqa umrli.
export const mediaInfoSchema = z.object({ enabled: z.boolean() });
export const showAccessSchema = z.object({
  url: z.string().regex(/^wss:\/\//),
  token: z.string(),
  // publish — shu tomon ekranini uzatadi; watch — faqat ko'radi.
  role: z.enum(['publish', 'watch']),
});
export const showIdRequestSchema = z.strictObject({ showId: z.uuid() });
export const watchStatusSchema = showIdRequestSchema.extend({ lessonId: z.uuid() });
export type WatchStatus = z.infer<typeof watchStatusSchema>;
export const startedShowSchema = showAccessSchema.extend(showIdRequestSchema.shape);
export type StartedShow = z.infer<typeof startedShowSchema>;
export type ShowAccess = z.infer<typeof showAccessSchema>;

// deviceId berilsa o'qituvchi emas, shu o'quvchi kompyuterining ekrani ko'rsatiladi.
export const startShowRequestSchema = z.strictObject({ deviceId: z.uuid().optional() });
