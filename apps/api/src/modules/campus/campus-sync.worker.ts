import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { campusSyncResultSchema, campusSyncSchema } from '@netschool/contracts';
import { CLOCK, type Clock } from '../../common/clock.ts';
import { API_CONFIG, type ApiConfig } from '../../config/config.ts';
import { WORKERS_ENABLED } from '../workers/outbox.worker.ts';
import { CampusExecutor } from './campus-executor.service.ts';
import { CampusLinkService } from './campus-link.service.ts';
import { CentralClock, centralError, postCentral } from './central-client.ts';

const INTERVAL_MS = 60_000;
const SYNC_PATH = '/api/v1/campus/sync';
// Markazdagi `sync` tana chegarasi (app.ts'da '8mb').
const MAX_BODY_BYTES = 8 * 1024 * 1024;

// Kampus → markaz: ishga tushganda va har 60 s snapshot + audit partiyasi + amal natijalari; javobdagi amallar
// shu tick'da bajariladi, natijasi keyingisida ketadi. Xato faqat central_link.last_error va
// log'ga yoziladi (maxfiy kalitsiz), keyingi tick qayta urinadi; boshqa workerlar bundan bexabar.
@Injectable()
export class CampusSyncWorker implements OnApplicationBootstrap, OnModuleDestroy {
  readonly #log = new Logger('CampusSyncWorker');
  #timer: NodeJS.Timeout | undefined;
  #running = false;

  constructor(
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(CLOCK) private readonly now: Clock,
    @Inject(WORKERS_ENABLED) private readonly enabled: boolean,
    @Inject(CampusLinkService) private readonly links: CampusLinkService,
    @Inject(CampusExecutor) private readonly executor: CampusExecutor,
    @Inject(CentralClock) private readonly clock: CentralClock,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.enabled || !this.config.campus) return;
    void this.#safeTick();
    this.#timer = setInterval(() => void this.#safeTick(), INTERVAL_MS);
  }

  onModuleDestroy(): void {
    clearInterval(this.#timer);
  }

  // Bog' va kalit har tick'da o'qiladi: campus-join API ishlab turganda bajarilishi mumkin.
  async tick(now: number): Promise<'ok' | 'failed' | 'disabled'> {
    const campus = this.config.campus;
    const link = campus ? await this.links.current() : null;
    if (!campus || !link) return 'disabled';
    try {
      const key = createPrivateKey(readFileSync(campus.keyFile));
      await this.links.ensureServiceUser(link);
      await this.executor.refresh(now);
      const actionResults = await this.executor.unreported();
      const { snapshot, notes } = await this.links.buildSnapshot(now);
      const { audit, invalid } = await this.links.auditBatch();
      if (invalid) notes.push(`${invalid} invalid audit rows pending`);
      const payload = { snapshot, audit, actionResults };
      // Markazning sababsiz 400'i o'rniga: shartnomaga mos kelmagan joy last_error'da ko'rinadi.
      const checked = campusSyncSchema.safeParse(payload);
      if (!checked.success) {
        const issue = checked.error.issues[0];
        throw new Error(`sync body does not match the contract at ${issue?.path.join('.')}: ${issue?.message}`);
      }
      let json = JSON.stringify(payload);
      // Tana chegaraga sig'guncha audit partiyasi kichrayadi; kursor faqat yuborilgan qismdan olinadi.
      while (Buffer.byteLength(json) > MAX_BODY_BYTES && payload.audit.length > 0) {
        payload.audit = payload.audit.slice(0, payload.audit.length >> 1);
        json = JSON.stringify(payload);
      }
      if (Buffer.byteLength(json) > MAX_BODY_BYTES) throw new Error('snapshot is larger than 8 MiB');
      // Vaqt yuborish oldidan olinadi (snapshot yig'ish tick boshidagi `now`ni ±30 s oynadan chiqarib yubormasin);
      // paket yuklash bilan bitta hisoblagich va navbat.
      const res = await this.clock.signed((timestamp) =>
        postCentral(campus, SYNC_PATH, json, { hubId: link.hubId, key, timestamp }),
      );
      const answer = campusSyncResultSchema.safeParse(res.json);
      if (res.status !== 200 || !answer.success) throw centralError(res);
      if (payload.audit.at(-1)?.id !== answer.data.auditCursor?.id) throw new Error('unexpected audit acknowledgement');
      await this.links.synced(link.hubId, now, payload.audit, notes.length > 0 ? notes.join('; ') : null);
      await this.executor.reported(actionResults, now);
      // Har amal alohida: bittasining xatosi (masalan DB) boshqasini to'smaydi; receipt'siz amalni markaz qayta yuboradi.
      for (const action of answer.data.actions) {
        await this.executor.run(action, this.now()).catch((err: unknown) => {
          this.#log.warn(`Campus action ${action.id} failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      return 'ok';
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.links.failed(message);
      this.#log.warn(`Campus sync failed: ${message}`);
      return 'failed';
    }
  }

  async #safeTick(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      await this.tick(this.now());
    } catch (err) {
      this.#log.warn(`Campus sync tick failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.#running = false;
    }
  }
}
