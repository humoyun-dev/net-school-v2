// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { CampusesPage } from '../src/admin/campuses-page.tsx';
import { strings } from '../src/i18n/strings.ts';
import { Shell } from '../src/layout/shell.tsx';
import { type Fake, id, orgAdmin, renderPage, siteAdmin, siteIt } from './support/admin.tsx';

afterEach(cleanup);

const HUB = id(50);
const STALE_HUB = id(51);
const SITE = id(60);
const ROOM = id(61);
const hub = (hubId: string, name: string, over = {}) => ({
  id: hubId,
  name,
  claimedAt: '2026-12-01T08:00:00.000Z',
  revokedAt: null,
  lastSyncAt: '2026-12-09T09:30:00.000Z',
  stale: false,
  devices: { total: 12, online: 9 },
  policyFailed: 3,
  ...over,
});
const snapshot = {
  hubVersion: '1.4.0',
  takenAt: '2026-12-09T09:30:00.000Z',
  sites: [{ id: SITE, name: 'Shimoliy bino' }],
  rooms: [{ id: ROOM, siteId: SITE, name: '201-xona' }],
  devices: [
    {
      id: id(70),
      siteId: SITE,
      roomId: ROOM,
      hostname: 'PC-201-01',
      os: 'Windows 11',
      online: true,
      lastSeenAt: '2026-12-09T09:29:00.000Z',
      helperVersion: '0.9.1',
      policy: { applied: 4, failed: 1, unsupported: 0, pending: 2 },
    },
    {
      id: id(71),
      siteId: SITE,
      roomId: null,
      hostname: 'PC-LOOSE',
      os: null,
      online: false,
      lastSeenAt: null,
      helperVersion: null,
      policy: null,
    },
  ],
  activeLessons: 2,
};
const event = (n: number, over = {}) => ({
  id: id(100 + n),
  siteId: SITE,
  actorUserId: id(200 + n),
  action: `room.action${n}`,
  targetType: null,
  targetId: null,
  result: 'succeeded',
  correlationId: `corr-${n}`,
  details: {},
  at: `2026-12-09T08:0${n}:00.000000Z`,
  ...over,
});

const fake = (over: Partial<Fake> = {}): Fake => ({
  get: (p) => {
    if (p === '/api/v1/campus-hubs')
      return [hub(HUB, 'Shimoliy kampus'), hub(STALE_HUB, 'Janubiy kampus', { stale: true })];
    if (p === `/api/v1/campus-hubs/${HUB}`)
      return { ...hub(HUB, 'Shimoliy kampus'), snapshot, snapshotAt: snapshot.takenAt };
    if (p === `/api/v1/campus-hubs/${STALE_HUB}`)
      return { ...hub(STALE_HUB, 'Janubiy kampus', { stale: true }), snapshot, snapshotAt: snapshot.takenAt };
    if (p.startsWith(`/api/v1/campus-hubs/${HUB}/audit`)) return { events: [], next: null };
    if (p.startsWith(`/api/v1/campus-hubs/${HUB}/actions`)) return { actions: [] };
    return undefined;
  },
  ...over,
});

async function openRevoke() {
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Boshqa amallar: Shimoliy kampus' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Kampusni uzish' }));
}

