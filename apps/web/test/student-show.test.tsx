// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { StudentShow } from '../src/classroom/student-show.tsx';
import { id, orgAdmin, renderPage } from './support/admin.tsx';
import { calls, gate, LESSON, rejection, showHub, SHOW_URL as URL } from './support/show-hub.ts';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const DEVICE = id(31);
const access = { showId: id(42), url: 'wss://hub', token: 't', role: 'watch' };

describe('show a student screen to the class', () => {
  test('asks the hub for that computer, watches it, and stops when closed', async () => {
    const timer = vi.spyOn(globalThis, 'setInterval');
    const close = vi.fn(async () => {});
    const watch = vi.fn(async () => ({ close }));
    const onClose = vi.fn();
    const { sent, unmount } = renderPage(
      <StrictMode>
        <StudentShow lessonId={LESSON} deviceId={DEVICE} hostname="PC-1" watch={watch} onClose={onClose} />
      </StrictMode>,
      orgAdmin,
      { get: () => undefined, send: () => access },
    );
    expect(await screen.findByRole('dialog', { name: /PC-1/ })).toBeTruthy();
    await waitFor(() => expect(watch).toHaveBeenCalledTimes(1));
    // StrictMode ikki marta o'rnatsa ham hub'ga bitta boshlash ketadi.
    expect(sent.map((s) => s.method)).toEqual(['POST']);
    expect(sent[0]).toMatchObject({ path: URL, body: { deviceId: DEVICE } });
    const renew = timer.mock.calls.find(([, delay]) => delay === 10_000)?.[0];
    timer.mockRestore();
    if (typeof renew === 'function') renew();
    fireEvent.click(screen.getByRole('button', { name: "Ko'rsatishni to'xtatish" }));
    expect(onClose).toHaveBeenCalled();
    unmount();
    await waitFor(() => expect(sent.map((s) => s.method)).toEqual(['POST', 'POST', 'DELETE']));
    expect(sent[1]?.path).toBe(`/api/v1/lessons/${LESSON}/show/renew?showId=${access.showId}`);
    expect(sent.at(-1)?.path).toBe(`/api/v1/lessons/${LESSON}/show?showId=${access.showId}`);
    expect(close).toHaveBeenCalled();
  });

  test('says why it could not start and shows nothing to the class', async () => {
    const watch = vi.fn(async () => {
      throw new Error('no media');
    });
    const { sent } = renderPage(
      <StudentShow lessonId={LESSON} deviceId={DEVICE} hostname="PC-1" watch={watch} onClose={() => {}} />,
      orgAdmin,
      { get: () => undefined, send: () => access },
    );
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(sent.map((s) => s.method)).toEqual(['POST', 'DELETE']);
  });

  async function watching() {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const hub = showHub('watch');
    const drop: ((closed: boolean) => void)[] = [];
    const watch = vi.fn(async (_a: unknown, _v: unknown, onLost: (closed: boolean) => void) => {
      drop.push(onLost);
      return { close: async () => {} };
    });
    const page = renderPage(
      <StudentShow lessonId={LESSON} deviceId={DEVICE} hostname="PC-1" watch={watch} onClose={() => {}} />,
      orgAdmin,
      { get: () => undefined, send: (method, path) => hub.send(method, path) },
    );
    await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(0);
    return { ...page, hub, watch, drop, calls: () => calls(page.sent) };
  }
  const tick = (times = 1) => vi.advanceTimersByTimeAsync(10_000 * times);

  test('watches again under the new show id, but not after the hub closes the room', async () => {
    const s = await watching();
    s.drop[0]?.(false);
    await tick();
    expect(s.watch).toHaveBeenCalledTimes(2);
    expect(s.sent.at(-1)).toMatchObject({ method: 'POST', path: URL, body: { deviceId: DEVICE } });
    await tick();
    expect(s.calls().slice(3)).toEqual(['POST/renew?showId=2']);
    s.drop[1]?.(true);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(s.calls().slice(4)).toEqual(['DELETE?showId=2']);
    expect(s.hub.live).toBeNull();
  });

  // Kompyuterga hech kim kirmagan yoki tasvir uzatilmayapti: hub buni aytmaydi, o'qituvchi qora oynaga qarab qoladi.
  test('says so when no picture comes from the computer, and keeps the show', async () => {
    const s = await watching();
    await tick();
    expect(screen.queryByRole('status')).toBeNull();
    await tick();
    expect((await screen.findByRole('status')).textContent).toContain('hali tasvir kelmadi');
    expect(s.calls()).not.toContainEqual(expect.stringContaining('DELETE'));
    const video = document.querySelector('video');
    if (!video) throw new Error("video yo'q");
    fireEvent.loadedData(video);
    expect(screen.queryByRole('status')).toBeNull();
  });

  test('does not hint when the picture arrived in time', async () => {
    await watching();
    const video = document.querySelector('video');
    if (!video) throw new Error("video yo'q");
    Object.defineProperty(video, 'videoWidth', { value: 1280 });
    await tick(3);
    expect(screen.queryByRole('status')).toBeNull();
  });

  // Kompyuter darsdan chiqarilgan yoki boshqa ko'rsatuv boshlangan: qayta olinmaydi.
  test('a refused new show says why and stops asking', async () => {
    const s = await watching();
    s.hub.refuse = rejection(409);
    s.drop[0]?.(false);
    await tick(4);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(s.calls()).toEqual(['POST', 'POST/renew?showId=1', 'POST', 'DELETE?showId=1']);
  });

  test('closing it while the new show is being asked for leaves none on the hub', async () => {
    const s = await watching();
    const answer = gate();
    s.hub.startGate = answer;
    s.drop[0]?.(false);
    await tick();
    s.unmount();
    answer.pass();
    await tick(3);
    expect(s.calls()).toEqual(['POST', 'POST/renew?showId=1', 'POST', 'DELETE?showId=1', 'DELETE?showId=2']);
    expect(s.hub.live).toBeNull();
    expect(s.watch).toHaveBeenCalledTimes(1);
  });
});
