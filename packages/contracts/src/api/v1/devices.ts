import { z } from 'zod';
import { capabilityReportSchema } from '../../capabilities.ts';
import { policyHintSchema } from './policy.ts';
import { examRecordingLeaseSchema, recordingLeaseSchema } from './recordings.ts';

const base64url = z.string().regex(/^[A-Za-z0-9_-]+$/);
const timestamp = z.iso.datetime({ offset: true });

export const createEnrollmentRequestSchema = z.strictObject({
  siteId: z.uuid(),
  roomId: z.uuid().optional(),
  expiresInMinutes: z.int().min(5).max(1440).optional(),
});
export type CreateEnrollmentRequest = z.infer<typeof createEnrollmentRequestSchema>;

export const createEnrollmentBatchRequestSchema = createEnrollmentRequestSchema.extend({
  count: z.int().min(1).max(60),
});
export type CreateEnrollmentBatchRequest = z.infer<typeof createEnrollmentBatchRequestSchema>;

export const enrollmentSchema = z.object({
  id: z.uuid(),
  siteId: z.uuid(),
  roomId: z.uuid().nullable(),
  status: z.enum(['pending', 'claimed', 'expired', 'revoked']),
  expiresAt: timestamp,
  createdAt: timestamp,
  deviceId: z.uuid().nullable(),
});
export type Enrollment = z.infer<typeof enrollmentSchema>;

// Token faqat shu javobda, bir marta qaytadi.
export const createEnrollmentResponseSchema = enrollmentSchema.extend({ token: z.string() });
export type CreateEnrollmentResponse = z.infer<typeof createEnrollmentResponseSchema>;

export const createEnrollmentBatchResponseSchema = z.object({
  enrollments: z.array(createEnrollmentResponseSchema),
});

// P3b: ko'p martalik ChromeOS tokeni (`nsk_`) — bir martalik Windows tokenidan (`nse_`) alohida.
export const createChromeosTokenRequestSchema = z.strictObject({
  siteId: z.uuid(),
  roomId: z.uuid().optional(),
  expiresInDays: z.int().min(1).max(365),
  // Token bilan ro'yxatdan o'tgan faol qurilmalar chegarasi; yo'q bo'lsa — cheklanmagan.
  maxDevices: z.int().min(1).max(5000).optional(),
  // Yo'q bo'lsa — `chromeos`. `windows` — Windows xona tokeni (setup.cmd).
  platform: z.enum(['chromeos', 'windows']).optional(),
});
export type CreateChromeosTokenRequest = z.infer<typeof createChromeosTokenRequestSchema>;

export const chromeosTokenSchema = z.object({
  id: z.uuid(),
  siteId: z.uuid(),
  roomId: z.uuid().nullable(),
  status: z.enum(['active', 'expired', 'revoked']),
  maxDevices: z.int().nullable(),
  platform: z.enum(['chromeos', 'windows']),
  expiresAt: timestamp,
  createdAt: timestamp,
});
export type ChromeosToken = z.infer<typeof chromeosTokenSchema>;

// Token faqat shu javobda, bir marta qaytadi.
export const createChromeosTokenResponseSchema = chromeosTokenSchema.extend({ token: z.string() });
export type CreateChromeosTokenResponse = z.infer<typeof createChromeosTokenResponseSchema>;

export const claimRequestSchema = z
  .strictObject({
    token: z.string().regex(/^ns[ek]_[A-Za-z0-9_-]{43}$/),
    publicKey: base64url.max(128),
    proof: base64url.max(128),
    hostname: z
      .string()
      .min(1)
      .max(253)
      .regex(/^[\x21-\x7e]+$/),
    capabilities: capabilityReportSchema,
    // OS helper'ning alohida kaliti (ixtiyoriy): helperProof = imzo(`NSCLAIM1\n<token>\n<helperPublicKey>`) helper kaliti bilan.
    helperPublicKey: base64url.max(128).optional(),
    helperProof: base64url.max(128).optional(),
    // `platform` va `machineId` birga keladi: ChromeOS (katalog id) yoki Windows xona tokeni (MachineGuid va tarmoq kartalarining izi).
    // Bir martalik Windows claim'da (`nse_`) ikkalasi ham yo'q.
    platform: z.enum(['chromeos', 'windows']).optional(),
    machineId: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[\x21-\x7e]+$/)
      .optional(),
  })
  .refine((c) => (c.platform !== undefined) === (c.machineId !== undefined), {
    message: 'platform and machineId must be sent together',
    path: ['machineId'],
  })
  .refine((c) => c.platform === undefined || c.capabilities.os === c.platform, {
    message: 'platform must match the reported os',
    path: ['capabilities', 'os'],
  })
  .refine((c) => c.platform !== 'chromeos' || c.helperPublicKey === undefined, {
    message: 'a ChromeOS claim has no helper key',
    path: ['helperPublicKey'],
  })
  .refine((c) => (c.helperPublicKey === undefined) === (c.helperProof === undefined), {
    message: 'helperPublicKey and helperProof must be sent together',
    path: ['helperProof'],
  });
