import { z } from 'zod';
import { powerScopeSchema } from './power.ts';

// P2g: markaziy dastur katalogi va bosqichma-bosqich o'rnatish. Windows MSI, Linux deb/rpm, macOS pkg.
const timestamp = z.iso.datetime({ offset: true });

export const uploadPackageQuerySchema = z.object({
  name: z.string().trim().min(1).max(100),
  version: z.string().trim().min(1).max(50),
  fileName: z
    .string()
    .max(200)
    .regex(/^[^/\\\p{Cc}]+\.(msi|nsu|deb|rpm|pkg)$/iu),
});

export const softwarePackageSchema = z.object({
  id: z.uuid(),
  // Paket formati; `netschool` — imzoli yangilanish (.nsu), faqat `update` amali bilan tarqatiladi.
  kind: z.enum(['msi', 'deb', 'rpm', 'pkg', 'netschool']),
  name: z.string(),
  version: z.string(),
  fileName: z.string(),
  size: z.int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: timestamp,
});
export type SoftwarePackage = z.infer<typeof softwarePackageSchema>;

export const softwareTypeSchema = z.enum(['install', 'uninstall', 'update']);
export type SoftwareType = z.infer<typeof softwareTypeSchema>;

export const previewSoftwareActionRequestSchema = z.strictObject({
  type: softwareTypeSchema,
  packageId: z.uuid(),
  scope: powerScopeSchema,
  batchSize: z.int().min(1).max(500),
});
export type PreviewSoftwareActionRequest = z.infer<typeof previewSoftwareActionRequestSchema>;
export const createSoftwareActionRequestSchema = previewSoftwareActionRequestSchema.extend({
  confirmDeviceCount: z.int().min(0),
});
export type CreateSoftwareActionRequest = z.infer<typeof createSoftwareActionRequestSchema>;

export const softwarePreviewSchema = z.object({
  deviceCount: z.int(),
  // Eski hub bu uchta sonni yubormaydi.
  eligibleCount: z.int().nonnegative().optional(),
  osMismatch: z.int().nonnegative().optional(),
  archMismatch: z.int().nonnegative().optional(),
  noHelper: z.int(),
  // Helper bor, lekin o'rnatishni bilmaydigan eski versiya.
  outdated: z.int(),
  offline: z.int(),
});
export type SoftwarePreview = z.infer<typeof softwarePreviewSchema>;

export const softwareTargetStatusSchema = z.enum(['queued', 'pending', 'done', 'failed', 'expired', 'cancelled']);
export type SoftwareTargetStatus = z.infer<typeof softwareTargetStatusSchema>;

export const softwareActionSchema = z.object({
  id: z.uuid(),
  type: softwareTypeSchema,
  status: z.enum(['running', 'paused', 'completed', 'cancelled']),
  packageName: z.string(),
  packageVersion: z.string(),
  packageOs: z.string().nullable().optional(),
  packageArch: z.string().nullable().optional(),
  batchSize: z.int(),
  createdAt: timestamp,
  summary: z.record(softwareTargetStatusSchema, z.int()),
  targets: z
    .array(
      z.object({
        deviceId: z.uuid(),
        hostname: z.string(),
        siteId: z.uuid(),
        status: softwareTargetStatusSchema,
        code: z.string().nullable(),
        rebootRequired: z.boolean(),
        finishedAt: timestamp.nullable(),
      }),
    )
    .optional(),
});
export type SoftwareAction = z.infer<typeof softwareActionSchema>;

// Helper tomoni.
export const helperSoftwareActionSchema = z.object({
  action: z
    .object({
      id: z.uuid(),
      type: softwareTypeSchema,
      // Paket formati: helper mos o'rnatuvchini tanlaydi. Eski hub yubormaydi (helper msi deb oladi).
      format: z.enum(['msi', 'nsu', 'deb', 'rpm', 'pkg']),
      sha256: z.string(),
      size: z.int().positive(),
      // Ruxsat berilgan noshir sertifikatlari (Windows thumbprint, kichik harfda); deb/rpm/pkg uchun bo'sh.
      publishers: z.array(z.string().regex(/^[0-9a-f]{40}$/)),
    })
    .nullable(),
});
export type HelperSoftwareAction = z.infer<typeof helperSoftwareActionSchema>;

export const helperSoftwareResultSchema = z.strictObject({
  outcome: z.enum(['done', 'failed']),
  // Windows: 'unsigned', 'publisher_not_allowed', 'checksum_mismatch', 'download_failed', 'timeout', 'msi_<exit>', 'not_installed'.
  // Unix: 'format_unsupported', 'package_unreadable', 'signature_check_failed', 'untrusted_publisher', 'not_supported',
  // 'install_failed', 'uninstall_failed', 'unsupported_os'. Panel matni: apps/web `software.code.*`.
  code: z
    .string()
    .regex(/^[a-z0-9_]{1,40}$/)
    .optional(),
  rebootRequired: z.boolean().optional(),
});
export type HelperSoftwareResult = z.infer<typeof helperSoftwareResultSchema>;
