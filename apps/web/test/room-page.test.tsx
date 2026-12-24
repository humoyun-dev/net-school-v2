// @vitest-environment jsdom
import type { Device, Lesson } from '@netschool/contracts';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ApiProvider } from '../src/api/api-context.tsx';
import type { Api } from '../src/api/client.ts';
import { SessionContextForTest } from '../src/auth/session.tsx';
import { RoomPage } from '../src/classroom/room-page.tsx';
import { LocaleProvider } from '../src/i18n/i18n.tsx';
import { RoomsContext, type SiteRooms } from '../src/rooms/use-rooms.ts';

afterEach(cleanup);

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ROOM = id(3);
const TEACHER = id(4);
const AT = '2026-11-02T10:00:00.000Z';
const device = (n: number, hostname: string): Device => ({
  id: id(n),
  siteId: id(2),
  roomId: ROOM,
  hostname,
  enrolledAt: AT,
  companion: { presence: 'online', lastHeartbeatAt: AT },
  agent: 'online',
  capabilities: null,
});
const lesson: Lesson = {
  id: id(1),
  siteId: id(2),
  roomId: ROOM,
  teacherUserId: TEACHER,
  title: null,
  status: 'active',
  startedAt: AT,
  scheduledEndAt: AT,
  endedAt: null,
  endReason: null,
  deviceIds: [id(10), id(11)],
};
const me = {
  user: { id: TEACHER, username: 't', displayName: 'T', mustChangePassword: false },
  organizationId: id(9),
  assignments: [{ role: 'teacher' as const, siteId: id(2) }],
  roomIds: [ROOM],
};

const site = { id: id(2), name: 'S' } as unknown as SiteRooms['site'];
const room = { id: ROOM, siteId: id(2), name: 'R' } as unknown as SiteRooms['rooms'][number];
const asAdmin = (siteId: string | null) =>
  ({ ...me, assignments: [{ role: 'school_admin', siteId }] }) as unknown as typeof me;
const admin = asAdmin(null);

function fakeApi(opts: {
  activeLesson: Lesson | null;
  events?: (path: string) => unknown;
  devices?: Device[];
  restart?: { lessonId: string; runAt: string; deviceCount: number; canManage: boolean };
}) {
  let current = opts.activeLesson;
  const sent: { method: string; path: string; body: unknown; key?: string }[] = [];
  const api = {
    get: vi.fn(async (path: string, _schema: unknown, signal?: AbortSignal) => {
      if (path.endsWith('/devices')) return { devices: opts.devices ?? [device(10, 'pc-01'), device(11, 'pc-02')] };
      if (path.startsWith('/api/v1/events')) {
        const page = opts.events?.(path);
        if (page) return page;
        if (!path.includes('after=')) {
          return {
            cursor: '1',
            resync: true,
            snapshot: { lesson: current, commands: [], remoteSessions: [], helpRequests: [] },
            events: [],
          };
        }
        // Long-poll: hech narsa kelmaydi, sahifa yopilganda bekor bo'ladi.
        return new Promise((_r, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))));
      }
      if (path.endsWith('/lessons/active')) return { lesson: current };
      if (path.endsWith('/restart')) return { restart: opts.restart ?? null };
      if (path.endsWith('/lesson-files')) return { lessonId: null, files: [] };
      if (path === '/api/v1/media') return { enabled: false };
      throw new Error(`unexpected GET ${path}`);
    }),
    send: vi.fn(
      async (method: string, path: string, body: unknown, _schema: unknown, o?: { idempotencyKey?: string }) => {
        sent.push({ method, path, body, key: o?.idempotencyKey });
        if (path === `/api/v1/rooms/${ROOM}/lessons`) {
          current = lesson;
          return lesson;
        }
        if (path.endsWith('/commands')) {
          return {
            id: id(20),
            lessonId: lesson.id,
            type: 'message.show',
            sequence: '1',
            issuedAt: AT,
            expiresAt: AT,
            targets: [],
            summary: {},
          };
        }
        return null;
      },
    ),
  };
  return { api: api as unknown as Api, sent };
}

function renderRoom(api: Api, who = me, page: Partial<Parameters<typeof RoomPage>[0]> = {}) {
  const router = createMemoryRouter(
    [{ path: '/rooms/:roomId', element: <RoomPage createFeed={() => ({ close() {} })} {...page} /> }],
    {
      initialEntries: [`/rooms/${ROOM}`],
    },
  );
  render(
    <LocaleProvider initial="uz">
      <ApiProvider api={api}>
        <SessionContextForTest me={who}>
          <RoomsContext.Provider value={{ data: [{ site, rooms: [room] }], error: null }}>
            <RouterProvider router={router} />
          </RoomsContext.Provider>
        </SessionContextForTest>
      </ApiProvider>
    </LocaleProvider>,
  );
}

