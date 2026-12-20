import { z } from 'zod';
import { baselineDocumentSchema } from './policy.ts';
import { powerActionTypeSchema, powerScopeSchema } from './power.ts';
import { softwarePackageSchema, softwareTypeSchema } from './software.ts';

const timestamp = z.iso.datetime({ offset: true });

export const createCampusPairingSchema = z.strictObject({ name: z.string().trim().min(1).max(100) });
export type CreateCampusPairing = z.infer<typeof createCampusPairingSchema>;

// Token faqat yaratish javobida, bir marta qaytadi.
export const campusPairingSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  token: z.string(),
  expiresAt: timestamp,
});
export type CampusPairing = z.infer<typeof campusPairingSchema>;

export const campusClaimSchema = z.strictObject({
  token: z.string().min(20).max(200),
  // Ed25519 SPKI DER, base64url.
  publicKey: z.string(),
});
export type CampusClaim = z.infer<typeof campusClaimSchema>;

export const campusClaimResultSchema = z.object({ hubId: z.uuid(), organizationName: z.string() });
export type CampusClaimResult = z.infer<typeof campusClaimResultSchema>;

export const campusHubSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  claimedAt: timestamp.nullable(),
  revokedAt: timestamp.nullable(),
  lastSyncAt: timestamp.nullable(),
  stale: z.boolean(),
  devices: z.object({ total: z.int(), online: z.int() }),
  policyFailed: z.int(),
});
export type CampusHub = z.infer<typeof campusHubSchema>;

const nameSchema = z.string().max(200);
const counter = z.int().min(0);

// Kampus holati (har sinxronlashda to'liq, oldingisini almashtiradi). Media, sessiya, kalit maydonlari yo'q —
// strictObject begona maydonni rad etadi. Xona va kompyuter faqat snapshot'dagi binoga (va xonaga) tegishli.
export const campusSnapshotSchema = z
  .strictObject({
    hubVersion: z.string().max(100),
    takenAt: timestamp,
    sites: z
      .array(
        z.strictObject({
          id: z.uuid(),
          name: nameSchema,
          // Bino bazaviy siyosatining joriy versiyasi (markaz tahrirlashi uchun); 1-bo'lak kampuslari yubormaydi.
          baseline: z
            .strictObject({ version: z.int().min(1), document: baselineDocumentSchema })
            .nullable()
            .optional(),
        }),
      )
      .max(100),
    rooms: z.array(z.strictObject({ id: z.uuid(), siteId: z.uuid(), name: nameSchema })).max(2000),
    devices: z
      .array(
        z.strictObject({
          id: z.uuid(),
          siteId: z.uuid(),
          roomId: z.uuid().nullable(),
          hostname: z.string().max(255),
          os: z.string().max(200).nullable(),
          online: z.boolean(),
          lastSeenAt: timestamp.nullable(),
          helperVersion: z.string().max(100).nullable(),
          policy: z
            .strictObject({ applied: counter, failed: counter, unsupported: counter, pending: counter })
            .nullable(),
        }),
      )
      .max(5000),
    activeLessons: counter,
  })
  .superRefine((s, ctx) => {
    const sites = new Set(s.sites.map((x) => x.id.toLowerCase()));
    const rooms = new Map(s.rooms.map((r) => [r.id.toLowerCase(), r.siteId.toLowerCase()]));
    if (s.rooms.some((r) => !sites.has(r.siteId.toLowerCase())))
      ctx.addIssue({ code: 'custom', message: 'room site is not in the snapshot' });
    for (const d of s.devices) {
      const site = d.siteId.toLowerCase();
      if (!sites.has(site) || (d.roomId !== null && rooms.get(d.roomId.toLowerCase()) !== site)) {
        ctx.addIssue({ code: 'custom', message: 'device site or room is not in the snapshot' });
        return;
      }
    }
  });
export type CampusSnapshot = z.infer<typeof campusSnapshotSchema>;

export const campusAuditEventSchema = z.strictObject({
  id: z.uuid(),
  siteId: z.uuid().nullable(),
  actorUserId: z.uuid().nullable(),
  action: z.string().max(100),
  targetType: z.string().max(100).nullable(),
  targetId: z.string().max(200).nullable(),
  result: z.enum(['allowed', 'denied', 'failed', 'succeeded']),
  correlationId: z.string().max(200),
  details: z.record(z.string(), z.unknown()),
  at: timestamp,
});
export type CampusAuditEvent = z.infer<typeof campusAuditEventSchema>;

