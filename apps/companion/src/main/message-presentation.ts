import { on, once } from 'node:events';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrowserWindow, IpcMainEvent } from 'electron';

// Faqat shu oynaga yetkazilgan xabarning chizish tasdig'i kutiladi.
export async function presentMessage(
  win: BrowserWindow,
  rendererDir: string,
  message: { id: string; text: string },
  hidden: boolean,
  cancelled?: AbortSignal,
): Promise<void> {
  const contents = win.webContents;
  const page = join(rendererDir, 'message.html');
  const url = pathToFileURL(page).href;
  const lifetime = new AbortController();
  const stop = () => lifetime.abort();
  const loadFailed = (
    _event: Electron.Event,
    _code: number,
    _description: string,
    _url: string,
    isMainFrame: boolean,
  ) => {
    if (isMainFrame) stop();
  };
  const signals = [lifetime.signal, AbortSignal.timeout(10_000)];
  if (cancelled) signals.push(cancelled);
  const signal = AbortSignal.any(signals);
  win.once('closed', stop);
  contents.once('destroyed', stop);
  contents.once('render-process-gone', stop);
  contents.on('did-fail-load', loadFailed);
  try {
    signal.throwIfAborted();
    const interrupted = once(signal, 'abort', { signal: lifetime.signal }).then(() => signal.throwIfAborted());
    const ready = once(win, 'ready-to-show', { signal });
    await Promise.race([Promise.all([ready, win.loadFile(page)]), interrupted]);
    signal.throwIfAborted();

    // Yashirin e2e ham haqiqiy sahifa, ready-to-show va kadr tasdig'ini kutadi.
    if (!hidden) win.show();
    const frame = contents.mainFrame;
    const reports = on(contents.ipc, 'message:presented', { signal });
    try {
      contents.send('message:show', message);
      for await (const [event, id] of reports as AsyncIterable<[IpcMainEvent, unknown]>) {
        signal.throwIfAborted();
        if (
          id !== message.id ||
          event.sender !== contents ||
          event.senderFrame !== frame ||
          contents.mainFrame !== frame ||
          frame.url !== url
        )
          continue;
        if (!hidden && (!win.isVisible() || win.isMinimized())) throw new Error("Xabar oynasi ko'rinmayapti");
        return;
      }
      throw new Error("Xabar tasdig'i kelmadi");
    } finally {
      await reports.return?.();
    }
  } finally {
    stop();
    win.off('closed', stop);
    contents.off('destroyed', stop);
    contents.off('render-process-gone', stop);
    contents.off('did-fail-load', loadFailed);
  }
}
