import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrowserWindow } from 'electron';
import { afterEach, expect, test, vi } from 'vitest';
import { presentMessage } from '../src/main/message-presentation.ts';

const root = resolve('renderer');
const page = pathToFileURL(resolve(root, 'message.html')).href;
const message = { id: '951703e5-9b47-454c-b41f-01a5a1d0551b', text: 'Salom' };
function fixture(hidden = false) {
  const frame = { url: page };
  const ipc = new EventEmitter();
  const contents = Object.assign(new EventEmitter(), { ipc, mainFrame: frame, send: vi.fn() });
  let loaded!: () => void;
  let failed!: (e: Error) => void;
  const win = Object.assign(new EventEmitter(), {
    webContents: contents,
    loadFile: () =>
      new Promise<void>((ok, no) => {
        loaded = ok;
        failed = no;
      }),
    show: vi.fn(),
    isVisible: vi.fn(() => !hidden),
    isMinimized: () => false,
  });
  const result = presentMessage(win as unknown as BrowserWindow, root, message, hidden);
  const report = (id: string, senderFrame: object, sender: object = contents) =>
    ipc.emit('message:presented', { sender, senderFrame }, id);
  return { win, loaded, failed, contents, ipc, frame, report, result };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test.each([false, true])(
  'load and readiness gate dispatch; only the correlated frame confirms (hidden=%s)',
  async (hidden) => {
    const t = fixture(hidden);
    if (hidden) t.win.emit('ready-to-show');
    else t.loaded();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(t.contents.send).not.toHaveBeenCalled();
    if (hidden) t.loaded();
    else t.win.emit('ready-to-show');
    await vi.waitFor(() => expect(t.contents.send).toHaveBeenCalledWith('message:show', message));
    expect(t.win.show).toHaveBeenCalledTimes(hidden ? 0 : 1);
    let done = false;
    void t.result.then(() => {
      done = true;
    });
    t.report('other', t.frame);
    t.report(message.id, { url: page });
    t.report(message.id, t.frame, {});
    t.frame.url = 'file:///other.html';
    t.report(message.id, t.frame);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(done).toBe(false);
    t.frame.url = page;
    t.report(message.id, t.frame);
    await t.result;
    expect(t.ipc.listenerCount('message:presented')).toBe(0);
    expect(t.win.listenerCount('closed')).toBe(0);
  },
);

test.each(['load failure', 'closed', 'destroyed', 'render-process-gone', 'hidden before report', 'timeout'])(
  'presentation fails on %s and ignores late signals',
  async (reason) => {
    const timeout = new AbortController();
    const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    const t = fixture();
    const failure = expect(t.result).rejects.toThrow();
    expect(deadline).toHaveBeenCalledWith(10_000);
    t.win.emit('ready-to-show');
    if (reason === 'load failure') t.failed(new Error('load'));
    else if (reason === 'timeout') timeout.abort();
    else {
      t.loaded();
      await vi.waitFor(() => expect(t.contents.send).toHaveBeenCalledOnce());
      if (reason === 'closed') t.win.emit('closed');
      else if (reason === 'hidden before report') {
        t.win.isVisible.mockReturnValue(false);
        t.report(message.id, t.frame);
      } else t.contents.emit(reason);
    }
    await failure;
    t.loaded();
    t.report(message.id, t.frame);
    expect(t.ipc.listenerCount('message:presented')).toBe(0);
  },
);

test('the renderer confirms only after the literal text DOM and two animation callbacks', async () => {
  const frames: (() => void)[] = [];
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => frames.push(cb));
  const replaceChildren = vi.fn();
  vi.stubGlobal('document', {
    getElementById: () => ({ replaceChildren }),
    createElement: () => ({ textContent: '', addEventListener: vi.fn() }),
  });
  const onMessage = vi.fn();
  vi.stubGlobal('window', {
    netschool: { onMessage, strings: async () => ({ messageTitle: 'Xabar', messageOk: 'OK' }) },
  });
  await import('../src/renderer/message.ts');
  const presented = vi.fn();
  const text = 'A < B & C';
  onMessage.mock.calls[0]?.[0]({ id: message.id, text }, presented);
  expect(replaceChildren.mock.calls[0]?.[1].textContent).toBe(text);
  expect(presented).not.toHaveBeenCalled();
  frames.shift()?.();
  expect(presented).not.toHaveBeenCalled();
  frames.shift()?.();
  expect(presented).toHaveBeenCalledOnce();
});
