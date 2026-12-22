// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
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
    devices: [
      {
        deviceId: id(50),
        hostname: 'PC-101-01',
        // 1-bo'lak T0+60s da tugaydi, 2-si T0+90s da boshlanadi: 30 s uzilish; 3-si ulanib ketadi.
        segments: [seg(2, T0 + 90_000, 60_000), seg(1, T0, 60_000), seg(3, T0 + 150_000, 60_000)],
      },
    ],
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

const fetchMock = vi.fn(async () => new Response(new Blob(['x'])));
// jsdom'da bu metodlar yo'q; testdan keyin asl holatiga qaytariladi.
const realUrl = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  URL.createObjectURL = vi.fn(() => 'blob:seg');
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  URL.createObjectURL = realUrl.create;
  URL.revokeObjectURL = realUrl.revoke;
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(new Blob(['x'])));
});

describe('recordings page', () => {
  test('school admin sees lessons, computers, segments and one time gap', async () => {
    renderPage(<RecordingsPage />, siteAdmin, fake);
    expect(await screen.findByText('Algebra darsi')).toBeTruthy();
    expect(screen.getByText('PC-101-01')).toBeTruthy();
    // Faqat 1-2 orasida uzilish; 2-3 orasi ulangan (seq emas, vaqt bo'yicha).
    expect(screen.getAllByText(/uzilgan/)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Ijro etish' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(`/api/v1/recordings/${id(101)}/content`, expect.anything()),
    );
  });

  test('advances to the next segment on ended and shows an error when a fetch fails', async () => {
    renderPage(<RecordingsPage />, siteAdmin, fake);
    fireEvent.click(await screen.findByRole('button', { name: 'Ijro etish' }));
    expect(await screen.findByText(/\(1\/3\)/)).toBeTruthy();
    const video = await waitFor(() => {
      const v = document.querySelector('video');
      if (!v) throw new Error('no video yet');
      return v;
    });
    fetchMock.mockResolvedValueOnce(new Response('no', { status: 403 }));
    fireEvent.ended(video);
    expect(await screen.findByText(/\(2\/3\)/)).toBeTruthy();
    expect(fetchMock).toHaveBeenLastCalledWith(`/api/v1/recordings/${id(102)}/content`, expect.anything());
    expect(await screen.findByText("Bo'lakni yuklab bo'lmadi")).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Keyingisi' })).toBeTruthy();
  });

  // MP4 (.NET yozuvchisi) WebM kabi ulab bo'lmaydi: har bo'lak alohida blob va alohida object URL bo'lib ijro etiladi.
  test('plays MP4 segments one at a time, each from its own blob', async () => {
    const mp4 = (n: number) => `\0\0\0\x18ftypisom-${n}`;
    const blobs: Blob[] = [];
    URL.createObjectURL = vi.fn((b: Blob | MediaSource) => `blob:seg-${blobs.push(b as Blob)}`);
    fetchMock.mockResolvedValueOnce(new Response(mp4(1))).mockResolvedValueOnce(new Response(mp4(2)));
    renderPage(<RecordingsPage />, siteAdmin, fake);
    fireEvent.click(await screen.findByRole('button', { name: 'Ijro etish' }));
    const src = () => document.querySelector('video')?.getAttribute('src');
    await waitFor(() => expect(src()).toBe('blob:seg-1'));
    fireEvent.ended(document.querySelector('video') as HTMLVideoElement);
    await waitFor(() => expect(src()).toBe('blob:seg-2'));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:seg-1');
    expect(await Promise.all(blobs.map((b) => b.text()))).toEqual([mp4(1), mp4(2)]);
  });

  test('switching to an empty room clears the previous recording list', async () => {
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
    expect(await screen.findByRole('button', { name: 'Ijro etish' })).toBeTruthy();
    expect((screen.getByLabelText('Sana') as HTMLInputElement).value).toBe(new Date().toLocaleDateString('sv'));
    fireEvent.change(screen.getByLabelText('Xona'), { target: { value: emptyRoom } });
    expect(await screen.findByText("Bu xonada kompyuter yo'q")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Ijro etish' })).toBeNull();
  });

  test('it_support is denied', async () => {
    const { gets } = renderPage(<RecordingsPage />, siteIt, fake);
    expect(await screen.findByText(/ruxsat|Ruxsat/)).toBeTruthy();
    expect(screen.queryByText('Algebra darsi')).toBeNull();
    expect(gets.some((p) => p.includes('recordings'))).toBe(false);
  });
});
