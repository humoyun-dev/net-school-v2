import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { StateCache } from '../src/core/cache.ts';
import { createClock } from '../src/core/clock.ts';
import { CommandProcessor, type CommandUi } from '../src/core/commands.ts';
import { HubError } from '../src/core/hub-client.ts';
import { OverlayController } from '../src/core/overlay.ts';

const LESSON = '7d1f2a40-3c55-4b8e-9a61-0f2e8c4d5b6a';
const DEVICE = '1c2d3e4f-5a6b-4c7d-8e9f-a0b1c2d3e4f5';
const NOW = Date.parse('2026-11-02T08:00:00.000Z');
let counter = 0;

function command(type: string, sequence: string, payload: Record<string, unknown> = {}) {
  counter++;
  return {
    commandId: `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`,
    sequence,
    targetDeviceId: DEVICE,
    lessonId: LESSON,
    issuedAt: '2026-11-02T08:00:00.000Z',
    expiresAt: '2026-11-02T08:01:00.000Z',
    type,
    payload,
  };
}

interface Receipt {
  id: string;
  body: Record<string, unknown>;
}

function setup(
  failures: { path: RegExp; times: number; error: HubError }[] = [],
  receive?: (payload: unknown) => Promise<string>,
  show?: CommandUi['showMessage'],
) {
  const receipts: Receipt[] = [];
  const attempts: string[] = [];
  const hub = {
    json: async (method: string, path: string, body: unknown) => {
      attempts.push(`${method} ${path}`);
      for (const f of failures) {
        if (f.path.test(path) && f.times > 0) {
          f.times--;
          throw f.error;
        }
      }
      const id = path.split('/').at(-2) ?? '';
      receipts.push({ id, body: body as Record<string, unknown> });
      return undefined as never;
    },
  };
  const cache = StateCache.open(':memory:');
  const clock = createClock({ perfNowMs: () => 0, uptimeSeconds: () => 5_000, wallMs: () => 1_800_000_000_000 });
  const changes: boolean[] = [];
  const overlay = new OverlayController(clock, cache, (view) => changes.push(view.locked));
  const messages: string[] = [];
  const processor = new CommandProcessor({
    hub,
    cache,
    overlay,
    ui: {
      showMessage: show ?? ((text) => messages.push(text)),
      showFile: (name) => messages.push(`file:${name}`),
      showDiskFull: () => messages.push('disk_full'),
    },
    ...(receive ? { files: { receive } } : {}),
    now: () => NOW,
    hubTimeMs: () => NOW + 0.25,
    retryDelayMs: 1,
  });
  return { processor, receipts, attempts, overlay, changes, cache, messages };
}

const statusesOf = (receipts: Receipt[], id: string) =>
  receipts
    .filter((r) => r.id === id)
    .map((r) => (r.body.status === 'failed' ? `failed:${r.body.reason}` : r.body.status));

