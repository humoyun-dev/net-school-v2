// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ShowControl } from '../src/classroom/show-control.tsx';
import { id, orgAdmin, renderPage } from './support/admin.tsx';

afterEach(() => {
  cleanup();
  delete window.netschoolDesktop;
});

const LESSON = id(21);
const access = { showId: id(42), url: 'wss://hub', token: 't', role: 'publish' };

function screenStream() {
  const track = { stop: vi.fn(), onended: null as null | (() => void) };
  const capture = vi.fn(async () => ({ getVideoTracks: () => [track] }) as unknown as MediaStream);
  return { track, capture };
}

describe('show my screen', () => {
  test('is hidden when the hub has no media server', async () => {
    const { gets, container } = renderPage(<ShowControl lessonId={LESSON} />, orgAdmin, {
      get: () => ({ enabled: false }),
    });
    await waitFor(() => expect(gets).toEqual(['/api/v1/media']));
    expect(container.textContent).toBe('');
  });

  test('captures the screen, publishes it and stops', async () => {
    const timer = vi.spyOn(globalThis, 'setInterval');
    const { track, capture } = screenStream();
    const close = vi.fn(async () => {});
    const publish = vi.fn(async () => ({ close }));
    const { sent } = renderPage(<ShowControl lessonId={LESSON} capture={capture} publish={publish} />, orgAdmin, {
      get: () => ({ enabled: true }),
      send: () => access,
    });
    fireEvent.click(await screen.findByRole('button', { name: "Ekranni ko'rsatish" }));
    const stop = await screen.findByRole('button', { name: "Ko'rsatishni to'xtatish" });
    const renew = timer.mock.calls.find(([, delay]) => delay === 10_000)?.[0];
    timer.mockRestore();
    if (typeof renew === 'function') renew();
    fireEvent.click(stop);
    expect(publish).toHaveBeenCalledWith(access, track, expect.any(Function));
    await waitFor(() => expect(sent.map((s) => s.method)).toEqual(['POST', 'POST', 'DELETE']));
    expect(sent[0]?.path).toBe(`/api/v1/lessons/${LESSON}/show`);
    expect(track.stop).toHaveBeenCalled();
    expect(sent[1]?.path).toBe(`/api/v1/lessons/${LESSON}/show/renew?showId=${access.showId}`);
    expect(sent.at(-1)?.path).toBe(`/api/v1/lessons/${LESSON}/show?showId=${access.showId}`);
    expect(close).toHaveBeenCalled();
  });

  test('a cancelled screen picker starts nothing', async () => {
    const { sent } = renderPage(
      <ShowControl
        lessonId={LESSON}
        capture={async () => {
          throw new DOMException('no', 'NotAllowedError');
        }}
      />,
      orgAdmin,
      { get: () => ({ enabled: true }) },
    );
    const button = await screen.findByRole('button', { name: "Ekranni ko'rsatish" });
    fireEvent.click(button);
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    expect(sent).toEqual([]);
  });

  test('a failed connection ends the show on the hub and says so', async () => {
    const { track, capture } = screenStream();
    const { sent } = renderPage(
      <ShowControl
        lessonId={LESSON}
        capture={capture}
        publish={async () => {
          throw new Error('no media');
        }}
      />,
      orgAdmin,
      { get: () => ({ enabled: true }), send: () => access },
    );
    fireEvent.click(await screen.findByRole('button', { name: "Ekranni ko'rsatish" }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(sent.map((s) => s.method)).toEqual(['POST', 'DELETE']);
    expect(track.stop).toHaveBeenCalled();
  });

  // Brauzerning o'z "ulashishni to'xtatish" tugmasi.
  test('stopping from the browser bar stops the show', async () => {
    const { track, capture } = screenStream();
    const { sent } = renderPage(
      <ShowControl lessonId={LESSON} capture={capture} publish={async () => ({ close: async () => {} })} />,
      orgAdmin,
      { get: () => ({ enabled: true }), send: () => access },
    );
    fireEvent.click(await screen.findByRole('button', { name: "Ekranni ko'rsatish" }));
    await screen.findByRole('button', { name: "Ko'rsatishni to'xtatish" });
    track.onended?.();
    await waitFor(() => expect(sent.map((s) => s.method)).toEqual(['POST', 'DELETE']));
  });

  test('closing or reloading the tab stops the show on the hub', async () => {
    const { capture } = screenStream();
    const { sent } = renderPage(
      <ShowControl lessonId={LESSON} capture={capture} publish={async () => ({ close: async () => {} })} />,
      orgAdmin,
      { get: () => ({ enabled: true }), send: () => access },
    );
    fireEvent.click(await screen.findByRole('button', { name: "Ekranni ko'rsatish" }));
    await screen.findByRole('button', { name: "Ko'rsatishni to'xtatish" });
    window.dispatchEvent(new Event('pagehide'));
    await waitFor(() => expect(sent.map((s) => s.method)).toEqual(['POST', 'DELETE']));
  });

  test('a lost media connection stops the show', async () => {
    const { track, capture } = screenStream();
    let drop: () => void = () => {};
    const { sent } = renderPage(
      <ShowControl
        lessonId={LESSON}
        capture={capture}
        publish={async (_a, _t, onLost) => {
          drop = onLost;
          return { close: async () => {} };
        }}
      />,
      orgAdmin,
      { get: () => ({ enabled: true }), send: () => access },
    );
    fireEvent.click(await screen.findByRole('button', { name: "Ekranni ko'rsatish" }));
    await screen.findByRole('button', { name: "Ko'rsatishni to'xtatish" });
    drop();
    await waitFor(() => expect(sent.map((s) => s.method)).toEqual(['POST', 'DELETE']));
    expect(track.stop).toHaveBeenCalled();
  });

  test('leaving while it is still connecting leaves nothing publishing', async () => {
    const { track, capture } = screenStream();
    let finish: (s: { close(): Promise<void> }) => void = () => {};
    const close = vi.fn(async () => {});
    const { sent, unmount } = renderPage(
      <ShowControl
        lessonId={LESSON}
        capture={capture}
        publish={() =>
          new Promise((resolve) => {
            finish = resolve;
          })
        }
      />,
      orgAdmin,
      { get: () => ({ enabled: true }), send: () => access },
    );
    fireEvent.click(await screen.findByRole('button', { name: "Ekranni ko'rsatish" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    unmount();
    finish({ close });
    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(track.stop).toHaveBeenCalled();
    expect(sent.map((s) => s.method)).toEqual(['POST', 'DELETE']);
  });

  describe('teacher desktop bridge', () => {
    function bridge() {
      const unsubscribe = vi.fn();
      const b = { sharing: vi.fn(), onStop: vi.fn((_cb: () => void) => unsubscribe) };
      window.netschoolDesktop = b;
      return { b, unsubscribe };
    }
    const render = () => {
      const { track, capture } = screenStream();
      const close = vi.fn(async () => {});
      const page = renderPage(
        <ShowControl lessonId={LESSON} capture={capture} publish={async () => ({ close })} />,
        orgAdmin,
        { get: () => ({ enabled: true }), send: () => access },
      );
      return { track, close, ...page };
    };
    const startShow = async () => {
      fireEvent.click(await screen.findByRole('button', { name: "Ekranni ko'rsatish" }));
      await screen.findByRole('button', { name: "Ko'rsatishni to'xtatish" });
    };

    test('reports sharing on and off', async () => {
      const { b } = bridge();
      render();
      await startShow();
      expect(b.sharing).toHaveBeenLastCalledWith(true);
      fireEvent.click(screen.getByRole('button', { name: "Ko'rsatishni to'xtatish" }));
      await screen.findByRole('button', { name: "Ekranni ko'rsatish" });
      expect(b.sharing).toHaveBeenLastCalledWith(false);
    });

    test('the tray stop callback stops the show', async () => {
      const { b } = bridge();
      const { track, close, sent } = render();
      await startShow();
      b.onStop.mock.calls[0]?.[0]();
      await screen.findByRole('button', { name: "Ekranni ko'rsatish" });
      await waitFor(() => expect(sent.map((s) => s.method)).toEqual(['POST', 'DELETE']));
      expect(track.stop).toHaveBeenCalled();
      expect(sent.at(-1)?.path).toBe(`/api/v1/lessons/${LESSON}/show?showId=${access.showId}`);
      expect(close).toHaveBeenCalled();
    });

    test('unmounting while showing reports sharing off and unsubscribes', async () => {
      const { b, unsubscribe } = bridge();
      const { unmount } = render();
      await startShow();
      unmount();
      expect(b.sharing).toHaveBeenLastCalledWith(false);
      expect(unsubscribe).toHaveBeenCalled();
    });
  });
});
