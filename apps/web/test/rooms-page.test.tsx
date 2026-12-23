// @vitest-environment jsdom
import type { Device, Lesson } from '@netschool/contracts';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { ApiFailure } from '../src/api/client.ts';
import { RoomsPage } from '../src/rooms/rooms-page.tsx';
import { RoomsContext, type SiteRooms } from '../src/rooms/use-rooms.ts';
import { AT, id, orgAdmin, renderPage, SITE } from './support/admin.tsx';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const device = (n: number, roomId: string, presence: 'online' | 'stale') =>
  ({
    id: id(n),
    siteId: SITE,
    roomId,
    hostname: `pc-${n}`,
    enrolledAt: AT,
    companion: { presence, lastHeartbeatAt: AT },
    agent: 'online',
    capabilities: null,
  }) as Device;
const [QUIET, LIVE] = [id(21), id(22)];
const devices = [device(31, QUIET, 'online'), device(32, LIVE, 'online'), device(33, LIVE, 'stale')];
const lesson = {
  id: id(40),
  roomId: LIVE,
  title: 'Fizika',
  status: 'active',
  scheduledEndAt: null,
} as unknown as Lesson;
const data = [
  {
    site: { id: SITE, name: 'Bino' },
    rooms: [
      { id: QUIET, siteId: SITE, name: '101' },
      { id: LIVE, siteId: SITE, name: '102' },
    ],
  },
] as unknown as SiteRooms[];
const get = (path: string): unknown => {
  if (path === `/api/v1/sites/${SITE}/devices`) return { devices };
  if (path.startsWith('/api/v1/rooms/')) return { devices: devices.filter((d) => path.includes(d.roomId ?? '-')) };
  if (!path.startsWith('/api/v1/events')) return undefined;
  const live = path.endsWith(LIVE);
  return {
    cursor: '7',
    resync: false,
    events: [],
    snapshot: {
      lesson: live ? lesson : null,
      helpRequests: live ? [{ id: id(50), deviceId: id(32), clearedAt: null }] : [],
    },
  };
};
const page = (
  <RoomsContext.Provider value={{ data, error: null }}>
    <RoomsPage />
  </RoomsContext.Provider>
);

test('a room with a lesson comes first with its lesson, computers and help count', async () => {
  renderPage(page, orgAdmin, { get });
  await screen.findByText('Fizika');
  expect(screen.getAllByRole('link').map((a) => a.textContent)).toEqual(['102', '101']);
  expect(screen.getByText('2 tadan 1 tasi yoniq')).toBeTruthy();
  expect(screen.getByText('1 ta yordam')).toBeTruthy();
  expect(screen.getByText('3 ta kompyuter, 2 tasi yoniq')).toBeTruthy();
});

test('a teacher asks only for own rooms, never for the whole site', async () => {
  const teacher = { ...orgAdmin, assignments: [{ role: 'teacher' as const, siteId: SITE }], roomIds: [LIVE] };
  const { gets } = renderPage(page, teacher, { get });
  await screen.findByText('Fizika');
  await waitFor(() => expect(gets.sort()).toEqual([`/api/v1/events?roomId=${LIVE}`, `/api/v1/rooms/${LIVE}/devices`]));
});

test('later polls ask only for changes and reload the room when help or the lesson changed', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let events: { type: string }[] = [{ type: 'command.target_updated' }];
  const { gets } = renderPage(page, orgAdmin, {
    get: (path) => (path.includes('&after=') ? { cursor: '9', resync: false, events } : get(path)),
  });
  await screen.findByText('Fizika');
  const full = `/api/v1/events?roomId=${LIVE}`;
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(gets.filter((p) => p === full)).toHaveLength(1);
  expect(gets).toContain(`${full}&after=7`);
  expect(screen.getByText('1 ta yordam')).toBeTruthy();
  events = [{ type: 'help_request.cleared' }];
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(gets).toContain(`${full}&after=9`);
  expect(gets.filter((p) => p === full)).toHaveLength(2);
  // To'la sahifa: orada nima bo'lgani noma'lum, surat yangidan olinadi.
  events = Array.from({ length: 500 }, () => ({ type: 'command.target_updated' }));
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(gets.filter((p) => p === full)).toHaveLength(3);
});

test('a refused room does not freeze the others and is not asked again', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const teacher = { ...orgAdmin, assignments: [{ role: 'teacher' as const, siteId: SITE }], roomIds: [QUIET, LIVE] };
  const { gets } = renderPage(page, teacher, {
    get: (path) => {
      if (path.includes(QUIET)) throw new ApiFailure(403, 'scope_denied', 'no', null);
      return get(path);
    },
  });
  expect(await screen.findByText('Fizika')).toBeTruthy();
  const refused = gets.filter((p) => p.includes(QUIET)).length;
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(gets.filter((p) => p.includes(QUIET))).toHaveLength(refused);
});
