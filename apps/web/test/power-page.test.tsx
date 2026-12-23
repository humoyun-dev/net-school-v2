// @vitest-environment jsdom
import type { MeResponse, PowerAction, PowerSchedule } from '@netschool/contracts';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ApiProvider } from '../src/api/api-context.tsx';
import { type Api, ApiFailure } from '../src/api/client.ts';
import { SessionContextForTest } from '../src/auth/session.tsx';
import { LocaleProvider } from '../src/i18n/i18n.tsx';
import { PowerPage } from '../src/power/power-page.tsx';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SITE = id(2);
const AT = '2026-11-02T10:00:00.000Z';
const orgAdmin: MeResponse = {
  user: { id: id(4), username: 'a', displayName: 'Admin', mustChangePassword: false },
  organizationId: id(9),
  assignments: [{ role: 'school_admin', siteId: null }],
  roomIds: [],
};
const siteIt: MeResponse = { ...orgAdmin, assignments: [{ role: 'it_support', siteId: SITE }] };
const summary = (over: Partial<PowerAction['summary']> = {}) => ({
  pending: 0,
  sent: 0,
  succeeded: 0,
  failed: 0,
  unknown: 0,
  cancelled: 0,
  ...over,
});
const action = (over: Partial<PowerAction> = {}): PowerAction => ({
  id: id(50),
  type: 'shutdown',
  scope: { kind: 'sites', siteIds: [SITE] },
  status: 'running',
  runAt: AT,
  scheduleId: null,
  requestedBy: id(4),
  createdAt: AT,
  completedAt: null,
  summary: summary({ sent: 2 }),
  ...over,
});

interface Handlers {
  preview?: () => unknown;
  create?: (body: unknown) => unknown;
  detail?: () => unknown;
  actions?: PowerAction[];
  schedules?: PowerSchedule[];
}
const schedule: PowerSchedule = {
  id: id(60),
  type: 'shutdown',
  scope: { kind: 'rooms', roomIds: [id(3), id(5)] },
  // UTC brauzer ro'yxatida yo'q: tahrirlashda jimgina boshqa mintaqaga almashib qolmasin.
  rule: { daysOfWeek: [1, 2, 3, 4, 5], timeOfDay: '19:00', timezone: 'UTC' },
  enabled: true,
  nextRunAt: AT,
  createdBy: id(4),
  createdAt: AT,
};

function setup(me: MeResponse, h: Handlers = {}) {
  const sent: { method: string; path: string; body: unknown }[] = [];
  const api = {
    get: vi.fn(async (path: string) => {
      if (path === '/api/v1/sites') return { sites: [{ id: SITE, name: 'Bosh bino' }] };
      if (path === `/api/v1/sites/${SITE}/rooms`)
        return {
          rooms: [
            { id: id(3), siteId: SITE, name: '101' },
            { id: id(5), siteId: SITE, name: '102' },
          ],
        };
      if (path.startsWith('/api/v1/power-actions?')) return { actions: h.actions ?? [] };
      if (path.startsWith('/api/v1/power-actions/')) return h.detail?.() ?? action();
      if (path === '/api/v1/power-schedules') return { schedules: h.schedules ?? [] };
      throw new Error(`unexpected GET ${path}`);
    }),
    send: vi.fn(async (method: string, path: string, body: unknown) => {
      sent.push({ method, path, body });
      if (path === '/api/v1/power-actions/preview')
        return h.preview?.() ?? { previewToken: id(30), deviceCount: 12, unbound: 1, agentOnline: 9, agentOffline: 2 };
      if (path === '/api/v1/power-actions') return h.create?.(body) ?? action();
      if (path.startsWith('/api/v1/power-schedules')) return body;
      return null;
    }),
  } as unknown as Api;
  const router = createMemoryRouter([{ path: '/power', element: <PowerPage /> }], { initialEntries: ['/power'] });
  render(
    <LocaleProvider initial="uz">
      <ApiProvider api={api}>
        <SessionContextForTest me={me}>
          <RouterProvider router={router} />
        </SessionContextForTest>
      </ApiProvider>
    </LocaleProvider>,
  );
  return { sent };
}

