// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { StudentShow } from '../src/classroom/student-show.tsx';
import { id, orgAdmin, renderPage } from './support/admin.tsx';

afterEach(cleanup);

const LESSON = id(21);
const DEVICE = id(31);
const access = { showId: id(42), url: 'wss://hub', token: 't', role: 'watch' };
const URL = `/api/v1/lessons/${LESSON}/show`;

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
});
