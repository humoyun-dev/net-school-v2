// @vitest-environment jsdom
import type { AccountAction, AccountInventory, AccountPreview, MeResponse } from '@netschool/contracts';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { AccountDetail } from '../src/accounts/account-results.tsx';
import { AccountsPage } from '../src/accounts/accounts-page.tsx';
import { ApiProvider } from '../src/api/api-context.tsx';
import { type Api, ApiFailure } from '../src/api/client.ts';
import { SessionContextForTest } from '../src/auth/session.tsx';
import { DeviceTile } from '../src/classroom/device-tile.tsx';
import { usePolicyStatus } from '../src/classroom/use-policy-status.ts';
import { LocaleProvider } from '../src/i18n/i18n.tsx';

afterEach(cleanup);

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SITE = id(2);
const AT = '2026-12-05T10:00:00.000Z';
const orgAdmin: MeResponse = {
  user: { id: id(4), username: 'a', displayName: 'Admin', mustChangePassword: false },
  organizationId: id(9),
  assignments: [{ role: 'school_admin', siteId: null }],
  roomIds: [],
};
const siteIt: MeResponse = { ...orgAdmin, assignments: [{ role: 'it_support', siteId: SITE }] };

const action = (over: Partial<AccountAction> = {}): AccountAction => ({
  id: id(50),
  type: 'demote',
  accounts: ['student'],
  createdAt: AT,
  expiresAt: AT,
  summary: { pending: 0, done: 2, failed: 0, expired: 0 },
  ...over,
});
const preview = (over: Partial<AccountPreview> = {}): AccountPreview => ({
  deviceCount: 12,
  adminDevices: 10,
  noOtherAdmin: 3,
  offline: 2,
  noInventory: 1,
  remainingAdmins: [{ name: 'it-admin', devices: 7 }],
  ...over,
});

interface Handlers {
  preview?: () => AccountPreview;
  create?: () => unknown;
  detail?: () => AccountAction;
  actions?: AccountAction[];
  demoted?: { name: string; devices: number }[];
  inventory?: (path: string) => Partial<AccountInventory>;
  sites?: { id: string; name: string }[];
}

function wrap(api: Api, me: MeResponse, element: React.ReactNode) {
  const router = createMemoryRouter([{ path: '/accounts', element }], { initialEntries: ['/accounts'] });
  render(
    <LocaleProvider initial="uz">
      <ApiProvider api={api}>
        <SessionContextForTest me={me}>
          <RouterProvider router={router} />
        </SessionContextForTest>
      </ApiProvider>
    </LocaleProvider>,
  );
}

function setup(me: MeResponse, h: Handlers = {}) {
  const gets: string[] = [];
  const sent: { path: string; body: unknown; key?: string }[] = [];
  const api = {
    get: vi.fn(async (path: string) => {
      gets.push(path);
      if (path === '/api/v1/sites') return { sites: h.sites ?? [{ id: SITE, name: 'Bosh bino' }] };
      if (path.startsWith('/api/v1/account-actions/inventory'))
        return {
          accounts: [{ name: 'student', adminOnDevices: 10 }],
          devicesTotal: 12,
          devicesReporting: 11,
          demoted: h.demoted ?? [],
          ...h.inventory?.(path),
        };
      if (path.startsWith('/api/v1/account-actions?')) return { actions: h.actions ?? [] };
      if (path.startsWith('/api/v1/account-actions/')) return h.detail?.() ?? action({ targets: [] });
      throw new Error(`unexpected GET ${path}`);
    }),
    send: vi.fn(
      async (_m: string, path: string, body: unknown, _schema: unknown, opts?: { idempotencyKey?: string }) => {
        sent.push({ path, body, key: opts?.idempotencyKey });
        if (path === '/api/v1/account-actions/preview') return h.preview?.() ?? preview();
        if (path === '/api/v1/account-actions') return h.create?.() ?? action();
        throw new Error(`unexpected send ${path}`);
      },
    ),
  } as unknown as Api;
  wrap(api, me, <AccountsPage />);
  return { gets, sent };
}

