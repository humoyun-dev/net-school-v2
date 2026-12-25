// @vitest-environment jsdom
import type { MeResponse } from '@netschool/contracts';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ApiProvider } from '../src/api/api-context.tsx';
import { type Api, ApiFailure } from '../src/api/client.ts';
import { SessionContextForTest } from '../src/auth/session.tsx';
import { LocaleProvider } from '../src/i18n/i18n.tsx';
import { PoliciesPage } from '../src/policies/policies-page.tsx';
import { Toaster } from '../src/ui/toast.tsx';

afterEach(cleanup);

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SITE = id(2);
const AT = '2026-11-12T10:00:00.000Z';
const orgAdmin: MeResponse = {
  user: { id: id(4), username: 'a', displayName: 'Admin', mustChangePassword: false },
  organizationId: id(9),
  assignments: [{ role: 'school_admin', siteId: null }],
  roomIds: [],
};
const version = (v: number, document: unknown, over: Record<string, unknown> = {}) => ({
  id: id(100 + v),
  layer: 'baseline',
  siteId: null,
  lessonId: null,
  version: v,
  document,
  contentHash: 'h',
  createdBy: id(4),
  createdAt: AT,
  restoredFrom: null,
  ...over,
});
const effective = {
  web: { blocked: ['bad.com'] },
  browser: { managed: true, incognito: 'allowed', devTools: 'allowed' },
  os: { standardUser: false, blockAppInstall: false, lockWallpaper: false, allowedApps: [], wallpaperImage: null },
};
const IMAGE = { sha256: 'ab'.repeat(32), contentType: 'image/png', size: 1234 };
const BLOCK = "Dastur o'rnatish va o'chirishni taqiqlash";
const v1 = version(1, { schemaVersion: 1, web: { blocked: ['bad.com'] }, browser: { managed: true } });

function setup(
  h: {
    put?: (body: unknown, headers: Record<string, string>) => unknown;
    impact?: number;
    current?: unknown;
    versions?: unknown[];
    site?: { current: unknown; effective: unknown };
    fail?: () => boolean;
    apps?: unknown[];
  } = {},
) {
  const sent: { method: string; path: string; body: unknown; headers?: Record<string, string> }[] = [];
  const uploads: string[] = [];
  const api = {
    upload: vi.fn(async (path: string) => {
      uploads.push(path);
      return IMAGE;
    }),
    get: vi.fn(async (path: string) => {
      if (path === '/api/v1/sites') return { sites: [{ id: SITE, name: 'Bosh bino' }] };
      if (path === `/api/v1/policies/baseline?siteId=${SITE}`) return h.site;
      if (path === `/api/v1/policies/baseline/versions?siteId=${SITE}`) return { versions: [] };
      if (h.apps && path.startsWith('/api/v1/policies/apps')) return { apps: h.apps };
      if (h.fail?.()) throw new ApiFailure(503, 'unavailable', 'x', null);
      if (path === '/api/v1/policies/baseline') return { current: h.current ?? v1, effective };
      if (path === '/api/v1/policies/baseline/impact') return { deviceCount: h.impact ?? 0 };
      if (path === '/api/v1/policies/baseline/versions') return { versions: h.versions ?? [v1] };
      throw new Error(`unexpected GET ${path}`);
    }),
    send: vi.fn(
      async (method: string, path: string, body: unknown, _s: unknown, opts?: { headers?: Record<string, string> }) => {
        sent.push({ method, path, body, headers: opts?.headers });
        if (method === 'PUT' && path.startsWith('/api/v1/policies/baseline'))
          return h.put?.(body, opts?.headers ?? {}) ?? version(2, body);
        if (path.includes('/restore')) return version(2, v1.document, { restoredFrom: v1.id });
        return null;
      },
    ),
  } as unknown as Api;
  const router = createMemoryRouter([{ path: '/policies', element: <PoliciesPage /> }], {
    initialEntries: ['/policies'],
  });
  render(
    <LocaleProvider initial="uz">
      <ApiProvider api={api}>
        <SessionContextForTest me={orgAdmin}>
          <RouterProvider router={router} />
          <Toaster />
        </SessionContextForTest>
      </ApiProvider>
    </LocaleProvider>,
  );
  return { sent, uploads };
}

