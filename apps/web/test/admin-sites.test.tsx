// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { SitesPage } from '../src/admin/sites-page.tsx';
import { ApiFailure } from '../src/api/client.ts';
import { type Fake, id, orgAdmin, renderPage, SITE, siteAdmin, siteIt, sites } from './support/admin.tsx';

afterEach(cleanup);

const ROOM = id(20);
const TEACHER = id(30);
const fake = (over: Partial<Fake> = {}): Fake => ({
  get: (p) => {
    if (p === '/api/v1/sites') return { sites };
    if (p === `/api/v1/sites/${SITE}/rooms`) return { rooms: [{ id: ROOM, siteId: SITE, name: '101-xona' }] };
    if (p === `/api/v1/rooms/${ROOM}/teachers`)
      return { teachers: [{ userId: TEACHER, username: 'akarimov', displayName: 'A. Karimov' }] };
    if (p === `/api/v1/users?siteId=${SITE}`)
      return {
        users: [
          user(TEACHER, 'A. Karimov', 'teacher'),
          user(id(31), 'B. Ergasheva', 'teacher'),
          user(id(32), 'IT xodim', 'it_support'),
        ],
      };
    return undefined;
  },
  send: (_m, path) => (path === '/api/v1/sites' ? { id: SITE, name: 'Uchinchi bino', meshDomainId: null } : {}),
  ...over,
});
const user = (userId: string, displayName: string, role: string) => ({
  id: userId,
  username: displayName,
  displayName,
  mustChangePassword: false,
  disabled: false,
  roles: [{ id: id(40), role, siteId: SITE }],
});

const dialog = () => screen.findByRole('dialog');
const submit = async (name: string, value: string, button = 'Saqlash') => {
  const d = await dialog();
  fireEvent.change(within(d).getByLabelText(name), { target: { value } });
  fireEvent.click(within(d).getByRole('button', { name: button }));
};

describe('sites and rooms page', () => {
  test('a new site is selected right away and offers its first room', async () => {
    const NEW = id(5);
    let list = sites;
    const base = fake();
    renderPage(<SitesPage />, orgAdmin, {
      get: (p) => {
        if (p === '/api/v1/sites') return { sites: list };
        if (p === `/api/v1/sites/${NEW}/rooms`) return { rooms: [] };
        return base.get(p);
      },
      send: () => {
        const created = { id: NEW, name: 'Uchinchi bino', meshDomainId: null };
        list = [...sites, created];
        return created;
      },
    });
    await screen.findByText('101-xona');
    fireEvent.click(screen.getByRole('button', { name: "Bino qo'shish" }));
    await submit('Nomi', 'Uchinchi bino');
    expect(await screen.findByRole('heading', { name: 'Uchinchi bino' })).toBeTruthy();
    expect(await screen.findByText(/Bu binoda hali xona yo'q/)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: "Xona qo'shish" })).toHaveLength(1);
  });

  test('the organization admin adds and renames a site', async () => {
    const { sent } = renderPage(<SitesPage />, orgAdmin, fake());
    expect(await screen.findByText('101-xona')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: "Bino qo'shish" }));
    await submit('Nomi', 'Uchinchi bino');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: "Nomini o'zgartirish" }));
    await submit('Nomi', 'Yangi nom');
    await waitFor(() =>
      expect(sent).toEqual([
        { method: 'POST', path: '/api/v1/sites', body: { name: 'Uchinchi bino' } },
        { method: 'PATCH', path: `/api/v1/sites/${SITE}`, body: { name: 'Yangi nom' } },
      ]),
    );
  });

  test('a site admin manages rooms of the own site only', async () => {
    const { sent } = renderPage(<SitesPage />, siteAdmin, fake());
    expect(await screen.findByText(/A\. Karimov/)).toBeTruthy();
    expect(screen.queryByText('Ikkinchi bino')).toBeNull();
    expect(screen.queryByRole('button', { name: "Bino qo'shish" })).toBeNull();
    expect(screen.queryByRole('button', { name: "Nomini o'zgartirish" })).toBeNull();
    expect(screen.queryByRole('button', { name: "Domenni o'zgartirish" })).toBeNull();
    // Domen yo'qligi ko'rinadi, lekin uni faqat universitet admini belgilaydi.
    expect(screen.getByText(/Uni universitet administratori belgilaydi/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Domenni belgilash' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: "Xona qo'shish" }));
    await submit('Nomi', '102-xona');
    await waitFor(() =>
      expect(sent).toEqual([{ method: 'POST', path: `/api/v1/sites/${SITE}/rooms`, body: { name: '102-xona' } }]),
    );
  });

  test('teachers of the site are assigned and removed', async () => {
    const { sent } = renderPage(<SitesPage />, orgAdmin, fake());
    fireEvent.click(await screen.findByRole('button', { name: "101-xona o'qituvchilari" }));
    const d = await dialog();
    expect(within(d).queryByLabelText('IT xodim')).toBeNull();
    fireEvent.click(await within(d).findByLabelText('B. Ergasheva'));
    await waitFor(() => expect(sent).toHaveLength(1));
    fireEvent.click(within(d).getByLabelText('A. Karimov'));
    await waitFor(() =>
      expect(sent.map((s) => `${s.method} ${s.path}`)).toEqual([
        `PUT /api/v1/rooms/${ROOM}/teachers/${id(31)}`,
        `DELETE /api/v1/rooms/${ROOM}/teachers/${TEACHER}`,
      ]),
    );
  });

  test('a room without a teacher says so and is assigned directly; renaming is in the row menu', async () => {
    const base = fake();
    const { sent } = renderPage(<SitesPage />, orgAdmin, {
      ...base,
      get: (p) => (p === `/api/v1/rooms/${ROOM}/teachers` ? { teachers: [] } : base.get(p)),
    });
    expect(await screen.findByText("O'qituvchi biriktirilmagan")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: "101-xona: o'qituvchi biriktirish" }));
    fireEvent.click(await within(await dialog()).findByLabelText('A. Karimov'));
    await waitFor(() => expect(sent.map((s) => s.path)).toEqual([`/api/v1/rooms/${ROOM}/teachers/${TEACHER}`]));
    fireEvent.click(within(await dialog()).getByRole('button', { name: 'Yopish' }));
    fireEvent.keyDown(screen.getByRole('button', { name: 'Boshqa amallar: 101-xona' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: "Nomini o'zgartirish" }));
    await submit('Nomi', '101-A');
    await waitFor(() =>
      expect(sent.at(-1)).toEqual({ method: 'PATCH', path: `/api/v1/rooms/${ROOM}`, body: { name: '101-A' } }),
    );
  });

  test('a conflict reason is shown in the dialog', async () => {
    renderPage(<SitesPage />, orgAdmin, {
      ...fake(),
      send: () => {
        throw new ApiFailure(409, 'conflict', 'x', null, 'site_has_bound_devices');
      },
    });
    await screen.findByText('101-xona');
    fireEvent.click(screen.getByRole('button', { name: 'Domenni belgilash' }));
    await submit('MeshCentral domeni', 'main');
    expect(await within(await dialog()).findByRole('alert')).toHaveProperty(
      'textContent',
      'Avval «Kompyuterlar» sahifasida bu binodagi kompyuterlarni masofaviy boshqaruvdan ajrating',
    );
  });

  test('IT support is refused', async () => {
    renderPage(<SitesPage />, siteIt, fake());
    expect(await screen.findByText("Bu sahifaga ruxsatingiz yo'q")).toBeTruthy();
  });
});
