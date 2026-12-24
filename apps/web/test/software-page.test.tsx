// @vitest-environment jsdom
import type { SoftwareAction } from '@netschool/contracts';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ApiFailure } from '../src/api/client.ts';
import { SoftwarePage } from '../src/software/software-page.tsx';
import { AT, type Fake, id, orgAdmin, renderPage, siteIt, sites } from './support/admin.tsx';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const PACKAGE = id(70);
const ACTION = id(80);
const pkg = {
  id: PACKAGE,
  kind: 'msi' as const,
  name: '7-Zip',
  version: '24.9',
  fileName: '7z.msi',
  size: 2_000_000,
  sha256: 'a'.repeat(64),
  createdAt: AT,
};
const action = (over: Partial<SoftwareAction> = {}): SoftwareAction => ({
  id: ACTION,
  type: 'install',
  status: 'paused',
  packageName: '7-Zip',
  packageVersion: '24.9',
  batchSize: 10,
  createdAt: AT,
  summary: { queued: 5, pending: 0, done: 1, failed: 9, expired: 0, cancelled: 0 },
  targets: [
    {
      deviceId: id(90),
      hostname: 'PC-1',
      siteId: id(2),
      status: 'failed',
      code: 'unsigned',
      rebootRequired: false,
      finishedAt: AT,
    },
    {
      deviceId: id(91),
      hostname: 'PC-2',
      siteId: id(2),
      status: 'done',
      code: null,
      rebootRequired: true,
      finishedAt: AT,
    },
  ],
  ...over,
});
const fake: Fake = {
  get: (p) => {
    if (p === '/api/v1/sites') return { sites };
    if (p === '/api/v1/software/packages') return { packages: [pkg] };
    if (p === '/api/v1/software/actions') return { actions: [action({ targets: undefined })] };
    if (p === `/api/v1/software/actions/${ACTION}`) return action();
    return undefined;
  },
  send: (method, path) => {
    if (method === 'UPLOAD') return pkg;
    if (path === '/api/v1/software/actions/preview') return { deviceCount: 40, noHelper: 2, outdated: 1, offline: 3 };
    return action({ status: 'running' });
  },
};

// Qatordagi asosiy tugma → "qayerda" oynasi → butun universitet → tasdiq.
async function deploy(button: string) {
  fireEvent.click(await screen.findByRole('button', { name: button }));
  fireEvent.click(await screen.findByLabelText('Butun universitet'));
  fireEvent.click(screen.getByRole('button', { name: 'Davom etish' }));
  await screen.findByRole('button', { name: 'Tasdiqlash' });
  return screen.getByRole('dialog', { name: button });
}
async function openMenu(name: string) {
  fireEvent.keyDown(await screen.findByRole('button', { name: `Boshqa amallar: ${name}` }), { key: 'Enter' });
  return (await screen.findAllByRole('menuitem')).map((item) => item.textContent);
}
async function chooseFile(name: string) {
  fireEvent.click(await screen.findByRole('button', { name: "Dastur qo'shish" }));
  fireEvent.change(screen.getByLabelText('Dastur fayli'), { target: { files: [new File(['x'], name)] } });
}
const addButton = () => screen.getByRole<HTMLButtonElement>('button', { name: "Qo'shish" });

