// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { UsersPage } from '../src/admin/users-page.tsx';
import { type Fake, id, orgAdmin, renderPage, SITE, siteAdmin, sites } from './support/admin.tsx';

afterEach(cleanup);

const U = id(30);
const people = [
  {
    id: U,
    username: 'akarimov',
    displayName: 'A. Karimov',
    mustChangePassword: false,
    disabled: false,
    roles: [{ id: id(40), role: 'teacher', siteId: SITE }],
  },
  {
    id: id(31),
    username: 'stursunov',
    displayName: 'S. Tursunov',
    mustChangePassword: false,
    disabled: true,
    roles: [],
  },
];
const fake: Fake = {
  get: (p) => {
    if (p === '/api/v1/sites') return { sites };
    if (p.startsWith('/api/v1/users')) return { users: people };
    return undefined;
  },
  send: (_m, path) => (path.endsWith('/password-reset') ? { password: 'bir-martalik-parol' } : {}),
};
const dialog = () => screen.findByRole('dialog');
const press = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
// Kam ishlatiladigan amallar qatordagi "⋯" menyusida.
const pick = async (person: string, action: string) => {
  fireEvent.keyDown(await screen.findByRole('button', { name: `Boshqa amallar: ${person}` }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: action }));
};

describe('users page', () => {
  test('the organization admin sees everyone and can search', async () => {
    const { gets } = renderPage(<UsersPage />, orgAdmin, fake);
    expect(await screen.findByText('A. Karimov')).toBeTruthy();
    expect(screen.getByText("O'qituvchi, Bosh bino")).toBeTruthy();
    expect(gets).toContain('/api/v1/users');
    const search = screen.getByLabelText("Ism yoki login bo'yicha qidirish");
    fireEvent.change(search, { target: { value: 'tursun' } });
    expect(screen.queryByText('A. Karimov')).toBeNull();
    expect(screen.getByText('S. Tursunov')).toBeTruthy();
    // Rol filtri qidiruv bilan birga ishlaydi; bo'sh natijadan bir bosishda chiqiladi.
    fireEvent.change(screen.getByLabelText('Rol'), { target: { value: 'teacher' } });
    expect(screen.queryByText('S. Tursunov')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Filtrlarni tozalash' }));
    expect(screen.getByText('A. Karimov')).toBeTruthy();
    expect(screen.getByText('S. Tursunov')).toBeTruthy();
  });

  test('a site admin lists the own site only', async () => {
    const { gets } = renderPage(<UsersPage />, siteAdmin, fake);
    await screen.findByText('A. Karimov');
    expect(gets).not.toContain('/api/v1/users');
    expect(gets).toContain(`/api/v1/users?siteId=${SITE}`);
  });

  test('the own row has no reset or block menu (the hub refuses both)', async () => {
    const me = { ...orgAdmin, user: { ...orgAdmin.user, id: U } };
    renderPage(<UsersPage />, me, fake);
    await screen.findByText('A. Karimov');
    expect(screen.queryByRole('button', { name: 'Boshqa amallar: A. Karimov' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Boshqa amallar: S. Tursunov' })).toBeTruthy();
  });

  test('a new user gets a generated password shown once', async () => {
    const { sent } = renderPage(<UsersPage />, orgAdmin, fake);
    await press("Foydalanuvchi qo'shish");
    const d = await dialog();
    fireEvent.change(within(d).getByLabelText('Ism va familiya'), { target: { value: 'Yangi Odam' } });
    fireEvent.change(within(d).getByLabelText('Login'), { target: { value: 'yangi' } });
    fireEvent.click(within(d).getByRole('button', { name: "Qo'shish" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    const body = sent[0]?.body as { password: string };
    expect(body.password).toMatch(/^[A-Za-z0-9]{16}$/);
    expect(sent[0]).toMatchObject({
      method: 'POST',
      path: '/api/v1/users',
      body: { username: 'yangi', displayName: 'Yangi Odam', roles: [{ role: 'teacher', siteId: SITE }] },
    });
    expect(await screen.findByText(body.password)).toBeTruthy();
    expect(within(await dialog()).getByText('yangi')).toBeTruthy();
    expect(within(await dialog()).getByText(/Faqat bir marta ko'rsatiladi/)).toBeTruthy();
    expect(within(await dialog()).getByRole('button', { name: 'Nusxalash' })).toBeTruthy();
    fireEvent.click(within(await dialog()).getByRole('button', { name: 'Yopish' }));
    await waitFor(() => expect(screen.queryByText(body.password)).toBeNull());
  });

  test('a password reset asks first and shows the result once', async () => {
    const { sent } = renderPage(<UsersPage />, orgAdmin, fake);
    await pick('A. Karimov', 'Parolni tiklash');
    expect(sent).toEqual([]);
    fireEvent.click(within(await dialog()).getByRole('button', { name: 'Parolni tiklash' }));
    expect(await screen.findByText('bir-martalik-parol')).toBeTruthy();
    expect(sent[0]).toMatchObject({ method: 'POST', path: `/api/v1/users/${U}/password-reset` });
    fireEvent.click(within(await dialog()).getByRole('button', { name: 'Yopish' }));
    await waitFor(() => expect(screen.queryByText('bir-martalik-parol')).toBeNull());
  });

  test('disabling asks first; enabling does not', async () => {
    const { sent } = renderPage(<UsersPage />, orgAdmin, fake);
    await pick('A. Karimov', 'Kirishni yopish');
    const d = await dialog();
    expect(sent).toEqual([]);
    fireEvent.click(within(d).getByRole('button', { name: 'Kirishni yopish' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await pick('S. Tursunov', 'Kirishni ochish');
    await waitFor(() =>
      expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([
        ['PATCH', `/api/v1/users/${U}`, { disabled: true }],
        ['PATCH', `/api/v1/users/${id(31)}`, { disabled: false }],
      ]),
    );
  });

  test('roles are added and removed with confirmation', async () => {
    const { sent } = renderPage(<UsersPage />, orgAdmin, fake);
    await press('A. Karimov rollari');
    const d = await dialog();
    fireEvent.change(within(d).getByLabelText('Rol'), { target: { value: 'it_support' } });
    fireEvent.click(within(d).getByRole('button', { name: "Rol qo'shish" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    fireEvent.click(within(d).getByRole('button', { name: "O'qituvchi, Bosh bino: olib tashlash" }));
    expect(sent).toHaveLength(1);
    fireEvent.click(within(d).getByRole('button', { name: 'Olib tashlash' }));
    await waitFor(() =>
      expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([
        ['POST', `/api/v1/users/${U}/roles`, { role: 'it_support', siteId: SITE }],
        ['DELETE', `/api/v1/users/${U}/roles/${id(40)}`, undefined],
      ]),
    );
  });
});
