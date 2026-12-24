// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { enrollmentsCsv } from '../src/admin/csv.ts';
import { DevicesPage } from '../src/admin/devices-page.tsx';
import { EnrollmentsPage } from '../src/admin/enrollments-page.tsx';
import { AT, type Fake, id, orgAdmin, renderPage, SITE, siteIt, sites } from './support/admin.tsx';

afterEach(cleanup);

const ROOM = id(20);
const BOUND = id(50);
const FREE = id(51);
const device = (deviceId: string, hostname: string, agent: string) => ({
  id: deviceId,
  siteId: SITE,
  roomId: deviceId === BOUND ? ROOM : null,
  hostname,
  enrolledAt: AT,
  companion: { presence: 'online', lastHeartbeatAt: AT },
  agent,
  capabilities: null,
});
const node = (meshNodeId: string, name: string, boundDeviceId: string | null = null) => ({
  meshNodeId,
  name,
  hostname: name,
  osDescription: null,
  agentOnline: true,
  boundDeviceId,
});
const withDomain = [{ ...sites[0], meshDomainId: '' }, sites[1]];
const fake = (list = withDomain): Fake => ({
  get: (p) => {
    if (p === '/api/v1/sites') return { sites: list };
    if (p === `/api/v1/sites/${SITE}/rooms`) return { rooms: [{ id: ROOM, siteId: SITE, name: '101-xona' }] };
    if (p === `/api/v1/sites/${SITE}/devices`)
      return { devices: [device(BOUND, 'PC-101-01', 'online'), device(FREE, 'PC-101-02', 'unbound')] };
    if (p === `/api/v1/sites/${SITE}/mesh-nodes`)
      return { nodes: [node('n1', 'AAA'), node('n2', 'pc-101-02'), node('n3', 'PC-101-01', BOUND)] };
    if (p === `/api/v1/sites/${SITE}/enrollments`)
      return {
        enrollments: [
          { id: id(60), siteId: SITE, roomId: ROOM, status: 'pending', createdAt: AT, expiresAt: AT, deviceId: null },
          { id: id(61), siteId: SITE, roomId: null, status: 'claimed', createdAt: AT, expiresAt: AT, deviceId: BOUND },
        ],
      };
    if (p === `/api/v1/sites/${SITE}/enrollments/chromeos`)
      return {
        tokens: [
          {
            id: id(80),
            siteId: SITE,
            roomId: null,
            status: 'active',
            maxDevices: null,
            platform: 'chromeos',
            createdAt: AT,
            expiresAt: AT,
          },
          {
            id: id(81),
            siteId: SITE,
            roomId: null,
            status: 'revoked',
            maxDevices: 30,
            platform: 'chromeos',
            createdAt: AT,
            expiresAt: AT,
          },
          {
            id: id(83),
            siteId: SITE,
            roomId: ROOM,
            status: 'expired',
            maxDevices: null,
            platform: 'windows',
            createdAt: AT,
            expiresAt: AT,
          },
        ],
      };
    return undefined;
  },
  send: (_m, path, body) =>
    path === '/api/v1/enrollments/chromeos'
      ? {
          id: id(82),
          siteId: SITE,
          roomId: ROOM,
          status: 'active',
          maxDevices: 40,
          platform: (body as { platform?: string }).platform ?? 'chromeos',
          createdAt: AT,
          expiresAt: AT,
          token: 'nsk_zzz',
        }
      : path === '/api/v1/enrollments/batch'
        ? {
            enrollments: ['nse_aaa', 'nse_bbb'].map((token, i) => ({
              id: id(70 + i),
              siteId: SITE,
              roomId: ROOM,
              status: 'pending',
              createdAt: AT,
              expiresAt: AT,
              deviceId: null,
              token,
            })),
          }
        : {},
});
const dialog = () => screen.findByRole('dialog');
const press = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
// Kam ishlatiladigan amallar qatordagi "⋯" menyusida.
const pick = async (hostname: string, action: string) => {
  fireEvent.keyDown(await screen.findByRole('button', { name: `Boshqa amallar: ${hostname}` }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: action }));
};
const confirm = async () => fireEvent.click(within(await dialog()).getByRole('button', { name: 'Tasdiqlash' }));