// P3c 2-bo'lak: markazdan kampusga amal. Tur ro'yxati yopiq; ko'lam faqat kampus snapshot'idagi ID'lar.
const [, sitesScope, roomsScope, devicesScope] = powerScopeSchema.options;
export const campusPowerScopeSchema = z.discriminatedUnion('kind', [sitesScope, roomsScope, devicesScope]);
export const campusPowerPayloadSchema = z.strictObject({
  type: powerActionTypeSchema,
  scope: campusPowerScopeSchema,
  confirmDeviceCount: z.int().min(0),
});
export const campusBaselinePayloadSchema = z.strictObject({
  siteId: z.uuid(),
  // null — binoda hali siyosat yo'q.
  expectedVersion: z.int().min(1).nullable(),
  document: baselineDocumentSchema,
  // Faqat dastur taqiqini yoqishda kerak (kampus o'z qurilmalar soniga solishtiradi).
  confirmDeviceCount: z.int().min(0).optional(),
});
// P3c 3-bo'lak: dastur tarqatish. So'rovda faqat packageId; markaz katalogdan `package`ni o'zi to'ldiradi, kampus
// shu (qat'iy) shaklni oladi va paketni sha256 bo'yicha markazdan yuklaydi.
export const campusSoftwareRequestSchema = z.strictObject({
  type: softwareTypeSchema,
  packageId: z.uuid(),
  scope: campusPowerScopeSchema,
  batchSize: z.int().min(1).max(500),
  confirmDeviceCount: z.int().min(0),
});
export const campusSoftwarePayloadSchema = z.strictObject({
  type: softwareTypeSchema,
  package: z.strictObject(softwarePackageSchema.omit({ createdAt: true }).shape),
  scope: campusPowerScopeSchema,
  batchSize: z.int().min(1).max(500),
  confirmDeviceCount: z.int().min(0),
});
export type CampusSoftwarePayload = z.infer<typeof campusSoftwarePayloadSchema>;
export const createCampusActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('power'), payload: campusPowerPayloadSchema }),
  z.strictObject({ kind: z.literal('baseline'), payload: campusBaselinePayloadSchema }),
  z.strictObject({ kind: z.literal('software'), payload: campusSoftwareRequestSchema }),
]);
export type CreateCampusAction = z.infer<typeof createCampusActionSchema>;

export const campusActionStatusSchema = z.enum([
  'pending',
  'delivered',
  'done',
  'failed',
  'rejected',
  'expired',
  'cancelled',
]);
const requestedBySchema = z.object({ id: z.uuid(), name: z.string() });

export const campusActionSchema = z.object({
  id: z.uuid(),
  hubId: z.uuid(),
  kind: z.enum(['power', 'baseline', 'software']),
  payload: z.record(z.string(), z.unknown()),
  requestedBy: requestedBySchema,
  createdAt: timestamp,
  expiresAt: timestamp,
  deliveredAt: timestamp.nullable(),
  status: campusActionStatusSchema,
  result: z.object({ code: z.string().nullable(), summary: z.record(z.string(), z.unknown()) }).nullable(),
  updatedAt: timestamp,
});
export type CampusAction = z.infer<typeof campusActionSchema>;

// Sync javobida. Tur va payload bu yerda erkin: kampus noma'lum turni o'zi `rejected/unsupported_action` qiladi
// (bitta yangi tur butun javobni va audit kursorini to'xtatib qo'ymasin); payload'ni har tur bo'yicha o'zi tekshiradi.
export const campusDeliveredActionSchema = z.object({
  id: z.uuid(),
  kind: z.string().max(100),
  payload: z.unknown(),
  requestedBy: requestedBySchema,
  expiresAt: timestamp,
});
export type CampusDeliveredAction = z.infer<typeof campusDeliveredActionSchema>;

// running — kampus bajaryapti (summary yangilanadi); qolganlari terminal.
export const campusActionResultSchema = z.strictObject({
  id: z.uuid(),
  status: z.enum(['done', 'failed', 'rejected', 'running']),
  // Eski kampuslar versiyasiz natija yuboradi.
  version: z.int().min(1).max(2_147_483_647).optional(),
  code: z.string().max(100).nullable(),
  summary: z.record(z.string(), z.unknown()),
});
export type CampusActionResult = z.infer<typeof campusActionResultSchema>;

export const campusSyncSchema = z.strictObject({
  snapshot: campusSnapshotSchema,
  audit: z.array(campusAuditEventSchema).max(500),
  // 1-bo'lak kampuslari yubormaydi.
  actionResults: z.array(campusActionResultSchema).max(100).default([]),
});
export type CampusSync = z.infer<typeof campusSyncSchema>;

// Audit kursori: `at` markaz qaytarganda mikrosekund aniqligida, UTC `Z` ko'rinishida.
export const campusAuditCursorSchema = z.strictObject({ at: timestamp, id: z.uuid() });
export type CampusAuditCursor = z.infer<typeof campusAuditCursorSchema>;

// Markaz qabul qilgan partiyaning eng katta (at, id) si; bo'sh partiyada null. `actions` — yetkaziladigan amallar
// (1-bo'lak markazi yubormaydi).
export const campusSyncResultSchema = z.object({
  auditCursor: campusAuditCursorSchema.nullable(),
  actions: z.array(campusDeliveredActionSchema).max(20).default([]),
});
export type CampusSyncResult = z.infer<typeof campusSyncResultSchema>;

export const campusHubDetailSchema = campusHubSchema.extend({
  snapshot: campusSnapshotSchema.nullable(),
  snapshotAt: timestamp.nullable(),
});
export type CampusHubDetail = z.infer<typeof campusHubDetailSchema>;

// `before=<at>,<id>` — oldingi sahifaning `next` kursori.
export const campusAuditQuerySchema = z.strictObject({
  before: z
    .string()
    .max(200)
    .transform((v) => v.split(','))
    .pipe(z.tuple([timestamp, z.uuid()]))
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type CampusAuditQuery = z.infer<typeof campusAuditQuerySchema>;

// Yangidan eskiga.
export const campusAuditPageSchema = z.object({
  events: z.array(campusAuditEventSchema),
  next: campusAuditCursorSchema.nullable(),
});
export type CampusAuditPage = z.infer<typeof campusAuditPageSchema>;

export const campusActionsQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