describe('room page', () => {
  test('starting a lesson shows the grid', async () => {
    const { api, sent } = fakeApi({ activeLesson: null });
    renderRoom(api);
    fireEvent.click(await screen.findByRole('button', { name: 'Darsni boshlash' }));
    expect(await screen.findByText('pc-01')).toBeTruthy();
    expect(screen.getByText('pc-02')).toBeTruthy();
    const start = sent.find((s) => s.path === `/api/v1/rooms/${ROOM}/lessons`);
    expect(start?.body).not.toHaveProperty('recordingAuthorized');
    expect(start?.key).toMatch(/^[A-Za-z0-9_-]{8,}$/);
  });

  test('recording requires an explicit choice at lesson start', async () => {
    const { api, sent } = fakeApi({ activeLesson: null });
    renderRoom(api);
    const choice = await screen.findByRole('checkbox', { name: 'Shu darsda ekran yozuviga ruxsat berish' });
    expect((choice as HTMLInputElement).checked).toBe(false);
    fireEvent.click(choice);
    fireEvent.click(screen.getByRole('button', { name: 'Darsni boshlash' }));
    await waitFor(() => expect(sent[0]?.body).toMatchObject({ recordingAuthorized: true }));
  });

  test('sending a message to selected devices posts their ids', async () => {
    const { api, sent } = fakeApi({ activeLesson: lesson });
    renderRoom(api);
    await screen.findByText('pc-02');
    fireEvent.click(screen.getByLabelText('pc-02 tanlash'));
    fireEvent.change(screen.getByLabelText('Xabar matni'), { target: { value: 'Salom' } });
    fireEvent.click(screen.getByRole('button', { name: 'Xabar yuborish' }));
    await waitFor(() => expect(sent.some((s) => s.path.endsWith('/commands'))).toBe(true));
    const cmd = sent.find((s) => s.path === `/api/v1/lessons/${lesson.id}/commands`);
    expect(cmd?.body).toEqual({ type: 'message.show', payload: { text: 'Salom' }, targetDeviceIds: [id(11)] });
  });

  test('a new lesson replaces results, selections, drafts and end confirmation in the open room', async () => {
    let second = false;
    let transition!: (page: unknown) => void;
    const command = {
      id: id(20),
      lessonId: lesson.id,
      type: 'message.show',
      sequence: '1',
      targets: [{ deviceId: id(10), status: 'succeeded' }],
      summary: {},
    };
    const { api } = fakeApi({
      activeLesson: lesson,
      events: (path) => {
        if (!path.includes('after='))
          return {
            cursor: second ? '3' : '1',
            resync: true,
            events: [],
            snapshot: {
              lesson: second ? { ...lesson, id: id(5), title: 'B' } : lesson,
              commands: second ? [] : [command],
              remoteSessions: [],
              helpRequests: [],
            },
          };
        if (!second)
          return new Promise((resolve) => {
            transition = resolve;
          });
      },
    });
    renderRoom(api);
    fireEvent.click(await screen.findByLabelText('pc-01 tanlash'));
    fireEvent.change(screen.getByLabelText('Xabar matni'), { target: { value: 'A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Darsni tugatish' }));
    expect(document.querySelector('.result')).toBeTruthy();
    second = true;
    transition({
      cursor: '3',
      resync: false,
      events: [
        { seq: '2', type: 'lesson.ended', lessonId: lesson.id, data: {}, at: AT },
        { seq: '3', type: 'lesson.started', lessonId: id(5), data: {}, at: AT },
      ],
    });
    await screen.findByText('B');
    expect(document.querySelector('.result')).toBeNull();
    expect((screen.getByLabelText('pc-01 tanlash') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText('Xabar matni') as HTMLInputElement).value).toBe('');
    expect(screen.queryByRole('button', { name: 'Faqat tugatish' })).toBeNull();
  });

  test('ending a lesson starts on Cancel, and closing the dialog returns to its button', async () => {
    const { api, sent } = fakeApi({ activeLesson: lesson });
    renderRoom(api);
    const end = await screen.findByRole('button', { name: 'Darsni tugatish' });
    end.focus();
    fireEvent.click(end);
    // Ikki marta bosilgan Enter xonani qayta yuklab yubormasin.
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Bekor qilish'));
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(end));
    expect(sent.some((s) => s.path.endsWith('/end'))).toBe(false);
  });

  test('without a selection the command goes to the whole lesson', async () => {
    const { api, sent } = fakeApi({ activeLesson: lesson });
    renderRoom(api);
    await screen.findByText('pc-01');
    fireEvent.click(screen.getByRole('button', { name: 'Bloklash' }));
    await waitFor(() => expect(sent.some((s) => s.path.endsWith('/commands'))).toBe(true));
    expect(sent.find((s) => s.path.endsWith('/commands'))?.body).toEqual({ type: 'overlay.lock', payload: {} });
  });

  test('a new command refreshes the lock state at once, not at the next poll', async () => {
    let locked = false;
    let next!: (page: unknown) => void;
    const lock = {
      id: id(20),
      lessonId: lesson.id,
      type: 'overlay.lock',
      sequence: '1',
      targets: [{ deviceId: id(10), status: 'expired' }],
      summary: { expired: 1 },
    };
    const snapshot = { lesson, commands: [] as unknown[], remoteSessions: [], helpRequests: [] };
    const { api } = fakeApi({
      activeLesson: lesson,
      get devices() {
        return [{ ...device(10, 'pc-01'), locked }];
      },
      events: (path) => {
        if (!path.includes('after=')) return { cursor: '1', resync: true, events: [], snapshot };
        if (path.includes('after=1&'))
          return new Promise((resolve) => {
            next = resolve;
          });
      },
    });
    renderRoom(api);
    await screen.findByText('pc-01');
    expect(screen.queryByText('Ekran bloklangan')).toBeNull();
    await waitFor(() => expect(next).toBeTypeOf('function'));
    locked = true;
    next({ cursor: '2', resync: true, events: [], snapshot: { ...snapshot, commands: [lock] } });
    expect(await screen.findByText('Ekran bloklangan')).toBeTruthy();
    // Buyruqlar tarixida ham muddati o'tgan bloklash qizil emas.
    fireEvent.keyDown(screen.getByRole('button', { name: 'Buyruqlar natijasi' }), { key: 'Enter' });
    expect((await screen.findByText("Muddati o'tdi: 1")).className).not.toContain('destructive');
  });

  test('a school admin of another site sees the room but gets no commands or stream', async () => {
    const { api } = fakeApi({ activeLesson: lesson });
    const created: string[] = [];
    const router = createMemoryRouter(
      [
        {
          path: '/rooms/:roomId',
          element: (
            <RoomPage
              createFeed={(lessonId) => {
                created.push(lessonId);
                return { close() {} };
              }}
            />
          ),
        },
      ],
      { initialEntries: [`/rooms/${ROOM}`] },
    );
    const otherSiteAdmin = {
      ...me,
      user: { ...me.user, id: id(77) },
      assignments: [{ role: 'school_admin' as const, siteId: id(8) }],
    };
    render(
      <LocaleProvider initial="uz">
        <ApiProvider api={api}>
          <SessionContextForTest me={otherSiteAdmin}>
            <RouterProvider router={router} />
          </SessionContextForTest>
        </ApiProvider>
      </LocaleProvider>,
    );
    await screen.findByText('pc-01');
    expect(screen.queryByRole('button', { name: 'Xabar yuborish' })).toBeNull();
    expect(created).toEqual([]);
  });
});

