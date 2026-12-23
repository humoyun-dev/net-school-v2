// @vitest-environment jsdom
import type { MeResponse } from '@netschool/contracts';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ApiProvider } from '../src/api/api-context.tsx';
import type { Api } from '../src/api/client.ts';
import { SessionContextForTest } from '../src/auth/session.tsx';
import { DeviceTile } from '../src/classroom/device-tile.tsx';
import { usePolicyStatus } from '../src/classroom/use-policy-status.ts';
import { LocaleProvider } from '../src/i18n/i18n.tsx';
import { SuspensionsSection } from '../src/policies/suspensions.tsx';
import { RoomsContext } from '../src/rooms/use-rooms.ts';

afterEach(cleanup);

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SITE = id(2);
const ROOM = id(3);
const LIST = `/api/v1/policies/app-block-suspensions?siteId=${SITE}`;
const AT = '2026-12-09T10:00:00.000Z';
const admin: MeResponse = {
  user: { id: id(4), username: 'a', displayName: 'Admin', mustChangePassword: false },
  organizationId: id(9),
  assignments: [{ role: 'it_support', siteId: SITE }],
  roomIds: [],
};
const ROOMS = { site: { id: SITE }, rooms: [{ id: ROOM, siteId: SITE, name: '101-xona' }] } as never;
const active = {
  id: id(60),
  siteId: SITE,
  scope: { kind: 'rooms', roomIds: [ROOM] },
  createdBy: id(4),
  createdAt: AT,
  endsAt: '2099-01-01T12:30:00.000Z',
  cancelledAt: null,
  deviceCount: 5,
};
const hhmm = (iso: string) => {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

function setup(over: { deviceCount?: number; suspensions?: unknown[] } = {}) {
  const sent: { method: string; path: string; body: unknown; key?: string }[] = [];
  let suspensions = over.suspensions ?? [];
  const api = {
    get: vi.fn(async (path: string) => {
      if (path === '/api/v1/sites') return { sites: [{ id: SITE, name: 'Bosh bino' }] };
      if (path === `/api/v1/sites/${SITE}/rooms`) return { rooms: [{ id: ROOM, siteId: SITE, name: '101' }] };
      if (path === `/api/v1/sites/${SITE}/devices`) return { devices: [{ id: id(10), hostname: 'pc-01' }] };
      if (path === LIST) return { suspensions };
      throw new Error(`unexpected GET ${path}`);
    }),
    send: vi.fn(
      async (method: string, path: string, body: unknown, _s: unknown, opts?: { idempotencyKey?: string }) => {
        sent.push({ method, path, body, key: opts?.idempotencyKey });
        if (path === '/api/v1/power-actions/preview')
          return { deviceCount: over.deviceCount ?? 12, unbound: 0, agentOnline: null, agentOffline: null };
        if (path.endsWith('/cancel')) {
          suspensions = [];
          return { ...active, cancelledAt: AT };
        }
        return active;
      },
    ),
  } as unknown as Api;
  render(
    <LocaleProvider initial="uz">
      <ApiProvider api={api}>
        <SessionContextForTest me={admin}>
          <RoomsContext.Provider value={{ data: [ROOMS], error: null }}>
            <SuspensionsSection siteId={SITE} />
          </RoomsContext.Provider>
        </SessionContextForTest>
      </ApiProvider>
    </LocaleProvider>,
  );
  return { sent };
}

const start = () => screen.getByRole('button', { name: 'Ruxsat berish' }) as HTMLButtonElement;

describe('app block suspensions', () => {
  test('creating a suspension requires scope, duration and confirmation', async () => {
    const { sent } = setup();
    const room = await screen.findByLabelText('101');
    expect(start().disabled).toBe(true);
    // Tashkilot va bino ko'lami taklif qilinmaydi: faqat xona va kompyuter.
    expect(screen.queryByLabelText('Binolar')).toBeNull();
    expect(screen.queryByLabelText('Butun universitet')).toBeNull();
    const options = within(screen.getByLabelText('Qancha vaqtga'))
      .getAllByRole('option')
      .map((o) => o.textContent);
    expect(options).toEqual(['45 daqiqa', '90 daqiqa', '4 soat', '12 soat', 'Boshqa vaqt']);
    fireEvent.click(room);
    fireEvent.change(screen.getByLabelText('Qancha vaqtga'), { target: { value: '90' } });
    expect(start().disabled).toBe(false);
    fireEvent.click(start());
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Tasdiqlash' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('Kompyuterlar sonini yozing'), { target: { value: '12' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(sent.some((s) => s.path === '/api/v1/policies/app-block-suspensions')).toBe(true));
    const created = sent.find((s) => s.path === '/api/v1/policies/app-block-suspensions');
    expect(created?.body).toEqual({ scope: { kind: 'rooms', roomIds: [ROOM] }, minutes: 90, confirmDeviceCount: 12 });
    expect(created?.key).toBeTruthy();
  });

  test('duration is limited to 12 hours', async () => {
    const { sent } = setup();
    fireEvent.click(await screen.findByLabelText('101'));
    fireEvent.change(screen.getByLabelText('Qancha vaqtga'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByLabelText('Necha daqiqa'), { target: { value: '721' } });
    fireEvent.click(start());
    expect((await screen.findByRole('alert')).textContent).toMatch(/720/);
    expect(sent).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('Necha daqiqa'), { target: { value: '720' } });
    fireEvent.click(start());
    await screen.findByRole('dialog');
    expect(sent.map((s) => s.path)).toEqual(['/api/v1/power-actions/preview']);
  });

  test('active suspensions can be cancelled early', async () => {
    const { sent } = setup({ suspensions: [active] });
    expect(await screen.findByText('Hozir ruxsat berilgan')).toBeTruthy();
    expect(screen.getByText(new RegExp(`2099, ${hhmm(active.endsAt)} gacha, 5 ta kompyuter`))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Hozir tugatish/ }));
    await waitFor(() =>
      expect(
        sent.some(
          (s) => s.method === 'POST' && s.path === `/api/v1/policies/app-block-suspensions/${active.id}/cancel`,
        ),
      ).toBe(true),
    );
    await waitFor(() => expect(screen.queryByText('Hozir ruxsat berilgan')).toBeNull());
  });

  test('an active permission names its rooms or computers', async () => {
    const pc = { ...active, id: id(61), scope: { kind: 'devices', deviceIds: [id(10)] }, deviceCount: 1 };
    setup({ suspensions: [active, pc] });
    expect(await screen.findByText('101-xona')).toBeTruthy();
    expect(await screen.findByText('pc-01')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Hozir tugatish: pc-01' })).toBeTruthy();
  });

  // Spec 5.5: "olib turilgan" faqat qurilma o'zi `failed/suspended` deganda; hub olib turgan, qurilma hali qoidani
  // qo'llab turgan bo'lsa — kutilmoqda; qurilmaning xatosi yashirilmaydi.
  const until = '2026-12-09T13:25:00.000Z';
  function renderTile(blockAppInstall: { state: string; code?: string } | null, status: string) {
    const api = {
      get: vi.fn(async () => ({
        devices: [
          {
            deviceId: id(10),
            baseline: {
              desired: { org: 1, site: 0 },
              companion: null,
              helper: blockAppInstall && {
                applied: null,
                status,
                rules: { 'os.blockAppInstall': blockAppInstall },
                reportedAt: AT,
              },
              status: blockAppInstall ? status : 'applied',
            },
            lesson: null,
            suspendedUntil: until,
          },
        ],
      })),
    } as unknown as Api;
    function Tile() {
      const policy = usePolicyStatus(ROOM).get(id(10));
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
    render(
      <LocaleProvider initial="uz">
        <ApiProvider api={api}>
          <Tile />
        </ApiProvider>
      </LocaleProvider>,
    );
    return api.get;
  }

  test('suspended device shows the end time', async () => {
    renderTile({ state: 'failed', code: 'suspended' }, 'failed');
    expect(await screen.findByText(`Dastur o'rnatishga ${hhmm(until)} gacha ruxsat berilgan`)).toBeTruthy();
  });

  test('suspension the device has not reported yet is pending', async () => {
    renderTile({ state: 'applied' }, 'applied');
    expect(await screen.findByText("Cheklovlar hali qo'llanmagan")).toBeTruthy();
    expect(screen.queryByText(/ruxsat berilgan/)).toBeNull();
  });

  test('suspension does not hide a device failure', async () => {
    renderTile({ state: 'failed', code: 'apply_failed' }, 'failed');
    expect(await screen.findByText("Cheklovlar qo'llanmadi")).toBeTruthy();
    expect(screen.queryByText(/ruxsat berilgan/)).toBeNull();
  });

  test('old or unsupported helper is not shown as lifted', async () => {
    renderTile({ state: 'unsupported' }, 'failed');
    expect(await screen.findByText("Cheklovlar qo'llanmadi")).toBeTruthy();
    expect(screen.queryByText(/ruxsat berilgan/)).toBeNull();
  });

  test('suspension on a site with the rule off shows no badge', async () => {
    const get = renderTile(null, 'applied');
    await waitFor(() => expect(get).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByText(/Cheklovlar|ruxsat berilgan/)).toBeNull();
  });
});
