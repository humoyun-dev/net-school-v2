import { normalizePattern, type RuleKey } from '@netschool/domain';
import { z } from 'zod';

const timestamp = z.iso.datetime({ offset: true });

export const MAX_POLICY_PATTERNS = 500;

// Kiritilgan pattern normallashtiriladi; noto'g'risi validatsiya xatosi (regex/sxema/bo'sh joy yo'q).
export const urlPatternSchema = z.string().transform((value, ctx) => {
  const normalized = normalizePattern(value);
  if (normalized === null) {
    ctx.addIssue({ code: 'custom', message: 'invalid url pattern' });
    return z.NEVER;
  }
  return normalized;
});
const patternListSchema = z
  .array(urlPatternSchema)
  .max(MAX_POLICY_PATTERNS)
  .transform((list) => [...new Set(list)]);

// Dastur taqiqidan istisno (P2h): AppLocker publisher+product qoidasi. `*` hech qaerda yo'q: "ZOOM*" yoki "O=*" ham
// butun nashriyotga (yoki hammaga) ruxsat bo'lib qoladi. Matn serverda kesiladi (bo'shliqlar AppLocker'da boshqa nom).
export const MAX_ALLOWED_APPS = 50;
// biome-ignore lint/suspicious/noControlCharactersInRegex: boshqaruv belgilarini aynan rad etamiz
const controlChars = /[\u0000-\u001f\u007f-\u009f]/;
const plainText = (v: string) => !controlChars.test(v);
const noWildcard = (v: string) => plainText(v) && !v.includes('*');
export const allowedAppSchema = z.strictObject({
  name: z.string().trim().min(1).max(80).refine(plainText, 'control characters'),
  publisher: z.string().trim().min(3).max(400).startsWith('O=').refine(noWildcard, 'wildcard or control characters'),
  product: z.string().trim().min(1).max(200).refine(noWildcard, 'wildcard or control characters'),
});

// PUT /device/helper/apps: kompyuterdagi dasturlar (ruxsat ro'yxatini terib emas, tanlab to'ldirish uchun; ADR 0022).
// `works`: Program Files'da, taqiq paytida ham ishlaydi. `publisher` null: imzosi yo'q, ruxsat berib bo'lmaydi.
export const MAX_DEVICE_APPS = 200;
export const deviceAppSchema = z
  .strictObject({
    name: allowedAppSchema.shape.name,
    works: z.boolean(),
    publisher: allowedAppSchema.shape.publisher.nullable(),
    product: allowedAppSchema.shape.product.nullable(),
  })
  .refine((a) => (a.publisher === null) === (a.product === null), 'publisher and product go together');
export const deviceAppsSchema = z.strictObject({ apps: z.array(deviceAppSchema).max(MAX_DEVICE_APPS) });
export type DeviceApps = z.infer<typeof deviceAppsSchema>;

// GET /policies/apps: ko'lamdagi kompyuterlarda topilgan dasturlar; deviceCount — nechta kompyuterda.
export const policyAppsSchema = z.object({
  apps: z.array(
    z.object({
      name: z.string(),
      works: z.boolean(),
      publisher: z.string().nullable(),
      product: z.string().nullable(),
      deviceCount: z.int().positive(),
    }),
  ),
});
export type PolicyApp = z.infer<typeof policyAppsSchema>['apps'][number];

const allowedDisabled = z.enum(['allowed', 'disabled']);

// Hamma kompyuterga qo'yiladigan oboi rasmi (spec §3): baytlar hub'da `FILES_DIR/wallpapers/<sha256>.<jpg|png>`da,
// siyosatda faqat uning izi. POST /policies/wallpaper-image javobi ham shu shakl.
export const WALLPAPER_MAX_BYTES = 10 * 1024 * 1024;
export const wallpaperImageSchema = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  contentType: z.enum(['image/jpeg', 'image/png']),
  size: z.int().min(1).max(WALLPAPER_MAX_BYTES),
});
export type WallpaperImage = z.infer<typeof wallpaperImageSchema>;

export const baselineDocumentSchema = z.strictObject({
  schemaVersion: z.literal(1),
  web: z.strictObject({ blocked: patternListSchema }).optional(),
  browser: z
    .strictObject({
      managed: z.boolean().optional(),
      incognito: allowedDisabled.optional(),
      devTools: allowedDisabled.optional(),
    })
    .optional(),
  os: z
    .strictObject({
      standardUser: z.boolean().optional(),
      blockAppInstall: z.boolean().optional(),
      lockWallpaper: z.boolean().optional(),
      allowedApps: z.array(allowedAppSchema).max(MAX_ALLOWED_APPS).optional(),
      wallpaperImage: wallpaperImageSchema.nullable().optional(),
    })
    .optional(),
});

