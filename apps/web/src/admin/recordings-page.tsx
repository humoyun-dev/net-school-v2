import { type Device, deviceSchema, lessonRecordingsSchema, roomSchema } from '@netschool/contracts';
import { ChevronRight, DoorOpen, Download, Play, VideoOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { z } from 'zod';
import { useApi } from '../api/api-context.tsx';
import { RequireRole } from '../auth/require-role.tsx';
import { useMe } from '../auth/session.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Notice, Toolbar } from '../layout/toolbar.tsx';
import { hhmm } from '../policies/hhmm.ts';
import { Button, buttonVariants } from '../ui/button.tsx';
import { Field, Select } from '../ui/input.tsx';
import { useWhen } from '../ui/when.tsx';
import { canManageSite, type Site, useAdminSites, useLoad } from './common.tsx';

const roomsSchema = z.object({ rooms: z.array(roomSchema) });
const recordingsSchema = z.array(lessonRecordingsSchema);
const devicesSchema = z.object({ devices: z.array(deviceSchema) });

// Xona va undagi kompyuterlar. Xonasiz kompyuterlar ham yoziladi, shuning uchun ular ham bitta "xona": nomi null,
// id'si — bino id'si.
interface Place {
  id: string;
  name: string | null;
  site: Site;
  devices: Device[];
}

// Admin boshqaradigan hamma binolarning xonalari (imtihon yozuvi sahifasi ham kompyuterlarni shu bilan guruhlaydi).
export function usePlaces() {
  const api = useApi();
  const me = useMe();
  const { sites, error } = useAdminSites(['school_admin']);
  const load = useLoad(sites && `places:${sites.map((s) => s.id)}`, async (signal) => {
    const bySite = await Promise.all(
      (sites ?? [])
        .filter((s) => canManageSite(me, s.id))
        .map(async (site): Promise<Place[]> => {
          const [{ rooms }, { devices }] = await Promise.all([
            api.get(`/api/v1/sites/${site.id}/rooms`, roomsSchema, signal),
            api.get(`/api/v1/sites/${site.id}/devices`, devicesSchema, signal),
          ]);
          const roomless = devices.filter((d) => !d.roomId);
          return [
            ...rooms.map((r) => ({ id: r.id, name: r.name, site, devices: devices.filter((d) => d.roomId === r.id) })),
            ...(roomless.length > 0 ? [{ id: site.id, name: null, site, devices: roomless }] : []),
          ];
        }),
    );
    return bySite.flat();
  });
  return { places: load.data, error: error ?? load.error, reload: load.reload };
}

export function RecordingsPage() {
  return (
    <RequireRole anyOf={['school_admin']}>
      <RecordingsPanel />
    </RequireRole>
  );
}

function RecordingsPanel() {
  const t = useT();
  const errorText = useErrorText();
  const { places, error } = usePlaces();
  const [params, setParams] = useSearchParams();
  // Xonasiz kompyuterda dars bo'lmaydi.
  const rooms = places?.filter((p) => p.name !== null) ?? [];
  const room = rooms.find((r) => r.id === params.get('room')) ?? rooms.find((r) => r.devices.length > 0) ?? rooms[0];
  const manySites = new Set(rooms.map((r) => r.site.id)).size > 1;
  return (
    <>
      <Toolbar
        title={t('nav.recordings')}
        subtitle={t('recordings.subtitle')}
        below={
          <Field label={t('recordings.room')} className="min-w-0 max-w-80">
            <Select
              className="sm:min-w-56"
              value={room?.id ?? ''}
              onChange={(e) => setParams({ room: e.target.value })}
            >
              {rooms.map((r) => (
                <option key={r.id} value={r.id}>
                  {manySites ? `${r.name}, ${r.site.name}` : r.name}
                </option>
              ))}
            </Select>
          </Field>
        }
      />
      <div className="page">
        {error ? <Notice tone="error">{errorText(error)}</Notice> : null}
        {!error && !places && <Notice>{t('common.loading')}</Notice>}
        {places && !room && (
          <Notice
            icon={<DoorOpen />}
            action={
              <Link className={buttonVariants()} to="/admin/sites">
                {t('nav.sites')}
              </Link>
            }
          >
            {t('recordings.noRooms')}
          </Notice>
        )}
        {room && <Lessons key={room.id} roomId={room.id} />}
      </div>
    </>
  );
}

function Lessons({ roomId }: { roomId: string }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const lessons = useLoad(roomId, (signal) => api.get(`/api/v1/rooms/${roomId}/recordings`, recordingsSchema, signal));
  if (lessons.error) return <Notice tone="error">{errorText(lessons.error)}</Notice>;
  if (!lessons.data) return <Notice>{t('common.loading')}</Notice>;
  if (lessons.data.length === 0) return <Notice icon={<VideoOff />}>{t('recordings.empty')}</Notice>;
  return (
    <VideoList
      items={lessons.data
        .toSorted((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
        .map((lesson) => ({
          id: lesson.lessonId,
          lessonId: lesson.lessonId,
          title: lesson.title ?? t('recordings.untitled'),
          startedAt: lesson.startedAt,
          endedAt: lesson.endedAt,
          // Davom etayotgan darsda oxirgi bo'lak hali yo'lda: u kelib, ochiq videoni o'zgartirib yubormasin.
          devices: lesson.devices.map((d) => ({
            ...d,
            from: lesson.startedAt,
            to:
              lesson.endedAt ??
              new Date(Math.max(Date.now(), Date.parse(lesson.startedAt) + 60_000) - 30_000).toISOString(),
          })),
        }))}
    />
  );
}

interface Recorded {
  id: string;
  // Imtihonda yo'q: hub faqat darssiz bo'laklarni beradi.
  lessonId?: string;
  title: string;
  startedAt: string;
  endedAt: string | null;
  devices: { deviceId: string; hostname: string | null; from: string; to: string }[];
}

// Darslar yoki imtihonlar: yangisi tepada va ochiq. Kompyuter bosilsa, uning shu dars/imtihondagi BITTA videosi ochiladi.
// `show` — darhol ochiladigan video (boshqasini ochish uchun yangi `key` beriladi).
export function VideoList(props: { items: Recorded[]; show?: { id: string; deviceId: string } }) {
  const t = useT();
  const when = useWhen();
  const [first] = useState(props.show?.id ?? props.items[0]?.id);
  // Oraliq bosilgan paytda qotadi: ro'yxat yangilanib `to` o'zgarsa, ochiq video boshidan boshlanib ketardi.
  const [open, setOpen] = useState(() => {
    const device = props.items
      .find((i) => i.id === props.show?.id)
      ?.devices.find((d) => d.deviceId === props.show?.deviceId);
    return device && first ? { id: first, device } : null;
  });
  const until = (from: string, to: string) =>
    new Date(from).toDateString() === new Date(to).toDateString() ? hhmm(to) : when(to);
  return (
    <div className="flex flex-col gap-3">
      {props.items.map((item) => (
        <details key={item.id} open={item.id === first} className="group group-box">
          <summary className="group-row list-none flex-wrap gap-y-0 rounded-[var(--radius-group)] hover:bg-hover [&::-webkit-details-marker]:hidden">
            <ChevronRight
              aria-hidden
              className="size-5 text-muted-foreground transition-transform group-open:rotate-90"
            />
            <h3 className="min-w-0 flex-1 truncate font-medium">{item.title}</h3>
            <span className="tabular text-sm text-muted-foreground">
              {when(item.startedAt)} – {item.endedAt ? until(item.startedAt, item.endedAt) : t('recordings.now')}
            </span>
          </summary>
          <div className="flex flex-col gap-5 border-t border-separator p-4">
            <div>
              <p className="mb-2.5 text-sm text-muted-foreground">{t('recordings.pick')}</p>
              <div className="flex flex-wrap gap-2">
                {item.devices.map((device) => (
                  <Button
                    key={device.deviceId}
                    variant="secondary"
                    aria-pressed={open?.id === item.id && open.device.deviceId === device.deviceId}
                    className="aria-pressed:border-primary aria-pressed:bg-selection aria-pressed:text-primary"
                    onClick={() => setOpen({ id: item.id, device })}
                  >
                    <Play />
                    {device.hostname ?? t('recordings.unknownDevice')}
                  </Button>
                ))}
              </div>
            </div>
            {open?.id === item.id && (
              <MergedVideo
                key={`${open.device.deviceId}/${open.device.to}`}
                {...open.device}
                lessonId={item.lessonId}
                name={open.device.hostname ?? t('recordings.unknownDevice')}
                time={`${when(open.device.from)} – ${until(open.device.from, open.device.to)}`}
              />
            )}
          </div>
        </details>
      ))}
    </div>
  );
}

// Shu lahzaning o'zi, lekin mahalliy vaqtda (`…T14:00:00.000+05:00`): hub yuklab olinadigan fayl nomini shundan oladi.
function localIso(iso: string): string {
  const at = new Date(iso);
  const minutes = -at.getTimezoneOffset();
  const pad = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, '0');
  const local = new Date(at.getTime() + minutes * 60_000).toISOString().slice(0, -1);
  return `${local}${minutes < 0 ? '-' : '+'}${pad(minutes / 60)}:${pad(minutes % 60)}`;
}

// Yozuvni HAR DOIM bitta birlashtirilgan, yo'qotishsiz video sifatida ko'rsatadi — bo'lak ro'yxati yo'q (egasi qarori 2026-12-23).
// Server bo'laklarni `ffmpeg -c copy` bilan qayta kodlashsiz ulaydi (MP4, eski yozuvlar WebM). Boshqa kompyuter — boshqa key.
function MergedVideo(props: {
  deviceId: string;
  lessonId: string | undefined;
  from: string;
  to: string;
  name: string;
  time: string;
}) {
  const t = useT();
  const [state, setState] = useState<'loading' | 'ready' | 'failed' | 'mixed' | 'none'>('loading');
  const url = `/api/v1/devices/${props.deviceId}/recording.mp4?${new URLSearchParams({ from: localIso(props.from), to: props.to, ...(props.lessonId && { lessonId: props.lessonId }) })}`;
  // <video> xato sababini aytmaydi. 409 — oraliqda ikki xil formatli bo'lak bor, 404 — yozuv yo'q (uzoq imtihonda kompyuter
  // o'chiq turgan kun): qayta urinish yordam bermaydi.
  useEffect(() => {
    if (state !== 'failed') return;
    const abort = new AbortController();
    fetch(url, { method: 'HEAD', signal: abort.signal }).then(
      ({ status }) => {
        if (status === 409) setState('mixed');
        if (status === 404) setState('none');
      },
      () => {},
    );
    return () => abort.abort();
  }, [state, url]);
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <h4 className="truncate text-lg font-semibold">{props.name}</h4>
          <p className="tabular text-sm text-muted-foreground">{props.time}</p>
        </div>
        <Button asChild>
          <a href={url} download>
            <Download />
            {t('recordings.download')}
          </a>
        </Button>
      </div>
      <div className="relative grid aspect-video max-h-[75vh] w-full place-items-center overflow-hidden rounded-[var(--radius-group)] bg-black text-white">
        {state === 'mixed' || state === 'none' ? (
          <p role="alert" className="px-5 text-center">
            {t(`recordings.${state}`)}
          </p>
        ) : state === 'failed' ? (
          <div className="flex flex-col items-center gap-3 px-5 text-center">
            <p role="alert">{t('recordings.failed')}</p>
            <Button variant="secondary" onClick={() => setState('loading')}>
              {t('common.retry')}
            </Button>
          </div>
        ) : (
          // Baytlar oqim sifatida keladi: blob'ga yig'ilmaydi (uzun yozuv xotiraga sig'masligi mumkin).
          <video
            className="absolute inset-0 size-full"
            src={url}
            controls
            autoPlay
            muted
            onLoadedData={() => setState('ready')}
            onError={() => setState('failed')}
          />
        )}
        {state === 'loading' && (
          <p role="status" className="pointer-events-none relative">
            {t('recordings.preparing')}
          </p>
        )}
      </div>
    </section>
  );
}