async function openPreview() {
  fireEvent.click(await screen.findByLabelText('Binolar'));
  fireEvent.click(await screen.findByLabelText('Bosh bino', { selector: 'input' }));
  fireEvent.click(await screen.findByLabelText(/^student/));
  fireEvent.click(screen.getByRole('button', { name: 'Davom etish' }));
  return screen.findByRole('dialog');
}

const typeCount = (dialog: HTMLElement, value: string) =>
  fireEvent.change(within(dialog).getByLabelText('Kompyuterlar sonini yozing'), { target: { value } });
const confirmButton = (dialog: HTMLElement) =>
  within(dialog).getByRole('button', { name: 'Tasdiqlash' }) as HTMLButtonElement;

describe('accounts page', () => {
  test('account names are picked from the inventory', async () => {
    const { gets } = setup(siteIt);
    expect(await screen.findByLabelText(/^student/)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    // Site darajasidagi IT: inventar faqat o'z binosi bo'yicha so'raladi (tashkilot ko'lami 403).
    expect(gets.filter((p) => p.includes('/inventory'))).toEqual([`/api/v1/account-actions/inventory?siteId=${SITE}`]);
    expect((screen.getByRole('button', { name: 'Davom etish' }) as HTMLButtonElement).disabled).toBe(true);
  });

  const SITE_B = id(3);
  const two = [
    { id: SITE, name: 'Bosh bino' },
    { id: SITE_B, name: 'Ikkinchi bino' },
  ];

  test('the account list follows the chosen buildings and adds up the same name', async () => {
    const { gets } = setup(orgAdmin, {
      sites: two,
      inventory: (path) => ({
        accounts: path.includes(SITE_B)
          ? [{ name: 'Student', adminOnDevices: 4 }]
          : [
              { name: 'student', adminOnDevices: 10 },
              { name: 'guest', adminOnDevices: 1 },
            ],
      }),
    });
    fireEvent.click(await screen.findByLabelText('Bosh bino'));
    // Tanlangan hisob keyingi ro'yxatda ham bo'lsa saqlanadi, yo'q bo'lsa jimgina yuborilmaydi.
    fireEvent.click(await screen.findByLabelText(/^student/));
    fireEvent.click(screen.getByLabelText('Ikkinchi bino'));
    expect(await screen.findByText('14 ta kompyuterda administrator')).toBeTruthy();
    expect((screen.getByLabelText(/^student/) as HTMLInputElement).checked).toBe(true);
    expect(gets).toContain(`/api/v1/account-actions/inventory?siteId=${SITE_B}`);
    fireEvent.click(screen.getByLabelText('Bosh bino'));
    expect(await screen.findByText('4 ta kompyuterda administrator')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Davom etish' }) as HTMLButtonElement).disabled).toBe(true);
  });

  test('a site admin only asks for sites where the role is held', async () => {
    const { gets } = setup(siteIt, { sites: two });
    await screen.findByLabelText(/^student/);
    expect(gets.filter((p) => p.includes('/inventory'))).toEqual([`/api/v1/account-actions/inventory?siteId=${SITE}`]);
  });

  test('missing inventory is explained only when it is incomplete', async () => {
    const partial = /12 ta kompyuterdan 11 tasi hisoblarini yubordi/;
    setup(orgAdmin);
    expect(await screen.findByText(partial)).toBeTruthy();
    cleanup();
    setup(orgAdmin, { inventory: () => ({ devicesReporting: 12 }) });
    await screen.findByLabelText(/^student/);
    expect(screen.queryByText(/Ro'yxat hali to'liq emas/)).toBeNull();
    cleanup();
    setup(orgAdmin, { inventory: () => ({ accounts: [], devicesReporting: 0 }) });
    expect(await screen.findByText(/Kompyuterlar hisoblar ro'yxatini hali yubormagan/)).toBeTruthy();
    expect(screen.queryByText(/huquqli hisob topilmadi/)).toBeNull();
  });

  test('site IT asks for demoted names of own site', async () => {
    const { gets } = setup(siteIt, { demoted: [{ name: 'pupil', devices: 1 }] });
    fireEvent.click(await screen.findByLabelText(/^Administrator huquqini qaytarish/));
    expect(await screen.findByLabelText('pupil')).toBeTruthy();
    expect(gets).not.toContain('/api/v1/account-actions/inventory');
    expect(gets).toContain(`/api/v1/account-actions/inventory?siteId=${SITE}`);
  });

  test('restore offers the demoted names from the inventory and hides admin counts', async () => {
    const { gets, sent } = setup(orgAdmin, {
      demoted: [
        { name: 'pupil', devices: 2 },
        { name: 'guest', devices: 1 },
      ],
    });
    fireEvent.click(await screen.findByLabelText(/^Administrator huquqini qaytarish/));
    expect(await screen.findByLabelText('guest')).toBeTruthy();
    expect(screen.getByLabelText('pupil')).toBeTruthy();
    expect(screen.queryByLabelText(/^student/)).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(gets).not.toContain('/api/v1/account-actions?limit=100');
    fireEvent.click(screen.getByLabelText('guest'));
    fireEvent.click(screen.getByLabelText('Butun universitet'));
    fireEvent.click(screen.getByRole('button', { name: 'Davom etish' }));
    const dialog = await screen.findByRole('dialog');
    expect(sent[0]?.body).toEqual({ type: 'restore', scope: { kind: 'organization' }, accounts: ['guest'] });
    expect(within(dialog).getByText('2 tasi hozir aloqada emas, 24 soat ichida yoqilsa bajariladi')).toBeTruthy();
    expect(within(dialog).queryByText(/hisob hozir administrator/)).toBeNull();
    expect(within(dialog).queryByText(/boshqa administrator yo'q/)).toBeNull();
  });

  test('preview shows devices without another admin before confirm', async () => {
    const { sent } = setup(orgAdmin);
    const dialog = await openPreview();
    expect(within(dialog).getByText('Shulardan 10 tasida bu hisob hozir administrator')).toBeTruthy();
    expect(within(dialog).getByText("3 tasida boshqa administrator yo'q, u yerda o'zgarmaydi")).toBeTruthy();
    expect(within(dialog).getByText(/^Administrator bo'lib qoladi: it-admin \(7\)/)).toBeTruthy();
    expect(sent.map((s) => s.path)).toEqual(['/api/v1/account-actions/preview']);
  });

  test('confirm sends confirmDeviceCount and one Idempotency-Key', async () => {
    let calls = 0;
    const { sent } = setup(orgAdmin, {
      create: () => {
        calls += 1;
        if (calls === 1) throw new TypeError('network');
        return action();
      },
    });
    const dialog = await openPreview();
    expect(confirmButton(dialog).disabled).toBe(true);
    typeCount(dialog, '12');
    fireEvent.click(confirmButton(dialog));
    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    fireEvent.click(confirmButton(dialog));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const created = sent.filter((s) => s.path === '/api/v1/account-actions');
    expect(created).toHaveLength(2);
    expect(created[0]?.body).toEqual({
      type: 'demote',
      scope: { kind: 'sites', siteIds: [SITE] },
      accounts: ['student'],
      confirmDeviceCount: 12,
    });
    expect(created[0]?.key).toBeTruthy();
    expect(created[1]?.key).toBe(created[0]?.key);
  });

  test('changed device count reopens the preview', async () => {
    let count = 12;
    const { sent } = setup(orgAdmin, {
      preview: () => preview({ deviceCount: count }),
      create: () => {
        count = 13;
        throw new ApiFailure(409, 'confirmation_required', 'x', null);
      },
    });
    const dialog = await openPreview();
    typeCount(dialog, '12');
    fireEvent.click(confirmButton(dialog));
    expect(await within(dialog).findByText('13 ta kompyuter')).toBeTruthy();
    expect(confirmButton(dialog).disabled).toBe(true);
    const previews = sent.filter((s) => s.path === '/api/v1/account-actions/preview');
    expect(previews).toHaveLength(2);
    expect(previews[1]?.body).toEqual(previews[0]?.body);
    expect(within(dialog).getByText("Kompyuterlar soni o'zgardi, qayta tasdiqlang")).toBeTruthy();
  });

  test('target results show the reason text', async () => {
    const target = { siteId: SITE, reason: null, finishedAt: AT } as const;
    setup(orgAdmin, {
      actions: [action()],
      detail: () =>
        action({
          summary: { pending: 0, done: 1, failed: 2, expired: 0 },
          targets: [
            {
              ...target,
              deviceId: id(10),
              hostname: 'pc-01',
              status: 'failed',
              results: [{ account: 'student', outcome: 'failed', code: 'no_other_admin' }],
            },
            {
              ...target,
              deviceId: id(11),
              hostname: 'pc-02',
              status: 'done',
              results: [{ account: 'student', outcome: 'done', code: 'relogon_required' }],
            },
            { ...target, deviceId: id(12), hostname: 'pc-03', status: 'failed', reason: 'no_helper', results: [] },
          ],
        }),
    });
    fireEvent.click(await screen.findByRole('button', { name: /student/ }));
    expect(await screen.findByText("Boshqa administrator yo'q, shuning uchun o'zgartirilmadi")).toBeTruthy();
    expect(screen.getByText('Hisobdan chiqib, qayta kirgandan keyin kuchga kiradi')).toBeTruthy();
    expect(screen.getByText("NetSchool to'liq o'rnatilmagan, uni shu kompyuterga qayta o'rnating")).toBeTruthy();
  });

  // Bitta qurilma, helper qoidalari berilgan holatda plitka.
  const renderTile = (rules: Record<string, { state: string; code?: string }>) => {
    const api = {
      get: vi.fn(async () => ({
        devices: [
          {
            deviceId: id(10),
            baseline: {
              desired: { org: 1, site: 0 },
              companion: null,
              helper: { applied: null, status: 'failed', rules, reportedAt: AT },
              status: 'failed',
            },
            lesson: null,
          },
        ],
      })),
    } as unknown as Api;
    function Tile() {
      const policy = usePolicyStatus(id(3)).get(id(10));
      return (
        <DeviceTile
          device={{ id: id(10), hostname: 'pc-01', companion: { presence: 'online' }, agent: 'online' } as never}
          frameUrl={null}
          help={null}
          result={null}
          selected={false}
          canCommand={false}
          onToggle={() => {}}
          onClearHelp={() => {}}
          policy={policy}
        />
      );
    }
    wrap(api, orgAdmin, <Tile />);
    return screen.findByText("Cheklovlar qo'llanmadi");
  };

  test('device policy status explains os rule codes', async () => {
    const badge = await renderTile({ 'os.standardUser': { state: 'failed', code: 'user_is_admin' } });
    expect(badge.getAttribute('title')).toBe('Kirgan foydalanuvchi administrator');
  });

  test('an unsupported rule without a code shows a translated reason', async () => {
    const badge = await renderTile({
      'os.blockAppInstall': { state: 'unsupported' },
      'browser.managed': { state: 'unsupported', code: 'unsupported_os' },
    });
    // Ikkalasi ham bir xil matn: xom kalit ("os.blockAppInstall", "unsupported_os") ko'rinmaydi.
    expect(badge.getAttribute('title')).toBe("Bu operatsion tizimda qo'llab-quvvatlanmaydi");
  });

  test('account detail stops polling after a 404 but keeps retrying on 5xx and network errors', async () => {
    vi.useFakeTimers();
    try {
      for (const [error, polls] of [
        [new ApiFailure(404, 'not_found', 'Not found', null), 1],
        [new ApiFailure(503, 'device_offline', 'Down', null), 2],
        [new TypeError('network'), 2],
      ] as const) {
        const get = vi.fn(async () => {
          throw error;
        });
        const api = { get } as unknown as Api;
        wrap(api, orgAdmin, <AccountDetail id={id(50)} />);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(2_100);
        expect(get, String(error)).toHaveBeenCalledTimes(polls);
        cleanup();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
