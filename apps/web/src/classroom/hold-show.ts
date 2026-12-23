import { type ShowAccess, type StartedShow, startedShowSchema } from '@netschool/contracts';
import { type Api, ApiFailure } from '../api/client.ts';

// Hub ko'rsatuvni 30 s yangilanmasa tugatadi.
const RENEW_MS = 10_000;
// Media server ~5 daqiqada qaytmasa taslim bo'linadi: o'quvchida "ulanmoqda" oynasi cheksiz chiqib turmaydi.
const MAX_ATTEMPTS = 30;

export type Session = { close(): unknown };
// closed — xonani hub o'chirgan (to'xtatilgan yoki boshqasi almashtirgan): qayta ulanilmaydi.
export type Connect = (access: ShowAccess, onLost: (closed: boolean) => void) => Promise<Session>;

const rejected = (err: unknown) => err instanceof ApiFailure && err.status < 500;

// Hub faqat shu id'li ko'rsatuvni to'xtatadi: kechikkan so'rov yangisiga tegmaydi.
export const endShow = (api: Api, url: string, showId: string) =>
  void api.send('DELETE', `${url}?showId=${showId}`, undefined, null, { keepalive: true }).catch(() => {});

// Boshlangan ko'rsatuvni ushlab turadi: ulaydi va hub'da yangilaydi. Media ulanishi uzilsa (media server qayta ishga
// tushsa xonalar yo'qoladi) hub'dan yangi ko'rsatuv (yangi showId) so'rab qayta ulanadi. `ended` — ko'rsatuv tamom bo'ldi.
// Qaytgan funksiya ulanishni qo'yib yuboradi va hub'dagi joriy ko'rsatuvni to'xtatadi.
export async function holdShow(options: {
  api: Api;
  url: string;
  body: object;
  access: StartedShow;
  connect: Connect;
  ended(err: unknown): void;
}): Promise<() => void> {
  const { api, url, body, connect, ended } = options;
  let showId = options.access.showId;
  let generation = 0;
  let lost = false;
  let busy = false;
  // Yangi ko'rsatuv so'ralmoqda: hub joriy id'ni javobdan oldin almashtirgan bo'lishi mumkin.
  let replacing = false;
  let released = false;
  let attempts = 0;

  // Eski ulanishlarning kechikkan hodisalari hisobga olinmaydi.
  const open = (access: ShowAccess) => {
    const mine = ++generation;
    return connect(access, (closed) => {
      if (released || mine !== generation) return;
      if (closed) ended(new Error('media lost'));
      else lost = true;
    });
  };
  let session = await open(options.access);
  const close = () => void Promise.resolve(session.close()).catch(() => {});

  const reconnect = async () => {
    // Hub oldingi urinishning xonasini shu so'rovda o'chiradi: uning hodisasi endi hisobga olinmaydi.
    generation++;
    lost = false;
    try {
      replacing = true;
      const access = await api.send('POST', url, body, startedShowSchema);
      replacing = false;
      // Shu orada to'xtatilgan: hozirgina ochilgan ko'rsatuv ham to'xtatiladi.
      if (released) return endShow(api, url, access.showId);
      showId = access.showId;
      session = await open(access);
      attempts = 0;
      // Ulanayotganda to'xtatilgan: hub'dagini yuqoridagi funksiya to'xtatgan.
      if (released) close();
    } catch (err) {
      replacing = false;
      if (released) return;
      if (rejected(err) || ++attempts >= MAX_ATTEMPTS) ended(err);
      else lost = true;
    }
  };

  const tick = async () => {
    const renewing = showId;
    try {
      await api.send('POST', `${url}/renew?showId=${renewing}`, {}, null);
    } catch (err) {
      // Hub ko'rsatuvni tugatgan yoki boshqasiga almashtirgan. Tarmoq yoki 5xx — keyingi safar. O'zimiz
      // almashtirayotgan yoki almashtirib bo'lgan id'ning rad javobi hisobga olinmaydi.
      if (!released && !replacing && renewing === showId && rejected(err)) ended(err);
      return;
    }
    // Faqat hub joriy ko'rsatuvni hali bizniki desa yangisi so'raladi: boshqa egallaganini tortib olmaymiz.
    if (!lost || busy || released || renewing !== showId) return;
    busy = true;
    await reconnect();
    busy = false;
  };
  const timer = setInterval(() => void tick(), RENEW_MS);

  return () => {
    released = true;
    clearInterval(timer);
    close();
    endShow(api, url, showId);
  };
}