export const lessonDocumentSchema = z.strictObject({
  schemaVersion: z.literal(1),
  web: z.strictObject({ mode: z.enum(['off', 'allowlist', 'blocklist']), patterns: patternListSchema }),
});

export const effectiveBaselineSchema = z.object({
  web: z.object({ blocked: z.array(z.string()) }),
  browser: z.object({ managed: z.boolean(), incognito: allowedDisabled, devTools: allowedDisabled }),
  os: z.object({
    standardUser: z.boolean(),
    blockAppInstall: z.boolean(),
    lockWallpaper: z.boolean(),
    // Eski hub (maydonsiz) javobi va eski kesh qatori ham o'qiladi: bo'sh ro'yxat.
    allowedApps: z.array(allowedAppSchema).default([]),
    // Eski hub ham, eski kesh ham maydonsiz: rasm yo'q.
    wallpaperImage: wallpaperImageSchema.nullable().default(null),
  }),
});

export const policyVersionSchema = z.object({
  id: z.uuid(),
  layer: z.enum(['baseline', 'lesson']),
  siteId: z.uuid().nullable(),
  lessonId: z.uuid().nullable(),
  version: z.int().positive(),
  document: z.unknown(),
  contentHash: z.string(),
  createdBy: z.uuid(),
  createdAt: timestamp,
  restoredFrom: z.uuid().nullable(),
});
export type PolicyVersion = z.infer<typeof policyVersionSchema>;

export const baselinePolicyResponseSchema = z.object({
  current: policyVersionSchema.nullable(),
  effective: effectiveBaselineSchema,
});
// GET /policies/baseline/impact: dastur taqiqini yoqishda tasdiqlanadigan qurilmalar soni (spec §5.1).
export const policyImpactSchema = z.object({ deviceCount: z.int().nonnegative() });
export const policyVersionsResponseSchema = z.object({ versions: z.array(policyVersionSchema) });
export const lessonPolicyResponseSchema = z.object({ current: policyVersionSchema.nullable() });

export const RULE_KEYS = [
  'web.blocked',
  'web.lesson',
  'browser.managed',
  'browser.incognito',
  'browser.devTools',
  'browser.onlyManaged',
  'os.standardUser',
  'os.blockAppInstall',
  'os.lockWallpaper',
] as const satisfies readonly RuleKey[];

// Bazaviy qatlam revision'i: tashkilot va site ko'lamlarining versiya raqami (0 — yo'q). Ikkalasi monoton.
export const baselineRevisionSchema = z.object({ org: z.int().min(0), site: z.int().min(0) });
export type BaselineRevision = z.infer<typeof baselineRevisionSchema>;
export const lessonRevisionSchema = z.object({ lessonId: z.uuid(), version: z.int().positive() });

// Heartbeat (Companion) va lock-state (Helper) javobidagi ishora: o'zgarsa qurilma to'liq siyosatni oladi.
export const policyHintSchema = z.object({ baseline: baselineRevisionSchema, lesson: lessonRevisionSchema.nullable() });
export type PolicyHint = z.infer<typeof policyHintSchema>;

const hashSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const deviceBaselineSchema = z.object({
  revision: baselineRevisionSchema,
  hash: hashSchema,
  document: effectiveBaselineSchema,
});
export const deviceLessonPolicySchema = z.object({
  lessonId: z.uuid(),
  version: z.int().positive(),
  hash: hashSchema,
  document: z.object({
    schemaVersion: z.literal(1),
    web: z.object({ mode: z.enum(['off', 'allowlist', 'blocklist']), patterns: z.array(z.string()) }),
  }),
  leaseSeconds: z.int().positive(),
});

// GET /api/v1/device/policy (Companion).
export const devicePolicySchema = z.object({
  baseline: deviceBaselineSchema,
  lesson: deviceLessonPolicySchema.nullable(),
});
export type DevicePolicy = z.infer<typeof devicePolicySchema>;