const openScheduleForm = async () => {
  fireEvent.click(await screen.findByRole('tab', { name: 'Jadvallar' }));
  fireEvent.click(await screen.findByRole('button', { name: "Jadval qo'shish" }));
};

async function chooseSite() {
  fireEvent.click(await screen.findByLabelText('Binolar'));
  fireEvent.click(await screen.findByLabelText('Bosh bino'));
}

describe('power page', () => {
  test('confirm is enabled only when the typed count matches the preview', async () => {
    const { sent } = setup(orgAdmin);
    await chooseSite();
    fireEvent.click(screen.getByRole('button', { name: "Kompyuterlarni o'chirish" }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/12/)).toBeTruthy();
    const confirm = within(dialog).getByRole('button', { name: 'Tasdiqlash' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('Kompyuterlar sonini yozing'), { target: { value: '11' } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('Kompyuterlar sonini yozing'), { target: { value: '12' } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(sent.some((s) => s.path === '/api/v1/power-actions')).toBe(true));
    expect(sent.find((s) => s.path === '/api/v1/power-actions')?.body).toEqual({
      type: 'shutdown',
      scope: { kind: 'sites', siteIds: [SITE] },
      confirmDeviceCount: 12,
      previewToken: id(30),
    });
  });

  test.each(['action', 'room', 'allRooms', 'runAt', 'days', 'workdays', 'time', 'timezone'])(
    'changing %s discards a delayed preview',
    async (field) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const schedule = ['days', 'workdays', 'time', 'timezone'].includes(field);
      const preview = { deviceCount: 1, unbound: 0, agentOnline: 1, agentOffline: 0 };
      const { sent } = setup(orgAdmin, {
        preview: vi
          .fn()
          .mockImplementationOnce(async () => {
            await gate;
            return { ...preview, previewToken: id(31) };
          })
          .mockResolvedValue({ ...preview, previewToken: id(32) }),
      });
      if (schedule) {
        await openScheduleForm();
        fireEvent.click(screen.getByLabelText('Du'));
      }
      fireEvent.click(await screen.findByLabelText('Xonalar'));
      fireEvent.click(await screen.findByLabelText('101'));
      fireEvent.click(screen.getByLabelText('Yoqish'));
      const next = screen.getByRole('button', { name: schedule ? 'Jadvalni saqlash' : 'Kompyuterlarni yoqish' });
      fireEvent.click(next);
      if (field === 'action') fireEvent.click(screen.getByLabelText("O'chirish"));
      if (field === 'room') {
        fireEvent.click(screen.getByLabelText('101'));
        fireEvent.click(screen.getByLabelText('102'));
      }
      if (field === 'allRooms') fireEvent.click(screen.getByRole('button', { name: 'Hammasini tanlash' }));
      if (field === 'runAt') {
        fireEvent.click(screen.getByLabelText('Keyinroq'));
        const input = document.querySelector('input[type="datetime-local"]');
        if (!input) throw new Error('missing scheduled time input');
        fireEvent.change(input, { target: { value: '2099-12-25T19:30' } });
      }
      if (field === 'days') fireEvent.click(screen.getByLabelText('Se'));
      if (field === 'workdays') fireEvent.click(screen.getByRole('button', { name: 'Ish kunlarini tanlash' }));
      if (field === 'time') fireEvent.change(screen.getByLabelText('Vaqt'), { target: { value: '07:30' } });
      if (field === 'timezone')
        fireEvent.change(screen.getByLabelText('Vaqt mintaqasi'), { target: { value: 'Asia/Tokyo' } });
      await act(async () => {
        release();
      });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(sent).toHaveLength(1);
      fireEvent.click(next);
      const dialog = await screen.findByRole('dialog');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Tasdiqlash' }));
      await waitFor(() => expect(sent).toHaveLength(3));
      expect(sent[1]?.body).not.toEqual(sent[0]?.body);
      expect(sent[2]).toMatchObject({
        path: schedule ? '/api/v1/power-schedules' : '/api/v1/power-actions',
        body: { ...(sent[1]?.body as object), confirmDeviceCount: 1, previewToken: id(32) },
      });
    },
  );

  test('an earlier response cannot replace a newer confirmation', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const preview = { deviceCount: 1, unbound: 0, agentOnline: 1, agentOffline: 0 };
    const { sent } = setup(orgAdmin, {
      preview: vi
        .fn()
        .mockImplementationOnce(async () => {
          await gate;
          return { ...preview, previewToken: id(31) };
        })
        .mockResolvedValue({ ...preview, previewToken: id(32) }),
    });
    await chooseSite();
    const next = screen.getByRole('button', { name: "Kompyuterlarni o'chirish" });
    fireEvent.click(next);
    fireEvent.click(screen.getByLabelText('Yoqish'));
    fireEvent.click(next);
    const dialog = await screen.findByRole('dialog');
    await act(async () => {
      release();
    });
    expect(within(dialog).getByText('Tasdiqlang: Yoqish')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tasdiqlash' }));
    await waitFor(() => expect(sent[2]?.body).toMatchObject({ type: 'wake', previewToken: id(32) }));
  });

  test('a confirmation_required reply refreshes the preview', async () => {
    let count = 12;
    const { sent } = setup(orgAdmin, {
      preview: () => ({ previewToken: id(30), deviceCount: count, unbound: 0, agentOnline: null, agentOffline: null }),
      create: () => {
        count = 13;
        throw new ApiFailure(409, 'confirmation_required', 'x', null);
      },
    });
    await chooseSite();
    fireEvent.click(screen.getByRole('button', { name: "Kompyuterlarni o'chirish" }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Kompyuterlar sonini yozing'), { target: { value: '12' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tasdiqlash' }));
    await waitFor(() => expect(sent.filter((s) => s.path === '/api/v1/power-actions/preview')).toHaveLength(2));
    expect(await within(dialog).findByText(/13/)).toBeTruthy();
    expect((within(dialog).getByRole('button', { name: 'Tasdiqlash' }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(dialog).getByText("Kompyuterlar hozir aloqadami, bilib bo'lmadi")).toBeTruthy();
  });

  test('organization scope is offered only to an org admin', async () => {
    setup(siteIt);
    await screen.findByLabelText('Binolar');
    expect(screen.queryByLabelText('Butun universitet')).toBeNull();
    cleanup();
    setup(orgAdmin);
    expect(await screen.findByLabelText('Butun universitet')).toBeTruthy();
  });

  test('a running action refreshes until completed and shows per-device reasons', async () => {
    let calls = 0;
    setup(orgAdmin, {
      actions: [action()],
      detail: () => {
        calls += 1;
        const done = calls >= 2;
        return action({
          status: done ? 'completed' : 'running',
          summary: summary(done ? { succeeded: 1, failed: 1 } : { sent: 2 }),
          targets: [
            {
              deviceId: id(10),
              hostname: 'pc-01',
              siteId: SITE,
              roomId: null,
              status: done ? 'succeeded' : 'sent',
              reason: null,
              sentAt: AT,
              forcedAt: done ? AT : null,
              finishedAt: null,
            },
            {
              deviceId: id(11),
              hostname: 'pc-02',
              siteId: SITE,
              roomId: null,
              status: done ? 'failed' : 'sent',
              reason: done ? 'device_offline' : null,
              sentAt: AT,
              forcedAt: null,
              finishedAt: null,
            },
          ],
        });
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: /O'chirish/ }));
    expect(await screen.findByText('pc-02')).toBeTruthy();
    await waitFor(() => expect(screen.getByText('Kompyuter tarmoqda emas edi')).toBeTruthy(), { timeout: 4_000 });
    // Muammoli guruh birinchi; yumshoq o'chirish to'silib, majburlangan kompyuterning sababi aytiladi.
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'Bajarilmadi: 1',
      'Bajarildi: 1',
    ]);
    expect(screen.getByText(/^60 soniyada bajarilmagani uchun majburiy buyruq yuborildi/)).toBeTruthy();
    const after = calls;
    await act(() => new Promise((r) => setTimeout(r, 2_500)));
    expect(calls).toBe(after);
  });

  test('creating a schedule sends days, time and the browser timezone', async () => {
    const { sent } = setup(orgAdmin);
    await openScheduleForm();
    await chooseSite();
    for (const day of ['Du', 'Se', 'Ch']) fireEvent.click(screen.getByLabelText(day));
    fireEvent.change(screen.getByLabelText('Vaqt'), { target: { value: '19:30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Jadvalni saqlash' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Kompyuterlar sonini yozing'), { target: { value: '12' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tasdiqlash' }));
    await waitFor(() => expect(sent.some((s) => s.path === '/api/v1/power-schedules')).toBe(true));
    expect(sent.find((s) => s.path === '/api/v1/power-schedules')?.body).toEqual({
      type: 'shutdown',
      scope: { kind: 'sites', siteIds: [SITE] },
      rule: { daysOfWeek: [1, 2, 3], timeOfDay: '19:30', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
      confirmDeviceCount: 12,
      previewToken: id(30),
    });
  });

  test('the button says what is missing and a past time is refused', async () => {
    const { sent } = setup(orgAdmin);
    const button = (await screen.findByRole('button', { name: "Kompyuterlarni o'chirish" })) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByText('Avval qayerda ekanini tanlang')).toBeTruthy();
    await chooseSite();
    expect(button.disabled).toBe(false);
    fireEvent.click(screen.getByLabelText('Keyinroq'));
    expect(screen.getByText('Kun va vaqtni tanlang')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Vaqt'), { target: { value: '2020-01-01T08:00' } });
    expect(screen.getByText("Bu vaqt o'tib ketgan, keyingi vaqtni tanlang")).toBeTruthy();
    expect(button.disabled).toBe(true);
    expect(sent).toHaveLength(0);
  });

  test('recent actions say the result in words, without zero counts', async () => {
    setup(orgAdmin, {
      actions: [
        action({ id: id(51), status: 'completed', summary: summary({ succeeded: 12, failed: 3 }) }),
        action({ id: id(52), type: 'wake', status: 'missed', summary: summary() }),
      ],
    });
    const row = await screen.findByRole('button', { name: /^O'chirish/ });
    expect(row.textContent).toContain('12 tasida bajarildi, 3 tasida bajarilmadi');
    expect(row.textContent).not.toContain("noma'lum");
    expect(screen.getByRole('button', { name: /^Yoqish/ }).textContent).toContain("O'tkazib yuborildi");
  });

  test('a schedule can be paused, changed and deleted only after confirming', async () => {
    const { sent } = setup(orgAdmin, { schedules: [schedule] });
    fireEvent.click(await screen.findByRole('tab', { name: 'Jadvallar' }));
    const name = "Har ish kuni 19:00 da o'chirish";
    const path = `/api/v1/power-schedules/${schedule.id}`;
    fireEvent.click(await screen.findByRole('switch', { name }));
    await waitFor(() => expect(sent).toEqual([{ method: 'PATCH', path, body: { enabled: false } }]));

    const menu = async (item: string) => {
      fireEvent.keyDown(await screen.findByRole('button', { name: `Boshqa amallar: ${name}` }), { key: 'Enter' });
      fireEvent.click(await screen.findByRole('menuitem', { name: item }));
      return within(await screen.findByRole('dialog'));
    };
    const edit = await menu("Kun va vaqtni o'zgartirish");
    expect((edit.getByLabelText('Vaqt mintaqasi') as HTMLSelectElement).value).toBe('UTC');
    fireEvent.click(edit.getByLabelText('Sh'));
    fireEvent.change(edit.getByLabelText('Vaqt'), { target: { value: '20:15' } });
    fireEvent.click(edit.getByRole('button', { name: 'Saqlash' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({
      method: 'PATCH',
      path,
      body: { rule: { daysOfWeek: [1, 2, 3, 4, 5, 6], timeOfDay: '20:15', timezone: 'UTC' } },
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    const confirm = await menu("O'chirish");
    expect(sent).toHaveLength(2);
    fireEvent.click(confirm.getByRole('button', { name: "O'chirish" }));
    await waitFor(() => expect(sent[2]).toMatchObject({ method: 'DELETE', path }));
  });
});
