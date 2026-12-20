import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  type CampusActionResult,
  type CampusDeliveredAction,
  type CampusSoftwarePayload,
  campusBaselinePayloadSchema,
  campusPowerPayloadSchema,
  campusSoftwarePayloadSchema,
  type SoftwareAction,
} from '@netschool/contracts';
import type { Actor, PowerTargetStatus } from '@netschool/domain';
import { and, asc, eq, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { canonical } from '../../common/canonical-json.ts';
import { ApiError } from '../../common/errors.ts';
import type { RequestContext } from '../../common/request-context.ts';
import { DB, type Db } from '../../db/client.ts';
import { campusActionReceipts, centralLink, roleAssignments, users } from '../../db/schema.ts';
import { AuditWriter } from '../audit/audit.writer.ts';
import { loadActor } from '../identity/actor.loader.ts';
import { PolicyService } from '../policy/policy.service.ts';
import { PowerService } from '../power/power.service.ts';
import { RolloutService } from '../software/rollout.service.ts';
import { CampusPackageFetcher } from './campus-package.fetcher.ts';

// Panel va CLI foydalanuvchi nomi qoidasi (harf yoki raqam bilan boshlanadi) bu nomni hech qachon bermaydi.
export const SERVICE_USERNAME = '_central';
// Kampus va markaz soatlari orasidagi farq uchun.
export const EXPIRY_TOLERANCE_MS = 30_000;
// campusSyncSchema.actionResults chegarasi.
const MAX_RESULTS = 100;
// Shuncha vaqtda paket yuklanmasa (403 dan boshqa xato har tick qayta uriniladi) amal failed/download_failed.
export const DOWNLOAD_GIVE_UP_MS = 24 * 3_600_000;
// Kampusning o'z tekshiruvi rad etgani; quvvat xizmatining boshqa xatosi — failed.
// Siyosatda eskirgan versiya ham kampus rad etishi (spec 4.3), quvvatda 'conflict' — boshqa xato (qurilma yo'q).
const REJECTED_CODES = new Set(['scope_denied', 'confirmation_required']);
// `validation_failed`: hujjat bu hub'da yo'q oboi rasmiga ishora qiladi (hech narsa qo'llanmadi).
const BASELINE_REJECTED_CODES = new Set([...REJECTED_CODES, 'conflict', 'validation_failed']);
// Dasturda — paket turi va noshirlar ro'yxati ham kampusning o'z qoidasi (kod — ApiError reason'i).
const SOFTWARE_REJECTED_CODES = new Set([
  ...REJECTED_CODES,
  'package_kind',
  'publishers_not_configured',
  'no_eligible_devices',
]);

type Receipt = typeof campusActionReceipts.$inferSelect;
type Outcome = Pick<Receipt, 'status' | 'code' | 'localRef'> & { summary: Record<string, unknown> };

const rejected = (code: string): Outcome => ({ status: 'rejected', code, summary: {}, localRef: null });
const toResult = (r: Receipt): CampusActionResult => ({
  id: r.id,
  ...(r.action ? { version: r.resultVersion } : {}),
  status: r.status as CampusActionResult['status'],
  code: r.code,
  summary: r.summary as Record<string, unknown>,
});

function powerSummary(s: Record<PowerTargetStatus, number>) {
  const total = Object.values(s).reduce((a, b) => a + b, 0);
  return { total, succeeded: s.succeeded, failed: s.failed, unknown: s.unknown };
}

// Rollout target'laridan: completed — done (ba'zi kompyuterlar xato bo'lsa ham, sonlar summary'da), cancelled —
// failed/cancelled, qolgani (running, paused) — running.
function rolloutOutcome(a: SoftwareAction): Outcome {
  const s = a.summary;
  const summary = {
    stage: 'deploying',
    total: Object.values(s).reduce((x, y) => x + y, 0),
    done: s.done,
    failed: s.failed + s.expired + s.cancelled,
    pending: s.queued + s.pending,
  };
  const status = a.status === 'completed' ? 'done' : a.status === 'cancelled' ? 'failed' : 'running';
  return { status, code: a.status === 'cancelled' ? 'cancelled' : null, summary, localRef: a.id };
}

const serviceCtx = (action: CampusDeliveredAction, actor: Actor): RequestContext => ({
  correlationId: action.id,
  clientIp: '',
  actor,
  sessionId: null,
  centralActor: action.requestedBy,
});

// Markaz xizmat foydalanuvchisi: parolsiz ('!' hech qaysi parolga mos kelmaydi) va o'chirilgan (login rad etiladi,
// "oxirgi faol admin" hisobiga kirmaydi), kampus tashkiloti bo'yicha IT admin. Bor bo'lsa o'shani qaytaradi.
export async function ensureServiceUser(db: Db, organizationId: string): Promise<string> {
  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(users)
      .values({
        organizationId,
        username: SERVICE_USERNAME,
        displayName: 'Markaziy hub',
        passwordHash: '!',
        disabledAt: new Date(),
      })
      .onConflictDoNothing()
      .returning({ id: users.id });
    if (!created) {
      const [existing] = await tx.select({ id: users.id }).from(users).where(eq(users.username, SERVICE_USERNAME));
      if (!existing) throw new Error('service user insert failed');
      return existing.id;
    }
    await tx.insert(roleAssignments).values({ organizationId, userId: created.id, role: 'school_admin' });
    await new AuditWriter().write(
      tx,
      {
        organizationId,
        actorUserId: null,
        action: 'campus.service_user_created',
        targetType: 'user',
        targetId: created.id,
        result: 'succeeded',
      },
      randomUUID(),
    );
    return created.id;
  });
}

