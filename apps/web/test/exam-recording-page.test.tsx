// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ExamRecordingPage } from '../src/admin/exam-recording-page.tsx';
import { AT, type Fake, id, orgAdmin, renderPage, SITE, sites } from './support/admin.tsx';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const fake: Fake = {
  get: (p) => {
    if (p === '/api/v1/sites') return { sites };
    if (p === '/api/v1/exam-recordings')
      return { devices: [{ deviceId: id(90), hostname: 'PC-7', siteId: id(2), enabledAt: AT }] };
    return undefined;
  },
  send: (_method, path) => {
    if (path === '/api/v1/power-actions/preview')
      return { deviceCount: 3, unbound: 0, agentOnline: 3, agentOffline: 0 };
    return { enabled: true, devices: 3 };
  },
};

// Xonalar va kompyuterlar bilan: PC-7 101-xonada, PC-8 xonasiz va aloqasi yo'q, PC-9 yozilmaydi.
const PC7 = id(90);
const PC8 = id(91);
const ROOM = id(20);
const device = (n: string, deviceId: string, roomId: string | null, presence: string) => ({
  id: deviceId,
  siteId: SITE,
  roomId,
  hostname: n,
  companion: { presence },
});
const recorded = (deviceId: string, hostname: string) => ({ deviceId, hostname, siteId: SITE, enabledAt: AT });
const placed = (devices: ReturnType<typeof recorded>[]): Fake => ({
  ...fake,
  get: (p) => {
    if (p === '/api/v1/exam-recordings') return { devices };
    if (p === `/api/v1/sites/${SITE}/rooms`) return { rooms: [{ id: ROOM, siteId: SITE, name: '101-xona' }] };
    if (p === `/api/v1/sites/${SITE}/devices`)
      return {
        devices: [
          device('PC-7', PC7, ROOM, 'online'),
          device('PC-9', id(92), ROOM, 'online'),
          device('PC-8', PC8, null, 'stale'),
        ],
      };
    if (p.endsWith('/rooms')) return { rooms: [] };
    if (p.endsWith('/devices')) return { devices: [] };
    return fake.get(p);
  },
  send: (_method, path) =>
    path === '/api/v1/power-actions/preview'
      ? { deviceCount: 1, unbound: 0, agentOnline: 1, agentOffline: 0 }
      : { enabled: false, devices: 1 },
});

describe('exam recording page', () => {
  test('says what is recorded now and groups computers by room, with a link to their video', async () => {
    renderPage(<ExamRecordingPage />, orgAdmin, placed([recorded(PC7, 'PC-7'), recorded(PC8, 'PC-8')]));
    // Aloqasi yo'q kompyuter "yozilmoqda" deb sanalmaydi.
    expect(await screen.findByRole('heading', { name: 'Hozir 1 ta kompyuter yozilmoqda' })).toBeTruthy();
    expect(screen.getByText(/^Yana 1 tasi bilan aloqa yo'q/)).toBeTruthy();
    const room = screen.getByRole('heading', { name: '101-xona' }).closest('section') as HTMLElement;
    expect(within(room).getByText('PC-7')).toBeTruthy();
    expect(within(room).queryByText('PC-8')).toBeNull();
    expect(within(room).getByRole('link', { name: "Yozuvni ko'rish: PC-7" }).getAttribute('href')).toBe(
      `/admin/recordings?site=${SITE}&room=${ROOM}&pc=${PC7}`,
    );
    // Xonasiz kompyuter ham ro'yxatda.
    const roomless = screen.getByRole('heading', { name: 'Xonasiz' }).closest('section') as HTMLElement;
    expect(within(roomless).getByText('PC-8')).toBeTruthy();
  });

  test('the headline follows the computers while the page stays open', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const base = placed([recorded(PC7, 'PC-7')]);
    let presence = 'stale';
    renderPage(<ExamRecordingPage />, orgAdmin, {
      ...base,
      get: (p) =>
        p === `/api/v1/sites/${SITE}/devices` ? { devices: [device('PC-7', PC7, ROOM, presence)] } : base.get(p),
    });
    await screen.findByRole('heading', { name: "Yozuv yoqilgan, lekin kompyuterlar bilan aloqa yo'q" });
    presence = 'online';
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(await screen.findByRole('heading', { name: 'Hozir 1 ta kompyuter yozilmoqda' })).toBeTruthy();
  });

  test('stopping is per computer and only after confirmation', async () => {
    const { sent } = renderPage(
      <ExamRecordingPage />,
      orgAdmin,
      placed([recorded(PC7, 'PC-7'), recorded(PC8, 'PC-8')]),
    );
    fireEvent.click(await screen.findByRole('button', { name: "To'xtatish: PC-7" }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('PC-7')).toBeTruthy();
    expect(sent).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tasdiqlash' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({
      method: 'POST',
      path: '/api/v1/exam-recordings',
      body: { scope: { kind: 'devices', deviceIds: [PC7] }, enabled: false, confirmDeviceCount: 1 },
    });
    // Hammasini birdan to'xtatadigan tugma yo'q.
    expect(screen.queryAllByRole('button', { name: /To'xtatish/ })).toHaveLength(2);
  });

  test('when nothing is recorded it says so and offers only the turn-on form', async () => {
    renderPage(<ExamRecordingPage />, orgAdmin, placed([]));
    expect(await screen.findByRole('heading', { name: 'Hozir hech narsa yozilmayapti' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Yozuvni boshlash' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /To'xtatish/ })).toBeNull();
  });

  test('the currently-enabled computers are listed', async () => {
    renderPage(<ExamRecordingPage />, orgAdmin, fake);
    expect(await screen.findByText('PC-7')).toBeTruthy();
  });

  test('turning it on for the university shows the count and submits with confirmDeviceCount', async () => {
    const { sent } = renderPage(<ExamRecordingPage />, orgAdmin, fake);
    fireEvent.click(await screen.findByLabelText('Butun universitet'));
    fireEvent.click(screen.getByRole('button', { name: 'Yozuvni boshlash' }));
    const dialog = await screen.findByRole('dialog');
    // Preview — ko'lam bo'yicha son (quvvat preview'idan), amal qo'llanmaydi.
    expect(sent[0]).toMatchObject({
      method: 'POST',
      path: '/api/v1/power-actions/preview',
      body: { type: 'reboot', scope: { kind: 'organization' } },
    });
    fireEvent.change(within(dialog).getByLabelText('Kompyuterlar sonini yozing'), { target: { value: '3' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tasdiqlash' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({
      path: '/api/v1/exam-recordings',
      body: { scope: { kind: 'organization' }, enabled: true, confirmDeviceCount: 3 },
    });
  });
});
