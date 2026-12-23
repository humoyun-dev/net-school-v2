import {
  deviceRecordingsSchema,
  deviceSchema,
  lessonRecordingsSchema,
  type RecordingSegment,
  roomSchema,
} from '@netschool/contracts';
import { Fragment, useEffect, useState } from 'react';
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

// Bo'laklar orasidagi uzilish VAQT bo'yicha aniqlanadi (seq — epoch soniya, hisoblagich emas).
// shortcut: bo'lak davomiyligi taxminiy, shuning uchun 3 s bardosh; kerak bo'lsa agentdan aniq vaqt oling.
const GAP_TOLERANCE_MS = 3000;
const byStart = (a: RecordingSegment, b: RecordingSegment) => Date.parse(a.startedAt) - Date.parse(b.startedAt);
const gapMs = (a: RecordingSegment, b: RecordingSegment) =>
  Date.parse(b.startedAt) - (Date.parse(a.startedAt) + a.durationMs);

export function RecordingsPage() {
  return (
    <RequireRole anyOf={['school_admin']}>
      <RecordingsPanel />
    </RequireRole>
  );
}

type Playlist = { label: string; segments: RecordingSegment[]; index: number };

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
  // Doimiy yozuv: dars bo'yicha yoki kompyuter + kun bo'yicha (darsdagi va darssiz bo'laklar birga).
  const byComputer = params.get('view') === 'computers';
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
  const [playing, setPlaying] = useState<(Playlist & { selection: string }) | null>(null);
  const selection = JSON.stringify([site?.id, room?.id, byComputer, device?.id, day]);
  const play = (playlist: Playlist) => setPlaying({ ...playlist, selection });
  const loadError = sitesError ?? rooms.error ?? lessons.error ?? devices.error ?? dayRecordings.error;
  const problem = loadError ? errorText(loadError) : null;
  const set = (over: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(over)) next.set(k, v);
    setParams(next);
    setPlaying(null);
  };
  const sorted = lessons.data && [...lessons.data].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return (
    <>
      <Toolbar title={t('nav.recordings')} subtitle={t('recordings.subtitle')}>
        <Select
          aria-label={t('users.site')}
          value={site?.id ?? ''}
          onChange={(e) => {
            setParams({ site: e.target.value });
            setPlaying(null);
          }}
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
          onChange={(e) => {
            setParams({ site: site?.id ?? '', room: e.target.value, view: byComputer ? 'computers' : 'lessons' });
            setPlaying(null);
          }}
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
        {playing && playing.selection === selection && (
          <Player
            playlist={playing}
            onEnded={() =>
              setPlaying((p) => (p && p.index + 1 < p.segments.length ? { ...p, index: p.index + 1 } : null))
            }
          />
        )}
        {byComputer && roomDevices?.length === 0 && <Notice>{t('recordings.noDevices')}</Notice>}
        {byComputer && dayRecordings.data && (
          <section className="group-box">
            {dayRecordings.data.segments.length === 0 ? (
              <Notice>{t('recordings.emptyDay')}</Notice>
            ) : (
              <>
                {/* Butun kunni bitta birlashtirilgan MP4 sifatida ijro/yuklash (qayta kodlashsiz, sifat saqlanadi). */}
                <WholeDayVideo
                  key={`${dayRecordings.data.deviceId}:${day}`}
                  deviceId={dayRecordings.data.deviceId}
                  day={day}
                />
                <ul>
                  <SegmentRow
                    name={dayRecordings.data.hostname ?? t('recordings.unknownDevice')}
                    segments={dayRecordings.data.segments}
                    onPlay={play}
                  />
                </ul>
              </>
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
              <ul>
                {lesson.devices.map((d) => (
                  <SegmentRow
                    key={d.deviceId}
                    name={d.hostname ?? t('recordings.unknownDevice')}
                    segments={d.segments}
                    onPlay={play}
                  />
                ))}
              </ul>
            </section>
          ))}
      </div>
    </>
  );
}

