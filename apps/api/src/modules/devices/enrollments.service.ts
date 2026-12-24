import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type {
  ChromeosToken,
  ClaimRequest,
  CreateChromeosTokenRequest,
  CreateEnrollmentBatchRequest,
  CreateEnrollmentRequest,
  Enrollment,
} from '@netschool/contracts';
import { companionPresence, HEARTBEAT_INTERVAL_MS } from '@netschool/domain';
import { and, count, desc, eq, gt, isNotNull, isNull } from 'drizzle-orm';
import { Access } from '../../common/access.ts';
import { CLOCK, type Clock } from '../../common/clock.ts';
import { isUniqueViolation, isUuid, violatedConstraint } from '../../common/db-errors.ts';
import { ApiError } from '../../common/errors.ts';
import type { RequestContext } from '../../common/request-context.ts';
import { DB, type Db } from '../../db/client.ts';
import { chromeosEnrollmentTokens, deviceCapabilities, devices, enrollments, rooms, sites } from '../../db/schema.ts';
import { AuditWriter } from '../audit/audit.writer.ts';
import type { LoginThrottle } from '../identity/login-throttle.ts';
import { keyFingerprint, parseDevicePublicKey, verifyClaimProof } from './device-keys.ts';

export const CLAIM_THROTTLE = Symbol('CLAIM_THROTTLE');
const DEFAULT_TTL_MINUTES = 60;
// Xonani aylanib chiqish vaqt oladi: batch tokenlari bir sutka yashaydi.
const BATCH_TTL_MINUTES = 1440;

const DAY_MS = 86_400_000;

type EnrollmentRow = typeof enrollments.$inferSelect;
type ChromeosTokenRow = typeof chromeosEnrollmentTokens.$inferSelect;

const hashToken = (token: string) => createHash('sha256').update(token).digest();

type DeviceRow = typeof devices.$inferSelect;

const claimed = (device: DeviceRow) => ({
  deviceId: device.id,
  siteId: device.siteId,
  heartbeatIntervalSeconds: HEARTBEAT_INTERVAL_MS / 1000,
});

// Javobi yo'qolgan claim'ning aynan takrori: ikkala kalit ham o'sha (egaligi proof bilan isbotlangan). O'sha qurilma
// qaytadi, hech narsa yozilmaydi; boshqa kalitga hech qachon berilmaydi.
const isReplay = (device: DeviceRow, der: Buffer, helperKey: string | null) =>
  device.keyFingerprint === keyFingerprint(der) && device.helperPublicKey === helperKey;