// Kampus tomoni: markazdan kelgan amalni tekshiradi va mavjud xizmat orqali xizmat foydalanuvchisi nomidan bajaradi.
// Bir amal bir marta (receipt PK); natija markaz 200 qaytarguncha yuboriladi.
@Injectable()
export class CampusExecutor {
  readonly #log = new Logger('CampusExecutor');
  // Software amallari: yuklash va import tick'dan tashqarida, bitta amalga bitta ish.
  readonly #jobs = new Set<string>();

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(PowerService) private readonly power: PowerService,
    @Inject(PolicyService) private readonly policy: PolicyService,
    @Inject(RolloutService) private readonly rollouts: RolloutService,
    @Inject(CampusPackageFetcher) private readonly fetcher: CampusPackageFetcher,
  ) {}

  // Takror yetkazish (markaz natijani olmagan) bajarilmaydi — saqlangan natija qayta yuboriladi.
  async run(action: CampusDeliveredAction, now: number): Promise<CampusActionResult> {
    const [stored] = await this.db
      .update(campusActionReceipts)
      .set({ reportedAt: null })
      .where(eq(campusActionReceipts.id, action.id))
      .returning();
    if (stored) return toResult(stored);
    const actor = await this.#serviceActor();
    const outcome = await this.#execute(action, now, actor);
    // Qabul qilingan software amali receipt'da saqlanadi: yuklash qayta ishga tushganda shundan boshlanadi.
    const deploy = action.kind === 'software' && outcome.status === 'running';
    // Rad etilgan amal ham kampus auditida "markaz nomidan" ko'rinadi; receipt bilan bitta tranzaksiyada (takror yozilmaydi).
    const row = await this.db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(campusActionReceipts)
        .values({
          id: action.id,
          organizationId: actor.organizationId,
          receivedAt: new Date(now),
          ...outcome,
          action: deploy ? action : null,
          needsRefresh: false,
        })
        .returning();
      if (!inserted) throw new Error('receipt insert failed');
      if (outcome.status === 'rejected') await this.#auditRejected(tx, actor, action, outcome.code);
      return inserted;
    });
    if (deploy) this.#deploy(action);
    return toResult(row);
  }

  async #serviceActor(): Promise<Actor> {
    const [link] = await this.db.select({ userId: centralLink.serviceUserId }).from(centralLink);
    const loaded = link?.userId ? await loadActor(this.db, link.userId) : null;
    if (!loaded) throw new Error('campus service user is missing');
    return loaded.actor;
  }

  #auditRejected(tx: Db, actor: Actor, action: CampusDeliveredAction, code: string | null) {
    return new AuditWriter().write(
      tx,
      {
        organizationId: actor.organizationId,
        actorUserId: actor.userId,
        action: 'campus.central_action_rejected',
        targetType: 'campus_action',
        targetId: action.id,
        result: 'denied',
        details: { centralActor: action.requestedBy, kind: action.kind, code },
      },
      action.id,
    );
  }

  // Tekshiruv spec 4.3 tartibida: tur va payload, muddat, keyin mavjud xizmatning o'zi (ko'lam, tasdiq, versiya).
  // Quvvat kaliti = markaz amal ID'si: receipt yozilmay qolsa ham ikkinchi quvvat amali bo'lmaydi; siyosatda esa
  // takror `expectedVersion` bo'yicha conflict beradi.
  async #execute(action: CampusDeliveredAction, now: number, actor: Actor): Promise<Outcome> {
    const power = action.kind === 'power' ? campusPowerPayloadSchema.safeParse(action.payload) : null;
    const baseline = action.kind === 'baseline' ? campusBaselinePayloadSchema.safeParse(action.payload) : null;
    const software = action.kind === 'software' ? campusSoftwarePayloadSchema.safeParse(action.payload) : null;
    if (!power?.success && !baseline?.success && !software?.success) return rejected('unsupported_action');
    if (Date.parse(action.expiresAt) < now - EXPIRY_TOLERANCE_MS) return rejected('expired');
    // Muddat yuklashdan oldin tekshirildi; boshlangan yuklash muddat o'tsa ham tugaydi (#deploy).
    if (software?.success) return { status: 'running', code: null, summary: { stage: 'downloading' }, localRef: null };
    const ctx = serviceCtx(action, actor);
    try {
      if (baseline?.success) {
        const { siteId, expectedVersion, document, confirmDeviceCount } = baseline.data;
        const { body } = await this.policy.putBaseline(ctx, siteId, expectedVersion ?? 0, document, confirmDeviceCount);
        return { status: 'done', code: null, summary: { version: body.version }, localRef: body.id };
      }
      if (!power?.success) return rejected('unsupported_action');
      const { body } = await this.power.create(ctx, power.data, action.id);
      return { status: 'running', code: null, summary: powerSummary(body.summary), localRef: body.id };
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      const codes = baseline ? BASELINE_REJECTED_CODES : REJECTED_CODES;
      return codes.has(err.code) ? rejected(err.code) : { ...rejected(err.code), status: 'failed' };
    }
  }

  // Paket keltiriladi (CampusPackageFetcher), keyin bitta rollout (kalit = markaz amal ID'si: receipt yangilanmay
  // qolsa ham ikkinchisi bo'lmaydi). Tarmoq yoki DB xatosida receipt o'zgarmaydi — keyingi tick'da refresh qayta
  // boshlaydi (kampus qayta ishga tushganda ham).
  #deploy(action: CampusDeliveredAction): void {
    if (this.#jobs.has(action.id)) return;
    this.#jobs.add(action.id);
    this.#deployNow(action)
      .catch((err: unknown) => {
        this.#log.warn(
          `Campus software action ${action.id} will be retried: ${err instanceof Error ? err.message : err}`,
        );
      })
      .finally(() => this.#jobs.delete(action.id));
  }

  async #deployNow(action: CampusDeliveredAction): Promise<void> {
    const payload = campusSoftwarePayloadSchema.parse(action.payload);
    const actor = await this.#serviceActor();
    const ctx = serviceCtx(action, actor);
    const got = await this.fetcher.ensure(ctx, payload.package);
    const outcome =
      'packageId' in got
        ? await this.#rollout(ctx, payload, got.packageId)
        : { ...rejected(got.code), status: got.status };
    await this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(campusActionReceipts)
        .set({
          ...outcome,
          reportedAt: null,
          needsRefresh: !!outcome.localRef,
          resultVersion: sql`${campusActionReceipts.resultVersion} + 1`,
        })
        .where(and(eq(campusActionReceipts.id, action.id), eq(campusActionReceipts.status, 'running')))
        .returning({ id: campusActionReceipts.id });
      if (row && outcome.status === 'rejected') await this.#auditRejected(tx, actor, action, outcome.code);
    });
  }

  async #rollout(ctx: RequestContext, payload: CampusSoftwarePayload, packageId: string): Promise<Outcome> {
    const { type, scope, batchSize, confirmDeviceCount } = payload;
    try {
      const input = { type, packageId, scope, batchSize, confirmDeviceCount };
      return rolloutOutcome((await this.rollouts.create(ctx, input, ctx.correlationId)).body);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      const code = err.reason ?? err.code;
      return SOFTWARE_REJECTED_CODES.has(code) ? rejected(code) : { ...rejected(code), status: 'failed' };
    }
  }

  // Bajarilayotgan amallar: summary yangilanadi, o'zgarsa natija yana yuboriladi. Quvvat yakunlangach done (biror
  // qurilma bajargan yoki natijasi noma'lum) yoki failed (hammasi xato yoki amal yakunlanmagan). Software rollout'i
  // hali yo'q bo'lsa (yuklash uzilgan) — yuklash qaytadan boshlanadi, 24 soatdan keyin esa amal failed.
  async refresh(now: number): Promise<void> {
    const t = campusActionReceipts;
    const receipts = await this.db
      .select()
      .from(t)
      .where(or(eq(t.status, 'running'), and(eq(t.needsRefresh, true), isNotNull(t.action), isNotNull(t.localRef))));
    for (const r of receipts) {
      if (r.action) {
        if (r.localRef) await this.#update(r, rolloutOutcome(await this.rollouts.view(this.db, r.localRef)));
        // Ishlayotgan yuklash to'xtatilmaydi: u tugab rollout yaratsa, kampus o'rnatar, markaz esa failed ko'rardi.
        else if (now - r.receivedAt.getTime() > DOWNLOAD_GIVE_UP_MS && !this.#jobs.has(r.id)) await this.#giveUp(r.id);
        else this.#deploy(r.action as CampusDeliveredAction);
        continue;
      }
      if (!r.localRef) continue;
      const action = await this.power.view(this.db, r.localRef, false);
      const summary = powerSummary(action.summary);
      const finished = action.status !== 'running' && action.status !== 'scheduled';
      const ok = action.status === 'completed' && summary.failed < summary.total;
      const status = !finished ? 'running' : ok ? 'done' : 'failed';
      const code = status !== 'failed' ? null : action.status === 'completed' ? 'devices_failed' : action.status;
      await this.#update(r, { status, code, summary });
    }
  }

  // Shart bilan: `r` o'qilgandan keyin tugagan yuklash natijasi ustidan yozilmaydi.
  async #giveUp(id: string): Promise<void> {
    await this.db
      .update(campusActionReceipts)
      .set({
        status: 'failed',
        code: 'download_failed',
        summary: {},
        reportedAt: null,
        resultVersion: sql`${campusActionReceipts.resultVersion} + 1`,
      })
      .where(
        and(
          eq(campusActionReceipts.id, id),
          eq(campusActionReceipts.status, 'running'),
          isNull(campusActionReceipts.localRef),
        ),
      );
  }

  async #update(r: Receipt, next: Pick<Outcome, 'status' | 'code' | 'summary'>): Promise<void> {
    if (
      !r.needsRefresh &&
      next.status === r.status &&
      next.code === r.code &&
      canonical(next.summary) === canonical(r.summary)
    )
      return;
    const { status, code, summary } = next;
    await this.db
      .update(campusActionReceipts)
      .set({ status, code, summary, reportedAt: null, needsRefresh: false, resultVersion: r.resultVersion + 1 })
      .where(and(eq(campusActionReceipts.id, r.id), eq(campusActionReceipts.resultVersion, r.resultVersion)));
  }

  async unreported(): Promise<CampusActionResult[]> {
    const rows = await this.db
      .select()
      .from(campusActionReceipts)
      .where(
        and(
          isNull(campusActionReceipts.reportedAt),
          or(
            eq(campusActionReceipts.needsRefresh, false),
            isNull(campusActionReceipts.action),
            isNull(campusActionReceipts.localRef),
          ),
        ),
      )
      .orderBy(asc(campusActionReceipts.receivedAt), asc(campusActionReceipts.id))
      .limit(MAX_RESULTS);
    return rows.map(toResult);
  }

  // Markaz 200 qaytargandan keyingina (audit kursori kabi). Faqat yuborilgan holat: sync paytida fon ishi
  // (#deployNow) yozgan yangi natija yuborilmagan bo'lib qoladi va keyingi tick'da ketadi.
  async reported(sent: CampusActionResult[], now: number): Promise<void> {
    if (sent.length === 0) return;
    const t = campusActionReceipts;
    await this.db
      .update(t)
      .set({ reportedAt: new Date(now) })
      .where(
        or(
          ...sent.map((r) =>
            and(
              eq(t.id, r.id),
              eq(t.status, r.status),
              r.version === undefined ? undefined : eq(t.resultVersion, r.version),
              sql`${t.summary} = ${JSON.stringify(r.summary)}::jsonb`,
            ),
          ),
        ),
      );
  }
}