describe('campuses page', () => {
  test('lists campuses with last contact, the problem in words and computer counts', async () => {
    renderPage(<CampusesPage />, orgAdmin, fake());
    const row = (await screen.findByText('Shimoliy kampus')).closest('li') as HTMLElement;
    expect(within(row).getByText('12 tadan 9 tasi yoniq')).toBeTruthy();
    expect(within(row).getByText("3 ta cheklov qo'llanmadi")).toBeTruthy();
    expect(within(row).queryByText("Aloqa yo'q")).toBeNull();
    expect(row.querySelector('time')?.dateTime).toBe('2026-12-09T09:30:00.000Z');
    // Aloqa yo'q kampusning oxirgi "yoniq" soni hozirgidek ko'rsatilmaydi.
    const stale = screen.getByText('Janubiy kampus').closest('li') as HTMLElement;
    expect(within(stale).getByText("Aloqa yo'q")).toBeTruthy();
    expect(within(stale).getByText('12 ta kompyuter')).toBeTruthy();
  });

  test('creating a pairing shows the token once', async () => {
    const token = 'tok-abcdefghijklmnopqrstuvwxyz';
    const { sent } = renderPage(<CampusesPage />, orgAdmin, {
      ...fake(),
      send: () => ({ id: id(52), name: 'Yangi kampus', token, expiresAt: '2026-12-10T09:00:00.000Z' }),
    });
    await screen.findByText('Shimoliy kampus');
    fireEvent.click(screen.getByRole('button', { name: "Kampus qo'shish" }));
    const form = await screen.findByRole('dialog');
    fireEvent.change(within(form).getByLabelText('Kampus nomi'), { target: { value: 'Yangi kampus' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Token olish' }));
    await waitFor(() =>
      expect(sent).toEqual([{ method: 'POST', path: '/api/v1/campus-hubs/pairings', body: { name: 'Yangi kampus' } }]),
    );
    const secret = await screen.findByRole('dialog');
    expect(within(secret).getByText(token)).toBeTruthy();
    expect(within(secret).getByText(strings.uz['secret.once'])).toBeTruthy();
    fireEvent.click(within(secret).getByRole('button', { name: 'Yopish' }));
    await waitFor(() => expect(screen.queryByText(token)).toBeNull());
  });

  test('campus detail shows sites, rooms and devices read-only', async () => {
    const { sent } = renderPage(<CampusesPage />, orgAdmin, fake());
    fireEvent.click(await screen.findByRole('link', { name: 'Shimoliy kampus' }));
    expect(await screen.findByRole('heading', { name: 'Shimoliy bino' })).toBeTruthy();
    // Xona yopiq turadi: ro'yxat DOM'da, lekin ko'rinmaydi (hidden).
    const rooms = screen.getAllByRole('list', { hidden: true });
    expect(rooms.map((l) => l.getAttribute('aria-label'))).toEqual(['201-xona', 'Xonasiz']);
    const [room, loose] = rooms as [HTMLElement, HTMLElement];
    expect(within(room).getByText('PC-201-01')).toBeTruthy();
    expect(within(room).getByText('Yoniq')).toBeTruthy();
    expect(within(room).getByText("1 ta cheklov qo'llanmadi")).toBeTruthy();
    expect(within(room).getByText('2 ta cheklov navbatda')).toBeTruthy();
    expect(within(loose).getByText('PC-LOOSE')).toBeTruthy();
    expect(within(loose).getByText('Hali ulanmagan')).toBeTruthy();
    expect(screen.getByText('1.4.0')).toBeTruthy();
    expect(screen.getByText('2 ta dars ketyapti')).toBeTruthy();
    // Kompyuter/xona ro'yxatlarida hech qanday amal tugmasi yo'q (amallar alohida "Amallar" bo'limida).
    for (const list of rooms) expect(within(list).queryAllByRole('button', { hidden: true })).toEqual([]);
    expect(sent).toEqual([]);
  });

  test('a stale campus shows the date and time of its state and no live online badge', async () => {
    renderPage(<CampusesPage />, orgAdmin, fake());
    fireEvent.click(await screen.findByRole('link', { name: 'Janubiy kampus' }));
    // Ogohlantirishda holat vaqti (HH:MM) bor.
    const at = new Date(snapshot.takenAt);
    const time = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
    expect((await screen.findByText(/Quyida oxirgi kelgan ma'lumot/)).textContent).toContain(time);
    const lists = screen.getAllByRole('list', { hidden: true });
    expect(lists.flatMap((l) => within(l).getAllByText("Holati noma'lum"))).toHaveLength(2);
    expect(screen.queryByText(/yoniq/i)).toBeNull();
    expect(screen.queryByText(/dars ketyapti/)).toBeNull();
  });

  test('campus audit pages to older entries', async () => {
    const cursor = { at: '2026-12-09T08:01:00.000000Z', id: id(101) };
    const { gets } = renderPage(<CampusesPage />, orgAdmin, {
      get: (p) => {
        if (p === `/api/v1/campus-hubs/${HUB}/audit?limit=50`)
          return {
            events: [
              event(2, { details: { actorName: 'A. Karimov' } }),
              event(1, { action: 'lesson.start' }),
              event(3, { action: 'power.request', details: { type: 'reboot' }, actorUserId: null }),
              event(4, { action: 'room.create', result: 'denied', actorUserId: null }),
            ],
            next: cursor,
          };
        if (p === `/api/v1/campus-hubs/${HUB}/audit?limit=50&before=2026-12-09T08%3A01%3A00.000000Z,${id(101)}`)
          return { events: [event(0)], next: null };
        return fake().get(p);
      },
    });
    fireEvent.click(await screen.findByRole('link', { name: 'Shimoliy kampus' }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Tarixi' }));
    expect(await screen.findByText('A. Karimov')).toBeTruthy();
    expect(screen.getAllByText('Kampus foydalanuvchisi')).toHaveLength(1);
    // Ma'lum amal so'z bilan, markaz bilmaydigan yangi amal kodi bilan; rad etilgani bajarilgandek yozilmaydi.
    expect(screen.getByText(strings.uz['audit.a.lesson.start'])).toBeTruthy();
    expect(screen.getByText('room.action2')).toBeTruthy();
    expect(
      screen.getByText(strings.uz['audit.a.power.request'].replace('{type}', strings.uz['power.type.reboot'])),
    ).toBeTruthy();
    expect(screen.queryByText(strings.uz['audit.a.room.create'])).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: "Ko'proq yuklash" }));
    expect(await screen.findByText('room.action0')).toBeTruthy();
    expect(screen.queryByRole('button', { name: "Ko'proq yuklash" })).toBeNull();
    expect(gets.at(-1)).toBe(
      `/api/v1/campus-hubs/${HUB}/audit?limit=50&before=2026-12-09T08%3A01%3A00.000000Z,${id(101)}`,
    );
  });

  test('revoke asks for confirmation', async () => {
    const { sent } = renderPage(
      <CampusesPage />,
      orgAdmin,
      fake({ send: () => hub(HUB, 'Shimoliy kampus', { revokedAt: '2026-12-09T10:00:00.000Z' }) }),
    );
    await screen.findByText('Shimoliy kampus');
    await openRevoke();
    const confirm = await screen.findByRole('dialog');
    expect(sent).toEqual([]);
    fireEvent.click(within(confirm).getByRole('button', { name: 'Bekor qilish' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent).toEqual([]);
    await openRevoke();
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Kampusni uzish' }));
    await waitFor(() =>
      expect(sent).toEqual([{ method: 'POST', path: `/api/v1/campus-hubs/${HUB}/revoke`, body: undefined }]),
    );
  });

  test('the page is hidden for site IT admins', async () => {
    const { gets } = renderPage(<CampusesPage />, siteIt, fake());
    expect(await screen.findByText(strings.uz['common.forbidden'])).toBeTruthy();
    cleanup();
    renderPage(<CampusesPage />, siteAdmin, fake());
    expect(await screen.findByText(strings.uz['common.forbidden'])).toBeTruthy();
    expect(gets).toEqual([]);
  });

  test('the sidebar link is for the organization admin only', () => {
    const nav = { get: () => ({ sites: [], rooms: [] }) };
    renderPage(<Shell />, orgAdmin, nav);
    expect(screen.queryByRole('link', { name: 'Kampuslar' })).toBeTruthy();
    cleanup();
    renderPage(<Shell />, siteAdmin, nav);
    expect(screen.queryByRole('link', { name: 'Kampuslar' })).toBeNull();
  });
});