@Injectable()
export class EnrollmentsService {
  readonly #log = new Logger('Enrollments');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly now: Clock,
    @Inject(Access) private readonly access: Access,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(CLAIM_THROTTLE) private readonly throttle: LoginThrottle,
  ) {}

  async create(ctx: RequestContext, input: CreateEnrollmentRequest) {
    const site = await this.#target(ctx, input);
    return this.db.transaction(async (tx) => {
      const { row, token } = await this.#insert(
        tx,
        ctx,
        site,
        input.roomId,
        input.expiresInMinutes ?? DEFAULT_TTL_MINUTES,
      );
      await this.#ok(tx, ctx, 'enrollment.create', row, { roomId: row.roomId, expiresAt: row.expiresAt.toISOString() });
      return { ...this.#view(row), token };
    });
  }

  async createBatch(ctx: RequestContext, input: CreateEnrollmentBatchRequest) {
    const site = await this.#target(ctx, input);
    return this.db.transaction(async (tx) => {
      const made: Awaited<ReturnType<EnrollmentsService['create']>>[] = [];
      const ttl = input.expiresInMinutes ?? BATCH_TTL_MINUTES;
      for (let i = 0; i < input.count; i++) {
        const { row, token } = await this.#insert(tx, ctx, site, input.roomId, ttl);
        made.push({ ...this.#view(row), token });
      }
      await this.audit.write(
        tx,
        {
          organizationId: site.organizationId,
          siteId: site.id,
          actorUserId: this.access.actor(ctx).userId,
          action: 'enrollment.create_batch',
          targetType: 'site',
          targetId: site.id,
          result: 'succeeded',
          // 60 ta id audit chegarasiga (4 KB) sig'adi.
          details: {
            count: made.length,
            roomId: input.roomId ?? null,
            expiresAt: made[0]?.expiresAt,
            enrollmentIds: made.map((e) => e.id),
          },
        },
        ctx.correlationId,
      );
      return { enrollments: made };
    });
  }

  // P3b: ko'p martalik ChromeOS tokeni — site'ga bog'liq, muddatli, bekor qilinadi; faqat `device.enroll`.
  async createChromeosToken(ctx: RequestContext, input: CreateChromeosTokenRequest) {
    const site = await this.#target(ctx, input);
    const token = `nsk_${randomBytes(32).toString('base64url')}`;
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(chromeosEnrollmentTokens)
        .values({
          organizationId: site.organizationId,
          siteId: site.id,
          roomId: input.roomId ?? null,
          tokenHash: hashToken(token),
          createdBy: this.access.actor(ctx).userId,
          createdAt: new Date(this.now()),
          expiresAt: new Date(this.now() + input.expiresInDays * DAY_MS),
          maxDevices: input.maxDevices ?? null,
          platform: input.platform ?? 'chromeos',
        })
        .returning();
      if (!row) throw new Error('chromeos token insert failed');
      await this.#chromeosAudit(tx, ctx, 'chromeos_token.create', row, {
        roomId: row.roomId,
        expiresAt: row.expiresAt.toISOString(),
        maxDevices: row.maxDevices,
        platform: row.platform,
      });
      return { ...this.#chromeosView(row), token };
    });
  }

  async listChromeosTokens(ctx: RequestContext, siteId: string): Promise<ChromeosToken[]> {
    const site = await this.#site(ctx, siteId);
    await this.access.require(
      ctx,
      'device.enroll',
      { organizationId: site.organizationId, siteId: site.id },
      { targetType: 'site', targetId: site.id },
    );
    const rows = await this.db
      .select()
      .from(chromeosEnrollmentTokens)
      .where(eq(chromeosEnrollmentTokens.siteId, site.id))
      .orderBy(desc(chromeosEnrollmentTokens.createdAt))
      .limit(500);
    return rows.map((r) => this.#chromeosView(r));
  }

  async revokeChromeosToken(ctx: RequestContext, tokenId: string): Promise<void> {
    const actor = this.access.actor(ctx);
    const [row] = isUuid(tokenId)
      ? await this.db
          .select()
          .from(chromeosEnrollmentTokens)
          .where(
            and(
              eq(chromeosEnrollmentTokens.id, tokenId),
              eq(chromeosEnrollmentTokens.organizationId, actor.organizationId),
            ),
          )
      : [];
    if (!row) return this.access.deny(ctx, 'device.enroll', { targetType: 'enrollment', targetId: tokenId });
    await this.access.require(
      ctx,
      'device.enroll',
      { organizationId: row.organizationId, siteId: row.siteId },
      { targetType: 'enrollment', targetId: row.id },
    );
    await this.db.transaction(async (tx) => {
      // Qurilmalar o'chirilmaydi: bekor qilish faqat yangi claim'larni to'xtatadi.
      const [revoked] = await tx
        .update(chromeosEnrollmentTokens)
        .set({ revokedAt: new Date(this.now()) })
        .where(and(eq(chromeosEnrollmentTokens.id, row.id), isNull(chromeosEnrollmentTokens.revokedAt)))
        .returning();
      if (!revoked) throw new ApiError('conflict', 'Enrollment is not pending', 'enrollment_not_pending');
      await this.#chromeosAudit(tx, ctx, 'chromeos_token.revoke', revoked);
    });
  }

  // Site, xona va ruxsat — tranzaksiyadan oldin.
  async #target(ctx: RequestContext, input: CreateEnrollmentRequest) {
    const site = await this.#site(ctx, input.siteId);
    if (input.roomId !== undefined) {
      const [room] = await this.db
        .select({ id: rooms.id })
        .from(rooms)
        .where(and(eq(rooms.id, input.roomId), eq(rooms.siteId, site.id)));
      if (!room) return this.access.deny(ctx, 'device.enroll', { targetType: 'room', targetId: input.roomId }, site.id);
    }
    await this.access.require(
      ctx,
      'device.enroll',
      { organizationId: site.organizationId, siteId: site.id },
      { targetType: 'site', targetId: site.id },
    );
    return site;
  }

  async #insert(
    tx: Db,
    ctx: RequestContext,
    site: { id: string; organizationId: string },
    roomId: string | undefined,
    ttlMinutes: number,
  ) {
    const token = `nse_${randomBytes(32).toString('base64url')}`;
    const [row] = await tx
      .insert(enrollments)
      .values({
        organizationId: site.organizationId,
        siteId: site.id,
        roomId: roomId ?? null,
        tokenHash: hashToken(token),
        createdBy: this.access.actor(ctx).userId,
        createdAt: new Date(this.now()),
        expiresAt: new Date(this.now() + ttlMinutes * 60_000),
      })
      .returning();
    if (!row) throw new Error('enrollment insert failed');
    return { row, token };
  }

  async list(ctx: RequestContext, siteId: string): Promise<Enrollment[]> {
    const site = await this.#site(ctx, siteId);
    await this.access.require(
      ctx,
      'device.enroll',
      { organizationId: site.organizationId, siteId: site.id },
      { targetType: 'site', targetId: site.id },
    );
    const rows = await this.db
      .select()
      .from(enrollments)
      .where(eq(enrollments.siteId, site.id))
      .orderBy(desc(enrollments.createdAt))
      .limit(500);
    return rows.map((r) => this.#view(r));
  }

  async revoke(ctx: RequestContext, enrollmentId: string): Promise<void> {
    const actor = this.access.actor(ctx);
    const [row] = isUuid(enrollmentId)
      ? await this.db
          .select()
          .from(enrollments)
          .where(and(eq(enrollments.id, enrollmentId), eq(enrollments.organizationId, actor.organizationId)))
      : [];
    if (!row) return this.access.deny(ctx, 'device.enroll', { targetType: 'enrollment', targetId: enrollmentId });
    await this.access.require(
      ctx,
      'device.enroll',
      { organizationId: row.organizationId, siteId: row.siteId },
      { targetType: 'enrollment', targetId: row.id },
    );
    const now = new Date(this.now());
    await this.db.transaction(async (tx) => {
      const [revoked] = await tx
        .update(enrollments)
        .set({ revokedAt: now })
        .where(
          and(
            eq(enrollments.id, row.id),
            isNull(enrollments.claimedAt),
            isNull(enrollments.revokedAt),
            gt(enrollments.expiresAt, now),
          ),
        )
        .returning();
      if (!revoked) throw new ApiError('conflict', 'Enrollment is not pending', 'enrollment_not_pending');
      await this.#ok(tx, ctx, 'enrollment.revoke', revoked);
    });
  }

  // Qurilma tomoni: token bir martalik, kalit egaligi proof bilan isbotlanadi.
  async claim(input: ClaimRequest, clientIp: string, correlationId: string) {
    if (!this.throttle.hit(clientIp)) throw new ApiError('rate_limited');
    const tokenHash = hashToken(input.token);
    const key = parseDevicePublicKey(input.publicKey);
    // Proof tokenni sarflashdan oldin tekshiriladi: noto'g'ri proof tokenni yoqmaydi.
    if (!key || !verifyClaimProof(key, input.token, input.publicKey, input.proof)) {
      return this.#claimFailed(tokenHash, 'invalid_proof', correlationId, input.platform);
    }
    const der = Buffer.from(input.publicKey, 'base64url');
    // OS helper kaliti (ixtiyoriy): u ham tokenni sarflashdan oldin tekshiriladi.
    let helperKey: string | null = null;
    if (input.helperPublicKey !== undefined && input.helperProof !== undefined) {
      const parsed = parseDevicePublicKey(input.helperPublicKey);
      const helperDer = parsed?.export({ type: 'spki', format: 'der' });
      // Companion kaliti bilan bir xil kalit ikki imzolovchini ajratib bo'lmas qilardi.
      if (!parsed || !helperDer || helperDer.equals(der)) {
        return this.#claimFailed(tokenHash, 'invalid_helper_key', correlationId, input.platform);
      }
      if (!verifyClaimProof(parsed, input.token, input.helperPublicKey, input.helperProof)) {
        return this.#claimFailed(tokenHash, 'invalid_helper_proof', correlationId, input.platform);
      }
      // Kanonik ko'rinishda saqlanadi: unique cheklov bir kalitning turli yozuvlarini ham ushlaydi.
      helperKey = helperDer.toString('base64url');
    }
    const now = new Date(this.now());
    try {
      const result = await this.db.transaction(async (tx) => {
        if (input.platform === 'chromeos') return this.#claimChromeos(tx, input, tokenHash, der, now, correlationId);
        if (input.platform === 'windows') {
          return this.#claimWindowsRoom(tx, input, tokenHash, der, helperKey, now, correlationId);
        }
        const [enrollment] = await tx
          .update(enrollments)
          .set({ claimedAt: now })
          .where(
            and(
              eq(enrollments.tokenHash, tokenHash),
              isNull(enrollments.claimedAt),
              isNull(enrollments.revokedAt),
              gt(enrollments.expiresAt, now),
            ),
          )
          .returning();
        // Avval sarflashga urinish: parallel birinchi claim shu qator qulfida kutiladi, so'ng uning qurilmasi ko'rinadi.
        if (!enrollment) {
          const [spent] = await tx
            .select({ device: devices })
            .from(enrollments)
            .innerJoin(devices, eq(devices.id, enrollments.deviceId))
            .where(
              and(
                eq(enrollments.tokenHash, tokenHash),
                isNull(enrollments.revokedAt),
                gt(enrollments.expiresAt, now),
                isNull(devices.retiredAt),
              ),
            );
          return spent && isReplay(spent.device, der, helperKey) ? claimed(spent.device) : null;
        }
        const device = await this.#insertWindowsDevice(tx, enrollment, input, der, helperKey, now);
        await tx.update(enrollments).set({ deviceId: device.id }).where(eq(enrollments.id, enrollment.id));
        await this.audit.write(
          tx,
          {
            organizationId: device.organizationId,
            siteId: device.siteId,
            actorUserId: null,
            action: 'device.claim',
            targetType: 'device',
            targetId: device.id,
            result: 'succeeded',
            details: { enrollmentId: enrollment.id, hostname: device.hostname },
          },
          correlationId,
        );
        return claimed(device);
      });
      return result ?? this.#claimFailed(tokenHash, 'invalid_token', correlationId, input.platform);
    } catch (err) {
      // Kalit allaqachon boshqa qurilmada: tranzaksiya qaytdi, token sarflanmadi.
      let refusal: ApiError | null = null;
      if (isUniqueViolation(err)) {
        // Parallel claim'lar (boshqa token) shu machineId'ni oldin yozdi.
        refusal =
          violatedConstraint(err) === 'devices_site_machine_active'
            ? new ApiError('conflict', 'Device is already enrolled', 'already_enrolled')
            : new ApiError('conflict', 'Device key is already enrolled');
      } else if (
        err instanceof ApiError &&
        (err.reason === 'already_enrolled' || err.reason === 'token_device_limit')
      ) {
        refusal = err;
      }
      if (!refusal) throw err;
      // Rad etilgan xona tokeni claim'i audit'ga yoziladi (tranzaksiyadan tashqarida: qaytarilmaydi).
      if (input.platform === 'windows') {
        const reason = refusal.reason ?? 'key_already_enrolled';
        // Token id'si targetId'da: AuditWriter `token` so'zi bor detail kalitlarini tashlab yuboradi.
        try {
          await this.#auditClaimFailure(tokenHash, 'windows', correlationId, { via: 'room_token', reason });
        } catch {
          // Audit yozilmasa ham mijoz asl 409 rad javobini oladi.
          this.#log.warn(`device.claim audit write failed (${reason})`);
        }
      }
      throw refusal;
    }
  }

  // Bir martalik va xona tokeni claim'lari uchun umumiy: qurilma + capability hisoboti (+ xona tokeni maydonlari).
  async #insertWindowsDevice(
    tx: Db,
    scope: { organizationId: string; siteId: string; roomId: string | null },
    input: ClaimRequest,
    der: Buffer,
    helperKey: string | null,
    now: Date,
    extra: { machineId: string; chromeosTokenId: string } | Record<string, never> = {},
  ) {
    const [device] = await tx
      .insert(devices)
      .values({
        organizationId: scope.organizationId,
        siteId: scope.siteId,
        roomId: scope.roomId,
        hostname: input.hostname,
        publicKey: der,
        keyFingerprint: keyFingerprint(der),
        helperPublicKey: helperKey,
        enrolledAt: now,
        ...extra,
      })
      .returning();
    if (!device) throw new Error('device insert failed');
    await tx.insert(deviceCapabilities).values({
      deviceId: device.id,
      organizationId: device.organizationId,
      report: input.capabilities,
      reportedAt: now,
    });
    return device;
  }

  // Windows xona tokeni: ko'p martalik (sarflanmaydi). ChromeOS'dan farqli, mavjud qurilma HECH QACHON qayta kalitlanmaydi:
  // MachineGuid soxtalashtirilishi mumkin, qayta kalitlash esa qurilmani tortib olishga yo'l ochardi.
  async #claimWindowsRoom(
    tx: Db,
    input: ClaimRequest,
    tokenHash: Buffer,
    der: Buffer,
    helperKey: string | null,
    now: Date,
    correlationId: string,
  ) {
    const machineId = input.machineId;
    if (machineId === undefined) throw new Error('windows room claim without machineId');
    // Qator qulfi: parallel claim'lar `max_devices`dan oshib ketmasin.
    const [token] = await tx
      .select()
      .from(chromeosEnrollmentTokens)
      .where(
        and(
          eq(chromeosEnrollmentTokens.tokenHash, tokenHash),
          eq(chromeosEnrollmentTokens.platform, 'windows'),
          isNull(chromeosEnrollmentTokens.revokedAt),
          gt(chromeosEnrollmentTokens.expiresAt, now),
        ),
      )
      .for('update');
    if (!token) return null;
    const [existing] = await tx
      .select()
      .from(devices)
      .where(and(eq(devices.siteId, token.siteId), eq(devices.machineId, machineId), isNull(devices.retiredAt)));
    if (existing) {
      if (existing.chromeosTokenId === token.id && isReplay(existing, der, helperKey)) return claimed(existing);
      throw new ApiError('conflict', 'Device is already enrolled', 'already_enrolled');
    }
    if (token.maxDevices !== null) {
      const [enrolled] = await tx
        .select({ n: count() })
        .from(devices)
        .where(and(eq(devices.chromeosTokenId, token.id), isNull(devices.retiredAt)));
      if ((enrolled?.n ?? 0) >= token.maxDevices) {
        throw new ApiError('conflict', 'Token device limit reached', 'token_device_limit');
      }
    }
    const device = await this.#insertWindowsDevice(tx, token, input, der, helperKey, now, {
      machineId,
      chromeosTokenId: token.id,
    });
    await this.audit.write(
      tx,
      {
        organizationId: device.organizationId,
        siteId: device.siteId,
        actorUserId: null,
        action: 'device.claim',
        targetType: 'device',
        targetId: device.id,
        result: 'succeeded',
        details: { enrollmentRef: token.id, hostname: device.hostname, via: 'room_token' },
      },
      correlationId,
    );
    return claimed(device);
  }

  // ChromeOS claim: token ko'p martalik (sarflanmaydi). Shu site'da shu machineId'li faol qurilma bo'lsa yangi qurilma
  // yaratilmaydi — kaliti almashtiriladi va monoton hisoblagich nolga qaytadi (yangi kalit vaqtlari qabul qilinsin;
  // eski kalit imzosi endi 401).
  async #claimChromeos(tx: Db, input: ClaimRequest, tokenHash: Buffer, der: Buffer, now: Date, correlationId: string) {
    const machineId = input.machineId;
    if (machineId === undefined) throw new Error('chromeos claim without machineId');
    // Qator qulfi: parallel claim'lar `max_devices`dan oshib ketmasin.
    const [token] = await tx
      .select()
      .from(chromeosEnrollmentTokens)
      .where(
        and(
          eq(chromeosEnrollmentTokens.tokenHash, tokenHash),
          eq(chromeosEnrollmentTokens.platform, 'chromeos'),
          isNull(chromeosEnrollmentTokens.revokedAt),
          gt(chromeosEnrollmentTokens.expiresAt, now),
        ),
      )
      .for('update');
    if (!token) return null;
    const fingerprint = keyFingerprint(der);
    // Hisobdan chiqarilgan qurilmaning kaliti (o'sha profil) qaytib kirmaydi; yangi profil yangi kalit bilan yangi qurilma
    // bo'ladi. Chromebook'ni butunlay olish — uni kengaytma majburan o'rnatilgan OU'dan chiqarish (ADR 0026).
    const [retired] = await tx
      .select({ id: devices.id })
      .from(devices)
      .where(and(eq(devices.keyFingerprint, fingerprint), isNotNull(devices.retiredAt)));
    if (retired) throw new ApiError('conflict', 'Device is retired', 'device_retired');
    const [found] = await tx
      .select({ device: devices, tokenPlatform: chromeosEnrollmentTokens.platform })
      .from(devices)
      .leftJoin(chromeosEnrollmentTokens, eq(chromeosEnrollmentTokens.id, devices.chromeosTokenId))
      .where(and(eq(devices.siteId, token.siteId), eq(devices.machineId, machineId), isNull(devices.retiredAt)));
    // Windows MachineGuid sir emas: ChromeOS tokeni egasi uni yuborib Windows qurilma kalitini almashtira olmasin.
    if (found && found.tokenPlatform !== 'chromeos') {
      throw new ApiError('conflict', 'Device is already enrolled', 'already_enrolled');
    }
    const existing = found?.device;
    let device: typeof devices.$inferSelect | undefined;
    if (existing) {
      // Onlayn qurilmaning kalitini (tokeni bor va machineId'ni bilgan) boshqa birov tortib ololmaydi. Oddiy profil
      // almashishida eski profil heartbeat'i to'xtagach (≤30 s) o'tadi; o'sha kalitning qayta claim'i — tortib olish emas.
      const sameKey = existing.keyFingerprint === fingerprint;
      if (!sameKey && companionPresence(existing.lastHeartbeatAt?.getTime() ?? null, now.getTime()) === 'online') {
        throw new ApiError('conflict', 'Device is online', 'device_active');
      }
      [device] = await tx
        .update(devices)
        .set({ publicKey: der, keyFingerprint: fingerprint, hostname: input.hostname, lastSignedTs: null })
        .where(eq(devices.id, existing.id))
        .returning();
    } else {
      if (token.maxDevices !== null) {
        const [enrolled] = await tx
          .select({ n: count() })
          .from(devices)
          .where(and(eq(devices.chromeosTokenId, token.id), isNull(devices.retiredAt)));
        if ((enrolled?.n ?? 0) >= token.maxDevices) {
          throw new ApiError('conflict', 'Token device limit reached', 'token_device_limit');
        }
      }
      [device] = await tx
        .insert(devices)
        .values({
          organizationId: token.organizationId,
          siteId: token.siteId,
          roomId: token.roomId,
          hostname: input.hostname,
          publicKey: der,
          keyFingerprint: fingerprint,
          machineId,
          chromeosTokenId: token.id,
          enrolledAt: now,
        })
        .returning();
    }
    if (!device) throw new Error('device write failed');
    await tx
      .insert(deviceCapabilities)
      .values({
        deviceId: device.id,
        organizationId: device.organizationId,
        report: input.capabilities,
        reportedAt: now,
      })
      .onConflictDoUpdate({
        target: deviceCapabilities.deviceId,
        set: { report: input.capabilities, reportedAt: now },
      });
    await this.audit.write(
      tx,
      {
        organizationId: device.organizationId,
        siteId: device.siteId,
        actorUserId: null,
        action: existing ? 'device.rekeyed' : 'device.claim',
        targetType: 'device',
        targetId: device.id,
        result: 'succeeded',
        details: { enrollmentRef: token.id, hostname: device.hostname },
      },
      correlationId,
    );
    return claimed(device);
  }

  // Companion xatosi — 401; helper kaliti yoki proof'i noto'g'ri bo'lsa — 400 (so'rov tuzilishi xato, token sarflanmaydi).
  async #claimFailed(
    tokenHash: Buffer,
    reason: 'invalid_token' | 'invalid_proof' | 'invalid_helper_key' | 'invalid_helper_proof',
    correlationId: string,
    platform?: ClaimRequest['platform'],
  ): Promise<never> {
    await this.#auditClaimFailure(tokenHash, platform, correlationId, { reason });
    throw new ApiError(reason.startsWith('invalid_helper') ? 'validation_failed' : 'unauthenticated');
  }

  // `device.claim` failed qatori; token ma'lum bo'lsa org/site/target shu tokendan (token qiymati hech qachon yozilmaydi).
  async #auditClaimFailure(
    tokenHash: Buffer,
    platform: ClaimRequest['platform'] | undefined,
    correlationId: string,
    details: Record<string, unknown>,
  ): Promise<void> {
    const table = platform !== undefined ? chromeosEnrollmentTokens : enrollments;
    const [known] = await this.db
      .select({ organizationId: table.organizationId, siteId: table.siteId, id: table.id })
      .from(table)
      .where(eq(table.tokenHash, tokenHash));
    await this.audit.write(
      this.db,
      {
        organizationId: known?.organizationId ?? null,
        siteId: known?.siteId ?? null,
        actorUserId: null,
        action: 'device.claim',
        targetType: known ? 'enrollment' : undefined,
        targetId: known?.id,
        result: 'failed',
        details,
      },
      correlationId,
    );
  }

  #view(row: EnrollmentRow): Enrollment {
    const now = this.now();
    const status = row.revokedAt
      ? 'revoked'
      : row.claimedAt
        ? 'claimed'
        : row.expiresAt.getTime() <= now
          ? 'expired'
          : 'pending';
    return {
      id: row.id,
      siteId: row.siteId,
      roomId: row.roomId,
      status,
      expiresAt: row.expiresAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      deviceId: row.deviceId,
    };
  }

  #chromeosView(row: ChromeosTokenRow): ChromeosToken {
    return {
      id: row.id,
      siteId: row.siteId,
      roomId: row.roomId,
      status: row.revokedAt ? 'revoked' : row.expiresAt.getTime() <= this.now() ? 'expired' : 'active',
      maxDevices: row.maxDevices,
      platform: row.platform === 'windows' ? 'windows' : 'chromeos',
      expiresAt: row.expiresAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
    };
  }

  #chromeosAudit(
    tx: Db,
    ctx: RequestContext,
    action: string,
    row: ChromeosTokenRow,
    details?: Record<string, unknown>,
  ) {
    return this.audit.write(
      tx,
      {
        organizationId: row.organizationId,
        siteId: row.siteId,
        actorUserId: this.access.actor(ctx).userId,
        action,
        targetType: 'enrollment',
        targetId: row.id,
        result: 'succeeded',
        details,
      },
      ctx.correlationId,
    );
  }

  async #site(ctx: RequestContext, siteId: string) {
    const actor = this.access.actor(ctx);
    const [row] = isUuid(siteId)
      ? await this.db
          .select()
          .from(sites)
          .where(and(eq(sites.id, siteId), eq(sites.organizationId, actor.organizationId)))
      : [];
    return row ?? this.access.deny(ctx, 'device.enroll', { targetType: 'site', targetId: siteId });
  }

  #ok(tx: Db, ctx: RequestContext, action: string, row: EnrollmentRow, details?: Record<string, unknown>) {
    const actor = this.access.actor(ctx);
    return this.audit.write(
      tx,
      {
        organizationId: row.organizationId,
        siteId: row.siteId,
        actorUserId: actor.userId,
        action,
        targetType: 'enrollment',
        targetId: row.id,
        result: 'succeeded',
        details,
      },
      ctx.correlationId,
    );
  }
}
