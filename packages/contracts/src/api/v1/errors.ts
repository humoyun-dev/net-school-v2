import { z } from 'zod';

// Barqaror API xato kodlari (spec §9). Server va klient tarjimalari shu ro'yxatdan.
export const API_ERROR_CODES = [
  'validation_failed',
  'unauthenticated',
  'scope_denied',
  'password_change_required',
  'not_found',
  'conflict',
  'control_busy',
  'capability_unavailable',
  'confirmation_required',
  'rate_limited',
  'upstream_unavailable',
  'device_offline',
  'internal',
] as const;
export const apiErrorCodeSchema = z.enum(API_ERROR_CODES);
export type ApiErrorCode = z.infer<typeof apiErrorCodeSchema>;

// `conflict` sabablari: panel tarjima qiladi; kod o'zgarmaydi, eski klientlar buzilmaydi.
export const CONFLICT_REASONS = [
  'last_org_admin',
  'self_action',
  'name_taken',
  'username_taken',
  'role_exists',
  'site_has_bound_devices',
  'mesh_domain_taken',
  // Bino uchun MeshCentral domeni sozlanmagan, default domen esa boshqa binoda: panelda sozlash kerak.
  'mesh_domain_required',
  // Bino o'z MeshCentral domeniga ega: hub MeshAgent o'rnatuvchisini faqat default domen uchun beradi.
  'mesh_domain_unsupported',
  'not_a_teacher',
  'enrollment_not_pending',
  'device_bound_elsewhere',
  'mesh_node_not_found',
  // Avtomatik bog'lashda hostname bo'yicha bir nechta node mos keldi: admin qo'lda tanlaydi.
  'mesh_node_ambiguous',
  'package_exists',
  'publishers_not_configured',
  'no_eligible_devices',
  'package_kind',
  'not_in_lesson',
  'action_not_paused',
  'action_finished',
  'quota_exceeded',
  'lesson_ended',
  'not_showing',
  'site_conflict',
  'campus_stale',
  'campus_revoked',
  // ChromeOS claim: kalitning qurilmasi hisobdan chiqarilgan; qurilma hozir onlayn (re-key rad); token chegarasi to'lgan.
  'device_retired',
  'already_enrolled',
  'device_active',
  'token_device_limit',
] as const;
export type ConflictReason = (typeof CONFLICT_REASONS)[number];

export const errorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    reason: z.string().optional(),
    correlationId: z.string().nullable().optional(),
  }),
});
export type ErrorEnvelope = z.infer<typeof errorEnvelopeSchema>;
