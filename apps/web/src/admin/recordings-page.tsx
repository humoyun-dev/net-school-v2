import { deviceRecordingsSchema, deviceSchema, lessonRecordingsSchema, roomSchema } from '@netschool/contracts';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { z } from 'zod';
import { useApi } from '../api/api-context.tsx';
import { RequireRole } from '../auth/require-role.tsx';
import { useMe } from '../auth/session.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Notice, Toolbar } from '../layout/toolbar.tsx';
import { Button } from '../ui/button.tsx';
import { Input, Select } from '../ui/input.tsx';
import { canManageSite, useAdminSites, useLoad } from './common.tsx';

const roomsSchema = z.object({ rooms: z.array(roomSchema) });
const recordingsSchema = z.array(lessonRecordingsSchema);
const devicesSchema = z.object({ devices: z.array(deviceSchema) });

// Brauzer mahalliy kuni: `YYYY-MM-DD` → [00:00, ertangi 00:00).
const today = () => new Date().toLocaleDateString('sv');
const dayRange = (day: string) => {
  const from = new Date(`${day}T00:00:00`);
  const to = new Date(from);
  to.setDate(to.getDate() + 1);
  return { from: from.toISOString(), to: to.toISOString() };
};

export function RecordingsPage() {
  return (
    <RequireRole anyOf={['school_admin']}>
      <RecordingsPanel />
    </RequireRole>
  );
}