export type ClaimRequest = z.infer<typeof claimRequestSchema>;

export const claimResponseSchema = z.object({
  deviceId: z.uuid(),
  siteId: z.uuid(),
  heartbeatIntervalSeconds: z.literal(10),
});

export const heartbeatRequestSchema = z.strictObject({});
// Miniatura yo'riqnomasi: interval va kenglikni server beradi.
export const thumbnailDirectiveSchema = z.object({
  intervalMs: z.int().positive(),
  maxWidth: z.int().min(160).max(480),
});
// Overlay faqat lease ichida turadi: server javob bermasa qurilma uni o'zi olib tashlaydi (spec §10).
export const heartbeatLessonSchema = z.object({
  id: z.uuid(),
  overlay: z.object({
    locked: z.boolean(),
    sequence: z.string().nullable(),
    leaseExpiresAt: timestamp,
    leaseSeconds: z.int().positive(),
  }),
  // Faqat faol darsda; null — miniatura so'ralmaydi. Interval va kenglikni server beradi.
  thumbnails: thumbnailDirectiveSchema.nullable(),
  // Eski klient tanimaydigan maydon. Faqat ruxsatli darsdagi ko‘rinadigan yozuv uchun.
  recordingLease: recordingLeaseSchema.optional(),
  // Qurilmaning ochiq yordam so'rovi (Task 2 to'ldiradi).
  helpRequest: z.object({ id: z.uuid(), raisedAt: timestamp }).nullable(),
  // P2a: joriy ko'rsatuv id'si (yo'q bo'lsa null) — qurilma `/device/show`dan tomosha tokenini oladi; id
  // o'zgarsa oyna qayta ochiladi.
  show: z.uuid().nullable().optional(),
});
export type HeartbeatLesson = z.infer<typeof heartbeatLessonSchema>;
export const heartbeatResponseSchema = z.object({
  heartbeatIntervalSeconds: z.literal(10),
  lesson: heartbeatLessonSchema.nullable(),
  // Imtihon yozuvi (darssiz doimiy): admin shu qurilmaga yoqqan bo'lsa, dars bo'lmagan paytda ham yoziladi (eski klient tanimaydi).
  recordingLease: examRecordingLeaseSchema.optional(),
  // Darssiz, lekin admin kuzatayotgan qurilma uchun (eski hub yubormaydi).
  thumbnails: thumbnailDirectiveSchema.optional(),
  // P2c: siyosat versiyalari ishorasi (eski hub yubormaydi).
  policy: policyHintSchema.optional(),
});
export type HeartbeatResponse = z.infer<typeof heartbeatResponseSchema>;

export const deviceSchema = z.object({
  id: z.uuid(),
  siteId: z.uuid(),
  roomId: z.uuid().nullable(),
  hostname: z.string(),
  enrolledAt: timestamp,
  companion: z.object({
    presence: z.enum(['online', 'stale', 'never']),
    lastHeartbeatAt: timestamp.nullable(),
  }),
  agent: z.enum(['online', 'offline', 'unknown', 'unbound']),
  capabilities: capabilityReportSchema.nullable(),
  // OS helper'ning oxirgi hisobotidagi versiyasi (hisobot bo'lmasa null).
  helperVersion: z.string().nullable().optional(),
  // Oxirgi hisobotdagi IP manzil (0.9.26 dan eski klient yubormaydi).
  ip: z.string().optional(),
  // Faol darsda o'qituvchi ekranini bloklagan (kompyuter o'chiq bo'lsa ham: yoqilganda bloklanadi). Eski hub yubormaydi.
  locked: z.boolean().optional(),
});
export type Device = z.infer<typeof deviceSchema>;

export const assignRoomRequestSchema = z.strictObject({ roomId: z.uuid().nullable() });
export const meshBindingRequestSchema = z.strictObject({ meshNodeId: z.string().regex(/^[A-Za-z0-9@$_-]{1,128}$/) });
// '' — MeshCentral default domain.
export const meshDomainRequestSchema = z.strictObject({ meshDomainId: z.string().regex(/^[a-z0-9_-]{0,64}$/) });

export const meshNodeSchema = z.object({
  meshNodeId: z.string(),
  name: z.string(),
  hostname: z.string().nullable(),
  osDescription: z.string().nullable(),
  agentOnline: z.boolean(),
  boundDeviceId: z.uuid().nullable(),
});
export type MeshNode = z.infer<typeof meshNodeSchema>;