describe('computers page', () => {
  test('moves, unbinds and retires with confirmation', async () => {
    const { sent } = renderPage(<DevicesPage />, orgAdmin, fake());
    await pick('PC-101-01', "Boshqa xonaga ko'chirish");
    const d = await dialog();
    fireEvent.change(within(d).getByLabelText('Xona'), { target: { value: '' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Saqlash' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await pick('PC-101-01', 'Masofaviy boshqaruvdan ajratish');
    await confirm();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await pick('PC-101-01', "Ro'yxatdan chiqarish");
    expect(sent).toHaveLength(2);
    await confirm();
    await waitFor(() =>
      expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([
        ['PUT', `/api/v1/devices/${BOUND}/room`, { roomId: null }],
        ['DELETE', `/api/v1/devices/${BOUND}/mesh-binding`, undefined],
        ['DELETE', `/api/v1/devices/${BOUND}`, undefined],
      ]),
    );
  });

  test('binding offers free nodes with the matching host name first', async () => {
    const { sent } = renderPage(<DevicesPage />, orgAdmin, fake());
    await press("PC-101-02ni bog'lash");
    const d = await dialog();
    const options = (await within(d).findAllByRole('option')) as HTMLOptionElement[];
    expect(options.map((o) => [o.value, o.disabled])).toEqual([
      ['n2', false],
      ['n1', false],
      ['n3', true],
    ]);
    fireEvent.click(within(d).getByRole('button', { name: 'Tasdiqlash' }));
    await waitFor(() =>
      expect(sent).toEqual([
        { method: 'PUT', path: `/api/v1/devices/${FREE}/mesh-binding`, body: { meshNodeId: 'n2' } },
      ]),
    );
  });

  test('binding explains a missing mesh domain', async () => {
    renderPage(<DevicesPage />, orgAdmin, fake(sites));
    const button = (await screen.findByRole('button', { name: "PC-101-02ni bog'lash" })) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByText('Avval binoga MeshCentral domenini belgilang')).toBeTruthy();
  });

  test('search and status filter narrow the list and can be cleared', async () => {
    renderPage(<DevicesPage />, orgAdmin, fake());
    await screen.findByText('PC-101-01');
    fireEvent.change(screen.getByLabelText("Kompyuter nomi bo'yicha qidirish"), { target: { value: ' 101-02' } });
    expect(screen.queryByText('PC-101-01')).toBeNull();
    expect(screen.getByText('PC-101-02')).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Kompyuter nomi bo'yicha qidirish"), { target: { value: 'yoq' } });
    fireEvent.click(screen.getByRole('button', { name: 'Filtrlarni tozalash' }));
    expect(screen.getByText('PC-101-01')).toBeTruthy();
  });

  test('IT support sees the list and tokens only', async () => {
    renderPage(<DevicesPage />, siteIt, fake());
    expect(await screen.findByText('PC-101-02')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /PC-101/ })).toBeNull();
    expect(screen.getByRole('link', { name: "Kompyuter qo'shish" })).toBeTruthy();
  });
});

