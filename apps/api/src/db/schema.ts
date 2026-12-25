import type { AccountResult } from '@netschool/contracts';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSequence,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });
const id = () => uuid('id').primaryKey().defaultRandom();
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const organizations = pgTable('organizations', {
  id: id(),
  name: text('name').notNull(),
  createdAt: createdAt(),
});

export const sites = pgTable(
  'sites',
  {
    id: id(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id),
    name: text('name').notNull(),
    // MeshCentral domain ('' = default); null — site MeshCentral'ga bog'lanmagan.
    meshDomainId: text('mesh_domain_id'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('sites_org_id').on(t.organizationId, t.id),
    unique('sites_org_name').on(t.organizationId, t.name),
    // Default domain ('') ni bir nechta bino bo'lishadi: ularni MeshCentral guruhi ajratadi (ADR 0005). O'z domain'i esa bitta binoniki.
    uniqueIndex('sites_mesh_domain').on(t.meshDomainId).where(sql`${t.meshDomainId} <> ''`),
    // mesh_bindings shu juftlikka bog'lanadi: bog'langan site domain'ini o'zgartirib bo'lmaydi.
    unique('sites_id_mesh_domain').on(t.id, t.meshDomainId),
  ],
);

export const rooms = pgTable(
  'rooms',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    name: text('name').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'rooms_site_fk',
      columns: [t.organizationId, t.siteId],
      foreignColumns: [sites.organizationId, sites.id],
    }),
    unique('rooms_org_id').on(t.organizationId, t.id),
    unique('rooms_site_id').on(t.siteId, t.id),
    unique('rooms_site_name').on(t.siteId, t.name),
  ],
);

export const users = pgTable(
  'users',
  {
    id: id(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id),
    username: text('username').notNull(),
    displayName: text('display_name').notNull(),
    passwordHash: text('password_hash').notNull(),
    mustChangePassword: boolean('must_change_password').notNull().default(false),
    failedLoginCount: integer('failed_login_count').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('users_username_lower').on(sql`lower(${t.username})`),
    unique('users_org_id').on(t.organizationId, t.id),
  ],
);

