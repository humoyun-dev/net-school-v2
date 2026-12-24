// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { RecordingsPage } from '../src/admin/recordings-page.tsx';
import { hhmm } from '../src/policies/hhmm.ts';
import { type Fake, id, renderPage, SITE, siteAdmin, siteIt, sites } from './support/admin.tsx';

const ROOM = id(20);
const T0 = Date.parse('2026-12-17T09:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const seg = (n: number, startMs: number, durationMs: number) => ({
  id: id(100 + n),
  seq: Math.floor(startMs / 1000),
  startedAt: iso(startMs),
  durationMs,
  size: 1000,
});
const lessons = [
  {
    lessonId: id(70),
    title: 'Algebra darsi',
    startedAt: iso(T0),
    endedAt: iso(T0 + 600_000),
    devices: [{ deviceId: id(50), hostname: 'PC-101-01' }],
  },
];
const fake: Fake = {
  get: (p) => {
    if (p === '/api/v1/sites') return { sites };
    if (p === `/api/v1/sites/${SITE}/rooms`) return { rooms: [{ id: ROOM, siteId: SITE, name: '101-xona' }] };
    if (p === `/api/v1/sites/${SITE}/devices`)
      return { devices: [{ id: id(50), roomId: ROOM, hostname: 'PC-101-01' }] };
    if (p === `/api/v1/rooms/${ROOM}/recordings`) return lessons;
    return undefined;
  },
};
const computersFake = (): Fake => ({
  get(path) {
    if (path.endsWith('/rooms')) return { rooms: [{ id: ROOM, siteId: SITE, name: '101' }] };
    if (path.endsWith('/devices')) return { devices: [{ id: id(50), roomId: ROOM, hostname: 'PC-101' }] };
    if (path.includes('/recordings?')) return { deviceId: id(50), hostname: 'PC-101', segments: [seg(1, T0, 60000)] };
    return fake.get(path);
  },
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('recordings page', () => {
  // Yozuv har doim bitta birlashtirilgan video; bo'lak ro'yxati ko'rsatilmaydi (egasi qarori).
  test('a lesson is shown as one merged video', async () => {
    renderPage(<RecordingsPage />, siteAdmin, fake, '/?view=lessons');
    expect(await screen.findByText('Algebra darsi')).toBeTruthy();
    // Kompyuterga bitta tugma, bitta video.
    expect(document.querySelector('video')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'PC-101-01' }));
    expect(document.querySelectorAll('video')).toHaveLength(1);
    const src = document.querySelector('video')?.getAttribute('src') ?? '';
    expect(src).toContain(`/api/v1/devices/${id(50)}/recording.mp4?from=`);
  });

  // Kompyuter hali yozayotganda yangi bo'lak ochiq videoni almashtirmasin: so'rov ro'yxatdagi oxirgi vaqtda tugaydi.
  test('a day still being recorded is asked for only up to what the list showed', async () => {
    renderPage(<RecordingsPage />, siteAdmin, computersFake());
    await waitFor(() => expect(document.querySelector('video')).toBeTruthy());
    const src = document.querySelector('video')?.getAttribute('src') ?? '';
    expect(new URL(src, location.origin).searchParams.get('to')).toBe(iso(T0 + 60_000));
  });

  test('a video that fails can be retried, but one in two formats says why instead', async () => {
    let status = 500;
    const head = vi.fn(async () => new Response(null, { status }));
    vi.stubGlobal('fetch', head);
    renderPage(<RecordingsPage />, siteAdmin, computersFake());
    const video = () => document.querySelector('video') as HTMLVideoElement;
    await waitFor(() => expect(video()).toBeTruthy());
    const src = video().getAttribute('src');
    fireEvent.error(video());
    expect(await screen.findByText(/Video ochilmadi/)).toBeTruthy();
    expect(head).toHaveBeenCalledWith(src, expect.objectContaining({ method: 'HEAD' }));
    fireEvent.click(screen.getByRole('button', { name: 'Qayta urinish' }));
    status = 409;
    fireEvent.error(video());
    expect(await screen.findByText(/ikki xil formatda yozilgan/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Qayta urinish' })).toBeNull();
  });

  // Standart ko'rinish — kompyuter; video darhol ochiladi (tugma bosmasdan).
  test('the computers view auto-opens the whole day as one video', async () => {
    renderPage(<RecordingsPage />, siteAdmin, computersFake());
    await waitFor(() => expect(document.querySelector('video')).toBeTruthy());
    expect(document.querySelector('video')?.getAttribute('src') ?? '').toContain(
      `/api/v1/devices/${id(50)}/recording.mp4?`,
    );
  });

  test('only computers recorded that day have a time, and the first of them is opened', async () => {
    const fakeTwo: Fake = {
      get(path) {
        if (path.endsWith('/rooms')) return { rooms: [{ id: ROOM, siteId: SITE, name: '101' }] };
        if (path.endsWith('/devices'))
          return {
            devices: [
              { id: id(51), roomId: ROOM, hostname: 'PC-01' },
              { id: id(52), roomId: ROOM, hostname: 'PC-02' },
            ],
          };
        if (path.includes(`${id(51)}/recordings?`)) return { deviceId: id(51), hostname: 'PC-01', segments: [] };
        if (path.includes(`${id(52)}/recordings?`))
          return { deviceId: id(52), hostname: 'PC-02', segments: [seg(1, T0, 60_000), seg(2, T0 + 600_000, 60_000)] };
        return fake.get(path);
      },
    };
    renderPage(<RecordingsPage />, siteAdmin, fakeTwo, '/?day=2026-12-17');
    await waitFor(() => expect(document.querySelectorAll('video')).toHaveLength(1));
    expect(document.querySelector('video')?.getAttribute('src')).toContain(id(52));
    const span = `${hhmm(T0)} – ${hhmm(T0 + 660_000)}`;
    expect(screen.getByRole('button', { name: `PC-02 ${span}` }).getAttribute('aria-current')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: "PC-01 Yozuv yo'q" }));
    expect(await screen.findByText('PC-01 bu kuni yozilmagan')).toBeTruthy();
    expect(document.querySelector('video')).toBeNull();
  });

  test('one computer that fails to answer does not hide the others', async () => {
    const get = (path: string) => {
      if (path.endsWith('/rooms')) return { rooms: [{ id: ROOM, siteId: SITE, name: '101' }] };
      if (path.endsWith('/devices'))
        return {
          devices: [
            { id: id(51), roomId: ROOM, hostname: 'PC-01' },
            { id: id(52), roomId: ROOM, hostname: 'PC-02' },
          ],
        };
      if (path.includes(`${id(51)}/recordings?`)) throw new Error('500');
      if (path.includes(`${id(52)}/recordings?`))
        return { deviceId: id(52), hostname: 'PC-02', segments: [seg(1, T0, 60_000)] };
      return fake.get(path);
    };
    renderPage(<RecordingsPage />, siteAdmin, { get }, '/?day=2026-12-17');
    await waitFor(() => expect(document.querySelector('video')?.getAttribute('src')).toContain(id(52)));
    // Javob kelmagani "yozuv yo'q" deb ko'rsatilmaydi, videosini ochib ko'rsa bo'ladi.
    fireEvent.click(screen.getByRole('button', { name: 'PC-01 —' }));
    await waitFor(() => expect(document.querySelector('video')?.getAttribute('src')).toContain(id(51)));
  });

  test('an empty day offers the previous day and keeps the room', async () => {
    const { router } = renderPage(
      <RecordingsPage />,
      siteAdmin,
      {
        get: (path) =>
          path.includes('/recordings?') ? { deviceId: id(50), hostname: 'PC-101', segments: [] } : fake.get(path),
      },
      `/?room=${ROOM}&day=2026-12-01`,
    );
    fireEvent.click(await screen.findByRole('button', { name: "Oldingi kunni ko'rish" }));
    await waitFor(() => expect(router.state.location.search).toBe(`?room=${ROOM}&day=2026-11-30`));
    expect((screen.getByLabelText('Sana') as HTMLInputElement).value).toBe('2026-11-30');
    fireEvent.click(screen.getByRole('button', { name: 'Keyingi kun' }));
    await waitFor(() => expect(router.state.location.search).toBe(`?room=${ROOM}&day=2026-12-01`));
  });

  test('without a room in the URL it opens the room being recorded now', async () => {
    const other = id(22);
    renderPage(<RecordingsPage />, siteAdmin, {
      get(path) {
        if (path === '/api/v1/exam-recordings')
          return {
            devices: [{ deviceId: id(51), hostname: 'PC-102', siteId: SITE, enabledAt: iso(T0), state: 'recording' }],
          };
        if (path.endsWith('/rooms'))
          return {
            rooms: [
              { id: ROOM, siteId: SITE, name: '101' },
              { id: other, siteId: SITE, name: '102' },
            ],
          };
        if (path.endsWith('/devices'))
          return {
            devices: [
              { id: id(50), roomId: ROOM, hostname: 'PC-101' },
              { id: id(51), roomId: other, hostname: 'PC-102' },
            ],
          };
        if (path.includes('/recordings?'))
          return { deviceId: id(51), hostname: 'PC-102', segments: [seg(1, T0, 60000)] };
        return fake.get(path);
      },
    });
    await waitFor(() => expect(document.querySelector('video')).toBeTruthy());
    expect((screen.getByLabelText('Xona') as HTMLSelectElement).value).toBe(other);
  });

  test('switching to an empty room shows no computers', async () => {
    const emptyRoom = id(22);
    renderPage(
      <RecordingsPage />,
      siteAdmin,
      {
        get(path) {
          if (path.endsWith('/rooms'))
            return {
              rooms: [
                { id: ROOM, siteId: SITE, name: '101' },
                { id: emptyRoom, siteId: SITE, name: '102' },
              ],
            };
          if (path.endsWith('/devices')) return { devices: [{ id: id(50), roomId: ROOM, hostname: 'PC-101' }] };
          if (path.includes('/recordings?'))
            return { deviceId: id(50), hostname: 'PC-101', segments: [seg(1, T0, 60000)] };
          return fake.get(path);
        },
      },
      '/?view=computers&day=invalid',
    );
    await waitFor(() => expect(document.querySelector('video')).toBeTruthy());
    expect((screen.getByLabelText('Sana') as HTMLInputElement).value).toBe(new Date().toLocaleDateString('sv'));
    fireEvent.change(screen.getByLabelText('Xona'), { target: { value: emptyRoom } });
    expect(await screen.findByText("Bu xonada kompyuter yo'q")).toBeTruthy();
    expect(document.querySelector('video')).toBeNull();
  });

  test('it_support is denied', async () => {
    const { gets } = renderPage(<RecordingsPage />, siteIt, fake, '/?view=lessons');
    expect(await screen.findByText(/ruxsat|Ruxsat/)).toBeTruthy();
    expect(screen.queryByText('Algebra darsi')).toBeNull();
    expect(gets.some((p) => p.includes('recordings'))).toBe(false);
  });
});
