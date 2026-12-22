import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { AdapterError } from '@netschool/meshcentral-adapter';
import { inArray } from 'drizzle-orm';
import { CLOCK, type Clock } from '../../common/clock.ts';
import { DB, type Db } from '../../db/client.ts';
import { remoteSessions } from '../../db/schema.ts';
import { AuditWriter } from '../audit/audit.writer.ts';
import { EventLog, Outbox } from '../events/event-log.ts';
import { closeRemoteSessions } from './closing.ts';
import { REMOTE_UPSTREAM, type RemoteUpstream } from './remote-gateway.ts';

// `workers` bayrog'i; HUB_WORKERS_OWNER=go bo'lsa reconciler Go'da (remotesessions.Reconciler), NestJS'da ishlamaydi.
export const RECONCILER_ENABLED = Symbol('RECONCILER_ENABLED');

const INTERVAL_MS = 5 * 60_000;
// Birinchi muvaffaqiyatli ro'yxatlashgacha principal o'tishi tezroq qaytariladi: 5 s, 10 s, … 60 s gacha.
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// DB va MeshCentral mosligi. Gateway registry xotirada: API qayta ishga tushsa hech bir sessiya tirik emas, shuning
// uchun startda yopilmagan hamma sessiya `restart` bilan yopiladi. Principal o'tishi har doim bir xil qoida bilan:
// faqat yopilgan yoki DB'da yo'q sessiyaning principal'i o'chiriladi — startdan oldingi sessiyalar shu paytga kelib
// yopilgan, startdan keyin ochilganlariga esa kechikkan o'tish ham tegmaydi. Startda MeshCentral ulanishi odatda hali
// tayyor emas (main.ts uni kutmaydi), shuning uchun ro'yxatlash muvaffaqiyatsiz bo'lsa keyingi o'tish backoff bilan
// tez qaytariladi; birinchi muvaffaqiyatdan keyin har 5 daqiqada. Principal'lar ro'yxatini adapter faqat
// `ns-sess-*` prefiksli user'lardan tuzadi — boshqa MeshCentral user'iga bu yerdan tegilmaydi.
@Injectable()
export class RemoteReconciler implements OnApplicationBootstrap, OnModuleDestroy {
  readonly #log = new Logger('RemoteReconciler');
  #timer: NodeJS.Timeout | undefined;
  #running = false;
  #stopped = false;
  // MeshCentral ro'yxati kamida bir marta olindi: shundan keyin oddiy 5 daqiqalik davr.
  #listed = false;
  #retries = 0;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly now: Clock,
    @Inject(RECONCILER_ENABLED) private readonly enabled: boolean,
    @Inject(REMOTE_UPSTREAM) private readonly upstream: RemoteUpstream | null,
    @Inject(EventLog) private readonly events: EventLog,
    @Inject(Outbox) private readonly outbox: Outbox,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
  ) {}

  // main.ts gateway.listen'ni app.listen'dan (ya'ni shu hook'dan) keyin chaqiradi: yangi sessiya ochilishidan oldin
  // eski sessiyalar DB'da yopiladi.
  async onApplicationBootstrap(): Promise<void> {
    if (!this.enabled) return;
    await this.#safeReconcile(true);
    this.#schedule();
  }

  onModuleDestroy(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
  }

  // `startup` faqat DB'dagi hamma yopilmagan sessiyani yopish qadamini boshqaradi.
  async reconcile(
    now: number,
    opts: { startup: boolean },
  ): Promise<{ closedSessions: number; deletedPrincipals: number }> {
    // DB qismi MeshCentral holatiga bog'liq emas: upstream ishlamasa ham bajariladi.
    const closedSessions = opts.startup ? await this.#closeAll(now) : 0;
    const deletedPrincipals = await this.#deletePrincipals();
    return { closedSessions, deletedPrincipals };
  }

  #schedule(): void {
    if (this.#stopped) return;
    const delay =
      this.#listed || !this.upstream ? INTERVAL_MS : Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** this.#retries++);
    this.#timer = setTimeout(async () => {
      await this.#safeReconcile(false);
      this.#schedule();
    }, delay);
  }

  async #closeAll(now: number): Promise<number> {
    const at = new Date(now);
    const closed = await this.db.transaction((tx) =>
      closeRemoteSessions(tx, { all: true }, 'restart', at, null, `reconcile-${randomUUID()}`, {
        events: this.events,
        outbox: this.outbox,
        audit: this.audit,
      }),
    );
    // Commit'dan keyin: revoke handler noma'lum gateway sessiyasi uchun no-op.
    if (closed.length > 0) this.outbox.kick();
    return closed.length;
  }

  async #deletePrincipals(): Promise<number> {
    if (!this.upstream) return 0;
    let principals: { userId: string; sessionId: string }[];
    try {
      principals = await this.upstream.listPrincipals();
    } catch (err) {
      this.#log.warn(`Listing session principals failed: ${describe(err)}`);
      return 0;
    }
    this.#listed = true;
    // Ro'yxat DB so'rovidan oldin olinadi: ro'yxatdagi principal'ning sessiya qatori (opening) undan oldin commit
    // qilingan, shuning uchun "DB'da yo'q" haqiqatan noma'lum sessiya.
    const stale = await this.#withoutLiveSessions(principals);
    let deleted = 0;
    for (const { userId } of stale) {
      try {
        await this.upstream.revokePrincipal(userId);
        deleted += 1;
      } catch (err) {
        this.#log.warn(`Revoking a session principal failed: ${describe(err)}`);
      }
    }
    return deleted;
  }

  // `opening` va `active` sessiyalarning principal'i qoldiriladi.
  async #withoutLiveSessions(principals: { userId: string; sessionId: string }[]) {
    // UUID bo'lmagan sessiya id'si DB'da bo'lishi mumkin emas (uuid ustun uni rad etardi): noma'lum.
    const ids = [...new Set(principals.map((p) => p.sessionId).filter((id) => UUID.test(id)))];
    const rows = ids.length
      ? await this.db
          .select({ id: remoteSessions.id, status: remoteSessions.status })
          .from(remoteSessions)
          .where(inArray(remoteSessions.id, ids))
      : [];
    const live = new Set(rows.filter((r) => r.status !== 'closed').map((r) => r.id));
    return principals.filter((p) => !live.has(p.sessionId.toLowerCase()));
  }

  async #safeReconcile(startup: boolean): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      await this.reconcile(this.now(), { startup });
    } catch (err) {
      this.#log.warn(`Remote reconciliation failed: ${describe(err)}`);
    } finally {
      this.#running = false;
    }
  }
}

// Faqat kod va xabar: AdapterError.detail upstream javobini olib yurishi mumkin.
function describe(err: unknown): string {
  if (err instanceof AdapterError) return err.code;
  return err instanceof Error ? err.message : String(err);
}
