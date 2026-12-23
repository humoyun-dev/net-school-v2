// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { CampusesPage } from '../src/admin/campuses-page.tsx';
import { strings } from '../src/i18n/strings.ts';
import { type Fake, id, orgAdmin, renderPage } from './support/admin.tsx';

afterEach(cleanup);

const HUB = id(50);
const SITE = id(60);
const SITE2 = id(62);
const ROOM = id(61);
const hub = (over = {}) => ({
  id: HUB,
  name: 'Shimoliy kampus',
  claimedAt: '2026-12-01T08:00:00.000Z',
  revokedAt: null,
  lastSyncAt: '2026-12-09T09:30:00.000Z',
  stale: false,
  devices: { total: 3, online: 2 },
  policyFailed: 0,
  ...over,
});
const device = (n: number, siteId: string, roomId: string | null) => ({
  id: id(70 + n),
  siteId,
  roomId,
  hostname: `PC-${n}`,
  os: null,
  online: true,
  lastSeenAt: null,
  helperVersion: null,
  policy: null,
});
const TELEGRAM = { name: 'Telegram', publisher: 'O=TELEGRAM FZ-LLC, C=AE', product: 'TELEGRAM DESKTOP' };
const snapshot = {
  hubVersion: '1.4.0',
  takenAt: '2026-12-09T09:30:00.000Z',
  sites: [
    {
      id: SITE,
      name: 'Shimoliy bino',
      baseline: {
        version: 3,
        document: {
          schemaVersion: 1,
          web: { blocked: ['games.example'] },
          os: { blockAppInstall: false, allowedApps: [TELEGRAM] },
        },
      },
    },
    { id: SITE2, name: 'Janubiy bino' },
  ],
  rooms: [{ id: ROOM, siteId: SITE, name: '201-xona' }],
  devices: [device(1, SITE, ROOM), device(2, SITE, null), device(3, SITE2, null)],
  activeLessons: 0,
};
const action = (n: number, over = {}) => ({
  id: id(300 + n),
  hubId: HUB,
  kind: 'power',
  payload: { type: 'shutdown', scope: { kind: 'sites', siteIds: [SITE] }, confirmDeviceCount: 2 },
  requestedBy: { id: id(4), name: 'Boss' },
  createdAt: '2026-12-09T10:00:00.000Z',
  expiresAt: '2026-12-09T10:15:00.000Z',
  deliveredAt: null,
  status: 'pending',
  result: null,
  updatedAt: '2026-12-09T10:00:00.000Z',
  ...over,
});

const pkg = (n: number, kind: 'msi' | 'netschool', name: string) => ({
  id: id(400 + n),
  kind,
  name,
  version: '1.0',
  fileName: `${name}.${kind === 'msi' ? 'msi' : 'nsu'}`,
  size: 1000,
  sha256: 'a'.repeat(64),
  createdAt: '2026-12-09T08:00:00.000Z',
});
const packages = [pkg(1, 'msi', 'Chrome'), pkg(2, 'netschool', 'NetSchool')];

const fake = (over: { hub?: object; actions?: object[] } & Partial<Fake> = {}): Fake => ({
  get: (p) => {
    if (p === '/api/v1/software/packages') return { packages };
    if (p === '/api/v1/campus-hubs') return [hub(over.hub)];
    if (p === `/api/v1/campus-hubs/${HUB}`) return { ...hub(over.hub), snapshot, snapshotAt: snapshot.takenAt };
    if (p.startsWith(`/api/v1/campus-hubs/${HUB}/audit`)) return { events: [], next: null };
    if (p.startsWith(`/api/v1/campus-hubs/${HUB}/actions`)) return { actions: over.actions ?? [] };
    return undefined;
  },
  send: over.send,
});