describe('command processor', () => {
  test('a message is shown, acknowledged and then reported succeeded', async () => {
    const t = setup();
    const cmd = command('message.show', '5', { text: 'Daftarlarni oching' });
    await t.processor.handleBatch([cmd]);
    await t.processor.drainMessages();
    expect(t.messages).toEqual(['Daftarlarni oching']);
    expect(statusesOf(t.receipts, cmd.commandId)).toEqual(['acknowledged', 'succeeded']);
    expect(t.cache.outcomeOf(cmd.commandId)).toEqual({ status: 'succeeded' });
  });

  test('a pending message leaves the batch and the next poll free, and is shown only once', async () => {
    let confirm!: () => void;
    const show = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          confirm = resolve;
        }),
    );
    const t = setup([], undefined, show);
    const cmd = command('message.show', '1', { text: 'Salom' });
    await Promise.all([t.processor.handleBatch([cmd, command('overlay.lock', '2')]), t.processor.handleBatch([cmd])]);
    expect(show).toHaveBeenCalledOnce();
    expect(t.overlay.view().locked).toBe(true);
    await t.processor.handleBatch([cmd, command('overlay.unlock', '3')]);
    expect(t.overlay.view().locked).toBe(false);
    expect(statusesOf(t.receipts, cmd.commandId)).toEqual(['acknowledged']);
    expect(t.cache.outcomeOf(cmd.commandId)).toBeNull();
    confirm();
    await t.processor.drainMessages();
    expect(statusesOf(t.receipts, cmd.commandId)).toEqual(['acknowledged', 'succeeded']);
    expect(t.cache.pendingReceiptIds()).toEqual([]);
  });

  test('a presentation failure is cached and redelivered without another window', async () => {
    const show = vi.fn(async () => {
      throw new Error('closed');
    });
    const t = setup([], undefined, show);
    const cmd = command('message.show', '1', { text: 'Salom' });
    await t.processor.handleBatch([cmd]);
    await t.processor.drainMessages();
    await t.processor.handleBatch([cmd]);
    expect(show).toHaveBeenCalledOnce();
    expect(statusesOf(t.receipts, cmd.commandId)).toEqual(['acknowledged', 'failed:error', 'failed:error']);
  });

  test.each(['at ACK', 'during presentation'])(
    'shutdown %s persists the failed receipt for next startup',
    async (when) => {
      const dir = mkdtempSync(join(tmpdir(), 'ns-message-receipt-'));
      const path = join(dir, 'state.sqlite');
      let cache = StateCache.open(path);
      const cmd = command('message.show', '1', { text: 'Salom' });
      const controller = new AbortController();
      const sent: unknown[] = [];
      const show = vi.fn(
        (_text: string, signal?: AbortSignal) =>
          new Promise<void>((_ok, reject) =>
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
          ),
      );
      const hub = {
        json: async (_method: string, _path: string, body: unknown) => {
          sent.push(body);
          if (when === 'at ACK' && sent.length === 1) controller.abort();
          return undefined as never;
        },
      };
      const processor = () =>
        new CommandProcessor({
          cache,
          hub,
          ui: { showMessage: show },
          now: () => NOW,
          overlay: new OverlayController(createClock(), cache, () => {}),
        });
      try {
        const first = processor();
        await first.handleBatch([cmd], controller.signal);
        controller.abort();
        await first.drainMessages();
        expect(sent).toEqual([{ status: 'acknowledged' }]);
        cache.close();
        cache = StateCache.open(path);
        expect(cache.outcomeOf(cmd.commandId)).toEqual({ status: 'failed', reason: 'error' });
        expect(cache.pendingReceiptIds()).toEqual([cmd.commandId]);
        const restarted = processor();
        await restarted.flushReceipts();
        await restarted.flushReceipts();
        expect(cache.pendingReceiptIds()).toEqual([]);
        expect(sent).toEqual([{ status: 'acknowledged' }, { status: 'failed', reason: 'error' }]);
        expect(show).toHaveBeenCalledTimes(when === 'at ACK' ? 0 : 1);
      } finally {
        cache.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test('expired messages do not open a window and expiry while awaiting a frame aborts presentation', async () => {
    const show = vi.fn(
      (_text: string, signal?: AbortSignal) =>
        new Promise<void>((_ok, reject) =>
          signal?.addEventListener('abort', () => reject(new Error('expired')), { once: true }),
        ),
    );
    const t = setup([], undefined, show);
    const first = { ...command('message.show', '1', { text: 'x' }), expiresAt: new Date(NOW).toISOString() };
    const second = { ...command('message.show', '2', { text: 'y' }), expiresAt: new Date(NOW + 50).toISOString() };
    const missing = { ...command('message.show', '3', { text: 'z' }), expiresAt: undefined };
    const malformed = { ...command('message.show', '4', { text: 'w' }), expiresAt: '2100' };
    await t.processor.handleBatch([first, second, missing, malformed]);
    await t.processor.drainMessages();
    expect(show.mock.calls.map(([text]) => text)).toEqual(['y']);
    for (const c of [first, second, missing, malformed])
      expect(statusesOf(t.receipts, c.commandId)).toEqual(['acknowledged', 'failed:error']);
  });

  // Qayta ulanishda hub eski lock'ni ham, uni bekor qilgan unlock'ni ham bir paketda beradi.
  test('a lock cancelled by a later unlock in the same batch never shows', async () => {
    const t = setup();
    const lock = command('overlay.lock', '9', { message: 'eski' });
    const unlock = command('overlay.unlock', '10');
    await t.processor.handleBatch([unlock, lock]);
    expect(t.changes).not.toContain(true);
    expect(statusesOf(t.receipts, lock.commandId)).toEqual(['acknowledged', 'succeeded']);
    expect(statusesOf(t.receipts, unlock.commandId)).toEqual(['acknowledged', 'succeeded']);
  });

  test('a lock issued after the unlock in the same batch still locks', async () => {
    const t = setup();
    await t.processor.handleBatch([command('overlay.unlock', '9'), command('overlay.lock', '10')]);
    expect(t.overlay.view().locked).toBe(true);
  });

  test('a redelivered command is not executed twice', async () => {
    const t = setup();
    const cmd = command('message.show', '5', { text: 'Salom' });
    await t.processor.handleBatch([cmd]);
    await t.processor.drainMessages();
    await t.processor.handleBatch([cmd]);
    await t.processor.drainMessages();
    expect(t.messages).toEqual(['Salom']);
    // Ikkinchi yetkazishda faqat yakuniy receipt qayta yuboriladi (ack allaqachon berilgan).
    expect(statusesOf(t.receipts, cmd.commandId)).toEqual(['acknowledged', 'succeeded', 'succeeded']);
  });

  test('a redelivered failed command repeats its failure and does not run again', async () => {
    const t = setup();
    const cmd = command('message.show', '5', { text: '' });
    await t.processor.handleBatch([cmd]);
    await t.processor.drainMessages();
    await t.processor.handleBatch([cmd]);
    await t.processor.drainMessages();
    expect(statusesOf(t.receipts, cmd.commandId)).toEqual(['acknowledged', 'failed:error', 'failed:error']);
  });

  test('commands run in sequence order, compared as numbers', async () => {
    const t = setup();
    const ten = command('overlay.lock', '10', { message: 'ten' });
    const nine = command('overlay.lock', '9', { message: 'nine' });
    const twenty = command('overlay.unlock', '20');
    await t.processor.handleBatch([twenty, ten, nine]);
    expect(t.receipts.map((r) => `${r.id.slice(-2)}:${r.body.status}`)).toEqual(
      [nine, ten, twenty].flatMap((c) => [
        `${c.commandId.slice(-2)}:acknowledged`,
        `${c.commandId.slice(-2)}:succeeded`,
      ]),
    );
    // Satr tartibida '10' < '9' bo'lardi; son tartibida oxirgi holat unlock.
    expect(t.overlay.view()).toEqual({ locked: false, message: null, lessonId: LESSON });
  });

  test('a stale overlay command is reported succeeded without changing the overlay', async () => {
    const t = setup();
    t.overlay.applyCommand({ type: 'overlay.lock', sequence: '10', lessonId: LESSON, message: 'Diqqat' });
    const stale = command('overlay.unlock', '9');
    await t.processor.handleBatch([stale]);
    expect(statusesOf(t.receipts, stale.commandId)).toEqual(['acknowledged', 'succeeded']);
    expect(t.overlay.view()).toEqual({ locked: true, message: 'Diqqat', lessonId: LESSON });
  });

  test('a malformed payload fails with error and runs nothing', async () => {
    const t = setup();
    const noText = command('message.show', '5', {});
    const badMessage = command('overlay.lock', '6', { message: 123 });
    const extra = command('overlay.unlock', '7', { surprise: true });
    await t.processor.handleBatch([noText, badMessage, extra]);
    for (const c of [noText, badMessage, extra]) {
      expect(statusesOf(t.receipts, c.commandId), c.type).toEqual(['acknowledged', 'failed:error']);
    }
    expect(t.messages).toEqual([]);
    expect(t.overlay.view().locked).toBe(false);
  });

  test('an unknown command type is reported unsupported', async () => {
    const t = setup();
    const cmd = command('screen.capture', '5', { anything: 1 });
    await t.processor.handleBatch([cmd]);
    await t.processor.drainMessages();
    expect(statusesOf(t.receipts, cmd.commandId)).toEqual(['acknowledged', 'failed:unsupported']);
  });

  test('entries the device cannot even identify are ignored', async () => {
    const t = setup();
    await t.processor.handleBatch([null, 'x', { type: 'message.show' }, { commandId: 'nope', sequence: '1' }]);
    expect(t.attempts).toEqual([]);
  });

  test('a command the hub refuses to acknowledge is not executed', async () => {
    const t = setup([{ path: /receipt/, times: 1, error: new HubError('http', 'Conflict', 409, 'conflict') }]);
    const cmd = command('message.show', '5', { text: 'Bekor qilingan' });
    await t.processor.handleBatch([cmd]);
    await t.processor.drainMessages();
    expect(t.messages).toEqual([]);
    expect(t.cache.outcomeOf(cmd.commandId)).toBeNull();
    expect(t.attempts).toHaveLength(1); // 4xx qayta urinilmaydi
  });

  test('a lost final receipt is retried and the command is still executed once', async () => {
    const network = new HubError('network', 'down');
    const t = setup();
    const cmd = command('message.show', '5', { text: 'Salom' });
    let calls = 0;
    const hub = {
      json: async (_method: string, path: string, body: unknown) => {
        calls++;
        if (calls === 2 || calls === 3) throw network; // ack o'tdi, yakuniy receipt ikki marta yo'qoldi
        t.receipts.push({ id: path.split('/').at(-2) ?? '', body: body as Record<string, unknown> });
        return undefined as never;
      },
    };
    const processor = new CommandProcessor({
      hub,
      cache: t.cache,
      overlay: t.overlay,
      ui: { showMessage: (text: string) => t.messages.push(text) },
      now: () => 1,
      retryDelayMs: 1,
    });
    await processor.handleBatch([cmd]);
    await processor.drainMessages();
    expect(t.messages).toEqual(['Salom']);
    expect(statusesOf(t.receipts, cmd.commandId)).toEqual(['acknowledged', 'succeeded']);
    expect(calls).toBe(4);
  });

  test('an acknowledgement that cannot be delivered leaves the command for redelivery', async () => {
    const network = new HubError('network', 'down');
    const t = setup([{ path: /receipt/, times: 99, error: network }]);
    const cmd = command('message.show', '5', { text: 'Salom' });
    await expect(t.processor.handleBatch([cmd])).rejects.toBe(network);
    expect(t.messages).toEqual([]);
    expect(t.cache.outcomeOf(cmd.commandId)).toBeNull();
  });
});

describe('file delivery', () => {
  const settle = () => new Promise((r) => setTimeout(r, 20));

  // Katta fayl yuklanayotganda dars buyruqlari (bloklash, xabar) kutmasligi kerak.
  test('runs in the background and is not started twice', async () => {
    let finish: (name: string) => void = () => {};
    let calls = 0;
    const { processor, receipts, messages } = setup([], () => {
      calls++;
      return new Promise<string>((resolve) => {
        finish = resolve;
      });
    });
    const file = command('file.deliver', '1', { fileId: 'x' });
    await processor.handleBatch([file, command('message.show', '2', { text: 'keyingisi' })]);
    expect(messages).toEqual(['keyingisi']);
    expect(statusesOf(receipts, file.commandId)).toEqual(['acknowledged']);
    await processor.handleBatch([file]);
    expect(calls).toBe(1);
    finish('Vazifa.docx');
    await settle();
    expect(messages).toContain('file:Vazifa.docx');
    expect(statusesOf(receipts, file.commandId).at(-1)).toBe('succeeded');
    await processor.handleBatch([file]);
    expect(calls).toBe(1);
  });

  // Tarmoq uzilishi yakuniy emas: hub buyruqni qayta beradi va yuklash takrorlanadi.
  test('a network failure is retried on redelivery, not reported as failed', async () => {
    let calls = 0;
    const { processor, receipts } = setup([], async () => {
      if (++calls === 1) throw new HubError('network', 'down');
      return 'a.txt';
    });
    const file = command('file.deliver', '1', { fileId: 'x' });
    await processor.handleBatch([file]);
    await settle();
    expect(statusesOf(receipts, file.commandId)).toEqual(['acknowledged']);
    await processor.handleBatch([file]);
    await settle();
    expect(calls).toBe(2);
    expect(statusesOf(receipts, file.commandId).at(-1)).toBe('succeeded');
  });

  test('a full disk is reported once and does not request redelivery', async () => {
    const { processor, receipts, messages } = setup([], async () => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    const file = command('file.deliver', '1');
    await processor.handleBatch([file]);
    await expect.poll(() => statusesOf(receipts, file.commandId)).toEqual(['acknowledged', 'failed:error']);
    await processor.handleBatch([file]);
    expect(messages).toEqual(['disk_full']);
    expect(statusesOf(receipts, file.commandId)).toEqual(['acknowledged', 'failed:error', 'failed:error']);
  });

  test('a failed download is reported', async () => {
    const { processor, receipts } = setup([], async () => {
      throw new Error('checksum');
    });
    const file = command('file.deliver', '1', { fileId: 'x' });
    await processor.handleBatch([file]);
    await settle();
    expect(statusesOf(receipts, file.commandId)).toEqual(['acknowledged', 'failed:error']);
  });

  test('a Companion without file support says so', async () => {
    const { processor, receipts } = setup();
    const file = command('file.deliver', '1', {});
    await processor.handleBatch([file]);
    expect(statusesOf(receipts, file.commandId)).toEqual(['acknowledged', 'failed:unsupported']);
  });
});
