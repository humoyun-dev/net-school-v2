import { z } from 'zod';
import type { CommandOutcome, StateCache } from './cache.ts';
import { type HubClient, HubError } from './hub-client.ts';
import type { OverlayController } from './overlay.ts';

export interface CommandUi {
  // Electron kadr tasdig'ini kutadi. Xotiradagi sinov ko'rsatkichi sinxron ishlashi ham mumkin.
  showMessage: ((text: string, signal?: AbortSignal) => Promise<void>) | ((text: string, signal?: AbortSignal) => void);
  // P2b: o'qituvchi yuborgan fayl saqlandi.
  showFile?(name: string): void;
  showDiskFull?(): void;
}

// Noma'lum `type` ham o'qiladi: yangi hub eski Companion'ga yangi buyruq yuborsa `unsupported` deb javob beriladi.
const commandSchema = z.object({
  commandId: z.uuid(),
  sequence: z.string().regex(/^\d{1,30}$/),
  lessonId: z.uuid(),
  type: z.string(),
  expiresAt: z.iso.datetime({ offset: true }).optional().catch(undefined),
  payload: z.record(z.string(), z.unknown()),
});
type Command = z.infer<typeof commandSchema>;

const messagePayload = z.strictObject({ text: z.string().min(1).max(500) });
const lockPayload = z.strictObject({ message: z.string().max(200).optional() });
const unlockPayload = z.strictObject({});

const ERROR: CommandOutcome = { status: 'failed', reason: 'error' };
const RECEIPT_ATTEMPTS = 3;

type Receipt = { status: 'acknowledged' } | { status: 'succeeded' } | { status: 'failed'; reason: string };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Hub buyruqlarini bajaradi (at-least-once yetkazish): bajarilgan buyruq qayta bajarilmaydi, faqat natijasi qayta yuboriladi.
export class CommandProcessor {
  readonly #hub: Pick<HubClient, 'json'>;
  readonly #cache: StateCache;
  readonly #overlay: OverlayController;
  readonly #ui: CommandUi;
  readonly #now: () => number;
  readonly #hubTimeMs: () => number;
  readonly #retryDelayMs: number;
  readonly #files: { receive(payload: unknown): Promise<string> } | null;
  // Hozir yuklanayotgan fayl buyruqlari: qayta yetkazilsa ikkinchi marta boshlanmaydi.
  readonly #downloading = new Set<string>();
  readonly #presenting = new Map<string, Promise<void>>();

  constructor(deps: {
    hub: Pick<HubClient, 'json'>;
    cache: StateCache;
    overlay: OverlayController;
    ui: CommandUi;
    files?: { receive(payload: unknown): Promise<string> };
    now?: () => number;
    hubTimeMs?: () => number;
    retryDelayMs?: number;
  }) {
    this.#hub = deps.hub;
    this.#cache = deps.cache;
    this.#overlay = deps.overlay;
    this.#ui = deps.ui;
    this.#files = deps.files ?? null;
    this.#now = deps.now ?? Date.now;
    this.#hubTimeMs = deps.hubTimeMs ?? this.#now;
    this.#retryDelayMs = deps.retryDelayMs ?? 250;
  }

  // `sequence` bo'yicha o'sish tartibida (son sifatida: '9' < '10'). Tarmoq xatosi qolganlarini to'xtatadi — ular qayta yetkaziladi.
  async handleBatch(batch: readonly unknown[], signal?: AbortSignal): Promise<void> {
    const commands = batch.flatMap((raw) => {
      const parsed = commandSchema.safeParse(raw);
      return parsed.success ? [parsed.data] : [];
    });
    commands.sort((a, b) => {
      const diff = BigInt(a.sequence) - BigInt(b.sequence);
      return diff < 0n ? -1 : diff > 0n ? 1 : 0;
    });
    // Shu paketdagi keyingi unlock bekor qilgan lock qo'llanmaydi: aks holda ular orasidagi receipt'lar davomida eskirgan
    // lock ekranga chiqardi (qayta ulanishda buyruqlar birinchi heartbeat'dan oldin kelishi mumkin).
    const lastUnlock = commands.findLastIndex(
      (c) => c.type === 'overlay.unlock' && unlockPayload.safeParse(c.payload).success,
    );
    for (const [index, command] of commands.entries()) {
      if (signal?.aborted) return;
      await this.#handle(command, index < lastUnlock, signal);
    }
  }

