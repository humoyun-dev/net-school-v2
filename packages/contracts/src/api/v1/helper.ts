import { z } from 'zod';
import { baselineRevisionSchema, lessonRevisionSchema } from './policy.ts';

// OS helper (SYSTEM xizmati) uchun hub shartnomalari: alohida helper kaliti bilan imzolangan so'rovlar (reja P2d1; imzo qoidasi ADR 0005'dagi bilan bir xil).

// GET /api/v1/device/helper/lock-state: faol dars overlay'ining ko'zgusi. Dars yo'q bo'lsa
// `{ locked: false, sequence: null, leaseSeconds }`. Helper lease'ni o'zining monoton taymeri bilan hisoblaydi.
export const helperLockStateSchema = z.object({
  locked: z.boolean(),
  sequence: z.string().nullable(),
  leaseSeconds: z.int().positive(),
  // P2c: bazaviy siyosat revision'i; o'zgarsa helper `/device/helper/policy`ni oladi.
  baseline: baselineRevisionSchema,
  // Faol dars qatlami revision'i (Companion hint'i bilan bir xil); o'zgarsa helper `/device/helper/policy`ni oladi.
  lesson: lessonRevisionSchema.nullable().default(null),
  // P2h: eng eski kutilayotgan hisob amali; bo'lsa helper `/device/helper/account-action`ni oladi.
  accountAction: z.uuid().nullable(),
  // P2g: kutilayotgan dastur amali; bo'lsa helper `/device/helper/software-action`ni oladi.
  softwareAction: z.uuid().nullable(),
  // P2h: faol dastur taqiqi istisnosi; o'zgarsa helper `/device/helper/policy`ni oladi.
  appBlockSuspension: z.uuid().nullable(),
  // MeshAgent MeshCentral'ga ulanganmi; null — hub bilmaydi. Uzoq `false` bo'lsa helper xizmatni qayta ishga tushiradi.
  meshAgentOnline: z.boolean().nullable(),
});
export type HelperLockState = z.infer<typeof helperLockStateSchema>;

export const helperComponentSchema = z.enum(['active', 'off', 'failed']);
export type HelperComponent = z.infer<typeof helperComponentSchema>;

// P2h: lokal Administrators a'zolari, konsol foydalanuvchisi va kompyuter haqida (status hisoboti ichida).
export const adminMemberSchema = z.object({
  // Windows SID yoki macOS/Linux foydalanuvchi id'si (`uid:1000`).
  sid: z.string().regex(/^(S-1-[0-9-]{1,180}|uid:[0-9]{1,10})$/),
  name: z.string().min(1).max(256),
  kind: z.enum(['local', 'domain', 'group']),
  enabled: z.boolean(),
  builtin: z.boolean(),
});
export type AdminMember = z.infer<typeof adminMemberSchema>;
export const helperInventorySchema = z.object({
  admins: z.array(adminMemberSchema).max(100),
  consoleUser: z.object({ sid: z.string(), name: z.string().max(256), admin: z.boolean() }).nullable(),
  domainJoined: z.boolean(),
  edition: z.string().max(64),
  build: z.int().min(0),
  // Helper jurnalidagi o'tkazilgan va hali qaytarilmagan lokal hisoblar: qayta o'rnatilgan (yangi qurilma ID'li)
  // helper'da ham qaytarish taklif qilinadi. Eski helper yubormaydi.
  demoted: z.array(z.string().min(1).max(256)).max(100).optional(),
});
export type HelperInventory = z.infer<typeof helperInventorySchema>;

// PUT /api/v1/device/helper/status: helper komponentlarining joriy holati. Hub eng oxirgisini va qabul vaqtini saqlaydi.
export const helperStatusSchema = z.object({
  version: z.string().min(1).max(64),
  // Helper bajara oladigan hub funksiyalari (masalan `software`); eski helper yubormaydi.
  // Yaroqsiz ro'yxat butun hisobotni rad etmasin.
  features: z.array(z.string().max(32)).max(20).optional().catch(undefined),
  hook: helperComponentSchema,
  policy: helperComponentSchema,
  processGuard: helperComponentSchema,
  cad: z.enum(['blocked', 'unavailable', 'failed', 'off']),
  companion: z.enum(['running', 'restarting', 'no_session']),
  meshAgent: z.enum(['running', 'restarted', 'stopped']),
  // Eski helper yubormaydi. Yaroqsiz inventar (masalan Go va zod uzunlikni turlicha sanaydi) tashlanadi, holatning
  // qolgani qabul qilinadi: hard/soft bloklash hook va Ctrl+Alt+Del holatiga tayanadi.
  inventory: helperInventorySchema.optional().catch(undefined),
  // Kompyuter hubga ulangan tarmoq kartasining manzili: hub NAT yoki Docker ortida bo'lsa uni soketdan bila olmaydi.
  ip: z
    .string()
    .regex(/^[0-9a-fA-F.:]{2,45}$/)
    .optional()
    .catch(undefined),
});
export type HelperStatus = z.infer<typeof helperStatusSchema>;