// Butun kun bitta birlashtirilgan, yo'qotishsiz MP4: server bo'laklarni `ffmpeg -c copy` bilan qayta kodlashsiz ulab, oqim qaytaradi.
// Kalit (deviceId:day) o'zgarsa qayta o'rnatiladi, shuning uchun ochilgan holat tozalanadi.
function WholeDayVideo(props: { deviceId: string; day: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const url = `/api/v1/devices/${props.deviceId}/recording.mp4?${new URLSearchParams(dayRange(props.day))}`;
  return (
    <div className="flex flex-col gap-2 p-3">
      <div className="flex gap-2">
        <Button size="sm" onClick={() => setOpen(true)}>
          {t('recordings.oneVideo')}
        </Button>
        <Button asChild size="sm" variant="secondary">
          <a href={url} download>
            {t('recordings.download')}
          </a>
        </Button>
      </div>
      {open && (
        // Baytlar oqim sifatida keladi: blob'ga yig'ilmaydi (butun kun xotiraga sig'masligi mumkin).
        <video className="max-h-[85vh] w-full rounded-md bg-black" src={url} controls autoPlay muted />
      )}
    </div>
  );
}

// Bitta kompyuterning bo'laklari: vaqt tugmalari, uzilishlar va hammasini ketma-ket ijro.
function SegmentRow(props: { name: string; segments: RecordingSegment[]; onPlay: (p: Playlist) => void }) {
  const t = useT();
  const { name } = props;
  const segments = [...props.segments].sort(byStart);
  const time = (iso: string) => new Date(iso).toLocaleTimeString();
  return (
    <li className="group-row flex-wrap items-start">
      <span className="w-44 truncate text-[13px] font-medium">{name}</span>
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
        {segments.map((s, i) => {
          const gap = i > 0 ? gapMs(segments[i - 1] as RecordingSegment, s) : 0;
          return (
            <Fragment key={s.id}>
              {gap > GAP_TOLERANCE_MS && (
                <span className="text-[11px] text-warning">{t('recordings.gap', { sec: Math.round(gap / 1000) })}</span>
              )}
              <Button
                variant="ghost"
                size="sm"
                aria-label={`${name} ${time(s.startedAt)}`}
                onClick={() => props.onPlay({ label: name, segments, index: i })}
              >
                {time(s.startedAt)}
              </Button>
            </Fragment>
          );
        })}
      </span>
      <Button size="sm" onClick={() => props.onPlay({ label: name, segments, index: 0 })}>
        {t('recordings.play')}
      </Button>
    </li>
  );
}

// Segment `attachment` bilan keladi, shuning uchun blob qilib olib object URL beramiz.
function Player(props: { playlist: Playlist; onEnded: () => void }) {
  const t = useT();
  const { playlist } = props;
  const segment = playlist.segments[playlist.index];
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const segmentId = segment?.id;
  useEffect(() => {
    if (!segmentId) return;
    const abort = new AbortController();
    let url: string | null = null;
    setSrc(null);
    setFailed(false);
    fetch(`/api/v1/recordings/${segmentId}/content`, { credentials: 'same-origin', signal: abort.signal })
      .then((res) => (res.ok ? res.blob() : Promise.reject(new Error(String(res.status)))))
      .then((blob) => {
        // Tozalashdan keyin kelgan blob uchun URL yaratilmasin (revoke qilinmay qolardi).
        if (abort.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setSrc(url);
      })
      .catch(() => {
        // Segment almashganda/yopilganda abort normal holat; xato ko'rsatilmaydi.
        if (!abort.signal.aborted) setFailed(true);
      });
    return () => {
      abort.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [segmentId]);
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[12px] text-muted-foreground">
        {t('recordings.playing')}: {playlist.label} ({playlist.index + 1}/{playlist.segments.length})
      </span>
      {failed && (
        <div className="flex items-center gap-2">
          <Notice tone="error" className="p-0 text-left">
            {t('recordings.playError')}
          </Notice>
          {playlist.index + 1 < playlist.segments.length && (
            <Button size="sm" onClick={props.onEnded}>
              {t('recordings.next')}
            </Button>
          )}
        </div>
      )}
      {src && (
        <video
          className="max-h-[85vh] w-full rounded-md bg-stage"
          src={src}
          controls
          autoPlay
          // Ovoz yo'q: muted bo'lmasa brauzer avtomatik ijroni bloklashi mumkin.
          muted
          onEnded={props.onEnded}
        />
      )}
    </div>
  );
}