  async flushReceipts(signal?: AbortSignal): Promise<void> {
    for (const id of this.#cache.pendingReceiptIds()) {
      if (signal?.aborted) return;
      if (this.#presenting.has(id)) continue;
      const outcome = this.#cache.outcomeOf(id);
      if (outcome) await this.#sendFinal(id, outcome, signal);
      else this.#cache.settleReceipt(id, this.#now());
    }
  }

  // Agent pull siklini to'xtatganidan keyin SQLite yopilishidan oldin chaqiriladi.
  async drainMessages(): Promise<void> {
    await Promise.allSettled(this.#presenting.values());
  }

  async #sendFinal(id: string, outcome: CommandOutcome, signal?: AbortSignal): Promise<void> {
    await this.#send(id, receiptOf(outcome), signal);
    this.#cache.settleReceipt(id, this.#now());
  }

  async #handle(command: Command, unlockedLater: boolean, signal?: AbortSignal): Promise<void> {
    if (this.#presenting.has(command.commandId)) return;
    const stored = this.#cache.outcomeOf(command.commandId);
    if (stored) {
      await this.#sendFinal(command.commandId, stored, signal);
      return;
    }
    if (this.#downloading.has(command.commandId)) return;
    // Ack avval: hub qabul qilmasa (masalan bekor qilingan) buyruq bajarilmaydi.
    const ack = this.#send(command.commandId, { status: 'acknowledged' }, signal);
    if (command.type === 'message.show') {
      // Ack ham kutilayotgan vaqtda takroriy oyna ochilmasin. Kadrni kutish navbatdagi
      // unlock, boshqa buyruq yoki keyingi pull so'rovini ushlab turmaydi.
      const task = ack
        .then(async (accepted) => {
          if (accepted === 'ok') await this.#present(command, signal);
        })
        .finally(() => this.#presenting.delete(command.commandId));
      this.#presenting.set(command.commandId, task);
      // Ack xatosi pastdagi await orqali qaytadi. Yakuniy receipt keshda qayta yuborish uchun qoladi.
      void task.catch(() => {});
      await ack;
      return;
    }
    if ((await ack) === 'refused') return;
    if (command.type === 'file.deliver' && this.#files) {
      // Fonda: katta fayl yuklanayotganda keyingi buyruqlar (bloklash) kutmaydi.
      void this.#deliver(command, this.#files);
      return;
    }
    const outcome = this.#execute(command, unlockedLater);
    this.#cache.recordOutcome(command.commandId, outcome, this.#now());
    await this.#sendFinal(command.commandId, outcome, signal);
  }

  async #deliver(command: Command, files: { receive(payload: unknown): Promise<string> }): Promise<void> {
    this.#downloading.add(command.commandId);
    try {
      let outcome: CommandOutcome = { status: 'succeeded' };
      try {
        const name = await files.receive(command.payload);
        this.#ui.showFile?.(name);
      } catch (err) {
        // Vaqtinchalik xato: natija yozilmaydi, hub buyruqni bir daqiqadan keyin qayta beradi.
        if (transient(err)) return;
        outcome = ERROR;
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOSPC' || code === 'EDQUOT') this.#ui.showDiskFull?.();
      }
      this.#cache.recordOutcome(command.commandId, outcome, this.#now());
      // Tarmoq uzilsa yakuniy natija keshdagi navbatda qoladi.
      await this.#sendFinal(command.commandId, outcome).catch(() => undefined);
    } finally {
      this.#downloading.delete(command.commandId);
    }
  }

  async #present(command: Command, signal?: AbortSignal): Promise<void> {
    const payload = messagePayload.safeParse(command.payload);
    const expires = command.expiresAt ? Date.parse(command.expiresAt) : Number.NaN;
    const remaining = Math.floor(expires - this.#hubTimeMs());
    let outcome = ERROR;
    if (!signal?.aborted && payload.success && remaining > 0) {
      const ttl = AbortSignal.timeout(Math.min(remaining, 2_147_483_647));
      const until = signal ? AbortSignal.any([signal, ttl]) : ttl;
      try {
        await this.#ui.showMessage(payload.data.text, until);
        if (!until.aborted && this.#hubTimeMs() < expires) outcome = { status: 'succeeded' };
      } catch {
        // Oyna erta yopilsa yoki chizish tasdig'i kelmasa, failed/error saqlanadi.
      }
    }
    // Hub ACK olgan xabarni qayta bermaydi. Chiqishda ham natija SQLite'da qoladi;
    // keyingi ishga tushishda flushReceipts faqat shu natijani yuboradi.
    this.#cache.recordOutcome(command.commandId, outcome, this.#now());
    if (!signal?.aborted) await this.#sendFinal(command.commandId, outcome, signal);
  }

  #execute(command: Command, unlockedLater: boolean): CommandOutcome {
    try {
      switch (command.type) {
        case 'overlay.lock': {
          const payload = lockPayload.safeParse(command.payload);
          if (!payload.success) return ERROR;
          // Eskirgan overlay buyrug'i ham `succeeded` (qurilma yangiroq holatga o'tadi).
          if (!unlockedLater) this.#applyOverlay(command, payload.data.message);
          return { status: 'succeeded' };
        }
        case 'overlay.unlock': {
          if (!unlockPayload.safeParse(command.payload).success) return ERROR;
          this.#applyOverlay(command);
          return { status: 'succeeded' };
        }
        default:
          return { status: 'failed', reason: 'unsupported' };
      }
    } catch {
      return ERROR;
    }
  }

  // `stale` ham muvaffaqiyat: qurilma allaqachon yangiroq holatda.
  #applyOverlay(command: Command, message?: string): void {
    this.#overlay.applyCommand({
      type: command.type as 'overlay.lock' | 'overlay.unlock',
      sequence: command.sequence,
      lessonId: command.lessonId,
      ...(message ? { message } : {}),
    });
  }

  // Terminal rad javobidan keyin qayta urinilmaydi. Vaqtinchalik xatoda ack yoki natija keyinroq yuboriladi.
  async #send(commandId: string, receipt: Receipt, signal?: AbortSignal): Promise<'ok' | 'refused'> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.#hub.json('POST', `/api/v1/device/commands/${commandId}/receipt`, receipt, null, { signal });
        return 'ok';
      } catch (err) {
        if (err instanceof HubError && err.kind === 'http' && !transient(err)) return 'refused';
        if (attempt >= RECEIPT_ATTEMPTS || signal?.aborted) throw err;
        await sleep(this.#retryDelayMs * 2 ** (attempt - 1));
      }
    }
  }
}

function receiptOf(outcome: CommandOutcome): Receipt {
  return outcome.status === 'succeeded' ? { status: 'succeeded' } : { status: 'failed', reason: outcome.reason };
}

const transient = (err: unknown) =>
  err instanceof HubError &&
  (err.kind !== 'http' || [401, 408, 425, 429].includes(err.status ?? 0) || (err.status ?? 0) >= 500);
