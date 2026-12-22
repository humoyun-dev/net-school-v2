import { z } from 'zod';

// P2b: darsda fayl tarqatish va o'quvchi ishini yig'ish. Nom hech qayerda yo'l sifatida ishlatilmaydi.
export const fileNameSchema = z
  .string()
  .min(1)
  .max(200)
  // Cf: yo'nalishni almashtiruvchi belgilar `.exe`ni `.docx` qilib ko'rsata oladi.
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
export const shareFileQuerySchema = z.object({ name: fileNameSchema });
export const declareFileRequestSchema = z.strictObject({
  // Yo'q — faqat eski (dbb4a09) Companion: hub qurilmaning faol darsini oladi.
  lessonId: z.uuid().optional(),
  name: fileNameSchema,
  size: z.int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type DeclareFileRequest = z.infer<typeof declareFileRequestSchema>;
export const declareFileResponseSchema = z.object({ id: z.uuid(), status: z.enum(['created', 'pending', 'ready']) });

export type DeclareFileResponse = z.infer<typeof declareFileResponseSchema>;

export const lessonFileSchema = z.object({
  id: z.uuid(),
  lessonId: z.uuid(),
  kind: z.enum(['material', 'submission']),
  name: z.string(),
  size: z.int().positive(),
  createdAt: z.iso.datetime({ offset: true }),
  // Topshirgan kompyuter (material uchun null).
  hostname: z.string().nullable(),
});
export type LessonFile = z.infer<typeof lessonFileSchema>;

// `file.deliver` buyrug'i.
export const fileDeliverPayloadSchema = z.strictObject({
  fileId: z.uuid(),
  name: fileNameSchema,
  size: z.int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