describe('policies page', () => {
  test('saves baseline with If-Match and shows conflict message on 409', async () => {
    let conflict = false;
    const { sent } = setup({
      put: () => {
        if (conflict) throw new ApiFailure(409, 'conflict', 'Conflict', null);
        return version(2, {});
      },
    });
    const box = (await screen.findByLabelText('Bloklangan saytlar')) as HTMLTextAreaElement;
    expect(box.value).toBe('bad.com');
    fireEvent.change(box, { target: { value: 'bad.com\nGame.com' } });
    fireEvent.click(screen.getByLabelText('Yashirin rejimni taqiqlash'));
    fireEvent.click(screen.getByRole('button', { name: 'Saqlash' }));
    await waitFor(() => expect(sent.some((s) => s.method === 'PUT')).toBe(true));
    const put = sent.find((s) => s.method === 'PUT');
    expect(put?.headers).toEqual({ 'if-match': '1' });
    expect(put?.body).toEqual({
      schemaVersion: 1,
      web: { blocked: ['bad.com', 'game.com'] },
      browser: { managed: true, incognito: 'disabled', devTools: 'allowed' },
      os: { standardUser: false, blockAppInstall: false, lockWallpaper: false, allowedApps: [] },
    });
    expect(await screen.findByText(/^Saqlandi/)).toBeTruthy();
    conflict = true;
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Saqlash' })).toBeNull());
    fireEvent.change(box, { target: { value: 'game.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Saqlash' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/boshqa odam o'zgartirdi/);
    // Yozilgani yo'qolmaydi; "Bekor qilish" hub'dagi holatni qaytaradi.
    expect(box.value).toBe('game.com');
    fireEvent.click(screen.getByRole('button', { name: 'Bekor qilish' }));
    await waitFor(() => expect(box.value).toBe('bad.com'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('saving keeps the allowed apps already in the document', async () => {
    const telegram = { name: 'Telegram', publisher: 'O=TELEGRAM FZ-LLC, C=AE', product: 'TELEGRAM DESKTOP' };
    const { sent } = setup({
      current: version(1, { schemaVersion: 1, os: { blockAppInstall: true, allowedApps: [telegram] } }),
    });
    const box = (await screen.findByLabelText('Bloklangan saytlar')) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'game.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Saqlash' }));
    await waitFor(() => expect(sent.some((s) => s.method === 'PUT')).toBe(true));
    const body = sent.find((s) => s.method === 'PUT')?.body as { os: unknown };
    expect(body.os).toMatchObject({
      blockAppInstall: true,
      allowedApps: [telegram],
    });
  });

  test('allowed apps: rows are added, validated client-side and saved', async () => {
    const { sent } = setup({ current: version(1, { schemaVersion: 1, os: { blockAppInstall: true } }) });
    await screen.findByLabelText('Bloklangan saytlar');
    fireEvent.click(screen.getByRole('button', { name: "Dastur qo'shish" }));
    fireEvent.change(screen.getByLabelText('Dastur nomi 1'), { target: { value: 'Telegram' } });
    fireEvent.change(screen.getByLabelText('Ishlab chiqaruvchi 1'), { target: { value: 'CN=bad' } });
    fireEvent.change(screen.getByLabelText('Mahsulot 1'), { target: { value: '*' } });
    fireEvent.click(screen.getByRole('button', { name: 'Saqlash' }));
    expect(screen.getByText(/Ko'pi bilan 50 ta/)).toBeTruthy();
    // Xato joyi ekrandan tashqarida bo'lishi mumkin: saqlash panelida ham aytiladi.
    expect(screen.getByText(/xato maydon bor/)).toBeTruthy();
    expect(sent.filter((s) => s.method === 'PUT')).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('Ishlab chiqaruvchi 1'), {
      target: { value: 'O=TELEGRAM FZ-LLC, C=AE' },
    });
    fireEvent.change(screen.getByLabelText('Mahsulot 1'), { target: { value: 'TELEGRAM DESKTOP' } });
    fireEvent.click(screen.getByRole('button', { name: "Dastur qo'shish" }));
    fireEvent.click(screen.getByRole('button', { name: "Dastur qo'shish" }));
    fireEvent.click(screen.getByRole('button', { name: 'Olib tashlash 3' }));
    // Bo'sh qator saqlanmaydi.
    fireEvent.click(screen.getByRole('button', { name: 'Saqlash' }));
    await waitFor(() => expect(sent.some((s) => s.method === 'PUT')).toBe(true));
    const body = sent.find((s) => s.method === 'PUT')?.body as { os: unknown };
    expect(body.os).toMatchObject({
      allowedApps: [{ name: 'Telegram', publisher: 'O=TELEGRAM FZ-LLC, C=AE', product: 'TELEGRAM DESKTOP' }],
    });
  });

  test('apps found on the PCs are ticked instead of typed', async () => {
    const telegram = { name: 'Telegram', publisher: 'O=TELEGRAM FZ-LLC, C=AE', product: 'TELEGRAM DESKTOP' };
    const zoom = { name: 'Zoom', publisher: 'O=ZOOM, INC., C=US', product: 'ZOOM' };
    const own = { name: 'Slack', publisher: 'O=SLACK, C=US', product: 'SLACK' };
    const none = { publisher: null, product: null };
    const { sent } = setup({
      current: version(1, { schemaVersion: 1, os: { blockAppInstall: true, allowedApps: [telegram, own] } }),
      apps: [
        { ...telegram, works: false, deviceCount: 5 },
        { ...zoom, works: false, deviceCount: 2 },
        { name: 'Word', works: true, ...none, deviceCount: 5 },
        { name: "O'yin", works: false, ...none, deviceCount: 1 },
      ],
    });
    const tick = async (name: string) => (await screen.findByRole('checkbox', { name })) as HTMLInputElement;
    expect((await tick('Telegram')).checked).toBe(true);
    expect((await tick('Zoom')).checked).toBe(false);
    expect(screen.getByText('ZOOM, INC., ZOOM')).toBeTruthy();
    expect(screen.getAllByText('5 ta kompyuterda')).toHaveLength(2);
    // Ishlaydigan va imzosiz dasturlar ko'rinadi, lekin belgilanmaydi.
    expect(within(screen.getByRole('region', { name: /Taqiq paytida ham/ })).getByText('Word')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: /imzosi yo'q/ })).getByText("O'yin")).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: 'Word' })).toBeNull();
    // Kompyuterlarda topilmagan Slack qo'lda kiritilganlar orasida qoladi, Telegram takrorlanmaydi.
    expect(screen.getAllByDisplayValue(/Telegram|Slack/).map((e) => (e as HTMLInputElement).value)).toEqual(['Slack']);

    fireEvent.change(screen.getByLabelText('Dastur qidirish'), { target: { value: 'zoo' } });
    expect(screen.queryByRole('checkbox', { name: 'Telegram' })).toBeNull();
    // Yorliq nomi boshqacha bo'lishi mumkin (3ds Max o'rnida "MaxFind"): mahsulot nomi bo'yicha ham topiladi.
    fireEvent.change(screen.getByLabelText('Dastur qidirish'), { target: { value: 'telegram desktop' } });
    expect(await tick('Telegram')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Dastur qidirish'), { target: { value: 'zoo' } });
    fireEvent.click(await tick('Zoom'));
    fireEvent.change(screen.getByLabelText('Dastur qidirish'), { target: { value: '' } });
    fireEvent.click(await tick('Telegram'));
    fireEvent.click(screen.getByRole('button', { name: 'Saqlash' }));
    await waitFor(() => expect(sent.some((s) => s.method === 'PUT')).toBe(true));
    const body = sent.find((s) => s.method === 'PUT')?.body as { os: unknown };
    expect(body.os).toMatchObject({ allowedApps: [own, zoom] });
  });

  test('an app allowed for the whole organization is ticked and fixed in a building', async () => {
    const telegram = { name: 'Telegram', publisher: 'O=TELEGRAM FZ-LLC, C=AE', product: 'TELEGRAM DESKTOP' };
    const os = { ...effective.os, blockAppInstall: true, allowedApps: [telegram] };
    setup({
      site: { current: null, effective: { ...effective, os } },
      apps: [{ ...telegram, works: false, deviceCount: 1 }],
    });
    await screen.findByLabelText('Bloklangan saytlar');
    fireEvent.change(await screen.findByLabelText('Qayerda ishlaydi'), { target: { value: SITE } });
    const box = (await screen.findByRole('checkbox', { name: 'Telegram' })) as HTMLInputElement;
    expect([box.checked, box.disabled]).toEqual([true, true]);
    expect(box.closest('label')?.textContent).toContain('butun universitetda yoqilgan');
  });

  test('uploading an image puts its sha256 into the baseline document', async () => {
    const { sent, uploads } = setup();
    const input = await screen.findByLabelText('Rasm tanlash');
    fireEvent.change(input, { target: { files: [new File(['x'], 'fon.png', { type: 'image/png' })] } });
    await waitFor(() => expect(uploads).toEqual(['/api/v1/policies/wallpaper-image']));
    expect(await screen.findByAltText("Fon rasmi ko'rinishi")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Saqlash' }));
    await waitFor(() => expect(sent.some((s) => s.method === 'PUT')).toBe(true));
    const body = sent.find((s) => s.method === 'PUT')?.body as { os: { wallpaperImage: unknown } };
    expect(body.os.wallpaperImage).toEqual(IMAGE);
  });

  test('a file that is not a jpg or png is not uploaded', async () => {
    const { uploads } = setup();
    const input = await screen.findByLabelText('Rasm tanlash');
    fireEvent.change(input, { target: { files: [new File(['x'], 'fon.gif', { type: 'image/gif' })] } });
    expect(await screen.findByText('Faqat JPG yoki PNG, 10 MB gacha.')).toBeTruthy();
    expect(uploads).toEqual([]);
  });

  test('a corrupt image that browser cannot decode is not uploaded', async () => {
    const decode = vi.fn().mockRejectedValue(new Error('corrupt'));
    vi.stubGlobal('createImageBitmap', decode);
    try {
      const { uploads } = setup();
      const input = await screen.findByLabelText('Rasm tanlash');
      fireEvent.change(input, { target: { files: [new File(['x'], 'fon.png', { type: 'image/png' })] } });
      expect(await screen.findByText('Faqat JPG yoki PNG, 10 MB gacha.')).toBeTruthy();
      expect(decode).toHaveBeenCalledTimes(1);
      expect(uploads).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('a decodable image is uploaded after the decode check', async () => {
    const close = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ close }));
    try {
      const { uploads } = setup();
      const input = await screen.findByLabelText('Rasm tanlash');
      fireEvent.change(input, { target: { files: [new File(['x'], 'fon.png', { type: 'image/png' })] } });
      await waitFor(() => expect(uploads).toEqual(['/api/v1/policies/wallpaper-image']));
      expect(close).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('removing the image clears it', async () => {
    const { sent } = setup({ current: version(1, { schemaVersion: 1, os: { wallpaperImage: IMAGE } }) });
    const preview = (await screen.findByAltText("Fon rasmi ko'rinishi")) as HTMLImageElement;
    expect(preview.getAttribute('src')).toBe(`/api/v1/policies/wallpaper-image/${IMAGE.sha256}`);
    fireEvent.click(screen.getByRole('button', { name: 'Rasmni olib tashlash' }));
    expect(screen.queryByAltText("Fon rasmi ko'rinishi")).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Saqlash' }));
    await waitFor(() => expect(sent.some((s) => s.method === 'PUT')).toBe(true));
    const body = sent.find((s) => s.method === 'PUT')?.body as { os: Record<string, unknown> };
    expect(body.os.wallpaperImage).toBeUndefined();
  });

  test('invalid pattern line shows validation error before saving', async () => {
    const { sent } = setup();
    const box = await screen.findByLabelText('Bloklangan saytlar');
    fireEvent.change(box, { target: { value: 'ok.com\nexa(mple).com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Saqlash' }));
    expect(await screen.findByText("Sayt manzili noto'g'ri yozilgan: exa(mple).com")).toBeTruthy();
    expect(sent.filter((s) => s.method === 'PUT')).toHaveLength(0);
  });

  test('restore posts to the version endpoint', async () => {
    const v2 = version(2, { schemaVersion: 1 });
    const { sent } = setup({ current: v2, versions: [v2, v1] });
    // Faqat eski holatda: hozirgisini qaytarib bo'lmaydi.
    expect(await screen.findAllByRole('button', { name: /^Qaytarish/ })).toHaveLength(1);
    expect(within(screen.getAllByRole('listitem')[0] as HTMLElement).getByText('Hozirgi')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Qaytarish/ }));
    await waitFor(() => expect(sent.some((s) => s.path.endsWith('/restore'))).toBe(true));
    const post = sent.find((s) => s.path.endsWith('/restore'));
    expect(post).toMatchObject({ method: 'POST', path: `/api/v1/policies/baseline/versions/${v1.id}/restore` });
    expect(post?.headers).toEqual({ 'if-match': '2' });
  });

  test('saving with app blocking asks to confirm the device count', async () => {
    const { sent } = setup({ impact: 3 });
    fireEvent.click(await screen.findByLabelText(BLOCK));
    fireEvent.click(screen.getByRole('button', { name: 'Saqlash' }));
    expect(await screen.findByText('3 ta kompyuter')).toBeTruthy();
    expect(sent.filter((s) => s.method === 'PUT')).toHaveLength(0);
    const ok = screen.getByRole('button', { name: 'Tasdiqlash' }) as HTMLButtonElement;
    expect(ok.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Kompyuterlar sonini yozing'), { target: { value: '3' } });
    fireEvent.click(ok);
    await waitFor(() => expect(sent.some((s) => s.method === 'PUT')).toBe(true));
    expect(sent.find((s) => s.method === 'PUT')?.path).toBe('/api/v1/policies/baseline?confirmDeviceCount=3');
    expect(await screen.findByText('Qabul qilindi')).toBeTruthy();
  });

  test('saving with the block already enabled sends no confirmation', async () => {
    const { sent } = setup({
      impact: 3,
      current: version(1, { schemaVersion: 1, os: { blockAppInstall: true } }),
    });
    const box = (await screen.findByLabelText('Bloklangan saytlar')) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'game.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Saqlash' }));
    await waitFor(() => expect(sent.some((s) => s.method === 'PUT')).toBe(true));
    expect(sent.find((s) => s.method === 'PUT')?.path).toBe('/api/v1/policies/baseline');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('restoring a version that enables the block asks for confirmation', async () => {
    const on = version(1, { schemaVersion: 1, os: { blockAppInstall: true } });
    const off = version(2, { schemaVersion: 1 });
    const { sent } = setup({ impact: 4, current: off, versions: [off, on] });
    fireEvent.click(await screen.findByRole('button', { name: /^Qaytarish/ }));
    expect(await screen.findByText('4 ta kompyuter')).toBeTruthy();
    expect(sent.filter((s) => s.path.endsWith('/restore'))).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('Kompyuterlar sonini yozing'), { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Tasdiqlash' }));
    await waitFor(() => expect(sent.some((s) => s.path.endsWith('/restore?confirmDeviceCount=4'))).toBe(true));
    expect(sent.find((s) => s.path.includes('/restore'))).toMatchObject({
      method: 'POST',
      path: `/api/v1/policies/baseline/versions/${on.id}/restore?confirmDeviceCount=4`,
    });
  });

  test('the save bar appears only with unsaved changes and locks the scope until they are settled', async () => {
    setup();
    const box = (await screen.findByLabelText('Bloklangan saytlar')) as HTMLTextAreaElement;
    const scope = screen.getByLabelText('Qayerda ishlaydi') as HTMLSelectElement;
    expect(screen.queryByRole('button', { name: 'Saqlash' })).toBeNull();
    expect(scope.disabled).toBe(false);
    fireEvent.change(box, { target: { value: 'bad.com\ngame.com' } });
    expect(screen.getByText("Saqlanmagan o'zgarishlar bor")).toBeTruthy();
    expect(scope.disabled).toBe(true);
    fireEvent.change(box, { target: { value: 'bad.com' } });
    expect(screen.queryByText("Saqlanmagan o'zgarishlar bor")).toBeNull();
  });

  test('switching the block off keeps the allowed apps visible and saved', async () => {
    const telegram = { name: 'Telegram', publisher: 'O=TELEGRAM FZ-LLC, C=AE', product: 'TELEGRAM DESKTOP' };
    const { sent } = setup({
      current: version(1, { schemaVersion: 1, os: { blockAppInstall: true, allowedApps: [telegram] } }),
    });
    fireEvent.click(await screen.findByLabelText(BLOCK));
    expect((screen.getByLabelText('Dastur nomi 1') as HTMLInputElement).value).toBe('Telegram');
    expect(screen.getByText(/saqlanib turadi/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Saqlash' }));
    await waitFor(() => expect(sent.some((s) => s.method === 'PUT')).toBe(true));
    const body = sent.find((s) => s.method === 'PUT')?.body as { os: unknown };
    expect(body.os).toMatchObject({ blockAppInstall: false, allowedApps: [telegram] });
  });

  test('a full AppLocker line pasted into the publisher also fills the product', async () => {
    setup({ current: version(1, { schemaVersion: 1, os: { blockAppInstall: true } }) });
    await screen.findByLabelText(BLOCK);
    fireEvent.click(screen.getByRole('button', { name: "Dastur qo'shish" }));
    fireEvent.change(screen.getByLabelText('Ishlab chiqaruvchi 1'), {
      target: { value: 'O=ZOOM, INC., C=US\\ZOOM\\ZOOM.EXE,5.17.0.0' },
    });
    expect((screen.getByLabelText('Ishlab chiqaruvchi 1') as HTMLInputElement).value).toBe('O=ZOOM, INC., C=US');
    expect((screen.getByLabelText('Mahsulot 1') as HTMLInputElement).value).toBe('ZOOM');
  });

  test('a building shows what already comes from the organization without claiming it as its own', async () => {
    setup({
      site: {
        current: version(1, { schemaVersion: 1, web: { blocked: ['own.com'] } }, { siteId: SITE }),
        effective: { ...effective, web: { blocked: ['bad.com', 'own.com'] } },
      },
    });
    await screen.findByLabelText('Bloklangan saytlar');
    fireEvent.change(await screen.findByLabelText('Qayerda ishlaydi'), { target: { value: SITE } });
    expect(await screen.findByText('bad.com')).toBeTruthy();
    expect((screen.getByLabelText('Bloklangan saytlar') as HTMLTextAreaElement).value).toBe('own.com');
    // effective.managed yoqiq, binoning o'z hujjatida yo'q: bitta qatorda belgi, tugma esa binoniki.
    expect(screen.getAllByText('Hozir ham ishlayapti: butun universitetda yoqilgan')).toHaveLength(1);
    expect((screen.getByLabelText("Brauzerga kengaytma qo'shishni taqiqlash") as HTMLInputElement).checked).toBe(false);
  });

  test('a failed load shows the error instead of an empty form and can be retried', async () => {
    let down = true;
    setup({ fail: () => down });
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByLabelText('Bloklangan saytlar')).toBeNull();
    down = false;
    fireEvent.click(screen.getByRole('button', { name: 'Qayta urinish' }));
    expect(((await screen.findByLabelText('Bloklangan saytlar')) as HTMLTextAreaElement).value).toBe('bad.com');
  });
});