function RecordingsPanel() {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const me = useMe();
  const { sites, error: sitesError } = useAdminSites(['school_admin']);
  const [params, setParams] = useSearchParams();
  const site = sites?.find((s) => s.id === params.get('site')) ?? sites?.[0];
  const manage = site ? canManageSite(me, site.id) : false;
  const rooms = useLoad(site && manage ? `rooms:${site.id}` : null, async (signal) => {
    const { rooms } = await api.get(`/api/v1/sites/${site?.id}/rooms`, roomsSchema, signal);
    return rooms;
  });
  const room = rooms.data?.find((r) => r.id === params.get('room')) ?? rooms.data?.[0];
  // Yozuv HAR DOIM bitta birlashtirilgan video (bo'lak ro'yxati yo'q). Standart — kompyuter ko'rinishi (asosiy holat: imtihon).
  const byComputer = params.get('view') !== 'lessons';
  const lessons = useLoad(room && !byComputer ? `recordings:${room.id}` : null, (signal) =>
    api.get(`/api/v1/rooms/${room?.id}/recordings`, recordingsSchema, signal),
  );
  const devices = useLoad(site && manage && byComputer ? `devices:${site.id}` : null, async (signal) => {
    const { devices } = await api.get(`/api/v1/sites/${site?.id}/devices`, devicesSchema, signal);
    return devices;
  });
  const roomDevices = devices.data?.filter((d) => d.roomId === room?.id);
  const device = roomDevices?.find((d) => d.id === params.get('pc')) ?? roomDevices?.[0];
  const day = z.iso.date().safeParse(params.get('day')).data ?? today();
  const dayRecordings = useLoad(byComputer && device ? `device-rec:${device.id}:${day}` : null, (signal) => {
    const { from, to } = dayRange(day);
    const q = new URLSearchParams({ from, to });
    return api.get(`/api/v1/devices/${device?.id}/recordings?${q}`, deviceRecordingsSchema, signal);
  });
  const loadError = sitesError ?? rooms.error ?? lessons.error ?? devices.error ?? dayRecordings.error;
  const problem = loadError ? errorText(loadError) : null;
  const set = (over: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(over)) next.set(k, v);
    setParams(next);
  };
  const sorted = lessons.data && [...lessons.data].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return (
    <>
      <Toolbar title={t('nav.recordings')} subtitle={t('recordings.subtitle')}>
        <Select
          aria-label={t('users.site')}
          value={site?.id ?? ''}
          onChange={(e) => setParams({ site: e.target.value })}
        >
          {sites?.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </Select>
        <Select
          aria-label={t('recordings.room')}
          value={room?.id ?? ''}
          onChange={(e) =>
            setParams({ site: site?.id ?? '', room: e.target.value, view: byComputer ? 'computers' : 'lessons' })
          }
        >
          {rooms.data?.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </Select>
        <Select
          aria-label={t('recordings.view')}
          value={byComputer ? 'computers' : 'lessons'}
          onChange={(e) => set({ view: e.target.value })}
        >
          <option value="lessons">{t('recordings.byLesson')}</option>
          <option value="computers">{t('recordings.byComputer')}</option>
        </Select>
        {byComputer && (
          <>
            <Select
              aria-label={t('recordings.computer')}
              value={device?.id ?? ''}
              onChange={(e) => set({ pc: e.target.value })}
            >
              {roomDevices?.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.hostname}
                </option>
              ))}
            </Select>
            <Input
              type="date"
              aria-label={t('recordings.date')}
              value={day}
              onChange={(e) => e.target.value && set({ day: e.target.value })}
            />
          </>
        )}
      </Toolbar>
      <div className="flex flex-col gap-3 p-5">
        {problem && <Notice tone="error">{problem}</Notice>}
        {!manage && site && <Notice>{t('common.forbidden')}</Notice>}
        {rooms.data?.length === 0 && <Notice>{t('recordings.noRooms')}</Notice>}
        {byComputer && roomDevices?.length === 0 && <Notice>{t('recordings.noDevices')}</Notice>}
        {byComputer && dayRecordings.data && (
          <section className="group-box">
            {dayRecordings.data.segments.length === 0 ? (
              <Notice>{t('recordings.emptyDay')}</Notice>
            ) : (
              <MergedVideo
                key={`${dayRecordings.data.deviceId}:${day}`}
                deviceId={dayRecordings.data.deviceId}
                from={dayRange(day).from}
                to={dayRange(day).to}
                name={dayRecordings.data.hostname ?? t('recordings.unknownDevice')}
                autoOpen
              />
            )}
          </section>
        )}
        {!byComputer && sorted?.length === 0 && <Notice>{t('recordings.empty')}</Notice>}
        {!byComputer &&
          sorted?.map((lesson) => (
            <section key={lesson.lessonId} className="group-box">
              <h2 className="px-3 pt-2 text-[13px] font-semibold">
                {lesson.title ?? t('recordings.untitled')}
                <span className="ml-2 font-normal text-[12px] text-muted-foreground">
                  {new Date(lesson.startedAt).toLocaleString()}
                </span>
              </h2>
              {lesson.devices
                .filter((d) => d.segments.length > 0)
                .map((d) => (
                  <MergedVideo
                    key={d.deviceId}
                    deviceId={d.deviceId}
                    from={lesson.startedAt}
                    to={lesson.endedAt ?? new Date().toISOString()}
                    name={d.hostname ?? t('recordings.unknownDevice')}
                  />
                ))}
            </section>
          ))}
      </div>
    </>
  );
}

// Yozuvni HAR DOIM bitta birlashtirilgan, yo'qotishsiz MP4 sifatida ko'rsatadi — bo'lak ro'yxati yo'q (egasi qarori 2026-12-23).
// Server bo'laklarni `ffmpeg -c copy` bilan qayta kodlashsiz ulab, oqim qaytaradi. Kalit (deviceId:from) o'zgarsa qayta o'rnatiladi.
function MergedVideo(props: { deviceId: string; from: string; to: string; name: string; autoOpen?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(props.autoOpen ?? false);
  const url = `/api/v1/devices/${props.deviceId}/recording.mp4?${new URLSearchParams({ from: props.from, to: props.to })}`;
  return (
    <div className="flex flex-col gap-2 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="w-44 truncate text-[13px] font-medium">{props.name}</span>
        {!open && (
          <Button size="sm" onClick={() => setOpen(true)}>
            {t('recordings.oneVideo')}
          </Button>
        )}
        <Button asChild size="sm" variant="secondary">
          <a href={url} download>
            {t('recordings.download')}
          </a>
        </Button>
      </div>
      {open && (
        // Baytlar oqim sifatida keladi: blob'ga yig'ilmaydi (uzun yozuv xotiraga sig'masligi mumkin).
        <video className="max-h-[85vh] w-full rounded-md bg-black" src={url} controls autoPlay muted />
      )}
    </div>
  );
}
