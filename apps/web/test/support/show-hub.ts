import { ApiFailure } from '../../src/api/client.ts';
import { id, type Sent } from './admin.tsx';

export const LESSON = id(21);
export const SHOW_URL = `/api/v1/lessons/${LESSON}/show`;
export const showId = (n: number) => id(40 + n);

export const rejection = (status: number, code = 'conflict') => new ApiFailure(status, code, code, null);

// Javobini test beradigan so'rov.
export function gate() {
  let pass: () => void = () => {};
  let fail: (err: unknown) => void = () => {};
  const wait = new Promise<void>((resolve, reject) => {
    pass = resolve;
    fail = reject;
  });
  return { wait, pass: () => pass(), fail: (err: unknown) => fail(err) };
}

// Soxta hub haqiqiysidek: har POST /show yangi showId beradi va eskisini almashtiradi (so'rov kelishi bilan, javobdan
// oldin), almashtirilgan id'ni yangilash 409, to'xtatish ta'sirsiz.
export function showHub(role: 'publish' | 'watch' = 'publish') {
  let shows = 0;
  const hub = {
    live: null as string | null,
    // Keyingi boshlash va yangilash so'rovining javobi (bir martalik).
    startGate: null as ReturnType<typeof gate> | null,
    renewGate: null as ReturnType<typeof gate> | null,
    // Berilsa boshlash rad etiladi (media server o'chiq, huquq yo'q va h.k.) va joriy ko'rsatuv o'zgarmaydi.
    refuse: null as ApiFailure | null,
    send(method: string, path: string): unknown {
      const url = new URL(path, 'http://hub');
      const asked = url.searchParams.get('showId');
      if (method === 'DELETE') {
        if (asked === hub.live) hub.live = null;
        return null;
      }
      if (url.pathname.endsWith('/renew')) {
        const gone = asked !== hub.live;
        const answer = () => {
          if (gone) throw rejection(409);
          return null;
        };
        const held = hub.renewGate;
        hub.renewGate = null;
        return held ? held.wait.then(answer) : answer();
      }
      if (hub.refuse) throw hub.refuse;
      const started = showId(++shows);
      hub.live = started;
      const access = { showId: started, url: 'wss://hub', token: 't', role };
      const held = hub.startGate;
      hub.startGate = null;
      return held ? held.wait.then(() => access) : access;
    },
  };
  return hub;
}

// So'rovlar qisqa ko'rinishda: `POST`, `POST/renew?showId=2`, `DELETE?showId=1`.
export const calls = (sent: Sent[]) =>
  sent.map(
    (s) =>
      `${s.method}${s.path.slice(SHOW_URL.length).replace(/[0-9a-f-]{36}$/, (u) => `${Number(u.slice(-2)) - 40}`)}`,
  );
