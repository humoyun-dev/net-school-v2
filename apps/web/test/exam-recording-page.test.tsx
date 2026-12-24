// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ExamRecordingPage } from '../src/admin/exam-recording-page.tsx';
import { ApiFailure } from '../src/api/client.ts';
import { AT, type Fake, id, orgAdmin, renderPage, SITE, sites } from './support/admin.tsx';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const fake: Fake = {
  get: (p) => {
    if (p === '/api/v1/sites') return { sites };
    if (p === '/api/v1/exam-recordings')
      return {
        devices: [{ deviceId: id(90), hostname: 'PC-7', siteId: id(2), enabledAt: AT, state: 'recording' }],
        exams: [],
      };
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
const recorded = (deviceId: string, hostname: string, state = 'recording') => ({
  deviceId,
  hostname,
  siteId: SITE,
  enabledAt: AT,
  state,
});
const placed = (devices: ReturnType<typeof recorded>[], exams: unknown[] = []): Fake => ({
  ...fake,
  get: (p) => {
    if (p === '/api/v1/exam-recordings') return { devices, exams };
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
  test('says what is recorded now and groups computers by room', async () => {
    renderPage(<ExamRecordingPage />, orgAdmin, placed([recorded(PC7, 'PC-7'), recorded(PC8, 'PC-8')]));
    // Aloqasi yo'q kompyuter "yozilmoqda" deb sanalmaydi.
    expect(await screen.findByRole('heading', { name: 'Hozir 1 ta kompyuter yozilmoqda' })).toBeTruthy();
    expect(screen.getByText(/^Yana 1 tasi bilan aloqa yo'q/)).toBeTruthy();
    const room = screen.getByRole('heading', { name: '101-xona' }).closest('section') as HTMLElement;
    expect(within(room).getByText('PC-7')).toBeTruthy();
    expect(within(room).queryByText('PC-8')).toBeNull();
    // Xonasiz kompyuter ham ro'yxatda.
    const roomless = screen.getByRole('heading', { name: 'Xonasiz' }).closest('section') as HTMLElement;
    expect(within(roomless).getByText('PC-8')).toBeTruthy();
  });

  // Egasi qarori (2026-12-25): har imtihon alohida, unda har kompyuter uchun bitta video.
  test('each exam has one video per computer, and a refresh does not restart the open one', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const at = (minutes: number) => new Date(Date.parse(AT) + minutes * 60_000).toISOString();
    const pc = (deviceId: string, hostname: string, from: number, to: number) => ({
      deviceId,
      hostname,
      from: at(from),
      to: at(to),
    });
    const old = { startedAt: at(-120), endedAt: at(-60), devices: [pc(PC7, 'PC-7', -119, -61)] };
    let until = 5;
    const running = () => ({ startedAt: AT, endedAt: null, devices: [pc(PC7, 'PC-7', 1, until)] });
    const base = placed([]);
    renderPage(<ExamRecordingPage />, orgAdmin, {
      ...base,
      get: (p) =>
        p === '/api/v1/exam-recordings'
          ? { devices: [recorded(PC7, 'PC-7'), recorded(PC8, 'PC-8')], exams: [running(), old] }
          : base.get(p),
    });
    const video = () => document.querySelector('video');
    const query = () => new URL(video()?.getAttribute('src') ?? '', location.origin).searchParams;
    const section = (await screen.findByRole('heading', { name: 'Imtihon videolari' })).closest('section');
    const exams = () => [...(section?.querySelectorAll('details') ?? [])];
    expect(exams().map((e) => e.open)).toEqual([true, false]);
    expect(exams()[0]?.textContent).toContain('101-xona');
    expect(video()).toBeNull();
    // Hali videosi yo'q kompyuterda ko'rish tugmasi ham yo'q.
    expect(screen.queryByRole('button', { name: "Yozuvni ko'rish: PC-8" })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: "Yozuvni ko'rish: PC-7" }));
    expect(video()?.getAttribute('src')).toContain(`/api/v1/devices/${PC7}/recording.mp4?`);
    expect(Date.parse(query().get('from') ?? '')).toBe(Date.parse(at(1)));
    expect(query().get('to')).toBe(at(5));
    // Imtihon videosi darssiz bo'laklardan: dars so'ralmaydi.
    expect(query().has('lessonId')).toBe(false);
    const playing = video();
    until = 6;
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(video()).toBe(playing);
    expect(query().get('to')).toBe(at(5));
    // Tugagan imtihon o'z videosini ochadi.
    fireEvent.click(within(exams()[1] as HTMLElement).getByRole('button', { name: 'PC-7', hidden: true }));
    expect(document.querySelectorAll('video')).toHaveLength(1);
    expect(query().get('to')).toBe(at(-61));
    // Tugma har bosilganda ketayotgan imtihonning yangi qismi bilan ochadi.
    fireEvent.click(screen.getByRole('button', { name: "Yozuvni ko'rish: PC-7" }));
    expect(query().get('to')).toBe(at(6));
  });

  // Egasi qarori (2026-12-25): yarim tundan o'tgan imtihon har kuni alohida video.
  test('an exam that runs past midnight has one video per day', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date(2026, 11, 3, 15, 0, 5) });
    const local = (day: number, hour: number) => new Date(2026, 11, day, hour).toISOString();
    const started = local(1, 9);
    const running = {
      startedAt: started,
      endedAt: null,
      devices: [
        // Birinchi bo'lak yoqilishidan sal oldin boshlangan.
        { deviceId: PC7, hostname: 'PC-7', from: new Date(Date.parse(started) - 5000).toISOString(), to: local(3, 15) },
        { deviceId: PC8, hostname: 'PC-8', from: local(1, 10), to: local(1, 17) },
      ],
    };
    renderPage(<ExamRecordingPage />, orgAdmin, placed([{ ...recorded(PC7, 'PC-7'), enabledAt: started }], [running]));
    const query = () =>
      new URL(document.querySelector('video')?.getAttribute('src') ?? '', location.origin).searchParams;
    const span = () => [new Date(query().get('from') ?? '').toISOString(), query().get('to')];
    const section = (await screen.findByRole('heading', { name: 'Imtihon videolari' })).closest('section');
    const days = () => [...(section?.querySelectorAll('details') ?? [])] as HTMLElement[];
    expect(days().map((d) => within(d).getAllByRole('button', { hidden: true }).length)).toEqual([1, 1, 2]);
    expect(days().map((d) => d.textContent?.includes('hozir'))).toEqual([true, false, false]);
    // Ketayotgan imtihon bugungi videosini ochadi.
    fireEvent.click(screen.getByRole('button', { name: "Yozuvni ko'rish: PC-7" }));
    expect(span()).toEqual([local(3, 0), local(3, 15)]);
    fireEvent.click(within(days()[1] as HTMLElement).getByRole('button', { name: 'PC-7', hidden: true }));
    expect(span()).toEqual([local(2, 0), local(3, 0)]);
    fireEvent.click(within(days()[2] as HTMLElement).getByRole('button', { name: 'PC-7', hidden: true }));
    expect(span()).toEqual([running.devices[0]?.from, local(2, 0)]);
    fireEvent.click(within(days()[2] as HTMLElement).getByRole('button', { name: 'PC-8', hidden: true }));
    expect(span()).toEqual([local(1, 10), local(1, 17)]);
  });

  test('a day row ends with its own day, and no empty day is added', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date(2026, 11, 9, 8) });
    const at = (day: number, hour: number, second = 0) => new Date(2026, 11, day, hour, 0, second).toISOString();
    const exam = (startedAt: string, endedAt: string | null, from: string, to: string) => ({
      startedAt,
      endedAt,
      devices: [{ deviceId: PC7, hostname: 'PC-7', from, to }],
    });
    renderPage(
      <ExamRecordingPage />,
      orgAdmin,
      placed(
        [],
        [
          // To'xtatilmagan, kompyuter kecha o'chgan.
          exam(at(8, 9), null, at(8, 9), at(8, 18)),
          // Oxirgi bo'lak yarim tundan keyin tugagan, imtihon esa undan oldin to'xtatilgan.
          exam(at(5, 9), at(6, 0, -2), at(5, 9), at(6, 0, 5)),
          // Kompyuter soati sal orqada: butun yozuv yoqilishidan oldin.
          exam(at(2, 9), at(2, 9, 8), at(2, 9, -20), at(2, 9, -10)),
        ],
      ),
    );
    const section = (await screen.findByRole('heading', { name: 'Imtihon videolari' })).closest('section');
    const rows = [...(section?.querySelectorAll('details') ?? [])];
    expect(rows).toHaveLength(3);
    expect(rows[0]?.textContent).not.toContain('hozir');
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

  // Onlaynlik yozilayotganini bildirmaydi: eski dastur yoki hech kim kirmagan kompyuterdan video kelmaydi.
  test('only computers whose video arrives are counted, the silent ones are a warning', async () => {
    renderPage(
      <ExamRecordingPage />,
      orgAdmin,
      placed([
        recorded(PC7, 'PC-7'),
        recorded(id(92), 'PC-9', 'silent'),
        recorded(id(93), 'PC-10', 'starting'),
        recorded(PC8, 'PC-8'),
      ]),
    );
    const headline = await screen.findByRole('heading', { name: 'Hozir 1 ta kompyuter yozilmoqda' });
    const banner = headline.closest('[role=status]') as HTMLElement;
    expect(banner.textContent).toContain('Yana 1 tasidan birinchi video kutilmoqda');
    expect(banner.textContent).toContain("Yana 1 tasi bilan aloqa yo'q");
    expect(banner.querySelector('.animate-pulse')).toBeTruthy();
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('1 ta kompyuterdan video kelmayapti');
    expect(alert.textContent).toContain('hech kim kirmagan');
    const row = (name: string) => screen.getByText(name).closest('li')?.textContent;
    expect(row('PC-7')).toContain('Yozilmoqda');
    expect(row('PC-9')).toContain('Video kelmayapti');
    expect(row('PC-10')).toContain('Video kutilmoqda');
    expect(row('PC-8')).toContain("Aloqa yo'q");
  });

  test('when every connected computer is silent nothing pulses and nothing is said to be recorded', async () => {
    renderPage(<ExamRecordingPage />, orgAdmin, placed([recorded(PC7, 'PC-7', 'silent')]));
    expect(await screen.findByRole('heading', { name: 'Yozuv yoqilgan, lekin video kelmayapti' })).toBeTruthy();
    expect(document.querySelector('.animate-pulse')).toBeNull();
  });

  test('the list refreshes itself, and one failed refresh does not close what is open', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const base = placed([]);
    let answer: () => unknown = () => ({ devices: [recorded(PC7, 'PC-7', 'starting')], exams: [] });
    renderPage(<ExamRecordingPage />, orgAdmin, {
      ...base,
      get: (p) => (p === '/api/v1/exam-recordings' ? answer() : base.get(p)),
    });
    await screen.findByRole('heading', { name: '1 ta kompyuterdan birinchi video kutilmoqda' });
    expect(document.querySelector('.animate-pulse')).toBeNull();
    answer = () => ({ devices: [recorded(PC7, 'PC-7')], exams: [] });
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    await screen.findByRole('heading', { name: 'Hozir 1 ta kompyuter yozilmoqda' });
    fireEvent.click(screen.getByRole('button', { name: "To'xtatish: PC-7" }));
    await screen.findByRole('dialog');
    answer = () => {
      throw new Error('hub qayta ishga tushyapti');
    };
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(await screen.findByText(/Server bilan aloqa yo'q/)).toBeTruthy();
    expect(screen.queryByText('Hozir 1 ta kompyuter yozilmoqda')).toBeNull();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  test('recording switched off on the hub is said in those words', async () => {
    renderPage(<ExamRecordingPage />, orgAdmin, {
      ...placed([]),
      send: (_method, path) => {
        if (path === '/api/v1/power-actions/preview')
          return { deviceCount: 1, unbound: 0, agentOnline: 1, agentOffline: 0 };
        throw new ApiFailure(409, 'capability_unavailable', 'Recording is disabled', 'ref-1');
      },
    });
    fireEvent.click(await screen.findByLabelText('101-xona'));
    fireEvent.click(screen.getByRole('button', { name: 'Yozuvni boshlash' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tasdiqlash' }));
    expect(await within(dialog).findByText(/Hubda ekran yozuvi o'chirilgan/)).toBeTruthy();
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
