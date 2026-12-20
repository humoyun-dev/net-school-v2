// @vitest-environment jsdom
import type { SoftwareAction } from '@netschool/contracts';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { SoftwarePage } from '../src/software/software-page.tsx';
import { AT, type Fake, id, orgAdmin, renderPage, siteIt, sites } from './support/admin.tsx';

afterEach(cleanup);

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

describe('software page', () => {
  test('the organization admin uploads an MSI with its name and version', async () => {
    const { sent } = renderPage(<SoftwarePage />, orgAdmin, fake);
    const file = new File(['x'], 'Chrome 139.msi');
    fireEvent.change(await screen.findByLabelText('Paket fayli (.msi, .deb, .rpm, .pkg yoki .nsu)'), {
      target: { files: [file] },
    });
    fireEvent.change(screen.getByLabelText('Nomi'), { target: { value: 'Chrome' } });
    fireEvent.change(screen.getByLabelText('Versiya'), { target: { value: '139' } });
    fireEvent.click(screen.getByRole('button', { name: 'Katalogga yuklash' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      method: 'UPLOAD',
      path: '/api/v1/software/packages?name=Chrome&version=139&fileName=Chrome+139.msi',
    });
  });

  const release = { ...pkg, id: id(71), kind: 'netschool' as const, name: 'NetSchool', version: 'abc1234' };
  const withRelease: Fake = {
    ...fake,
    get: (p) => (p === '/api/v1/software/packages' ? { packages: [release, pkg] } : fake.get(p)),
  };

  test('a NetSchool release is deployed as an update, an MSI never is', async () => {
    const { sent } = renderPage(<SoftwarePage />, orgAdmin, withRelease);
    await screen.findByRole('option', { name: 'NetSchool abc1234' });
    expect(screen.getByRole('option', { name: "NetSchool'ni yangilash" })).toBeTruthy();
    expect(screen.queryByRole('option', { name: "O'chirish" })).toBeNull();
    fireEvent.click(screen.getByLabelText('Butun universitet'));
    fireEvent.click(screen.getByRole('button', { name: 'Davom etish' }));
    await screen.findByRole('dialog');
    expect(sent[0]?.body).toMatchObject({ type: 'update', packageId: release.id });
  });

  test('only the organization admin is offered NetSchool releases', async () => {
    renderPage(<SoftwarePage />, siteIt, withRelease);
    expect(await screen.findByRole('option', { name: '7-Zip 24.9' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'NetSchool abc1234' })).toBeNull();
  });

  test('a release is uploaded without typing its name or version', async () => {
    const { sent } = renderPage(<SoftwarePage />, orgAdmin, fake);
    const file = new File(['x'], 'netschool-abc1234.nsu');
    fireEvent.change(await screen.findByLabelText('Paket fayli (.msi, .deb, .rpm, .pkg yoki .nsu)'), {
      target: { files: [file] },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Katalogga yuklash' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.path).toContain('fileName=netschool-abc1234.nsu');
  });

  test('IT support deploys but cannot upload', async () => {
    renderPage(<SoftwarePage />, siteIt, fake);
    expect(await screen.findByRole('option', { name: '7-Zip 24.9' })).toBeTruthy();
    expect(screen.queryByLabelText('Paket fayli (.msi, .deb, .rpm, .pkg yoki .nsu)')).toBeNull();
  });

  test('a deployment shows the device count and needs it typed', async () => {
    const { sent } = renderPage(<SoftwarePage />, orgAdmin, fake);
    await screen.findByRole('option', { name: '7-Zip 24.9' });
    fireEvent.click(screen.getByLabelText('Butun universitet'));
    fireEvent.click(screen.getByRole('button', { name: 'Davom etish' }));
    const dialog = await screen.findByRole('dialog');
    expect(sent[0]?.body).toEqual({
      type: 'install',
      packageId: PACKAGE,
      scope: { kind: 'organization' },
      batchSize: 10,
    });
    expect(within(dialog).getByText('Helper o‘rnatilmagan: 2')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('Qurilmalar sonini yozing'), { target: { value: '40' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tasdiqlash' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ path: '/api/v1/software/actions', body: { confirmDeviceCount: 40 } });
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
    await screen.findByRole('option', { name: '7-Zip 24.9' });
    fireEvent.click(screen.getByLabelText('Butun universitet'));
    fireEvent.click(screen.getByRole('button', { name: 'Davom etish' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('Mos qurilmalar: 0')).toBeTruthy();
    expect(dialog.getByText('Operatsion tizimi mos emas: 2')).toBeTruthy();
    expect(dialog.getByText('Protsessori mos emas: 1')).toBeTruthy();
    expect(dialog.getByRole('alert')).toBeTruthy();
    const confirm = dialog.getByRole<HTMLButtonElement>('button', { name: 'Tasdiqlash' });
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(sent).toHaveLength(1);
  });

  test('a paused deployment shows why and can continue or be cancelled', async () => {
    const { sent } = renderPage(<SoftwarePage />, orgAdmin, fake);
    fireEvent.click(await screen.findByRole('button', { name: /7-Zip 24\.9.*To'xtatilgan/ }));
    expect(await screen.findByText('PC-1')).toBeTruthy();
    expect(screen.getByText('Imzo yo‘q yoki ishonchsiz')).toBeTruthy();
    expect(screen.getByText('Qayta yuklash kerak')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Davom ettirish' }));
    await waitFor(() => expect(sent[0]?.path).toBe(`/api/v1/software/actions/${ACTION}/resume`));
    // Bitta noto'g'ri bosish butun universitet rollout'ini to'xtatmasin: avval tasdiq.
    fireEvent.click(screen.getByRole('button', { name: 'Tarqatishni bekor qilish' }));
    const dialog = await screen.findByRole('dialog');
    expect(sent).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tasdiqlash' }));
    await waitFor(() => expect(sent[1]?.path).toBe(`/api/v1/software/actions/${ACTION}/cancel`));
  });

  test('every Unix result code reads as text, not as a raw code', async () => {
    const codes = [
      'format_unsupported',
      'package_unreadable',
      'signature_check_failed',
      'untrusted_publisher',
      'not_supported',
      'uninstall_failed',
      'unsupported_os',
      'install_failed',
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
    renderPage(<SoftwarePage />, orgAdmin, { ...fake, get });
    fireEvent.click(await screen.findByRole('button', { name: /7-Zip 24\.9.*To'xtatilgan/ }));
    await screen.findByText('PC-0');
    for (const code of codes) expect(screen.queryByText(code), code).toBeNull();
    expect(screen.getByText("O'rnatish bajarilmadi")).toBeTruthy();
  });
});
