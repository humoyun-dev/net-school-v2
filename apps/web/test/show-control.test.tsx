// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ShowControl } from '../src/classroom/show-control.tsx';
import { id, orgAdmin, renderPage } from './support/admin.tsx';
import { calls, gate, LESSON, rejection, showHub } from './support/show-hub.ts';

const senderCodecs = (...names: string[]) =>
  vi.stubGlobal('RTCRtpSender', {
    getCapabilities: () => ({ codecs: names.map((n) => ({ mimeType: `video/${n}` })) }),
  });

beforeEach(() => senderCodecs('VP8', 'H264'));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete window.netschoolDesktop;
});

// Faqat `publish` berilmagan test ishlatadi: haqiqiy publishScreen SDK'ni qanday sozlashini tekshirish uchun.
const sdk = vi.hoisted(() => ({
  options: undefined as unknown,
  publish: vi.fn(async (_track: unknown, _options: unknown) => {}),
  disconnected: (_reason?: number) => {},
}));
vi.mock('livekit-client', () => ({
  DisconnectReason: { ROOM_DELETED: 5 },
  RoomEvent: { Disconnected: 'disconnected' },
  Track: { Source: { ScreenShare: 'screen_share' } },
  Room: class {
    localParticipant = { publishTrack: sdk.publish };
    constructor(options: unknown) {
      sdk.options = options;
    }
    on(_event: string, handler: (reason?: number) => void) {
      sdk.disconnected = handler;
    }
    async connect() {}
    async disconnect() {}
  },
}));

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

  // O'quvchining .NET ilovasi faqat ko'pi bilan 1920x1080 H.264 ni ochadi; zaxira kodek hamma tomoshabinni VP8 ga o'tkazardi.
  test('captures at most 1080p and publishes a single H.264 stream', async () => {
    const { track, capture } = screenStream();
    vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getDisplayMedia: capture } });
    renderPage(<ShowControl lessonId={LESSON} />, orgAdmin, { get: () => ({ enabled: true }), send: () => access });
    fireEvent.click(await screen.findByRole('button', { name: "Ekranni ko'rsatish" }));
    await screen.findByRole('button', { name: "Ko'rsatishni to'xtatish" });
    expect(capture).toHaveBeenCalledWith({
      video: { frameRate: 15, width: { max: 1920 }, height: { max: 1080 } },
      audio: false,
    });
    expect(sdk.publish).toHaveBeenCalledWith(track, {
      source: 'screen_share',
      simulcast: false,
      videoCodec: 'h264',
      backupCodec: false,
      degradationPreference: 'maintain-resolution',
      screenShareEncoding: { maxBitrate: 4_000_000, maxFramerate: 15 },
    });
    expect(track).toMatchObject({ contentHint: 'motion' });
  });

  test('a browser that cannot encode H.264 says so and starts nothing', async () => {
    senderCodecs('VP8', 'VP9');
    const { capture } = screenStream();
    const { sent } = renderPage(<ShowControl lessonId={LESSON} capture={capture} />, orgAdmin, {
      get: () => ({ enabled: true }),
    });
    fireEvent.click(await screen.findByRole('button', { name: "Ekranni ko'rsatish" }));
    expect((await screen.findByRole('alert')).textContent).toContain('H.264');
    expect(capture).not.toHaveBeenCalled();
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

  // `drop[i]` — i-ulanishning uzilishi (true: xonani hub o'chirgan).
  async function showing() {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const hub = showHub();
    const { track, capture } = screenStream();
    const drop: ((closed: boolean) => void)[] = [];
    const close = vi.fn(async () => {});
    const publish = vi.fn(async (_a: unknown, _t: unknown, onLost: (closed: boolean) => void) => {
      drop.push(onLost);
      return { close };
    });
    const page = renderPage(<ShowControl lessonId={LESSON} capture={capture} publish={publish} />, orgAdmin, {
      get: () => ({ enabled: true }),
      send: (method, path) => hub.send(method, path),
    });
    fireEvent.click(await screen.findByRole('button', { name: "Ekranni ko'rsatish" }));
    await screen.findByRole('button', { name: "Ko'rsatishni to'xtatish" });
    return { ...page, hub, track, publish, close, drop, calls: () => calls(page.sent) };
  }
  const tick = (times = 1) => vi.advanceTimersByTimeAsync(10_000 * times);
  const flush = () => vi.advanceTimersByTimeAsync(0);
  const stopButton = () => screen.queryByRole('button', { name: "Ko'rsatishni to'xtatish" });
  const pressStop = () => fireEvent.click(screen.getByRole('button', { name: "Ko'rsatishni to'xtatish" }));
  const down = () => rejection(503, 'upstream_unavailable');

  // Media server qayta ishga tushsa xona yo'qoladi: o'qituvchi hech narsa bosmaydi, shu ekran yangi ko'rsatuvga uzatiladi.
  test('a lost media connection is reconnected with the same screen, under the new show id', async () => {
    const s = await showing();
    s.drop[0]?.(false);
    await tick();
    expect(s.calls()).toEqual(['POST', 'POST/renew?showId=1', 'POST']);
    expect(s.publish).toHaveBeenCalledTimes(2);
    expect(s.publish.mock.calls[1]?.[1]).toBe(s.track);
    expect(s.track.stop).not.toHaveBeenCalled();
    // Eski ulanishning kechikkan hodisasi yangisiga tegmaydi.
    s.drop[0]?.(true);
    await tick();
    expect(s.calls().slice(3)).toEqual(['POST/renew?showId=2']);
    pressStop();
    await flush();
    expect(s.calls().slice(4)).toEqual(['DELETE?showId=2']);
    expect(s.hub.live).toBeNull();
  });

  // SDK sukutda uzilganda ekran oqimini to'xtatadi: qayta ulanishda bo'sh video ketadi.
  test('the screen outlives the connection, and only a deleted room ends the show', async () => {
    const { track, capture } = screenStream();
    const { sent } = renderPage(<ShowControl lessonId={LESSON} capture={capture} />, orgAdmin, {
      get: () => ({ enabled: true }),
      send: () => access,
    });
    fireEvent.click(await screen.findByRole('button', { name: "Ekranni ko'rsatish" }));
    await screen.findByRole('button', { name: "Ko'rsatishni to'xtatish" });
    expect(sdk.options).toEqual({ stopLocalTrackOnUnpublish: false });
    sdk.disconnected(undefined);
    expect(track.stop).not.toHaveBeenCalled();
    expect(sent.map((s) => s.method)).toEqual(['POST']);
    sdk.disconnected(5);
    await waitFor(() => expect(sent.map((s) => s.method)).toEqual(['POST', 'DELETE']));
    expect(track.stop).toHaveBeenCalled();
  });

  test('a room the hub closed is not reopened', async () => {
    const s = await showing();
    s.drop[0]?.(true);
    await tick(2);
    expect(s.calls()).toEqual(['POST', 'DELETE?showId=1']);
    expect(s.track.stop).toHaveBeenCalled();
  });

  // Media uzilgan paytda ko'rsatuvni boshqasi egallagan: xona hodisasi kelmaydi, buni yangilashning 409'i bildiradi.
  test('a show taken over while the media was down is not taken back', async () => {
    const s = await showing();
    s.drop[0]?.(false);
    s.hub.live = id(99);
    await tick(3);
    expect(s.calls()).toEqual(['POST', 'POST/renew?showId=1', 'DELETE?showId=1']);
    expect(s.hub.live).toBe(id(99));
    expect(s.track.stop).toHaveBeenCalled();
  });

  test.each([
    [403, 'scope_denied'],
    [409, 'conflict'],
  ])('a %i %s when asking for a new show ends it', async (status, code) => {
    const s = await showing();
    s.hub.refuse = rejection(status, code);
    s.drop[0]?.(false);
    await tick(4);
    expect(s.calls()).toEqual(['POST', 'POST/renew?showId=1', 'POST', 'DELETE?showId=1']);
    await screen.findByRole('button', { name: "Ekranni ko'rsatish" });
    expect(s.track.stop).toHaveBeenCalled();
  });

  // Hub POST'ni qabul qilishi bilan eski id'ni almashtiradi: javob kelguncha ketgan yangilash 409 oladi.
  test('a renew refused while the new show is being asked for does not end it', async () => {
    const s = await showing();
    const answer = gate();
    s.hub.startGate = answer;
    s.drop[0]?.(false);
    await tick(2);
    expect(s.calls().slice(2)).toEqual(['POST', 'POST/renew?showId=1']);
    expect(stopButton()).toBeTruthy();
    answer.pass();
    await tick();
    expect(s.calls().slice(4)).toEqual(['POST/renew?showId=2']);
    expect(s.publish).toHaveBeenCalledTimes(2);
    expect(stopButton()).toBeTruthy();
  });

  // Ulanish 10 s dan uzoq cho'zilishi mumkin: yangi ko'rsatuvning ijarasi shu orada ham yangilanadi.
  test('a late reply for the old show does not end the new one, which is renewed while it connects', async () => {
    const s = await showing();
    s.publish.mockImplementationOnce(() => new Promise<never>(() => {}));
    const late = gate();
    s.drop[0]?.(false);
    s.hub.renewGate = late;
    await tick(2);
    late.fail(rejection(409));
    await tick();
    expect(s.calls().slice(1)).toEqual(['POST/renew?showId=1', 'POST/renew?showId=1', 'POST', 'POST/renew?showId=2']);
    expect(stopButton()).toBeTruthy();
  });

  // O'quvchilarda "ulanmoqda" oynasi cheksiz chiqib turmaydi.
  test('keeps trying while the media server is down, then gives up', async () => {
    const s = await showing();
    s.hub.refuse = down();
    s.drop[0]?.(false);
    await tick(29);
    expect(stopButton()).toBeTruthy();
    await tick();
    expect(s.calls().filter((c) => c === 'POST')).toHaveLength(31);
    expect(s.calls().at(-1)).toBe('DELETE?showId=1');
    expect(s.track.stop).toHaveBeenCalled();
  });

  // Yarim yo'lda yiqilgan urinishning xonasini hub keyingi ko'rsatuvda o'chiradi — bu hodisa yangisiga tegmaydi.
  test("a failed attempt's room being deleted does not end the show", async () => {
    const s = await showing();
    s.publish.mockImplementationOnce(async (_a, _t, onLost) => {
      s.drop.push(onLost);
      throw new Error('publish failed');
    });
    s.drop[0]?.(false);
    await tick();
    const answer = gate();
    s.hub.startGate = answer;
    await tick();
    s.drop[1]?.(true);
    answer.pass();
    await flush();
    expect(s.publish).toHaveBeenCalledTimes(3);
    expect(s.calls().filter((c) => c.startsWith('DELETE'))).toEqual([]);
    expect(s.hub.live).toBe(id(43));
  });

  const leave: [string, (s: { unmount(): void }) => void][] = [
    ['pressing stop', () => pressStop()],
    ['closing the tab', () => fireEvent(window, new Event('pagehide'))],
    ['leaving the page', (s) => s.unmount()],
  ];

  test.each(leave)('%s while the new show is being asked for leaves none on the hub', async (_name, act) => {
    const s = await showing();
    const answer = gate();
    s.hub.startGate = answer;
    s.drop[0]?.(false);
    await tick();
    act(s);
    answer.pass();
    await tick(3);
    expect(s.calls()).toEqual(['POST', 'POST/renew?showId=1', 'POST', 'DELETE?showId=1', 'DELETE?showId=2']);
    expect(s.hub.live).toBeNull();
    expect(s.publish).toHaveBeenCalledTimes(1);
  });

  test.each(leave)('%s between retries ends them', async (_name, act) => {
    const s = await showing();
    s.hub.refuse = down();
    s.drop[0]?.(false);
    await tick(2);
    act(s);
    s.hub.refuse = null;
    await tick(3);
    expect(s.calls().slice(5)).toEqual(['DELETE?showId=1']);
    expect(s.hub.live).toBeNull();
  });

  test('stopping while the new show connects closes that connection too', async () => {
    const s = await showing();
    let connected: () => void = () => {};
    s.publish.mockImplementationOnce(() => new Promise((resolve) => (connected = () => resolve({ close: s.close }))));
    s.drop[0]?.(false);
    await tick();
    pressStop();
    s.close.mockClear();
    connected();
    await tick(2);
    expect(s.close).toHaveBeenCalled();
    expect(s.calls()).toEqual(['POST', 'POST/renew?showId=1', 'POST', 'DELETE?showId=2']);
    expect(s.hub.live).toBeNull();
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
