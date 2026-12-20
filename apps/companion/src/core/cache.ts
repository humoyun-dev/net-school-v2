import { DatabaseSync } from 'node:sqlite';
import { deviceBaselineSchema } from '@netschool/contracts';
import { z } from 'zod';
import type { CachedBaseline } from './policy-sync.ts';

// Qurilmadagi per-user holat: bajarilgan buyruqlar (takroriy yetkazishni qayta bajarmaslik) va overlay lease.
// Kadrlar va matnlar bu yerga yozilmaydi.
export interface PersistedOverlay {
  lessonId: string;
  locked: boolean;
  sequence: string | null;
  message: string | null;
  bootTimeMs: number;
  deadlineUptimeMs: number;
}

// Bloklash siyosati o'zgartirgan reestr qiymatlarining oldingi holati (null — qiymat yo'q edi). Qayta ishga tushganda
// bloklash faol bo'lmasa shu jurnal bo'yicha hammasi qaytariladi.
export interface PersistedPolicyEntry {
  key: string;
  name: string;
  previous: number | null;
}

export type CommandOutcome =
  | { status: 'succeeded' }
  | { status: 'failed'; reason: 'unsupported' | 'permission_required' | 'error' };

const MAX_OUTCOMES = 1_000;
const OUTCOME_TTL_MS = 24 * 60 * 60 * 1000;

const overlaySchema = z.strictObject({
  lessonId: z.string(),
  locked: z.boolean(),
  sequence: z.string().nullable(),
  message: z.string().nullable(),
  bootTimeMs: z.number(),
  deadlineUptimeMs: z.number(),
});

const policyJournalSchema = z.array(
  z.strictObject({ key: z.string(), name: z.string(), previous: z.number().int().nullable() }),
);

const outcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('succeeded') }),
  z.strictObject({ status: z.literal('failed'), reason: z.enum(['unsupported', 'permission_required', 'error']) }),
]);

export class StateCache {
  readonly #db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  static open(file: string): StateCache {
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS outcomes (
        command_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        reason TEXT,
        at INTEGER NOT NULL,
        pending INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS outcomes_by_time ON outcomes (at);
      CREATE TABLE IF NOT EXISTS overlay (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS policy_baseline (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS policy_journal (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        json TEXT NOT NULL
      );
      DROP TABLE IF EXISTS recording_directive;
    `);
    // Eski kesh qabul tasdig'ini saqlamagan: natijalarni bir marta qayta yuborish idempotent.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('outcomes') WHERE name = 'pending'").get()) {
      db.exec('ALTER TABLE outcomes ADD COLUMN pending INTEGER NOT NULL DEFAULT 1');
    }
    return new StateCache(db);
  }

  outcomeOf(commandId: string): CommandOutcome | null {
    const row = this.#db.prepare('SELECT status, reason FROM outcomes WHERE command_id = ?').get(commandId);
    if (!row) return null;
    const parsed = outcomeSchema.safeParse(row.status === 'failed' ? row : { status: row.status });
    return parsed.success ? parsed.data : null;
  }

  pendingReceiptIds(): string[] {
    return this.#db
      .prepare('SELECT command_id FROM outcomes WHERE pending = 1 ORDER BY at, rowid LIMIT 32')
      .all()
      .map((row) => String(row.command_id));
  }

  settleReceipt(commandId: string, at: number): void {
    this.#db.prepare('UPDATE outcomes SET pending = 0 WHERE command_id = ?').run(commandId);
    this.#db.prepare('DELETE FROM outcomes WHERE pending = 0 AND at < ?').run(at - OUTCOME_TTL_MS);
    this.#db
      .prepare(
        'DELETE FROM outcomes WHERE pending = 0 AND command_id NOT IN (SELECT command_id FROM outcomes WHERE pending = 0 ORDER BY at DESC, rowid DESC LIMIT ?)',
      )
      .run(MAX_OUTCOMES);
  }

  // Yuborilmagan natija tasdiqqacha qoladi; qolganlari 24 soat va 1000 ta bilan cheklangan.
  recordOutcome(commandId: string, outcome: CommandOutcome, at: number): void {
    this.#db
      .prepare('INSERT OR REPLACE INTO outcomes (command_id, status, reason, at) VALUES (?, ?, ?, ?)')
      .run(commandId, outcome.status, outcome.status === 'failed' ? outcome.reason : null, at);
  }

  saveOverlay(state: PersistedOverlay | null): void {
    if (state === null) this.#db.exec('DELETE FROM overlay');
    else this.#db.prepare('INSERT OR REPLACE INTO overlay (id, json) VALUES (1, ?)').run(JSON.stringify(state));
  }

  // Buzilgan qator "overlay yo'q" deb o'qiladi: noma'lum holat qulfni ushlab turmaydi.
  loadOverlay(): PersistedOverlay | null {
    const row = this.#db.prepare('SELECT json FROM overlay WHERE id = 1').get();
    if (!row) return null;
    try {
      const parsed = overlaySchema.safeParse(JSON.parse(String(row.json)));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  savePolicyJournal(entries: readonly PersistedPolicyEntry[] | null): void {
    if (entries === null) this.#db.exec('DELETE FROM policy_journal');
    else
      this.#db.prepare('INSERT OR REPLACE INTO policy_journal (id, json) VALUES (1, ?)').run(JSON.stringify(entries));
  }

  // Buzilgan jurnal "yo'q" deb o'qilmaydi: qaytarish mumkin bo'lmagan holatni jimgina yo'qotmaslik uchun xato beradi.
  loadPolicyJournal(): PersistedPolicyEntry[] | null {
    const row = this.#db.prepare('SELECT json FROM policy_journal WHERE id = 1').get();
    if (!row) return null;
    return policyJournalSchema.parse(JSON.parse(String(row.json)));
  }

  // P2c: oxirgi bazaviy siyosat (oflayn ham amalda qoladi). Buzilgan qator — "yo'q" (hub'dan qayta olinadi).
  saveBaseline(baseline: CachedBaseline): void {
    this.#db.prepare('INSERT OR REPLACE INTO policy_baseline (id, json) VALUES (1, ?)').run(JSON.stringify(baseline));
  }

  loadBaseline(): CachedBaseline | null {
    const row = this.#db.prepare('SELECT json FROM policy_baseline WHERE id = 1').get();
    if (!row) return null;
    try {
      const parsed = deviceBaselineSchema.safeParse(JSON.parse(String(row.json)));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  close(): void {
    this.#db.close();
  }
}
