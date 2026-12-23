import { type Device, deviceSchema, eventsResponseSchema, type Lesson } from '@netschool/contracts';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { useApi } from '../api/api-context.tsx';
import { ApiFailure } from '../api/client.ts';
import { useMe } from '../auth/session.tsx';
import type { SiteRooms } from './use-rooms.ts';

const devicesSchema = z.object({ devices: z.array(deviceSchema) });
const REFRESH_MS = 15_000;

export interface RoomState {
  devices: Device[];
  lesson: Lesson | null;
  help: Set<string>; // yordam so'ragan qurilmalar
}

// Xonalarning jonli holati (kompyuterlar, dars, yordam so'rovlari). Har 15 s; yashirin tabda so'ralmaydi.
export function useOverview(data: SiteRooms[] | null): Map<string, RoomState> {
  const api = useApi();
  const me = useMe();
  const [state, setState] = useState<Map<string, RoomState>>(new Map());
  useEffect(() => {
    if (!data) return;
    const abort = new AbortController();
    const busy = new Set<string>();
    const denied = new Set<string>();
    const seen = new Map<string, Pick<RoomState, 'lesson' | 'help'> & { cursor: string }>();
    const getDevices = (path: string) => api.get(path, devicesSchema, abort.signal).then((r) => r.devices);
    // To'liq surat dars ketayotgan xonada og'ir (oxirgi 50 buyruq): faqat dars yoki yordam o'zgarganda qayta so'raladi.
    const loadLesson = async (roomId: string) => {
      const url = `/api/v1/events?roomId=${roomId}`;
      const last = seen.get(roomId);
      let r = await api.get(last ? `${url}&after=${last.cursor}` : url, eventsResponseSchema, abort.signal);
      if (last && !r.snapshot) {
        // To'la sahifa (500) — uzoq yopiq turgan tab: hodisalarni quvib yurmasdan yangi surat olinadi.
        if (r.events.length < 500 && !r.events.some((e) => /^(lesson|help_request)\./.test(e.type))) {
          last.cursor = r.cursor;
          return last;
        }
        r = await api.get(url, eventsResponseSchema, abort.signal);
      }
      const next = {
        cursor: r.cursor,
        lesson: r.snapshot?.lesson?.status === 'active' ? r.snapshot.lesson : null,
        help: new Set(r.snapshot?.helpRequests.filter((h) => h.clearedAt === null).map((h) => h.deviceId)),
      };
      seen.set(roomId, next);
      return next;
    };
    const loadSite = async ({ site, rooms }: SiteRooms) => {
      const staff = me.assignments.some(
        (a) => (a.role === 'school_admin' || a.role === 'it_support') && (a.siteId === null || a.siteId === site.id),
      );
      // Ruxsatsiz so'rov auditga rad etish bo'lib tushadi: o'qituvchi uchun faqat o'z xonalari so'raladi.
      const mine = rooms.filter((r) => (staff || me.roomIds.includes(r.id)) && !denied.has(r.id));
      const all = staff ? await getDevices(`/api/v1/sites/${site.id}/devices`) : null;
      const next = await Promise.all(
        mine.map(async (r): Promise<[string, RoomState][]> => {
          try {
            const [devices, { lesson, help }] = await Promise.all([
              all ? all.filter((d) => d.roomId === r.id) : getDevices(`/api/v1/rooms/${r.id}/devices`),
              loadLesson(r.id),
            ]);
            return [[r.id, { devices, lesson, help }]];
          } catch (err) {
            // Bitta xona xatosi qolganlarini to'xtatmaydi. Xona olib qo'yilgan bo'lsa (403) qayta so'ralmaydi.
            if (err instanceof ApiFailure && err.status === 403) denied.add(r.id);
            return [];
          }
        }),
      );
      if (!abort.signal.aborted) setState((prev) => new Map([...prev, ...next.flat()]));
    };
    const load = () => {
      if (document.hidden) return;
      for (const s of data) {
        if (busy.has(s.site.id)) continue;
        busy.add(s.site.id);
        // Tarmoq uzilsa oxirgi holat qoladi, keyingi so'rov yangilaydi.
        loadSite(s)
          .catch(() => {})
          .finally(() => busy.delete(s.site.id));
      }
    };
    load();
    const timer = setInterval(load, REFRESH_MS);
    document.addEventListener('visibilitychange', load);
    return () => {
      abort.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, [api, me, data]);
  return state;
}