async function openCampus(over: Parameters<typeof fake>[0] = {}) {
  const view = renderPage(<CampusesPage />, orgAdmin, fake(over));
  fireEvent.click(await screen.findByRole('link', { name: 'Shimoliy kampus' }));
  fireEvent.click(await screen.findByRole('tab', { name: 'Amallar' }));
  await screen.findByRole('heading', { name: 'Yuborilgan amallar' });
  return view;
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const chooseKind = (name: RegExp) => fireEvent.click(screen.getByRole('radio', { name }));

describe('campus actions', () => {
  test('power action picks scope from the campus snapshot and confirms the device count', async () => {
    const { sent, gets } = await openCampus({ send: () => action(1) });
    fireEvent.click(screen.getByLabelText('Qayta yuklash'));
    const next = button('Kompyuterlarni qayta yuklash');
    expect(next.disabled).toBe(true);
    fireEvent.click(await screen.findByLabelText('Shimoliy bino'));
    fireEvent.click(next);
    // Shimoliy binoda 2 ta kompyuter (snapshot'dan): son qo'lda yoziladi.
    const confirm = await screen.findByRole('dialog', { name: 'Tasdiqlang: Kompyuterlarni qayta yuklash' });
    expect(within(confirm).getByText('2 ta kompyuter')).toBeTruthy();
    expect(within(confirm).getByText('Shimoliy kampus: Shimoliy bino')).toBeTruthy();
    const ok = within(confirm).getByRole('button', { name: 'Tasdiqlash' }) as HTMLButtonElement;
    expect(ok.disabled).toBe(true);
    fireEvent.change(within(confirm).getByLabelText('Kompyuterlar sonini yozing'), { target: { value: '2' } });
    fireEvent.click(ok);
    await waitFor(() =>
      expect(sent).toEqual([
        {
          method: 'POST',
          path: `/api/v1/campus-hubs/${HUB}/actions`,
          body: {
            kind: 'power',
            payload: { type: 'reboot', scope: { kind: 'sites', siteIds: [SITE] }, confirmDeviceCount: 2 },
          },
        },
      ]),
    );
    // Forma boshidan boshlanadi: o'sha amal bilmasdan ikkinchi marta yuborilmaydi.
    await waitFor(() => expect(button("Kompyuterlarni o'chirish").disabled).toBe(true));
    expect(gets.filter((p) => p.includes('/actions?'))).toHaveLength(2);
    // Joylar kampus snapshot'idan: markazning o'z binolari so'ralmaydi.
    expect(gets.some((p) => p.startsWith('/api/v1/sites'))).toBe(false);
  });

  test('rooms and computers of the campus can be chosen too', async () => {
    const { sent } = await openCampus({ send: () => action(1) });
    fireEvent.click(screen.getByLabelText('Kompyuterlar'));
    fireEvent.change(await screen.findByLabelText('Bino'), { target: { value: SITE2 } });
    fireEvent.click(await screen.findByLabelText('PC-3'));
    fireEvent.click(button("Kompyuterlarni o'chirish"));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Tasdiqlash' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.body).toMatchObject({
      payload: { type: 'shutdown', scope: { kind: 'devices', deviceIds: [id(73)] }, confirmDeviceCount: 1 },
    });
  });

  test('baseline editor starts from the campus site document and sends expectedVersion', async () => {
    const { sent } = await openCampus({ send: () => action(2, { kind: 'baseline' }) });
    chooseKind(/^Cheklovlar/);
    const blocked = screen.getByLabelText('Bloklangan saytlar') as HTMLTextAreaElement;
    expect(blocked.value).toBe('games.example');
    fireEvent.change(blocked, { target: { value: 'games.example\nvideo.example' } });
    fireEvent.click(button('Yuborish'));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      method: 'POST',
      path: `/api/v1/campus-hubs/${HUB}/actions`,
      body: {
        kind: 'baseline',
        payload: {
          siteId: SITE,
          expectedVersion: 3,
          // Qayta yuborishda istisno ro'yxati yo'qolmasligi kerak.
          document: {
            schemaVersion: 1,
            web: { blocked: ['games.example', 'video.example'] },
            os: { allowedApps: [TELEGRAM] },
          },
        },
      },
    });
    expect(sent[0]?.body).not.toHaveProperty('payload.confirmDeviceCount');
  });

  test('enabling the app install block asks for the site device count and a site without a policy sends null', async () => {
    const { sent } = await openCampus({ send: () => action(2, { kind: 'baseline' }) });
    chooseKind(/^Cheklovlar/);
    fireEvent.click(screen.getByLabelText("Dastur o'rnatish va o'chirishni taqiqlash"));
    fireEvent.click(button('Yuborish'));
    const confirm = await screen.findByRole('dialog', { name: "Tasdiqlang: dastur o'rnatish taqiqi" });
    expect(sent).toEqual([]);
    fireEvent.change(within(confirm).getByLabelText('Kompyuterlar sonini yozing'), { target: { value: '2' } });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Tasdiqlash' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.body).toMatchObject({ payload: { expectedVersion: 3, confirmDeviceCount: 2 } });

    cleanup();
    const second = await openCampus({ send: () => action(3, { kind: 'baseline' }) });
    chooseKind(/^Cheklovlar/);
    fireEvent.change(screen.getByLabelText('Bino'), { target: { value: SITE2 } });
    // Boshqa bino tanlansa forma ham o'sha binonikiga almashadi.
    expect((screen.getByLabelText('Bloklangan saytlar') as HTMLTextAreaElement).value).toBe('');
    fireEvent.click(button('Yuborish'));
    await waitFor(() => expect(second.sent).toHaveLength(1));
    expect(second.sent[0]?.body).toMatchObject({ payload: { siteId: SITE2, expectedVersion: null } });
  });

  test('actions list shows status and result summary and cancels a pending action', async () => {
    const pending = action(1);
    const running = action(2, {
      status: 'delivered',
      result: { code: null, summary: { total: 5, succeeded: 2, failed: 1, unknown: 0 } },
    });
    const done = action(3, {
      kind: 'baseline',
      payload: { siteId: SITE },
      status: 'done',
      result: { code: null, summary: { version: 4 } },
    });
    const noAnswer = action(4, { status: 'expired', result: { code: 'no_answer', summary: {} } });
    const notDelivered = action(5, { status: 'expired', result: { code: 'not_delivered', summary: {} } });
    const { sent } = await openCampus({
      actions: [pending, running, done, noAnswer, notDelivered],
      send: () => ({ ...pending, status: 'cancelled' }),
    });
    const list = await screen.findByRole('list', { name: 'Yuborilgan amallar' });
    const rows = within(list).getAllByRole('listitem');
    expect(within(rows[0] as HTMLElement).getByText("Kompyuterlarni o'chirish")).toBeTruthy();
    expect(within(rows[0] as HTMLElement).getByText('Shimoliy bino')).toBeTruthy();
    expect(within(rows[0] as HTMLElement).getByText('Navbatda')).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText('Bajarilmoqda')).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText('5 tadan 2 tasida bajarildi, 1 tasida bajarilmadi')).toBeTruthy();
    expect(within(rows[2] as HTMLElement).getByText('Bajarildi')).toBeTruthy();
    expect(
      within(rows[3] as HTMLElement).getByText(
        "Kampus javob bermadi. Amal bajarilgan bo'lishi mumkin, kompyuterlarni tekshiring.",
      ),
    ).toBeTruthy();
    expect(
      within(rows[4] as HTMLElement).getByText('Kampusga yetib bormadi. Aloqa tiklangach qayta yuboring.'),
    ).toBeTruthy();
    // Faqat kutilayotgan amalni bekor qilish mumkin.
    expect(within(list).getAllByRole('button', { name: /^Bekor qilish/ })).toHaveLength(1);
    fireEvent.click(within(rows[0] as HTMLElement).getByRole('button', { name: /^Bekor qilish: / }));
    await waitFor(() =>
      expect(sent).toEqual([
        { method: 'POST', path: `/api/v1/campus-hubs/${HUB}/actions/${pending.id}/cancel`, body: undefined },
      ]),
    );
  });

  test('a stale or revoked campus shows the reason instead of the form, and the list stays', async () => {
    const noForm = () => {
      expect(screen.queryAllByRole('radio')).toEqual([]);
      expect(document.querySelector('form')).toBeNull();
      expect(screen.getByRole('heading', { name: 'Yuborilgan amallar' })).toBeTruthy();
    };
    await openCampus({ hub: { stale: true } });
    expect(screen.getByRole('status').textContent).toMatch(/^Kampus bilan aloqa yo'q/);
    noForm();
    cleanup();
    await openCampus({ hub: { revokedAt: '2026-12-09T10:00:00.000Z' } });
    expect(screen.getByRole('status').textContent).toBe("Kampus uzilgan: unga amal yuborib bo'lmaydi.");
    noForm();
  });

  test('software action picks a central catalog package, type, scope and batch size and confirms the count', async () => {
    const { sent } = await openCampus({ send: () => action(6, { kind: 'software' }) });
    chooseKind(/^Dasturlar/);
    await screen.findByRole('option', { name: 'Chrome 1.0' });
    const next = button('Davom etish');
    expect(next.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Dastur'), { target: { value: packages[0]?.id } });
    fireEvent.change(screen.getByLabelText('Nima qilinsin', { selector: 'select' }), {
      target: { value: 'uninstall' },
    });
    fireEvent.click(await screen.findByLabelText('Shimoliy bino'));
    const batch = screen.getByLabelText('Bir vaqtda nechta kompyuter');
    fireEvent.change(batch, { target: { value: '0' } });
    expect(next.disabled).toBe(true);
    fireEvent.change(batch, { target: { value: '7' } });
    fireEvent.click(next);
    const confirm = await screen.findByRole('dialog', { name: "O'chirish: Chrome 1.0" });
    expect(within(confirm).getByText('2 ta kompyuter')).toBeTruthy();
    fireEvent.change(within(confirm).getByLabelText('Kompyuterlar sonini yozing'), { target: { value: '2' } });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Tasdiqlash' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      method: 'POST',
      path: `/api/v1/campus-hubs/${HUB}/actions`,
      body: {
        kind: 'software',
        payload: {
          type: 'uninstall',
          packageId: packages[0]?.id,
          scope: { kind: 'sites', siteIds: [SITE] },
          batchSize: 7,
          confirmDeviceCount: 2,
        },
      },
    });
  });

  test('netschool bundle offers only update', async () => {
    await openCampus();
    chooseKind(/^Dasturlar/);
    await screen.findByRole('option', { name: 'NetSchool 1.0' });
    expect(screen.getAllByRole('option', { name: /O'rnatish yoki yangilash|O'chirish/ })).toHaveLength(2);
    fireEvent.change(screen.getByLabelText('Dastur'), { target: { value: packages[1]?.id } });
    const types = screen.getAllByRole('option').filter((o) => o.textContent?.includes('yangilash'));
    expect(types.map((o) => o.textContent)).toEqual(["NetSchool'ni yangilash"]);
    expect(screen.queryByRole('option', { name: "O'chirish" })).toBeNull();
  });

  test('software result shows stage and counts', async () => {
    await openCampus({
      actions: [
        action(7, {
          kind: 'software',
          payload: { type: 'install', package: { name: 'Chrome', version: '1.0' } },
          status: 'delivered',
          result: { code: null, summary: { stage: 'deploying', total: 10, done: 4, failed: 1, pending: 5 } },
        }),
        action(8, {
          kind: 'software',
          payload: { type: 'install', package: { name: 'Chrome', version: '1.0' } },
          status: 'failed',
          result: { code: 'hash_mismatch', summary: {} },
        }),
      ],
    });
    const rows = within(await screen.findByRole('list', { name: 'Yuborilgan amallar' })).getAllByRole('listitem');
    expect(within(rows[0] as HTMLElement).getByText("O'rnatish yoki yangilash: Chrome 1.0")).toBeTruthy();
    expect(
      within(rows[0] as HTMLElement).getByText('10 tadan 4 tasida bajarildi, 1 tasida bajarilmadi, 5 tasi navbatda'),
    ).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText('Kampus olgan fayl buzilgan. Qayta yuboring.')).toBeTruthy();
  });

  test('a downloading action shows only its stage and campus result codes read in plain words', async () => {
    const sw = (n: number, status: string, code: string | null, summary = {}) =>
      action(n, {
        kind: 'software',
        payload: { type: 'install', package: { name: 'Chrome', version: '1.0' } },
        status,
        result: { code, summary },
      });
    const cases: [object, string][] = [
      [sw(10, 'delivered', null, { stage: 'downloading' }), 'Kampus dastur faylini yuklab olyapti'],
      [sw(11, 'failed', 'download_failed'), 'Kampus faylni 24 soat ichida yuklab ololmadi.'],
      [
        sw(12, 'rejected', 'publishers_not_configured'),
        'Kampus serverida ruxsat berilgan ishlab chiqaruvchilar sozlanmagan (SOFTWARE_PUBLISHERS).',
      ],
      [sw(13, 'rejected', 'package_kind'), "Bu fayl turini shu amal bilan o'rnatib bo'lmaydi."],
      [sw(14, 'rejected', 'package_exists'), 'Bu fayl kampus katalogida allaqachon bor. Amalni qayta yuboring.'],
      [
        sw(15, 'rejected', 'confirmation_required'),
        'Kampusdagi kompyuterlar soni siz tasdiqlagan sondan farq qiladi. Qayta yuboring.',
      ],
      [sw(16, 'rejected', 'capability_unavailable'), 'Kampus serverida dasturlar katalogi sozlanmagan (PACKAGES_DIR).'],
      [sw(20, 'rejected', 'no_eligible_devices'), strings.uz['error.conflict.no_eligible_devices']],
      [sw(17, 'failed', 'conflict'), "Tanlangan joyda kompyuter yo'q."],
      [
        action(19, { status: 'failed', result: { code: 'capability_unavailable', summary: {} } }),
        'Kampusning bu binosida masofaviy boshqaruv sozlanmagan (MeshCentral).',
      ],
      // Cheklovlarda conflict — versiya o'zgargan.
      [
        action(18, {
          kind: 'baseline',
          payload: { siteId: SITE },
          status: 'rejected',
          result: { code: 'conflict', summary: {} },
        }),
        "Bu binoning cheklovlari kampusda o'zgargan. Yangi holat kelgach qayta yuboring.",
      ],
    ];
    await openCampus({ actions: cases.map(([a]) => a) });
    const rows = within(await screen.findByRole('list', { name: 'Yuborilgan amallar' })).getAllByRole('listitem');
    cases.forEach(([, text], i) => {
      expect(within(rows[i] as HTMLElement).getByText(text)).toBeTruthy();
    });
  });
});