// Do'kon extension ID'si: 32 ta a–p harfi.
export const extensionIdSchema = z.string().regex(/^[a-p]{32}$/);
// GET /api/v1/device/helper/policy (Helper): faqat bazaviy qatlam va extension ID'lari.
export const helperPolicySchema = z.object({
  baseline: deviceBaselineSchema,
  extensions: z.object({ chrome: extensionIdSchema.nullable(), edge: extensionIdSchema.nullable() }),
  // P2h (dizayn §5.5): dastur taqiqini vaqtincha olib turish lease'i; helper uni monoton taymer bilan sanaydi.
  appBlockSuspension: z.object({ id: z.uuid(), remainingSeconds: z.int().min(1).max(43200) }).nullable(),
  // Dars qatlami (Companion bilan bir xil shakl): helper uni Chrome/Edge URLBlocklist/URLAllowlist'ga yozadi.
  // `default(null)` — eski hub javobi ham o'qiladi.
  lesson: deviceLessonPolicySchema.nullable().default(null),
});
export type HelperPolicy = z.infer<typeof helperPolicySchema>;

export const ruleKeySchema = z.enum(RULE_KEYS);
export const ruleResultSchema = z.strictObject({
  state: z.enum(['applied', 'failed', 'unsupported']),
  code: z
    .string()
    .regex(/^[a-z_]{1,64}$/)
    .optional(),
});
const rulesSchema = z.partialRecord(ruleKeySchema, ruleResultSchema);

// PUT /api/v1/device/policy/receipt va /device/helper/policy/receipt.
export const policyReceiptSchema = z.discriminatedUnion('layer', [
  z.strictObject({
    layer: z.literal('baseline'),
    revision: baselineRevisionSchema,
    hash: hashSchema,
    rules: rulesSchema,
    repaired: z.array(ruleKeySchema).max(RULE_KEYS.length).optional(),
  }),
  z.strictObject({
    layer: z.literal('lesson'),
    lessonId: z.uuid(),
    version: z.int().positive(),
    hash: hashSchema,
    rules: rulesSchema,
  }),
]);
export type PolicyReceipt = z.infer<typeof policyReceiptSchema>;

const layerStatusSchema = z.enum(['applied', 'partial', 'failed', 'pending']);
export const receiptViewSchema = z.object({
  applied: z.unknown(),
  status: z.enum(['applied', 'partial', 'failed']),
  rules: rulesSchema,
  reportedAt: timestamp,
});
export const policyStatusSchema = z.object({
  devices: z.array(
    z.object({
      deviceId: z.uuid(),
      baseline: z.object({
        desired: baselineRevisionSchema,
        companion: receiptViewSchema.nullable(),
        helper: receiptViewSchema.nullable(),
        status: layerStatusSchema,
      }),
      lesson: z
        .object({
          desired: lessonRevisionSchema,
          companion: receiptViewSchema.nullable(),
          helper: receiptViewSchema.nullable().default(null),
          status: layerStatusSchema,
        })
        .nullable(),
      // Dastur taqiqi vaqtincha olib turilgan bo'lsa — tugash vaqti.
      suspendedUntil: timestamp.nullable(),
    }),
  ),
});
export type PolicyStatus = z.infer<typeof policyStatusSchema>;

// P2h (dizayn §5.5): ko'lam faqat xonalar yoki aniq qurilmalar (bino/tashkilot butun taqiqni o'zgartirish bilan hal qilinadi).
export const appBlockSuspensionScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('rooms'), roomIds: z.array(z.uuid()).min(1).max(200) }),
  z.strictObject({ kind: z.literal('devices'), deviceIds: z.array(z.uuid()).min(1).max(500) }),
]);
export type AppBlockSuspensionScope = z.infer<typeof appBlockSuspensionScopeSchema>;

export const createAppBlockSuspensionSchema = z.strictObject({
  scope: appBlockSuspensionScopeSchema,
  minutes: z.int().min(1).max(720),
  // Ko'p qurilmali amal: admin ko'rgan son (409 confirmation_required).
  confirmDeviceCount: z.int().min(0).optional(),
});
export type CreateAppBlockSuspension = z.infer<typeof createAppBlockSuspensionSchema>;

export const appBlockSuspensionSchema = z.object({
  id: z.uuid(),
  siteId: z.uuid(),
  scope: appBlockSuspensionScopeSchema,
  createdBy: z.uuid(),
  createdAt: timestamp,
  endsAt: timestamp,
  cancelledAt: timestamp.nullable(),
  deviceCount: z.int().min(0),
});
export type AppBlockSuspension = z.infer<typeof appBlockSuspensionSchema>;