describe('admin live room', () => {
  type Feed = { url: string; accept: (d: string) => boolean };
  const streamOf = (calls: Feed[]) => ({
    createFeed: (url: string, _f: unknown, accept: (d: string) => boolean) => {
      calls.push({ url, accept });
      return { close() {} };
    },
  });
  const compact = () => document.querySelector('.room-idle');

  test('an admin sees live tiles and remote buttons without a lesson', async () => {
    const { api } = fakeApi({ activeLesson: null });
    const feeds: Feed[] = [];
    const actions: unknown[][] = [];
    renderRoom(api, admin, {
      ...streamOf(feeds),
      renderActions: (...a) => {
        actions.push(a);
        return <span>act</span>;
      },
    });
    await screen.findByText('pc-01');
    expect(feeds.map((f) => f.url)).toEqual([`/api/v1/rooms/${ROOM}/thumbnails/stream`]);
    expect(feeds[0]?.accept(id(10))).toBe(true);
    expect(compact()).toBeNull();
    expect(actions).toContainEqual([id(10), null, 'pc-01']);
    expect(screen.getByRole('button', { name: 'Darsni boshlash' })).toBeTruthy();
  });

  test('a computer without MeshAgent gets no remote buttons', async () => {
    const { api } = fakeApi({
      activeLesson: null,
      devices: [device(10, 'pc-01'), { ...device(11, 'pc-02'), agent: 'unbound' }],
    });
    const actions: unknown[][] = [];
    renderRoom(api, admin, {
      renderActions: (...a) => {
        actions.push(a);
        return null;
      },
    });
    await screen.findByText('pc-02');
    expect(actions).toContainEqual([id(10), null, 'pc-01']);
    expect(actions.some((a) => a[0] === id(11))).toBe(false);
  });

  test('an admin keeps the room feed during a lesson', async () => {
    const { api } = fakeApi({ activeLesson: lesson });
    const feeds: Feed[] = [];
    const actions: unknown[][] = [];
    renderRoom(api, admin, {
      ...streamOf(feeds),
      renderActions: (...a) => {
        actions.push(a);
        return null;
      },
    });
    await screen.findByText('pc-01');
    expect(feeds.map((f) => f.url)).toEqual([`/api/v1/rooms/${ROOM}/thumbnails/stream`]);
    expect(actions).toContainEqual([id(10), null, 'pc-01']);
  });

  test('during a lesson an admin also sees room computers outside the lesson, without selection', async () => {
    const { api } = fakeApi({ activeLesson: { ...lesson, deviceIds: [id(10)] } });
    const actions: unknown[][] = [];
    renderRoom(api, admin, {
      renderActions: (...a) => {
        actions.push(a);
        return null;
      },
    });
    await screen.findByText('pc-02');
    expect(actions).toContainEqual([id(11), null, 'pc-02']);
    expect(screen.getByLabelText('pc-01 tanlash')).toBeTruthy();
    expect(screen.queryByLabelText('pc-02 tanlash')).toBeNull();
  });

  test('during a lesson a teacher sees only lesson computers', async () => {
    const { api } = fakeApi({ activeLesson: { ...lesson, deviceIds: [id(10)] } });
    renderRoom(api);
    await screen.findByText('pc-01');
    expect(screen.queryByText('pc-02')).toBeNull();
  });

  test('a teacher without a lesson sees a plain computer list and no feed', async () => {
    const { api } = fakeApi({ activeLesson: null });
    const feeds: Feed[] = [];
    renderRoom(api, me, { ...streamOf(feeds), renderActions: () => <span>act</span> });
    await screen.findByText('pc-01');
    expect(feeds).toEqual([]);
    expect(compact()).not.toBeNull();
    expect(screen.queryByText('act')).toBeNull();
  });

  test('an admin of the room site gets the room feed', async () => {
    const { api } = fakeApi({ activeLesson: null });
    const feeds: Feed[] = [];
    renderRoom(api, asAdmin(id(2)), streamOf(feeds));
    await screen.findByText('pc-01');
    await waitFor(() => expect(feeds.map((f) => f.url)).toEqual([`/api/v1/rooms/${ROOM}/thumbnails/stream`]));
  });

  test('an admin of another site gets no room feed', async () => {
    const { api } = fakeApi({ activeLesson: null });
    const feeds: Feed[] = [];
    renderRoom(api, asAdmin(id(8)), streamOf(feeds));
    await screen.findByText('pc-01');
    expect(feeds).toEqual([]);
  });
});