export const roleAssignments = pgTable(
  'role_assignments',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    userId: uuid('user_id').notNull(),
    role: text('role').notNull(),
    siteId: uuid('site_id'),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'role_assignments_user_fk',
      columns: [t.organizationId, t.userId],
      foreignColumns: [users.organizationId, users.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'role_assignments_site_fk',
      columns: [t.organizationId, t.siteId],
      foreignColumns: [sites.organizationId, sites.id],
    }),
    check('role_assignments_role', sql`${t.role} in ('school_admin', 'teacher', 'it_support', 'student')`),
    check('role_assignments_site_required', sql`${t.role} = 'school_admin' or ${t.siteId} is not null`),
    uniqueIndex('role_assignments_unique').on(
      t.userId,
      t.role,
      sql`coalesce(${t.siteId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
    ),
  ],
);

export const roomMemberships = pgTable(
  'room_memberships',
  {
    organizationId: uuid('organization_id').notNull(),
    roomId: uuid('room_id').notNull(),
    userId: uuid('user_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: 'room_memberships_pk', columns: [t.roomId, t.userId] }),
    foreignKey({
      name: 'room_memberships_room_fk',
      columns: [t.organizationId, t.roomId],
      foreignColumns: [rooms.organizationId, rooms.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'room_memberships_user_fk',
      columns: [t.organizationId, t.userId],
      foreignColumns: [users.organizationId, users.id],
    }).onDelete('cascade'),
  ],
);

export const authSessions = pgTable('auth_sessions', {
  id: id(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: bytea('token_hash').notNull().unique('auth_sessions_token_hash'),
  createdAt: createdAt(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const auditEvents = pgTable(
  'audit_events',
  {
    id: id(),
    organizationId: uuid('organization_id').references(() => organizations.id),
    siteId: uuid('site_id'),
    actorUserId: uuid('actor_user_id'),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    result: text('result').notNull(),
    correlationId: text('correlation_id').notNull(),
    details: jsonb('details').notNull().default({}),
    // Eski yozuvlar ham tasdiqlanmagandan boshlanadi: markaz takrorlarni (hub_id, id) bo'yicha taniydi.
    campusPending: boolean('campus_pending').notNull().default(true),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('audit_events_result', sql`${t.result} in ('allowed', 'denied', 'failed', 'succeeded')`),
    check(
      'audit_events_org_required',
      sql`${t.organizationId} is not null or ${t.action} like 'auth.%' or ${t.action} = 'device.claim'`,
    ),
    index('audit_events_campus_pending').on(t.at, t.id).where(sql`${t.campusPending}`),
    index('audit_events_org_at').on(t.organizationId, t.at.desc()),
    // Har bir yangi kompyuterda bino guruhi shu yozuvdan topiladi (mesh-binding `siteGroupId`).
    index('audit_events_mesh_installer')
      .on(t.organizationId, t.siteId, t.at.desc())
      .where(sql`${t.action} = 'mesh.agent_installer'`),
  ],
);

export const enrollments = pgTable(
  'enrollments',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    roomId: uuid('room_id'),
    tokenHash: bytea('token_hash').notNull().unique('enrollments_token_hash'),
    createdBy: uuid('created_by').notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    deviceId: uuid('device_id').unique('enrollments_device'),
  },
  (t) => [
    foreignKey({
      name: 'enrollments_site_fk',
      columns: [t.organizationId, t.siteId],
      foreignColumns: [sites.organizationId, sites.id],
    }),
    foreignKey({
      name: 'enrollments_room_fk',
      columns: [t.siteId, t.roomId],
      foreignColumns: [rooms.siteId, rooms.id],
    }),
    foreignKey({
      name: 'enrollments_creator_fk',
      columns: [t.organizationId, t.createdBy],
      foreignColumns: [users.organizationId, users.id],
    }),
    index('enrollments_site_created').on(t.siteId, t.createdAt.desc()),
  ],
);

// P3b: ko'p martalik ChromeOS tokenlari. `enrollments`dan alohida: u bir martalik (claimed_at, device_id unique)
// va Windows oqimi o'zgarmaydi; bu yerda token ko'p qurilmani ro'yxatdan o'tkazadi va faqat `platform: chromeos` claim uchun.
export const chromeosEnrollmentTokens = pgTable(
  'chromeos_enrollment_tokens',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    roomId: uuid('room_id'),
    tokenHash: bytea('token_hash').notNull().unique('chromeos_enrollment_tokens_token_hash'),
    createdBy: uuid('created_by').notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    // Shu token yaratgan faol (retired emas) qurilmalar chegarasi; null — cheklanmagan. Re-key hisoblanmaydi.
    maxDevices: integer('max_devices'),
    // Token qaysi OS claim'i uchun: `windows` xona tokeni mavjud qurilmani qayta kalitlamaydi, `chromeos`niki qayta kalitlaydi.
    platform: text('platform').notNull().default('chromeos'),
  },
  (t) => [
    check('chromeos_tokens_platform', sql`${t.platform} in ('chromeos', 'windows')`),
    foreignKey({
      name: 'chromeos_tokens_site_fk',
      columns: [t.organizationId, t.siteId],
      foreignColumns: [sites.organizationId, sites.id],
    }),
    foreignKey({
      name: 'chromeos_tokens_room_fk',
      columns: [t.siteId, t.roomId],
      foreignColumns: [rooms.siteId, rooms.id],
    }),
    foreignKey({
      name: 'chromeos_tokens_creator_fk',
      columns: [t.organizationId, t.createdBy],
      foreignColumns: [users.organizationId, users.id],
    }),
    index('chromeos_tokens_site_created').on(t.siteId, t.createdAt.desc()),
  ],
);

export const devices = pgTable(
  'devices',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    roomId: uuid('room_id'),
    hostname: text('hostname').notNull(),
    publicKey: bytea('public_key').notNull(),
    keyFingerprint: text('key_fingerprint').notNull().unique('devices_key_fingerprint'),
    enrolledAt: timestamp('enrolled_at', { withTimezone: true }).notNull().defaultNow(),
    lastHeartbeatAt: timestamp('last_heartbeat_at', { withTimezone: true }),
    // Oxirgi qabul qilingan imzolangan so'rov vaqti (ms); replay himoyasi.
    lastSignedTs: bigint('last_signed_ts', { mode: 'number' }),
    // OS helper'ning alohida Ed25519 kaliti (SPKI DER, base64url); null — helper ro'yxatdan o'tmagan.
    // Unique: imzo kiritmasida qurilma ID'si yo'q, shu sabab bir kalit ikki qurilmada bo'lmasligi kerak.
    helperPublicKey: text('helper_public_key').unique('devices_helper_public_key'),
    // Helper imzolari uchun alohida replay hisoblagichi: Companion'nikidan mustaqil.
    helperLastSignedTs: bigint('helper_last_signed_ts', { mode: 'number' }),
    // Helper'ning eng oxirgi holat hisoboti (helperStatusSchema) va qabul qilingan vaqti.
    helperStatus: jsonb('helper_status'),
    helperStatusAt: timestamp('helper_status_at', { withTimezone: true }),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    // ChromeOS: boshqariladigan Chromebook'ning katalog qurilma id'si; shu site'da faol qurilmada bitta (kalit almashtirish uchun).
    machineId: text('machine_id'),
    // ChromeOS: qurilmani yaratgan token (`max_devices` hisobi uchun); re-key o'zgartirmaydi.
    chromeosTokenId: uuid('chromeos_token_id').references(() => chromeosEnrollmentTokens.id),
  },
  (t) => [
    foreignKey({
      name: 'devices_site_fk',
      columns: [t.organizationId, t.siteId],
      foreignColumns: [sites.organizationId, sites.id],
    }),
    foreignKey({ name: 'devices_room_fk', columns: [t.siteId, t.roomId], foreignColumns: [rooms.siteId, rooms.id] }),
    unique('devices_org_id').on(t.organizationId, t.id),
    unique('devices_site_id').on(t.siteId, t.id),
    index('devices_site_room').on(t.siteId, t.roomId),
    index('devices_chromeos_token').on(t.chromeosTokenId),
    uniqueIndex('devices_site_machine_active')
      .on(t.siteId, t.machineId)
      .where(sql`${t.machineId} is not null and ${t.retiredAt} is null`),
  ],
);

export const meshBindings = pgTable(
  'mesh_bindings',
  {
    deviceId: uuid('device_id').primaryKey(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    meshInstanceId: text('mesh_instance_id').notNull(),
    meshDomainId: text('mesh_domain_id').notNull(),
    meshNodeId: text('mesh_node_id').notNull(),
    // null — qurilma o'zini avtomatik bog'lagan (setup), admin emas.
    boundBy: uuid('bound_by'),
    boundAt: timestamp('bound_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Upstream node ID global emas: instance va domain bilan birga unique (spec §8).
    unique('mesh_bindings_node').on(t.meshInstanceId, t.meshDomainId, t.meshNodeId),
    foreignKey({
      name: 'mesh_bindings_device_fk',
      columns: [t.siteId, t.deviceId],
      foreignColumns: [devices.siteId, devices.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'mesh_bindings_site_domain_fk',
      columns: [t.siteId, t.meshDomainId],
      foreignColumns: [sites.id, sites.meshDomainId],
    }),
    foreignKey({
      name: 'mesh_bindings_org_fk',
      columns: [t.organizationId, t.deviceId],
      foreignColumns: [devices.organizationId, devices.id],
    }).onDelete('cascade'),
  ],
);

export const deviceCapabilities = pgTable(
  'device_capabilities',
  {
    deviceId: uuid('device_id').primaryKey(),
    organizationId: uuid('organization_id').notNull(),
    report: jsonb('report').notNull(),
    reportedAt: timestamp('reported_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      name: 'device_capabilities_device_fk',
      columns: [t.organizationId, t.deviceId],
      foreignColumns: [devices.organizationId, devices.id],
    }).onDelete('cascade'),
  ],
);

// Kompyuterdagi dasturlar (`deviceAppsSchema`), faqat oxirgi hisobot: ruxsat ro'yxati shundan tanlanadi (ADR 0022).
export const deviceApps = pgTable(
  'device_apps',
  {
    deviceId: uuid('device_id').primaryKey(),
    organizationId: uuid('organization_id').notNull(),
    apps: jsonb('apps').notNull(),
    reportedAt: timestamp('reported_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      name: 'device_apps_device_fk',
      columns: [t.organizationId, t.deviceId],
      foreignColumns: [devices.organizationId, devices.id],
    }).onDelete('cascade'),
  ],
);

// Go hubidagi qurilma buyruqlari WSS kanali (`/device/messages/ws`): qurilmaga ulangan yagona shlyuz sessiyasi.
// Egasi tirikligini `gateway_id` advisory lock'i ko'rsatadi (0046_message_notify.sql dagi ketma-ketlik va triggerlar).
export const nsMessageSessions = pgTable(
  'ns_message_sessions',
  {
    deviceId: uuid('device_id').primaryKey(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    keyFingerprint: text('key_fingerprint').notNull(),
    gatewayId: integer('gateway_id').notNull(),
    sessionId: uuid('session_id').notNull().defaultRandom(),
  },
  (t) => [
    foreignKey({
      name: 'ns_message_sessions_device_fk',
      columns: [t.organizationId, t.deviceId],
      foreignColumns: [devices.organizationId, devices.id],
    }).onDelete('cascade'),
  ],
);

// Darssiz qurilmani admin xona oqimi kuzatayotgani (Go hubi): qaysi shlyuzga ulangan bo'lmasin heartbeat "rasm yubor" deydi.
// Faqat metama'lumot (kadr emas). Oqim ochilganda yoziladi, qayta tekshiruvda uzaytiriladi, yopilganda o'chiriladi; shlyuz
// o'lsa `watched_until` o'tib ketadi va maintenance qatorni tozalaydi.
export const thumbnailWatches = pgTable(
  'thumbnail_watches',
  {
    deviceId: uuid('device_id').primaryKey(),
    organizationId: uuid('organization_id').notNull(),
    watchedUntil: timestamp('watched_until', { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      name: 'thumbnail_watches_device_fk',
      columns: [t.organizationId, t.deviceId],
      foreignColumns: [devices.organizationId, devices.id],
    }).onDelete('cascade'),
  ],
);

export const lessons = pgTable(
  'lessons',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    roomId: uuid('room_id').notNull(),
    teacherUserId: uuid('teacher_user_id').notNull(),
    recordingAuthorized: boolean('recording_authorized').notNull().default(false),
    title: text('title'),
    status: text('status').notNull().default('active'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    scheduledEndAt: timestamp('scheduled_end_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endReason: text('end_reason'),
    endedBy: uuid('ended_by'),
    // P2a: joriy ko'rsatuv (media xonasi nomi) va o'qituvchi panelidan oxirgi yangilanish. Yangilanmasa eskiradi.
    showId: uuid('show_id'),
    showSeenAt: timestamp('show_seen_at', { withTimezone: true }),
    // Taqdim etuvchi o'quvchi kompyuteri; null — o'qituvchi ekrani.
    showDeviceId: uuid('show_device_id'),
  },
  (t) => [
    foreignKey({
      name: 'lessons_site_fk',
      columns: [t.organizationId, t.siteId],
      foreignColumns: [sites.organizationId, sites.id],
    }),
    foreignKey({ name: 'lessons_room_fk', columns: [t.siteId, t.roomId], foreignColumns: [rooms.siteId, rooms.id] }),
    foreignKey({
      name: 'lessons_teacher_fk',
      columns: [t.organizationId, t.teacherUserId],
      foreignColumns: [users.organizationId, users.id],
    }),
    unique('lessons_org_id').on(t.organizationId, t.id),
    unique('lessons_site_id').on(t.siteId, t.id),
    // Spec §8: bitta xonada bitta faol dars.
    uniqueIndex('lessons_room_active').on(t.roomId).where(sql`${t.status} = 'active'`),
    check('lessons_status', sql`${t.status} in ('active', 'ended')`),
    check('lessons_end_reason', sql`${t.endReason} in ('teacher', 'admin', 'timeout')`),
    check(
      'lessons_ended_consistent',
      sql`(${t.status} = 'ended') = (${t.endedAt} is not null) and (${t.status} = 'ended') = (${t.endReason} is not null)`,
    ),
  ],
);

export const lessonDevices = pgTable(
  'lesson_devices',
  {
    lessonId: uuid('lesson_id').notNull(),
    deviceId: uuid('device_id').notNull(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    // Overlay istalgan holati; qurilma uni heartbeat lease'i bilan oladi (spec §10).
    overlayLocked: boolean('overlay_locked').notNull().default(false),
    overlaySeq: bigint('overlay_seq', { mode: 'number' }),
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
    releasedAt: timestamp('released_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ name: 'lesson_devices_pk', columns: [t.lessonId, t.deviceId] }),
    foreignKey({
      name: 'lesson_devices_lesson_fk',
      columns: [t.siteId, t.lessonId],
      foreignColumns: [lessons.siteId, lessons.id],
    }),
    foreignKey({
      name: 'lesson_devices_device_fk',
      columns: [t.siteId, t.deviceId],
      foreignColumns: [devices.siteId, devices.id],
    }),
    // Spec §8: bitta qurilmada bitta faol dars biriktirmasi.
    uniqueIndex('lesson_devices_active').on(t.deviceId).where(sql`${t.releasedAt} is null`),
  ],
);

// Qurilmaga berilgan uzluksiz yozuv ruxsatlari. Oradagi uzilishlar keyingi yuklashda ham saqlanadi.
export const lessonRecordingGrants = pgTable(
  'lesson_recording_grants',
  {
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    lessonId: uuid('lesson_id').notNull(),
    deviceId: uuid('device_id').notNull(),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.lessonId, t.deviceId, t.startsAt] }),
    foreignKey({
      columns: [t.lessonId, t.deviceId],
      foreignColumns: [lessonDevices.lessonId, lessonDevices.deviceId],
    }).onDelete('cascade'),
    index('lesson_recording_grants_expiry').on(t.expiresAt),
  ],
);

// Imtihon yozuvi (doimiy, darssiz) oynalari: `disabled_at` null qator bor ⟺ shu qurilmada yozuv yoqilgan. Admin qamrovga yoqadi
// (yangi oyna), o'chiradi (oyna yopiladi). Ochiq oynada heartbeat darssiz yozuv ruxsatini (lease) beradi; istalgan oynada boshlangan
// bo'lak darssiz (`lesson_id` null) qabul qilinadi (recordings.service `authorizedDevice`).
export const deviceRecordings = pgTable(
  'device_recordings',
  {
    deviceId: uuid('device_id').notNull(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    enabledAt: timestamp('enabled_at', { withTimezone: true }).notNull(),
    // null — hozir yoqilgan. O'chirilgan oyna saqlash muddati tugaguncha qoladi: kompyuterda qolgan bo'laklar keyin ham qabul qilinadi.
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    enabledBy: uuid('enabled_by').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.deviceId, t.enabledAt] }),
    foreignKey({ columns: [t.deviceId], foreignColumns: [devices.id] }).onDelete('cascade'),
    uniqueIndex('device_recordings_active').on(t.deviceId).where(sql`${t.disabledAt} is null`),
    index('device_recordings_site').on(t.siteId),
  ],
);

export const commands = pgTable(
  'commands',
  {
    id: id(),
    // Global monoton tartib: qurilma eskirgan buyruqni (kichik seq) qo'llamaydi.
    seq: bigint('seq', { mode: 'number' }).notNull().generatedAlwaysAsIdentity().unique('commands_seq'),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    lessonId: uuid('lesson_id').notNull(),
    issuedBy: uuid('issued_by').notNull(),
    type: text('type').notNull(),
    payload: jsonb('payload').notNull(),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      name: 'commands_lesson_fk',
      columns: [t.siteId, t.lessonId],
      foreignColumns: [lessons.siteId, lessons.id],
    }),
    foreignKey({
      name: 'commands_issuer_fk',
      columns: [t.organizationId, t.issuedBy],
      foreignColumns: [users.organizationId, users.id],
    }),
    check('commands_type', sql`${t.type} in ('message.show', 'overlay.lock', 'overlay.unlock', 'file.deliver')`),
    index('commands_lesson_issued').on(t.lessonId, t.issuedAt.desc()),
    index('commands_expires_at').on(t.expiresAt),
  ],
);

export const commandTargets = pgTable(
  'command_targets',
  {
    commandId: uuid('command_id').notNull(),
    deviceId: uuid('device_id').notNull(),
    organizationId: uuid('organization_id').notNull(),
    status: text('status').notNull(),
    reason: text('reason'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ name: 'command_targets_pk', columns: [t.commandId, t.deviceId] }),
    foreignKey({ name: 'command_targets_command_fk', columns: [t.commandId], foreignColumns: [commands.id] }).onDelete(
      'cascade',
    ),
    foreignKey({
      name: 'command_targets_device_fk',
      columns: [t.organizationId, t.deviceId],
      foreignColumns: [devices.organizationId, devices.id],
    }),
    check(
      'command_targets_status',
      sql`${t.status} in ('pending', 'sent', 'acknowledged', 'succeeded', 'failed', 'expired', 'cancelled')`,
    ),
    check(
      'command_targets_reason',
      sql`(${t.status} = 'failed') = (${t.reason} is not null) and (${t.reason} is null or ${t.reason} in ('unsupported', 'permission_required', 'error'))`,
    ),
    index('command_targets_device_status').on(t.deviceId, t.status),
    // Maintenance expiry faqat ochiq target'larni ko'radi (kichik partial indeks).
    index('command_targets_open').on(t.commandId).where(sql`${t.status} in ('pending', 'sent', 'acknowledged')`),
  ],
);

export const commandReceipts = pgTable(
  'command_receipts',
  {
    id: id(),
    commandId: uuid('command_id').notNull(),
    deviceId: uuid('device_id').notNull(),
    status: text('status').notNull(),
    reason: text('reason'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      name: 'command_receipts_target_fk',
      columns: [t.commandId, t.deviceId],
      foreignColumns: [commandTargets.commandId, commandTargets.deviceId],
    }).onDelete('cascade'),
  ],
);

export const events = pgTable(
  'events',
  {
    seq: bigint('seq', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    roomId: uuid('room_id').notNull(),
    lessonId: uuid('lesson_id'),
    type: text('type').notNull(),
    data: jsonb('data').notNull().default({}),
    at: timestamp('at', { withTimezone: true }).notNull(),
  },
  (t) => [index('events_room_seq').on(t.roomId, t.seq), index('events_at').on(t.at)],
);

export const outbox = pgTable(
  'outbox',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    organizationId: uuid('organization_id').notNull(),
    topic: text('topic').notNull(),
    payload: jsonb('payload').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    lastError: text('last_error'),
  },
  (t) => [
    // Parked (10 urinish) qatorlar due indeksiga kirmaydi.
    index('outbox_due').on(t.nextAttemptAt).where(sql`${t.processedAt} is null and ${t.attempts} < 10`),
    index('outbox_processed_at').on(t.processedAt).where(sql`${t.processedAt} is not null`),
  ],
);

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    actorUserId: uuid('actor_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    responseStatus: integer('response_status'),
    responseBody: jsonb('response_body'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ name: 'idempotency_keys_pk', columns: [t.actorUserId, t.scope, t.key] }),
    index('idempotency_keys_created_at').on(t.createdAt),
  ],
);

export const remoteSessions = pgTable(
  'remote_sessions',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    roomId: uuid('room_id'),
    // null — darssiz admin sessiyasi (qurilma bo'yicha); dars tugashi uni yopmaydi.
    lessonId: uuid('lesson_id'),
    deviceId: uuid('device_id').notNull(),
    actorUserId: uuid('actor_user_id').notNull(),
    mode: text('mode').notNull(),
    status: text('status').notNull(),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    closeReason: text('close_reason'),
    closedBy: uuid('closed_by'),
  },
  (t) => [
    foreignKey({
      name: 'remote_sessions_lesson_fk',
      columns: [t.siteId, t.lessonId],
      foreignColumns: [lessons.siteId, lessons.id],
    }),
    foreignKey({
      name: 'remote_sessions_room_fk',
      columns: [t.siteId, t.roomId],
      foreignColumns: [rooms.siteId, rooms.id],
    }),
    foreignKey({
      name: 'remote_sessions_device_fk',
      columns: [t.siteId, t.deviceId],
      foreignColumns: [devices.siteId, devices.id],
    }),
    foreignKey({
      name: 'remote_sessions_actor_fk',
      columns: [t.organizationId, t.actorUserId],
      foreignColumns: [users.organizationId, users.id],
    }),
    // control_leases (session_id, device_id) FK nishoni.
    unique('remote_sessions_id_device').on(t.id, t.deviceId),
    check('remote_sessions_mode', sql`${t.mode} in ('view', 'control')`),
    check('remote_sessions_status', sql`${t.status} in ('opening', 'active', 'closed')`),
    check(
      'remote_sessions_close_reason',
      sql`${t.closeReason} in ('teacher', 'admin', 'lesson_ended', 'device_left', 'lease_expired', 'upstream_failed', 'restart', 'superseded')`,
    ),
    check(
      'remote_sessions_closed_consistent',
      sql`(${t.status} = 'closed') = (${t.closedAt} is not null and ${t.closeReason} is not null) and (${t.closedAt} is not null) = (${t.closeReason} is not null)`,
    ),
    // Faqat ochiq sessiyalar so'raladi: muddat sweep'i, dars yopilishi va qurilma chiqishi.
    index('remote_sessions_open_expires').on(t.expiresAt).where(sql`${t.status} <> 'closed'`),
    index('remote_sessions_open_lesson').on(t.lessonId).where(sql`${t.status} <> 'closed'`),
    index('remote_sessions_open_device').on(t.deviceId).where(sql`${t.status} <> 'closed'`),
  ],
);

// Yordam so'rovi (qo'l ko'tarish): matnsiz. Bir (dars, qurilma) uchun eng ko'pi bitta ochiq so'rov;
// yopilishda sabab yoziladi (teacher, device, lesson_ended, device_left).
export const helpRequests = pgTable(
  'help_requests',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    roomId: uuid('room_id').notNull(),
    lessonId: uuid('lesson_id').notNull(),
    deviceId: uuid('device_id').notNull(),
    raisedAt: timestamp('raised_at', { withTimezone: true }).notNull(),
    clearedAt: timestamp('cleared_at', { withTimezone: true }),
    clearReason: text('clear_reason'),
    // Foydalanuvchi (teacher/admin yoki dars tugatgan); qurilma o'zi yopsa va maintenance'da null.
    clearedBy: uuid('cleared_by'),
  },
  (t) => [
    foreignKey({
      name: 'help_requests_lesson_fk',
      columns: [t.siteId, t.lessonId],
      foreignColumns: [lessons.siteId, lessons.id],
    }),
    foreignKey({
      name: 'help_requests_room_fk',
      columns: [t.siteId, t.roomId],
      foreignColumns: [rooms.siteId, rooms.id],
    }),
    foreignKey({
      name: 'help_requests_device_fk',
      columns: [t.siteId, t.deviceId],
      foreignColumns: [devices.siteId, devices.id],
    }),
    check('help_requests_clear_reason', sql`${t.clearReason} in ('teacher', 'device', 'lesson_ended', 'device_left')`),
    check('help_requests_cleared_consistent', sql`(${t.clearedAt} is null) = (${t.clearReason} is null)`),
    uniqueIndex('help_requests_open_device').on(t.lessonId, t.deviceId).where(sql`${t.clearedAt} is null`),
    // Qurilma chiqishi/withdraw ochiq so'rovni qurilma bo'yicha topadi.
    index('help_requests_open_by_device').on(t.deviceId).where(sql`${t.clearedAt} is null`),
  ],
);

// Bitta qurilmada bitta boshqaruv lease'i (primary key); fencing eski egasini rad etish uchun.
export const controlLeases = pgTable(
  'control_leases',
  {
    deviceId: uuid('device_id').primaryKey(),
    organizationId: uuid('organization_id').notNull(),
    sessionId: uuid('session_id').notNull().unique('control_leases_session'),
    fencing: bigint('fencing', { mode: 'number' }).notNull(),
    acquiredAt: timestamp('acquired_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    // Lease faqat o'z sessiyasining qurilmasi uchun bo'lishi mumkin.
    foreignKey({
      name: 'control_leases_session_fk',
      columns: [t.sessionId, t.deviceId],
      foreignColumns: [remoteSessions.id, remoteSessions.deviceId],
    }),
    foreignKey({
      name: 'control_leases_device_fk',
      columns: [t.organizationId, t.deviceId],
      foreignColumns: [devices.organizationId, devices.id],
    }),
  ],
);

// Global monoton fencing token'lar (lease olinganda nextval).
export const controlFencingSeq = pgSequence('control_fencing_seq');

// Markaziy quvvat boshqaruvi (P1h, ADR 0010). Darssiz va ko'p xonali, shuning uchun commands'dan alohida.
export const powerSchedules = pgTable(
  'power_schedules',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    type: text('type').notNull(),
    scope: jsonb('scope').notNull(),
    // Ruxsat tekshiruvi uchun: ko'lam site'lari (organization ko'lamida yaratilgan paytdagi hammasi).
    siteIds: uuid('site_ids').array().notNull(),
    daysOfWeek: integer('days_of_week').array().notNull(),
    timeOfDay: text('time_of_day').notNull(),
    timezone: text('timezone').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    createdBy: uuid('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      name: 'power_schedules_creator_fk',
      columns: [t.organizationId, t.createdBy],
      foreignColumns: [users.organizationId, users.id],
    }),
    check('power_schedules_type', sql`${t.type} in ('shutdown', 'reboot', 'sleep', 'wake')`),
    check('power_schedules_time', sql`${t.timeOfDay} ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`),
    check(
      'power_schedules_days',
      sql`cardinality(${t.daysOfWeek}) between 1 and 7 and ${t.daysOfWeek} <@ array[1, 2, 3, 4, 5, 6, 7]`,
    ),
    check('power_schedules_next_run', sql`${t.enabled} or ${t.nextRunAt} is null`),
    index('power_schedules_due').on(t.nextRunAt).where(sql`${t.enabled}`),
  ],
);

export const powerActions = pgTable(
  'power_actions',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    type: text('type').notNull(),
    scope: jsonb('scope').notNull(),
    siteIds: uuid('site_ids').array().notNull(),
    status: text('status').notNull(),
    runAt: timestamp('run_at', { withTimezone: true }).notNull(),
    scheduleId: uuid('schedule_id').references(() => powerSchedules.id, { onDelete: 'set null' }),
    // Jadval amalida null (tizim yaratgan).
    requestedBy: uuid('requested_by'),
    // Dars tugashidagi qayta yuklash (boshqa amallarda null).
    lessonId: uuid('lesson_id'),
    nextWaveAt: timestamp('next_wave_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: 'power_actions_requester_fk',
      columns: [t.organizationId, t.requestedBy],
      foreignColumns: [users.organizationId, users.id],
    }),
    foreignKey({
      name: 'power_actions_lesson_fk',
      columns: [t.organizationId, t.lessonId],
      foreignColumns: [lessons.organizationId, lessons.id],
    }),
    check('power_actions_type', sql`${t.type} in ('shutdown', 'reboot', 'sleep', 'wake')`),
    check('power_actions_status', sql`${t.status} in ('scheduled', 'running', 'completed', 'cancelled', 'missed')`),
    // Bitta jadval vaqtiga bitta amal (bir nechta replika).
    unique('power_actions_schedule_run').on(t.scheduleId, t.runAt),
    index('power_actions_status_run').on(t.status, t.runAt),
    index('power_actions_org_created').on(t.organizationId, t.createdAt.desc()),
  ],
);

export const powerActionTargets = pgTable(
  'power_action_targets',
  {
    actionId: uuid('action_id').notNull(),
    deviceId: uuid('device_id').notNull(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    status: text('status').notNull(),
    reason: text('reason'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    offlineSeenAt: timestamp('offline_seen_at', { withTimezone: true }),
    // Yumshoq amal 60 s ichida natija bermadi: majburiy buyruq yuborilgan vaqt (ko'pi bilan bir marta).
    forcedAt: timestamp('forced_at', { withTimezone: true }),
    // Site snapshot'i olinmadi: target shu vaqtgacha kechiktiriladi; deferred_since'dan 10 daqiqa o'tsa — failed.
    retryAt: timestamp('retry_at', { withTimezone: true }),
    deferredSince: timestamp('deferred_since', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ name: 'power_action_targets_pk', columns: [t.actionId, t.deviceId] }),
    foreignKey({
      name: 'power_action_targets_action_fk',
      columns: [t.actionId],
      foreignColumns: [powerActions.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'power_action_targets_device_fk',
      columns: [t.siteId, t.deviceId],
      foreignColumns: [devices.siteId, devices.id],
    }),
    check(
      'power_action_targets_status',
      sql`${t.status} in ('pending', 'sent', 'succeeded', 'failed', 'unknown', 'cancelled')`,
    ),
    check(
      'power_action_targets_reason',
      sql`(${t.status} = 'failed') = (${t.reason} is not null) and (${t.reason} is null or ${t.reason} in ('unbound', 'device_offline', 'wake_unsupported', 'node_missing', 'upstream_unavailable'))`,
    ),
    check('power_action_targets_sent', sql`${t.status} <> 'sent' or ${t.sentAt} is not null`),
    index('power_action_targets_open').on(t.actionId).where(sql`${t.status} in ('pending', 'sent')`),
  ],
);

// P2c: siyosat versiyalari immutable (UPDATE/DELETE 0015 triggeri bilan rad etiladi). site_id null — tashkilot
// bazaviy qatlami; lesson qatlami doim dars va uning site'iga bog'liq.
export const policyVersions = pgTable(
  'policy_versions',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id'),
    layer: text('layer').notNull(),
    lessonId: uuid('lesson_id'),
    version: integer('version').notNull(),
    document: jsonb('document').notNull(),
    contentHash: text('content_hash').notNull(),
    createdBy: uuid('created_by').notNull(),
    createdAt: createdAt(),
    restoredFrom: uuid('restored_from'),
  },
  (t) => [
    foreignKey({
      name: 'policy_versions_org_fk',
      columns: [t.organizationId],
      foreignColumns: [organizations.id],
    }),
    foreignKey({
      name: 'policy_versions_site_fk',
      columns: [t.organizationId, t.siteId],
      foreignColumns: [sites.organizationId, sites.id],
    }),
    foreignKey({
      name: 'policy_versions_lesson_fk',
      columns: [t.siteId, t.lessonId],
      foreignColumns: [lessons.siteId, lessons.id],
    }),
    foreignKey({
      name: 'policy_versions_creator_fk',
      columns: [t.organizationId, t.createdBy],
      foreignColumns: [users.organizationId, users.id],
    }),
    foreignKey({ name: 'policy_versions_restored_fk', columns: [t.restoredFrom], foreignColumns: [t.id] }),
    check('policy_versions_layer', sql`${t.layer} in ('baseline', 'lesson')`),
    check(
      'policy_versions_scope',
      sql`(${t.layer} = 'baseline' and ${t.lessonId} is null) or (${t.layer} = 'lesson' and ${t.lessonId} is not null and ${t.siteId} is not null)`,
    ),
    check('policy_versions_version', sql`${t.version} > 0`),
  ],
);

// Ko'lamning joriy versiyasi (tashkilot/site bazaviy yoki dars). Ko'lam bo'yicha unique — 0015 (partial indekslar).
export const policyAssignments = pgTable(
  'policy_assignments',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id'),
    layer: text('layer').notNull(),
    lessonId: uuid('lesson_id'),
    versionId: uuid('version_id')
      .notNull()
      .references(() => policyVersions.id),
    version: integer('version').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    check('policy_assignments_layer', sql`${t.layer} in ('baseline', 'lesson')`),
    check(
      'policy_assignments_scope',
      sql`(${t.layer} = 'baseline' and ${t.lessonId} is null) or (${t.layer} = 'lesson' and ${t.lessonId} is not null)`,
    ),
  ],
);

// Qurilma natijasi: har qatlam va xabar beruvchi (Companion / Helper) alohida, bir-birini bosmaydi.
export const policyReceipts = pgTable(
  'policy_receipts',
  {
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    deviceId: uuid('device_id').notNull(),
    layer: text('layer').notNull(),
    reporter: text('reporter').notNull(),
    // baseline: {org, site}; lesson: {lessonId, version}.
    applied: jsonb('applied').notNull(),
    contentHash: text('content_hash').notNull(),
    rules: jsonb('rules').notNull(),
    repaired: jsonb('repaired').notNull().default([]),
    reportedAt: timestamp('reported_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ name: 'policy_receipts_pk', columns: [t.deviceId, t.layer, t.reporter] }),
    foreignKey({
      name: 'policy_receipts_device_fk',
      columns: [t.siteId, t.deviceId],
      foreignColumns: [devices.siteId, devices.id],
    }).onDelete('cascade'),
    check('policy_receipts_layer', sql`${t.layer} in ('baseline', 'lesson')`),
    check('policy_receipts_reporter', sql`${t.reporter} in ('companion', 'helper')`),
  ],
);

// P2h: lokal admin hisoblar amali (demote/restore). site_ids — ko'lam site'lari (ruxsat va ro'yxat filtri uchun).
export const accountActions = pgTable(
  'account_actions',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    type: text('type').notNull(),
    accounts: jsonb('accounts').$type<string[]>().notNull(),
    scope: jsonb('scope').notNull(),
    siteIds: jsonb('site_ids').$type<string[]>().notNull(),
    requestedBy: uuid('requested_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      name: 'account_actions_requester_fk',
      columns: [t.organizationId, t.requestedBy],
      foreignColumns: [users.organizationId, users.id],
    }),
    check('account_actions_type', sql`${t.type} in ('demote', 'restore')`),
    index('account_actions_org_created').on(t.organizationId, t.createdAt.desc()),
  ],
);

export const accountActionTargets = pgTable(
  'account_action_targets',
  {
    actionId: uuid('action_id').notNull(),
    deviceId: uuid('device_id').notNull(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    status: text('status').notNull(),
    reason: text('reason'),
    // Helper yuborgan har hisob natijasi (accountResultSchema).
    results: jsonb('results').$type<AccountResult[]>().notNull().default([]),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ name: 'account_action_targets_pk', columns: [t.actionId, t.deviceId] }),
    foreignKey({
      name: 'account_action_targets_action_fk',
      columns: [t.actionId],
      foreignColumns: [accountActions.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'account_action_targets_device_fk',
      columns: [t.siteId, t.deviceId],
      foreignColumns: [devices.siteId, devices.id],
    }),
    check('account_action_targets_status', sql`${t.status} in ('pending', 'done', 'failed', 'expired')`),
    check(
      'account_action_targets_reason',
      sql`${t.reason} is null or (${t.reason} in ('no_helper', 'unsupported_os') and ${t.status} = 'failed')`,
    ),
    // lock-state har so'rovda qurilma bo'yicha qidiradi.
    index('account_action_targets_pending').on(t.deviceId).where(sql`${t.status} = 'pending'`),
  ],
);

// P2h (dizayn §5.5): dastur taqiqini vaqtincha olib turish. Qurilmalar yaratilganda materializatsiya qilinadi.
// expiry_audited_at — tugash auditi bir marta yozilishi uchun (worker shartli update bilan egallaydi).
export const appBlockSuspensions = pgTable(
  'app_block_suspensions',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    scope: jsonb('scope').notNull(),
    createdBy: uuid('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelledBy: uuid('cancelled_by'),
    expiryAuditedAt: timestamp('expiry_audited_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: 'app_block_suspensions_site_fk',
      columns: [t.organizationId, t.siteId],
      foreignColumns: [sites.organizationId, sites.id],
    }),
    foreignKey({
      name: 'app_block_suspensions_creator_fk',
      columns: [t.organizationId, t.createdBy],
      foreignColumns: [users.organizationId, users.id],
    }),
    unique('app_block_suspensions_site_id').on(t.siteId, t.id),
    index('app_block_suspensions_site_ends').on(t.siteId, t.endsAt.desc()),
    // Worker har soniyada tugaganlarni qidiradi.
    index('app_block_suspensions_unaudited')
      .on(t.endsAt)
      .where(sql`${t.cancelledAt} is null and ${t.expiryAuditedAt} is null`),
  ],
);

export const appBlockSuspensionDevices = pgTable(
  'app_block_suspension_devices',
  {
    suspensionId: uuid('suspension_id').notNull(),
    deviceId: uuid('device_id').notNull(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
  },
  (t) => [
    primaryKey({ name: 'app_block_suspension_devices_pk', columns: [t.suspensionId, t.deviceId] }),
    foreignKey({
      name: 'app_block_suspension_devices_suspension_fk',
      columns: [t.siteId, t.suspensionId],
      foreignColumns: [appBlockSuspensions.siteId, appBlockSuspensions.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'app_block_suspension_devices_device_fk',
      columns: [t.siteId, t.deviceId],
      foreignColumns: [devices.siteId, devices.id],
    }),
    // helper lock-state har so'rovda qurilma bo'yicha qidiradi.
    index('app_block_suspension_devices_device').on(t.deviceId),
  ],
);

// P2g: markaziy dastur katalogi. Fayl diskda `<sha256>.<kengaytma>` (msi/nsu — `.msi`); yozuv o'zgarmas, faqat olib tashlanadi.
export const softwarePackages = pgTable(
  'software_packages',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    name: text('name').notNull(),
    version: text('version').notNull(),
    fileName: text('file_name').notNull(),
    size: integer('size').notNull(),
    sha256: text('sha256').notNull(),
    // Paket mo'ljallangan OS (windows|linux|darwin); MSI doim windows.
    os: text('os').notNull().default('windows'),
    // Protsessor arxitekturasi (amd64|arm64): faqat `nsu`da, manifestdan; boshqa formatlarda null (filtr yo'q).
    arch: text('arch'),
    // Paket formati: msi | nsu | deb | rpm | pkg.
    format: text('format', { enum: ['msi', 'nsu', 'deb', 'rpm', 'pkg'] })
      .notNull()
      .default('msi'),
    createdBy: uuid('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    retiredAt: timestamp('retired_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: 'software_packages_creator_fk',
      columns: [t.organizationId, t.createdBy],
      foreignColumns: [users.organizationId, users.id],
    }),
    unique('software_packages_org_id').on(t.organizationId, t.id),
    uniqueIndex('software_packages_live_sha').on(t.organizationId, t.sha256).where(sql`${t.retiredAt} is null`),
  ],
);

export const softwareActions = pgTable(
  'software_actions',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    packageId: uuid('package_id').notNull(),
    type: text('type').notNull(),
    scope: jsonb('scope').notNull(),
    siteIds: jsonb('site_ids').$type<string[]>().notNull(),
    batchSize: integer('batch_size').notNull(),
    status: text('status').notNull(),
    requestedBy: uuid('requested_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      name: 'software_actions_package_fk',
      columns: [t.organizationId, t.packageId],
      foreignColumns: [softwarePackages.organizationId, softwarePackages.id],
    }),
    foreignKey({
      name: 'software_actions_requester_fk',
      columns: [t.organizationId, t.requestedBy],
      foreignColumns: [users.organizationId, users.id],
    }),
    check('software_actions_type', sql`${t.type} in ('install', 'uninstall', 'update')`),
    check('software_actions_status', sql`${t.status} in ('running', 'paused', 'completed', 'cancelled')`),
    index('software_actions_org_created').on(t.organizationId, t.createdAt.desc()),
  ],
);

export const softwareActionTargets = pgTable(
  'software_action_targets',
  {
    actionId: uuid('action_id').notNull(),
    deviceId: uuid('device_id').notNull(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    // null — navbatsiz yakunlangan (helper yo'q).
    batch: integer('batch'),
    status: text('status').notNull(),
    code: text('code'),
    rebootRequired: boolean('reboot_required').notNull().default(false),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    // Helper amalni olib ketgan payt.
    fetchedAt: timestamp('fetched_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ name: 'software_action_targets_pk', columns: [t.actionId, t.deviceId] }),
    foreignKey({
      name: 'software_action_targets_action_fk',
      columns: [t.actionId],
      foreignColumns: [softwareActions.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'software_action_targets_device_fk',
      columns: [t.siteId, t.deviceId],
      foreignColumns: [devices.siteId, devices.id],
    }),
    check(
      'software_action_targets_status',
      sql`${t.status} in ('queued', 'pending', 'done', 'failed', 'expired', 'cancelled')`,
    ),
    index('software_action_targets_pending').on(t.deviceId).where(sql`${t.status} = 'pending'`),
  ],
);

// P2b: dars fayllari. Mazmun diskda (`FILES_DIR/<id>`), bu yerda faqat metadata.
export const lessonFiles = pgTable(
  'lesson_files',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    lessonId: uuid('lesson_id').notNull(),
    kind: text('kind').notNull(),
    deviceId: uuid('device_id'),
    name: text('name').notNull(),
    size: integer('size').notNull(),
    sha256: text('sha256').notNull(),
    // pending — qurilma e'lon qilgan, baytlar hali kelmagan.
    status: text('status').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      name: 'lesson_files_lesson_fk',
      columns: [t.organizationId, t.lessonId],
      foreignColumns: [lessons.organizationId, lessons.id],
    }),
    check('lesson_files_kind', sql`${t.kind} in ('material', 'submission')`),
    check('lesson_files_status', sql`${t.status} in ('pending', 'ready')`),
    index('lesson_files_lesson').on(t.lessonId, t.createdAt),
    index('lesson_files_org').on(t.organizationId),
    index('lesson_files_created').on(t.createdAt),
  ],
);

// Ekran yozuvi segmentlari. Mazmun diskda (`RECORDINGS_DIR`), bu yerda faqat metadata.
// lesson_id null — darssiz (doimiy) yozuv: bo'lak faqat kompyuterga bog'langan.
export const lessonRecordings = pgTable(
  'lesson_recordings',
  {
    id: id(),
    organizationId: uuid('organization_id').notNull(),
    siteId: uuid('site_id').notNull(),
    lessonId: uuid('lesson_id'),
    deviceId: uuid('device_id').notNull(),
    seq: integer('seq').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    durationMs: integer('duration_ms').notNull(),
    size: integer('size').notNull(),
    sha256: text('sha256').notNull(),
    // pending — qurilma e'lon qilgan, baytlar hali kelmagan.
    status: text('status').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      name: 'lesson_recordings_lesson_fk',
      columns: [t.organizationId, t.lessonId],
      foreignColumns: [lessons.organizationId, lessons.id],
    }),
    check('lesson_recordings_status', sql`${t.status} in ('pending', 'ready', 'deleting')`),
    // Takroriy e'lon bir xil qatorni qaytaradi (idempotent).
    uniqueIndex('lesson_recordings_segment').on(t.lessonId, t.deviceId, t.seq),
    // NULL'lar o'zaro teng emas: darssiz bo'laklar uchun alohida noyoblik.
    uniqueIndex('lesson_recordings_device_segment').on(t.deviceId, t.seq).where(sql`${t.lessonId} is null`),
    // Kompyuter bo'yicha ko'rinish (vaqt oralig'i).
    index('lesson_recordings_device_time').on(t.deviceId, t.startedAt),
    index('lesson_recordings_org').on(t.organizationId),
    index('lesson_recordings_created').on(t.createdAt),
  ],
);

// P3c: markaz kampus hub'ini juftlash tokeni orqali qabul qiladi (token faqat hash ko'rinishida).
export const campusPairings = pgTable(
  'campus_pairings',
  {
    id: id(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id),
    name: text('name').notNull(),
    tokenHash: bytea('token_hash').notNull().unique('campus_pairings_token_hash'),
    createdBy: uuid('created_by').notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    hubId: uuid('hub_id'),
  },
  (t) => [
    foreignKey({
      name: 'campus_pairings_creator_fk',
      columns: [t.organizationId, t.createdBy],
      foreignColumns: [users.organizationId, users.id],
    }),
  ],
);

export const campusHubs = pgTable(
  'campus_hubs',
  {
    id: id(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id),
    name: text('name').notNull(),
    // Kanonik Ed25519 SPKI DER.
    publicKey: bytea('public_key').notNull().unique('campus_hubs_public_key'),
    lastSignedTs: bigint('last_signed_ts', { mode: 'number' }),
    createdBy: uuid('created_by').notNull(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revokedBy: uuid('revoked_by'),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
    // Eng so'nggi snapshot (media kadrlarsiz); Task 2 yozadi.
    snapshot: jsonb('snapshot'),
    snapshotAt: timestamp('snapshot_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: 'campus_hubs_creator_fk',
      columns: [t.organizationId, t.createdBy],
      foreignColumns: [users.organizationId, users.id],
    }),
  ],
);

// Bitta writer: kampus binosi faqat bitta hub'niki (hub snapshot'idagi binolar to'plami).
export const campusSites = pgTable('campus_sites', {
  siteId: uuid('site_id').primaryKey(),
  hubId: uuid('hub_id')
    .notNull()
    .references(() => campusHubs.id),
  organizationId: uuid('organization_id')
    .notNull()
    .references(() => organizations.id),
});

// Kampus audit nusxasi (o'zgarmas). organization_id — markazning o'z tashkiloti; site/aktor — kampus ID'lari.
// `at` kampus yuborgan aniqlikda (mikrosekund) saqlanadi: kursor qator tashlab ketmasin.
export const campusAuditEvents = pgTable(
  'campus_audit_events',
  {
    hubId: uuid('hub_id')
      .notNull()
      .references(() => campusHubs.id),
    id: uuid('id').notNull(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id),
    siteId: uuid('site_id'),
    actorUserId: uuid('actor_user_id'),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    result: text('result').notNull(),
    correlationId: text('correlation_id').notNull(),
    details: jsonb('details').notNull(),
    at: timestamp('at', { withTimezone: true, mode: 'string' }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.hubId, t.id] }),
    check('campus_audit_events_result', sql`${t.result} in ('allowed', 'denied', 'failed', 'succeeded')`),
    index('campus_audit_events_hub_at').on(t.hubId, t.at.desc(), t.id.desc()),
  ],
);

// P3c 2-bo'lak: markazdan kampusga amal navbati. Kampus sinxronlashda tortadi (pending → delivered), natijani keyingi
// sinxronlashda qaytaradi (done | failed | rejected); yetkazilmagani muddatida expired, faqat pending bekor qilinadi.
export const campusActions = pgTable(
  'campus_actions',
  {
    id: id(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id),
    hubId: uuid('hub_id')
      .notNull()
      .references(() => campusHubs.id),
    kind: text('kind').notNull(),
    payload: jsonb('payload').notNull(),
    requestedBy: uuid('requested_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    status: text('status').notNull(),
    // { code, summary } — kampus natijasi (running'da oraliq summary).
    resultVersion: integer('result_version').notNull().default(0),
    result: jsonb('result'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      name: 'campus_actions_requester_fk',
      columns: [t.organizationId, t.requestedBy],
      foreignColumns: [users.organizationId, users.id],
    }),
    check('campus_actions_kind', sql`${t.kind} in ('power', 'baseline', 'software')`),
    check(
      'campus_actions_status',
      sql`${t.status} in ('pending', 'delivered', 'done', 'failed', 'rejected', 'expired', 'cancelled')`,
    ),
    index('campus_actions_hub_created').on(t.hubId, t.createdAt.desc(), t.id.desc()),
    // Yetkazish va muddat: faqat ochiq amallar.
    index('campus_actions_open').on(t.hubId, t.createdAt, t.id).where(sql`${t.status} in ('pending', 'delivered')`),
  ],
);

// P3c kampus tomoni: markaz bilan bog' (yagona qator, id = 1). Maxfiy kalit bu yerda emas — faqat CAMPUS_KEY_FILE'da.
// Audit kursori (at, id): `at` mikrosekund aniqligida saqlanadi, aks holda chegaradagi yozuvlar qayta tanlanadi.
export const centralLink = pgTable(
  'central_link',
  {
    id: integer('id').primaryKey().default(1),
    hubId: uuid('hub_id').notNull(),
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull(),
    auditCursorAt: timestamp('audit_cursor_at', { withTimezone: true, mode: 'string' }),
    auditCursorId: uuid('audit_cursor_id'),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
    lastError: text('last_error'),
    // P3c 2-bo'lak: markaz amallari shu foydalanuvchi nomidan bajariladi (1-bo'lakda join qilinganda — null,
    // birinchi tick'da to'ldiriladi).
    serviceUserId: uuid('service_user_id'),
  },
  (t) => [check('central_link_single_row', sql`${t.id} = 1`)],
);

// P3c 2-bo'lak, kampus tomoni: markaz amali bir marta bajariladi (PK = markaz amal ID'si). Natija markaz 200
// qaytarguncha har sinxronlashda yuboriladi; o'zgarsa reported_at yana null. local_ref — kampus quvvat amali
// (software'da — kampus rollout'i). action — faqat software: yetkazilgan amal, yuklash qayta ishga tushgach shundan
// qaytadan boshlanadi (markaz `running` natijali amalni qayta yubormaydi).
export const campusActionReceipts = pgTable(
  'campus_action_receipts',
  {
    id: uuid('id').primaryKey(),
    organizationId: uuid('organization_id')
      .notNull()
      .references(() => organizations.id),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
    status: text('status').notNull(),
    code: text('code'),
    summary: jsonb('summary').notNull(),
    resultVersion: integer('result_version').notNull().default(1),
    // Migratsiyadan avval yopilgan rollout'lar ham birinchi sync'da qayta hisoblanadi.
    needsRefresh: boolean('needs_refresh').notNull().default(true),
    localRef: uuid('local_ref'),
    reportedAt: timestamp('reported_at', { withTimezone: true }),
    action: jsonb('action'),
  },
  (t) => [check('campus_action_receipts_status', sql`${t.status} in ('running', 'done', 'failed', 'rejected')`)],
);