describe('software page', () => {
  test('the organization admin uploads an MSI with its name and version', async () => {
    const { sent } = renderPage(<SoftwarePage />, orgAdmin, fake);
    await chooseFile('Chrome 139.msi');
    expect(addButton().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Nomi'), { target: { value: 'Chrome' } });
    fireEvent.change(screen.getByLabelText('Versiya'), { target: { value: '139' } });
    fireEvent.click(addButton());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      method: 'UPLOAD',
      path: '/api/v1/software/packages?name=Chrome&version=139&fileName=Chrome+139.msi',
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  test('a failed upload keeps the dialog and what was typed', async () => {
    renderPage(<SoftwarePage />, orgAdmin, {
      ...fake,
      send: () => {
        throw new ApiFailure(409, 'conflict', 'x', null, 'package_exists');
      },
    });
    await chooseFile('Chrome 139.msi');
    fireEvent.change(screen.getByLabelText('Nomi'), { target: { value: 'Chrome' } });
    fireEvent.change(screen.getByLabelText('Versiya'), { target: { value: '139' } });
    fireEvent.click(addButton());
    expect((await screen.findByRole('alert')).textContent).toBe("Bu fayl ro'yxatda allaqachon bor");
    expect(screen.getByLabelText<HTMLInputElement>('Nomi').value).toBe('Chrome');
    expect(addButton().disabled).toBe(false);
  });

  test('the dialog stays until the upload ends, so its failure is never lost', async () => {
    let fail!: (err: unknown) => void;
    renderPage(<SoftwarePage />, orgAdmin, {
      ...fake,
      send: () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    });
    await chooseFile('Chrome 139.msi');
    fireEvent.change(screen.getByLabelText('Nomi'), { target: { value: 'Chrome' } });
    fireEvent.change(screen.getByLabelText('Versiya'), { target: { value: '139' } });
    fireEvent.click(addButton());
    const cancel = screen.getByRole<HTMLButtonElement>('button', { name: 'Bekor qilish' });
    await waitFor(() => expect(cancel.disabled).toBe(true));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fail(new ApiFailure(409, 'conflict', 'x', null, 'package_exists'));
    expect((await screen.findByRole('alert')).textContent).toBe("Bu fayl ro'yxatda allaqachon bor");
  });

  test('a refused result page is not asked again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const path = `/api/v1/software/actions/${ACTION}`;
    const { gets } = renderPage(
      <SoftwarePage />,
      siteIt,
      {
        ...fake,
        get: (p) => {
          if (p === path) throw new ApiFailure(403, 'scope_denied', 'no', null);
          return fake.get(p);
        },
      },
      `/software?action=${ACTION}`,
    );
    await screen.findByRole('alert');
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(gets.filter((p) => p === path)).toHaveLength(1);
  });

  const release = { ...pkg, id: id(71), kind: 'netschool' as const, name: 'NetSchool', version: 'abc1234' };
  const withRelease: Fake = {
    ...fake,
    get: (p) => (p === '/api/v1/software/packages' ? { packages: [release, pkg] } : fake.get(p)),
  };

  test('a NetSchool release is deployed as an update, an MSI never is', async () => {
    const { sent } = renderPage(<SoftwarePage />, orgAdmin, withRelease);
    await screen.findByRole('button', { name: 'Yangilash: NetSchool abc1234' });
    expect(screen.queryByRole('button', { name: "O'rnatish: NetSchool abc1234" })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Yangilash: 7-Zip 24.9' })).toBeNull();
    expect(await openMenu('NetSchool abc1234')).toEqual(["Ro'yxatdan olib tashlash"]);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await deploy('Yangilash: NetSchool abc1234');
    // Dars va imtihon yozuvi vaqtida hub yangilanishni ushlab turadi: admin buni xato deb o'ylamasin.
    expect(screen.getByText(/Dars yoki imtihon yozuvi ketayotgan kompyuterda/)).toBeTruthy();
    expect(sent[0]?.body).toMatchObject({ type: 'update', packageId: release.id });
  });

  test('only the organization admin is offered NetSchool releases', async () => {
    renderPage(<SoftwarePage />, siteIt, withRelease);
    expect(await screen.findByRole('button', { name: "O'rnatish: 7-Zip 24.9" })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /NetSchool abc1234/ })).toBeNull();
    expect(screen.getByText("Faqat universitet administratori o'rnatadi")).toBeTruthy();
  });

  test('a release is uploaded without typing its name or version', async () => {
    const { sent } = renderPage(<SoftwarePage />, orgAdmin, fake);
    await chooseFile('netschool-abc1234.nsu');
    expect(screen.queryByLabelText('Nomi')).toBeNull();
    fireEvent.click(addButton());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.path).toContain('fileName=netschool-abc1234.nsu');
  });

  test('IT support deploys but cannot upload or retire', async () => {
    renderPage(<SoftwarePage />, siteIt, fake);
    expect(await openMenu('7-Zip 24.9')).toEqual(["Kompyuterlardan o'chirish"]);
    expect(screen.queryByText("Dastur qo'shish")).toBeNull();
  });

  test('an empty catalog offers adding a program only to the organization admin', async () => {
    const empty: Fake = {
      get: (p) => (p.endsWith('/packages') ? { packages: [] } : p.endsWith('/actions') ? { actions: [] } : fake.get(p)),
    };
    renderPage(<SoftwarePage />, orgAdmin, empty);
    await screen.findByText(/Dastur faylini bir marta qo'shing/);
    expect(screen.getAllByRole('button', { name: "Dastur qo'shish" })).toHaveLength(1);
    expect(screen.queryByText("O'rnatishlar holati")).toBeNull();
    cleanup();
    renderPage(<SoftwarePage />, siteIt, empty);
    await screen.findByText(/Uni universitet administratori qo'shadi/);
    expect(screen.queryByRole('button', { name: "Dastur qo'shish" })).toBeNull();
  });

  test('retiring a program asks first', async () => {
    const { sent } = renderPage(<SoftwarePage />, orgAdmin, fake);
    await openMenu('7-Zip 24.9');
    fireEvent.click(screen.getByRole('menuitem', { name: "Ro'yxatdan olib tashlash" }));
    const dialog = await screen.findByRole('dialog');
    expect(sent).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: "Ro'yxatdan olib tashlash" }));
    await waitFor(() =>
      expect(sent[0]).toMatchObject({ method: 'DELETE', path: `/api/v1/software/packages/${PACKAGE}` }),
    );
  });

  test('a program is removed from computers through the row menu', async () => {
    const { sent } = renderPage(<SoftwarePage />, orgAdmin, fake);
    await openMenu('7-Zip 24.9');
    fireEvent.click(screen.getByRole('menuitem', { name: "Kompyuterlardan o'chirish" }));
    fireEvent.click(await screen.findByLabelText('Butun universitet'));
    fireEvent.click(screen.getByRole('button', { name: 'Davom etish' }));
    await waitFor(() => expect(sent[0]?.body).toMatchObject({ type: 'uninstall', packageId: PACKAGE }));
  });

  test('a deployment shows the device count and needs it typed', async () => {
    const { sent, router } = renderPage(<SoftwarePage />, orgAdmin, fake);
    const dialog = await deploy("O'rnatish: 7-Zip 24.9");
    expect(sent[0]?.body).toEqual({
      type: 'install',
      packageId: PACKAGE,
      scope: { kind: 'organization' },
      batchSize: 10,
    });
    expect(within(dialog).getByText("2 tasida NetSchool to'liq o'rnatilmagan, o'tkazib yuboriladi")).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('Kompyuterlar sonini yozing'), { target: { value: '40' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tasdiqlash' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ path: '/api/v1/software/actions', body: { confirmDeviceCount: 40 } });
    // Yaratilgach darhol o'sha o'rnatishning natijasi ochiladi.
    expect(await screen.findByText('PC-1')).toBeTruthy();
    expect(router.state.location.search).toBe(`?action=${ACTION}`);
  });

  test('cancelling the confirmation returns to the same choice', async () => {
    renderPage(<SoftwarePage />, orgAdmin, fake);
    const dialog = await deploy("O'rnatish: 7-Zip 24.9");
    fireEvent.click(within(dialog).getByRole('button', { name: 'Bekor qilish' }));
    expect((await screen.findByLabelText<HTMLInputElement>('Butun universitet')).checked).toBe(true);
  });

  test('a refused preview is explained in the dialog', async () => {
    renderPage(<SoftwarePage />, orgAdmin, {
      ...fake,
      send: () => {
        throw new ApiFailure(409, 'conflict', 'x', null, 'publishers_not_configured');
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: "O'rnatish: 7-Zip 24.9" }));
    fireEvent.click(await screen.findByLabelText('Butun universitet'));
    fireEvent.click(screen.getByRole('button', { name: 'Davom etish' }));
    expect(within(await screen.findByRole('dialog')).getByRole('alert').textContent).toMatch(/SOFTWARE_PUBLISHERS/);
  });

  test('the number of computers at a time is sent and must be 1 to 500', async () => {
    const { sent } = renderPage(<SoftwarePage />, orgAdmin, fake);
    fireEvent.click(await screen.findByRole('button', { name: "O'rnatish: 7-Zip 24.9" }));
    fireEvent.click(await screen.findByLabelText('Butun universitet'));
    const go = screen.getByRole<HTMLButtonElement>('button', { name: 'Davom etish' });
    fireEvent.change(screen.getByLabelText('Bir vaqtda nechta kompyuter'), { target: { value: '501' } });
    expect(screen.getByRole('alert').textContent).toBe('1 dan 500 gacha son yozing');
    expect(go.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Bir vaqtda nechta kompyuter'), { target: { value: '25' } });
    fireEvent.click(go);
    await waitFor(() => expect(sent[0]?.body).toMatchObject({ batchSize: 25 }));
  });

  test('zero eligible devices shows the mismatch counts and blocks confirmation', async () => {
    const { sent } = renderPage(<SoftwarePage />, orgAdmin, {
      ...fake,
      send: () => ({
        deviceCount: 3,
        eligibleCount: 0,
        osMismatch: 2,
        archMismatch: 1,
        offline: 0,
        outdated: 0,
        noHelper: 0,
      }),
    });
    const dialog = within(await deploy("O'rnatish: 7-Zip 24.9"));
    expect(dialog.getByText('Mos keladigan kompyuterlar: 0')).toBeTruthy();
    expect(dialog.getByText("2 tasi boshqa operatsion tizimda, o'tkazib yuboriladi")).toBeTruthy();
    expect(dialog.getByText("1 tasining protsessori mos emas, o'tkazib yuboriladi")).toBeTruthy();
    // Nol sonlar ko'rsatilmaydi.
    expect(dialog.queryByText(/aloqada emas/)).toBeNull();
    expect(dialog.getByRole('alert')).toBeTruthy();
    const confirm = dialog.getByRole<HTMLButtonElement>('button', { name: 'Tasdiqlash' });
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(sent).toHaveLength(1);
  });

  test('a paused deployment shows why and can continue or be cancelled', async () => {
    const { sent } = renderPage(<SoftwarePage />, orgAdmin, fake);
    fireEvent.click(
      await screen.findByRole('button', { name: /7-Zip 24\.9.*Pauzada.*15 tadan 1 tasi tayyor.*9 tasida xato/ }),
    );
    expect(await screen.findByText('PC-1')).toBeTruthy();
    expect(screen.getByText(/o'zi to'xtadi/)).toBeTruthy();
    expect(screen.getByText("Faylda ishonchli imzo yo'q, uni rasmiy saytdan oling")).toBeTruthy();
    expect(screen.getByText('Kompyuterni qayta yuklash kerak')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Davom ettirish' }));
    await waitFor(() => expect(sent[0]?.path).toBe(`/api/v1/software/actions/${ACTION}/resume`));
    // Bitta noto'g'ri bosish butun universitet rollout'ini to'xtatmasin: avval tasdiq.
    fireEvent.click(screen.getByRole('button', { name: "Butunlay to'xtatish" }));
    const dialog = await screen.findByRole('dialog');
    expect(sent).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: "Butunlay to'xtatish" }));
    await waitFor(() => expect(sent[1]?.path).toBe(`/api/v1/software/actions/${ACTION}/cancel`));
  });

  test('every result code reads as text, not as a raw code', async () => {
    const codes = [
      'format_unsupported',
      'package_unreadable',
      'signature_check_failed',
      'untrusted_publisher',
      'not_supported',
      'uninstall_failed',
      'unsupported_os',
      'install_failed',
      'no_rollback_package',
    ];
    const targets = codes.map((code, i) => ({
      deviceId: id(100 + i),
      hostname: `PC-${i}`,
      siteId: id(2),
      status: 'failed' as const,
      code,
      rebootRequired: false,
      finishedAt: AT,
    }));
    const get = (p: string) => (p === `/api/v1/software/actions/${ACTION}` ? action({ targets }) : fake.get(p));
    renderPage(<SoftwarePage />, orgAdmin, { ...fake, get }, `/software?action=${ACTION}`);
    await screen.findByText('PC-0');
    for (const code of codes) expect(screen.queryByText(code), code).toBeNull();
    expect(screen.queryByText(/Noma'lum xato/)).toBeNull();
    expect(screen.getByText("O'rnatish bajarilmadi")).toBeTruthy();
  });
});