describe('lesson-end restart', () => {
  const endCall = (sent: { path: string; body: unknown }[]) =>
    sent.find((s) => s.path === `/api/v1/lessons/${lesson.id}/end`);

  test.each([
    ['Tugatish va qayta yuklash', true],
    ['Faqat tugatish', false],
  ])('"%s" ends the lesson with restart=%s', async (name, restart) => {
    const { api, sent } = fakeApi({ activeLesson: lesson });
    renderRoom(api);
    fireEvent.click(await screen.findByRole('button', { name: 'Darsni tugatish' }));
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(endCall(sent)).toBeTruthy());
    expect(endCall(sent)?.body).toEqual({ restart });
  });

  test.each([
    ['Hozir qayta yuklash', 'POST'],
    ['Qayta yuklanmasin', 'DELETE'],
  ])('a pending restart offers "%s"', async (name, method) => {
    const { api, sent } = fakeApi({
      activeLesson: null,
      restart: { lessonId: lesson.id, runAt: AT, deviceCount: 2, canManage: true },
    });
    renderRoom(api);
    fireEvent.click(await screen.findByRole('button', { name }));
    await waitFor(() =>
      expect(sent.some((s) => s.method === method && s.path === `/api/v1/lessons/${lesson.id}/restart`)).toBe(true),
    );
  });

  test('someone who cannot manage it sees the time but no buttons', async () => {
    const { api } = fakeApi({
      activeLesson: null,
      restart: { lessonId: lesson.id, runAt: AT, deviceCount: 2, canManage: false },
    });
    renderRoom(api);
    expect(await screen.findByText(/saqlanmagan ish yo'qoladi/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Qayta yuklanmasin' })).toBeNull();
  });

  test('no banner without a pending restart', async () => {
    const { api } = fakeApi({ activeLesson: null });
    renderRoom(api);
    await screen.findByRole('button', { name: 'Darsni boshlash' });
    expect(screen.queryByRole('button', { name: 'Qayta yuklanmasin' })).toBeNull();
  });
});
