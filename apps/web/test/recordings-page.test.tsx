// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { RecordingsPage } from '../src/admin/recordings-page.tsx';
import { type Fake, id, renderPage, SITE, siteAdmin, siteIt, sites } from './support/admin.tsx';

const ROOM = id(20);
const EMPTY_ROOM = id(22);
const T0 = Date.parse('2026-12-17T09:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const devices = [
  { deviceId: id(50), hostname: 'PC-101-01' },
  { deviceId: id(51), hostname: 'PC-101-02' },
];
const lessons = [
  { lessonId: id(70), title: 'Algebra darsi', startedAt: iso(T0), endedAt: iso(T0 + 600_000), devices },
  { lessonId: id(71), title: 'Fizika darsi', startedAt: iso(T0 + 3_600_000), endedAt: null, devices },
];
const fake: Fake = {
  get: (p) => {
    if (p === '/api/v1/sites') return { sites };
    if (p === `/api/v1/sites/${SITE}/rooms`)
      return {
        rooms: [
          { id: EMPTY_ROOM, siteId: SITE, name: '100-xona' },
          { id: ROOM, siteId: SITE, name: '101-xona' },
        ],
      };
    if (p === `/api/v1/sites/${SITE}/devices`)
      return {
        devices: [
          { id: id(50), roomId: ROOM, hostname: 'PC-101-01' },
          { id: id(60), roomId: null, hostname: 'PC-xonasiz' },
        ],
      };
    if (p === `/api/v1/rooms/${ROOM}/recordings`) return lessons;
    if (p === `/api/v1/rooms/${EMPTY_ROOM}/recordings`) return [];
    return undefined;
  },
};
const video = () => document.querySelector('video') as HTMLVideoElement;
const query = () => new URL(video().getAttribute('src') ?? '', location.origin).searchParams;
const lesson = (title: string) => screen.getByText(title).closest('details') as HTMLDetailsElement;
const play = (title: string, pc: string) =>
  fireEvent.click([...lesson(title).querySelectorAll('button')].find((b) => b.textContent === pc) as HTMLButtonElement);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('recordings page', () => {
  // Egasi qarori (2026-12-25): har dars alohida, unda har kompyuter uchun bitta video; bo'lak ham, kunlik aralash video ham yo'q.
  test('each lesson has one video per computer, asked for by that lesson only', async () => {
    renderPage(<RecordingsPage />, siteAdmin, fake);
    expect(await screen.findByText('Algebra darsi')).toBeTruthy();
    // Yangisi tepada va ochiq.
    expect(lesson('Fizika darsi').open).toBe(true);
    expect(lesson('Algebra darsi').open).toBe(false);
    expect(video()).toBeNull();
    play('Algebra darsi', 'PC-101-01');
    expect(document.querySelectorAll('video')).toHaveLength(1);
    expect(video().getAttribute('src')).toContain(`/api/v1/devices/${id(50)}/recording.mp4?`);
    expect(query().get('lessonId')).toBe(id(70));
    expect(query().get('to')).toBe(iso(T0 + 600_000));
    // Boshi — o'sha lahza, lekin mahalliy vaqtda: hub fayl nomini shundan oladi.
    const from = query().get('from') ?? '';
    expect(Date.parse(from)).toBe(T0);
    expect(from).toMatch(/^2026-12-1\dT\d\d:00:00\.000[+-]\d\d:\d\d$/);
    expect(from.slice(11, 13)).toBe(String(new Date(T0).getHours()).padStart(2, '0'));
    // Boshqa kompyuter yoki boshqa dars: o'rniga o'sha ochiladi.
    play('Fizika darsi', 'PC-101-02');
    expect(document.querySelectorAll('video')).toHaveLength(1);
    expect(video().getAttribute('src')).toContain(id(51));
    expect(query().get('lessonId')).toBe(id(71));
  });

  test('a video that fails can be retried, but one in two formats says why instead', async () => {
    let status = 500;
    const head = vi.fn(async () => new Response(null, { status }));
    vi.stubGlobal('fetch', head);
    renderPage(<RecordingsPage />, siteAdmin, fake);
    await screen.findByText('Algebra darsi');
    play('Algebra darsi', 'PC-101-01');
    const src = video().getAttribute('src');
    fireEvent.error(video());
    expect(await screen.findByText(/Video ochilmadi/)).toBeTruthy();
    expect(head).toHaveBeenCalledWith(src, expect.objectContaining({ method: 'HEAD' }));
    fireEvent.click(screen.getByRole('button', { name: 'Qayta urinish' }));
    status = 409;
    fireEvent.error(video());
    expect(await screen.findByText(/ikki xil formatda yozilgan/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Qayta urinish' })).toBeNull();
    cleanup();
    status = 404;
    renderPage(<RecordingsPage />, siteAdmin, fake);
    await screen.findByText('Algebra darsi');
    play('Algebra darsi', 'PC-101-01');
    fireEvent.error(video());
    expect(await screen.findByText('Bu vaqtda bu kompyuterdan yozuv topilmadi')).toBeTruthy();
  });

  test('the room is kept in the address, and one without lessons says so', async () => {
    const { router } = renderPage(<RecordingsPage />, siteAdmin, fake);
    await screen.findByText('Algebra darsi');
    const room = screen.getByLabelText('Xona') as HTMLSelectElement;
    expect(room.value).toBe(ROOM);
    // Xonasiz kompyuterda dars bo'lmaydi.
    expect([...room.options].map((o) => o.text)).toEqual(['100-xona', '101-xona']);
    fireEvent.change(room, { target: { value: EMPTY_ROOM } });
    expect(await screen.findByText("Bu xonada yozib olingan dars yo'q")).toBeTruthy();
    expect(router.state.location.search).toBe(`?room=${EMPTY_ROOM}`);
  });

  test('it_support is denied', async () => {
    const { gets } = renderPage(<RecordingsPage />, siteIt, fake);
    expect(await screen.findByText(/ruxsat|Ruxsat/)).toBeTruthy();
    expect(screen.queryByText('Algebra darsi')).toBeNull();
    expect(gets.some((p) => p.includes('recordings'))).toBe(false);
  });
});
