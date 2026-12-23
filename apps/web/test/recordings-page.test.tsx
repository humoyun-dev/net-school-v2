// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { RecordingsPage } from '../src/admin/recordings-page.tsx';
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
    devices: [{ deviceId: id(50), hostname: 'PC-101-01', segments: [seg(1, T0, 60_000), seg(2, T0 + 60_000, 60_000)] }],
  },
];
const fake: Fake = {
  get: (p) => {
    if (p === '/api/v1/sites') return { sites };
    if (p === `/api/v1/sites/${SITE}/rooms`) return { rooms: [{ id: ROOM, siteId: SITE, name: '101-xona' }] };
    if (p === `/api/v1/rooms/${ROOM}/recordings`) return lessons;
    return undefined;
  },
};

afterEach(cleanup);

describe('recordings page', () => {
  // Yozuv har doim bitta birlashtirilgan video; bo'lak ro'yxati ko'rsatilmaydi (egasi qarori).
  test('school admin sees a lesson as one merged video', async () => {
    renderPage(<RecordingsPage />, siteAdmin, fake);
    expect(await screen.findByText('Algebra darsi')).toBeTruthy();
    expect(screen.getByText('PC-101-01')).toBeTruthy();
    // Bo'lak vaqt tugmalari yo'q — faqat bitta video.
    expect(screen.queryByText(iso(T0))).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Bitta video' }));
    const src = document.querySelector('video')?.getAttribute('src') ?? '';
    // Darsning [startedAt, endedAt) oralig'i bitta MP4 ga birlashtiriladi.
    expect(src).toContain(`/api/v1/devices/${id(50)}/recording.mp4?from=`);
  });

  test('computers view merges a whole day into one video', async () => {
    renderPage(
      <RecordingsPage />,
      siteAdmin,
      {
        get(path) {
          if (path.endsWith('/rooms')) return { rooms: [{ id: ROOM, siteId: SITE, name: '101' }] };
          if (path.endsWith('/devices')) return { devices: [{ id: id(50), roomId: ROOM, hostname: 'PC-101' }] };
          if (path.includes('/recordings?'))
            return { deviceId: id(50), hostname: 'PC-101', segments: [seg(1, T0, 60000)] };
          return fake.get(path);
        },
      },
      '/?view=computers',
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Bitta video' }));
    expect(document.querySelector('video')?.getAttribute('src') ?? '').toContain(
      `/api/v1/devices/${id(50)}/recording.mp4?`,
    );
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
    expect(await screen.findByRole('button', { name: 'Bitta video' })).toBeTruthy();
    expect((screen.getByLabelText('Sana') as HTMLInputElement).value).toBe(new Date().toLocaleDateString('sv'));
    fireEvent.change(screen.getByLabelText('Xona'), { target: { value: emptyRoom } });
    expect(await screen.findByText("Bu xonada kompyuter yo'q")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Bitta video' })).toBeNull();
  });

  test('it_support is denied', async () => {
    const { gets } = renderPage(<RecordingsPage />, siteIt, fake);
    expect(await screen.findByText(/ruxsat|Ruxsat/)).toBeTruthy();
    expect(screen.queryByText('Algebra darsi')).toBeNull();
    expect(gets.some((p) => p.includes('recordings'))).toBe(false);
  });
});