describe('add computers page', () => {
  test('issues tokens, shows them once with the command, and forgets them', async () => {
    const { sent } = renderPage(<EnrollmentsPage />, siteIt, fake());
    // Tugma ro'yxat yuklangach faollashadi.
    await screen.findByText('Ishlatilgan');
    await press('Alohida Windows kompyuter');
    const d = await dialog();
    await within(d).findByRole('option', { name: '101-xona' });
    fireEvent.change(within(d).getByLabelText('Xona'), { target: { value: ROOM } });
    fireEvent.change(within(d).getByLabelText('Nechta kompyuter'), { target: { value: '2' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Kod olish' }));
    expect(await screen.findByText('nse_aaa')).toBeTruthy();
    expect(sent[0]).toEqual({
      method: 'POST',
      path: '/api/v1/enrollments/batch',
      body: { siteId: SITE, roomId: ROOM, count: 2, expiresInMinutes: 1440 },
    });
    // Har token — bitta kompyuter: har biriga o'z buyrug'i.
    expect(screen.getAllByTestId('enroll-command').map((e) => e.textContent)).toEqual(
      ['nse_aaa', 'nse_bbb'].map(
        (x) => `set "NETSCHOOL_ENROLL_TOKEN=${x}"\nstart /wait "" NetSchool-Student-Setup.exe --hub ${location.origin}`,
      ),
    );
    // Tasodifiy Escape yoki fonga bosish tokenlarni yo'qotmaydi: faqat "Yopish".
    fireEvent.keyDown(await dialog(), { key: 'Escape' });
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.pointerDown(document.body);
    fireEvent.click(document.body);
    expect(screen.getByText('nse_aaa')).toBeTruthy();
    fireEvent.click(within(await dialog()).getByRole('button', { name: 'Yopish' }));
    await waitFor(() => expect(screen.queryByText('nse_aaa')).toBeNull());
    expect(document.body.innerHTML).not.toContain('nse_');
  });

  test('panel creates a ChromeOS token and shows it once', async () => {
    const { sent } = renderPage(<EnrollmentsPage />, siteIt, fake());
    await screen.findByText('Ishlatilgan');
    await press("Chromebook'lar");
    const d = await dialog();
    await within(d).findByRole('option', { name: '101-xona' });
    fireEvent.change(within(d).getByLabelText('Xona'), { target: { value: ROOM } });
    fireEvent.change(within(d).getByLabelText('Kod necha kun ishlaydi'), { target: { value: '90' } });
    // Kompyuterlar chegarasi 1..5000 (bo'sh — cheklanmagan).
    const add = within(d).getByRole('button', { name: 'Kod olish' }) as HTMLButtonElement;
    fireEvent.change(within(d).getByLabelText("Ko'pi bilan nechta kompyuter (ixtiyoriy)"), {
      target: { value: '5001' },
    });
    expect(add.disabled).toBe(true);
    fireEvent.change(within(d).getByLabelText("Ko'pi bilan nechta kompyuter (ixtiyoriy)"), { target: { value: '40' } });
    fireEvent.click(add);
    expect(await screen.findByText('nsk_zzz')).toBeTruthy();
    // Google Admin'ga qo'yiladigan tayyor matn: hub manzili ham ichida (docs/poc/results/chromeos-manual.md).
    expect(
      screen.getByText(
        JSON.stringify({ hubOrigin: { Value: location.origin }, enrollmentToken: { Value: 'nsk_zzz' } }),
      ),
    ).toBeTruthy();
    expect(sent[0]).toEqual({
      method: 'POST',
      path: '/api/v1/enrollments/chromeos',
      body: { siteId: SITE, roomId: ROOM, expiresInDays: 90, maxDevices: 40 },
    });
    // Muddat tugashi va bekor qilish ro'yxatdan o'tgan Chromebook'larga ham ta'sir qiladi: matn buni aytadi.
    expect(screen.getByText(/keyingi foydalanuvchi almashganda ishlamay qoladi/)).toBeTruthy();
    fireEvent.click(within(await dialog()).getByRole('button', { name: 'Yopish' }));
    await waitFor(() => expect(screen.queryByText('nsk_zzz')).toBeNull());
    expect(document.body.innerHTML).not.toContain('nsk_');
  });

  test('panel creates a Windows room token and shows the install command once', async () => {
    const { sent } = renderPage(<EnrollmentsPage />, siteIt, fake());
    await screen.findByText('Ishlatilgan');
    await press('Butun Windows xonasi');
    const d = await dialog();
    await within(d).findByRole('option', { name: '101-xona' });
    fireEvent.change(within(d).getByLabelText('Xona'), { target: { value: ROOM } });
    // Standart muddat — 1 kun.
    expect((within(d).getByLabelText('Kod necha kun ishlaydi') as HTMLInputElement).value).toBe('1');
    // Standart chegara — 40 kompyuter.
    expect((within(d).getByLabelText("Ko'pi bilan nechta kompyuter (ixtiyoriy)") as HTMLInputElement).value).toBe('40');
    fireEvent.click(within(d).getByRole('button', { name: 'Kod olish' }));
    expect(
      await screen.findByText(
        `start /wait "" NetSchool-Student-Setup.exe --hub ${location.origin} --token nsk_zzz --ca hub-ca.pem`,
      ),
    ).toBeTruthy();
    // O'rnatuvchi oynasi uchun tayyor sozlama fayli.
    let saved: Blob | undefined;
    let name = '';
    const create = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      saved = blob as Blob;
      return 'blob:x';
    });
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      name = this.download;
    });
    fireEvent.click(screen.getByRole('button', { name: 'netschool-sozlama.json' }));
    expect(name).toBe('netschool-sozlama.json');
    expect(JSON.parse((await saved?.text()) ?? '')).toEqual({ hub: location.origin, token: 'nsk_zzz' });
    for (const spy of [create, revoke, click]) spy.mockRestore();
    // Eski paketning fayllari yangisida yo'q.
    expect((await dialog()).textContent).not.toContain('.cmd');
    expect(screen.getByRole('button', { name: 'Buyruqni nusxalash' })).toBeTruthy();
    expect(sent[0]).toEqual({
      method: 'POST',
      path: '/api/v1/enrollments/chromeos',
      body: { siteId: SITE, roomId: ROOM, expiresInDays: 1, maxDevices: 40, platform: 'windows' },
    });
    fireEvent.click(within(await dialog()).getByRole('button', { name: 'Yopish' }));
    await waitFor(() => expect(screen.queryByText(/nsk_zzz/)).toBeNull());
    expect(document.body.innerHTML).not.toContain('nsk_');
  });

  test('the Windows default of 40 can be cleared for an unlimited token', async () => {
    const { sent } = renderPage(<EnrollmentsPage />, siteIt, fake());
    await screen.findByText('Ishlatilgan');
    await press('Butun Windows xonasi');
    const d = await dialog();
    fireEvent.change(within(d).getByLabelText("Ko'pi bilan nechta kompyuter (ixtiyoriy)"), { target: { value: '' } });
    // Xona tanlanmaguncha kod olinmaydi: "Keyin tanlayman" ham ongli tanlov.
    fireEvent.click(within(d).getByRole('button', { name: 'Kod olish' }));
    expect((within(d).getByLabelText('Xona') as HTMLSelectElement).validity.valid).toBe(false);
    expect(sent).toEqual([]);
    fireEvent.change(within(d).getByLabelText('Xona'), { target: { value: 'later' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Kod olish' }));
    await screen.findByText(/Setup\.exe --hub/);
    expect(sent[0]?.body).toEqual({ siteId: SITE, expiresInDays: 1, platform: 'windows' });
  });

  test('working codes are listed apart from used, expired and stopped ones', async () => {
    renderPage(<EnrollmentsPage />, siteIt, fake());
    await screen.findByText('Ishlatilgan');
    // Ishlayotganlar: 101-xona uchun bir martalik kod va xonasiz Chromebook kodi — faqat ularda menyu bor.
    expect(screen.getAllByRole('button', { name: /^Boshqa amallar/ }).map((b) => b.getAttribute('aria-label'))).toEqual(
      ['Boshqa amallar: 101-xona, Alohida Windows kompyuter', "Boshqa amallar: Xonasiz, Chromebook'lar"],
    );
    const old = screen.getByText('Ishlatilgan va eskirgan kodlar (3)').closest('details') as HTMLElement;
    // Ishlatilgan kod qaysi kompyuterga ketgani ko'rinadi.
    expect(within(old).getByText('PC-101-01')).toBeTruthy();
    expect(within(old).getByText("Muddati o'tgan")).toBeTruthy();
    expect(within(old).getByText("To'xtatilgan")).toBeTruthy();
  });

  test('a working Chromebook code can be stopped after a warning', async () => {
    const { sent } = renderPage(<EnrollmentsPage />, siteIt, fake());
    await pick("Xonasiz, Chromebook'lar", "To'xtatish");
    const d = await dialog();
    expect(within(d).getByText(/keyingi foydalanuvchi almashganda ishlamay qoladi/)).toBeTruthy();
    expect(sent).toEqual([]);
    fireEvent.click(within(d).getByRole('button', { name: "To'xtatish" }));
    await waitFor(() =>
      expect(sent).toEqual([{ method: 'POST', path: `/api/v1/enrollments/chromeos/${id(80)}/revoke`, body: {} }]),
    );
  });

  test('a waiting one-time code can be stopped', async () => {
    const { sent } = renderPage(<EnrollmentsPage />, siteIt, fake());
    await pick('101-xona, Alohida Windows kompyuter', "To'xtatish");
    fireEvent.click(within(await dialog()).getByRole('button', { name: "To'xtatish" }));
    await waitFor(() =>
      expect(sent).toEqual([{ method: 'DELETE', path: `/api/v1/enrollments/${id(60)}`, body: undefined }]),
    );
  });

  test('CSV quotes names and neutralizes spreadsheet formulas', () => {
    expect(
      enrollmentsCsv([
        { token: 'nse_a', room: '101', expiresAt: AT },
        { token: 'nse_b', room: '=HYPERLINK("x"), 2', expiresAt: AT },
      ]),
    ).toBe(`token,room,expiresAt\r\nnse_a,101,${AT}\r\nnse_b,"'=HYPERLINK(""x""), 2",${AT}\r\n`);
  });
});
