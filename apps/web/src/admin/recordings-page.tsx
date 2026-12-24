import {
  type Device,
  deviceRecordingsSchema,
  deviceSchema,
  examRecordingListSchema,
  lessonRecordingsSchema,
  roomSchema,
} from '@netschool/contracts';
import { ChevronLeft, ChevronRight, DoorOpen, Download, MonitorX, Play, VideoOff } from 'lucide-react';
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
import { cn } from '../ui/cn.ts';
import { Field, Input, Select } from '../ui/input.tsx';
import { Segmented } from '../ui/segmented.tsx';
import { useWhen, When } from '../ui/when.tsx';
import { canManageSite, type Site, useAdminSites, useLoad } from './common.tsx';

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
const shiftDay = (day: string, by: number) => {
  const d = new Date(`${day}T00:00:00`);
  d.setDate(d.getDate() + by);
  return d.toLocaleDateString('sv');
};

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

type View = 'computers' | 'lessons';
type SetParams = (over: Record<string, string>) => void;

function RecordingsPanel() {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const { places, error } = usePlaces();
  const [params, setParams] = useSearchParams();
  const view: View = params.get('view') === 'lessons' ? 'lessons' : 'computers';
  const day = z.iso.date().safeParse(params.get('day')).data ?? today();
  // Havolada xona yo'q: bo'sh xona emas, hozir imtihon yozuvi ketayotgan xona ochiladi. Bilib bo'lmasa — muhim emas.
  const live = useLoad(params.get('room') ? null : 'exam-recordings', (signal) =>
    api.get('/api/v1/exam-recordings', examRecordingListSchema, signal).catch(() => ({ devices: [] })),
  );
  // Xonasiz kompyuterda dars bo'lmaydi.
  const rooms = places?.filter((p) => view === 'computers' || p.name !== null) ?? [];
  const inSite = rooms.filter((r) => r.site.id === params.get('site'));
  const near = inSite.length > 0 ? inSite : rooms;
  const room =
    rooms.find((r) => r.id === params.get('room')) ??
    near.find((r) => r.devices.some((d) => live.data?.devices.some((x) => x.deviceId === d.id))) ??
    near.find((r) => r.devices.length > 0) ??
    near[0];
  const manySites = new Set(rooms.map((r) => r.site.id)).size > 1;
  const loading = !error && (!places || (!params.get('room') && !live.data));
  const set: SetParams = (over) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(over)) next.set(k, v);
    setParams(next);
  };
  return (
    <>
      <Toolbar
        title={t('nav.recordings')}
        subtitle={t(view === 'lessons' ? 'recordings.subtitle.lessons' : 'recordings.subtitle')}
        below={
          <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
            {view === 'computers' && (
              <div className="flex flex-col gap-1.5">
                <label htmlFor="recordings-day" className="field-label">
                  {t('recordings.date')}
                </label>
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="secondary"
                    size="icon"
                    aria-label={t('recordings.dayBefore')}
                    title={t('recordings.dayBefore')}
                    onClick={() => set({ day: shiftDay(day, -1) })}
                  >
                    <ChevronLeft />
                  </Button>
                  <Input
                    id="recordings-day"
                    type="date"
                    className="tabular w-40"
                    max={today()}
                    value={day}
                    onChange={(e) => e.target.value && set({ day: e.target.value })}
                  />
                  <Button
                    variant="secondary"
                    size="icon"
                    aria-label={t('recordings.dayAfter')}
                    title={t('recordings.dayAfter')}
                    disabled={day >= today()}
                    onClick={() => set({ day: shiftDay(day, 1) })}
                  >
                    <ChevronRight />
                  </Button>
                  <Button variant="secondary" disabled={day === today()} onClick={() => set({ day: today() })}>
                    {t('when.today')}
                  </Button>
                </div>
              </div>
            )}
            <Field label={t('recordings.room')} className="min-w-0 max-sm:w-full">
              <Select
                className="sm:min-w-56"
                value={room?.id ?? ''}
                onChange={(e) => {
                  const next = rooms.find((r) => r.id === e.target.value);
                  if (next) set({ site: next.site.id, room: next.id });
                }}
              >
                {rooms.map((r) => (
                  <option key={r.id} value={r.id}>
                    {[r.name ?? t('devices.noRoom'), ...(manySites ? [r.site.name] : [])].join(', ')}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        }
      >
        <Segmented<View>
          label={t('recordings.view')}
          value={view}
          onChange={(v) => set({ view: v })}
          options={[
            { value: 'computers', label: t('recordings.byComputer') },
            { value: 'lessons', label: t('recordings.byLesson') },
          ]}
        />
      </Toolbar>
      <div className="page">
        {error ? <Notice tone="error">{errorText(error)}</Notice> : null}
        {loading && <Notice>{t('common.loading')}</Notice>}
        {places && !loading && !room && (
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
        {!loading && room && view === 'computers' && (
          <DayView key={room.id} room={room} day={day} pc={params.get('pc')} set={set} />
        )}
        {!loading && room && view === 'lessons' && <LessonsView key={room.id} roomId={room.id} set={set} />}
      </div>
    </>
  );
}

// Bir kun: xonadagi kompyuterlar va tanlanganining bitta videosi.
function DayView(props: { room: Place; day: string; pc: string | null; set: SetParams }) {
  const { room, day } = props;
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const when = useWhen();
  // Qaysi kompyuterda yozuv borligi oldindan ko'rinsin: aks holda har birini bittalab ochib ko'rish kerak bo'lardi.
  const recorded = useLoad(`${room.id}:${day}`, async (signal) => {
    const q = new URLSearchParams(dayRange(day));
    const all = await Promise.all(
      room.devices.map((d) =>
        api
          .get(`/api/v1/devices/${d.id}/recordings?${q}`, deviceRecordingsSchema, signal)
          .catch((failed: unknown) => ({ deviceId: d.id, failed })),
      ),
    );
    const failures = all.filter((r) => 'failed' in r);
    if (failures[0] && failures.length === all.length) throw failures[0].failed;
    // null — shu kompyuterdan javob kelmadi: "yozuv yo'q" deyilmaydi, videosini baribir ochib ko'rish mumkin.
    return new Map(
      all.flatMap((r): [string, { from: string; to: number } | null][] => {
        if ('failed' in r) return [[r.deviceId, null]];
        const [first, last] = [r.segments[0], r.segments.at(-1)];
        return first && last
          ? [[r.deviceId, { from: first.startedAt, to: Date.parse(last.startedAt) + last.durationMs }]]
          : [];
      }),
    );
  });
  if (room.devices.length === 0) return <Notice icon={<MonitorX />}>{t('recordings.noDevices')}</Notice>;
  if (recorded.error) return <Notice tone="error">{errorText(recorded.error)}</Notice>;
  if (!recorded.data) return <Notice>{t('common.loading')}</Notice>;
  const dayBefore = (
    <Button onClick={() => props.set({ day: shiftDay(day, -1) })}>
      <ChevronLeft />
      {t('recordings.showDayBefore')}
    </Button>
  );
  const device =
    room.devices.find((d) => d.id === props.pc) ??
    room.devices.find((d) => recorded.data?.get(d.id)) ??
    room.devices.find((d) => recorded.data?.has(d.id));
  if (recorded.data.size === 0 || !device)
    return (
      <Notice icon={<VideoOff />} action={dayBefore}>
        {t('recordings.emptyDay')}
      </Notice>
    );
  const chosen = recorded.data.get(device.id);
  return (
    <div className="grid items-start gap-6 xl:grid-cols-[264px_minmax(0,1fr)]">
      <h2 className="sr-only">{t('recordings.computers')}</h2>
      <ul className="group-box grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-1 p-1.5 max-md:max-h-64 max-md:overflow-y-auto xl:grid-cols-1">
        {room.devices.map((d) => {
          const at = recorded.data?.get(d.id);
          return (
            <li key={d.id}>
              <button
                type="button"
                aria-current={d.id === device.id}
                onClick={() => props.set({ pc: d.id })}
                className="flex min-h-11 w-full flex-col justify-center gap-x-3 rounded-[8px] px-3 py-1.5 text-left hover:bg-hover aria-[current=true]:bg-selection aria-[current=true]:text-primary xl:flex-row xl:items-center xl:justify-between"
              >
                <span className={cn('min-w-0 truncate font-medium', !at && 'text-muted-foreground')}>{d.hostname}</span>{' '}
                <span className="tabular shrink-0 text-sm text-muted-foreground">
                  {at ? `${hhmm(at.from)} – ${hhmm(at.to)}` : at === null ? '—' : t('recordings.none')}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {/* Uzun ro'yxat pastidagi kompyuter bosilganda ham video ko'rinib tursin. */}
      <div className="min-w-0 xl:sticky xl:top-46">
        {chosen !== undefined ? (
          <MergedVideo
            key={`${device.id}:${day}`}
            deviceId={device.id}
            from={dayRange(day).from}
            // Kompyuter hozir ham yozayotgan bo'lsa yangi bo'laklar ochiq videoni o'zgartirib yubormasin: ro'yxatdagi oxirgi vaqtgacha.
            to={chosen ? new Date(chosen.to).toISOString() : dayRange(day).to}
            name={device.hostname}
            time={chosen ? `${when(chosen.from)} – ${hhmm(chosen.to)}` : ''}
          />
        ) : (
          <Notice icon={<VideoOff />} action={dayBefore} className="group-box">
            {t('recordings.emptyDay.computer', { name: device.hostname })}
          </Notice>
        )}
      </div>
    </div>
  );
}

// Darslar: yangisi tepada va ochiq. Kompyuter bosilsa, o'sha darsdagi bitta videosi shu yerda ochiladi.
function LessonsView(props: { roomId: string; set: SetParams }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const when = useWhen();
  const lessons = useLoad(props.roomId, (signal) =>
    api.get(`/api/v1/rooms/${props.roomId}/recordings`, recordingsSchema, signal),
  );
  // `to` bosilgan paytda belgilanadi: tugamagan darsda har renderda o'zgarsa, video boshidan boshlanib ketardi.
  const [open, setOpen] = useState<{ lessonId: string; deviceId: string; to: string } | null>(null);
  if (lessons.error) return <Notice tone="error">{errorText(lessons.error)}</Notice>;
  if (!lessons.data) return <Notice>{t('common.loading')}</Notice>;
  if (lessons.data.length === 0)
    return (
      <Notice
        icon={<VideoOff />}
        action={<Button onClick={() => props.set({ view: 'computers' })}>{t('recordings.showByDay')}</Button>}
      >
        {t('recordings.empty')}
      </Notice>
    );
  return (
    <div className="flex flex-col gap-3">
      {lessons.data
        .toSorted((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
        .map((lesson, i) => (
          <details key={lesson.lessonId} open={i === 0} className="group group-box">
            <summary className="group-row list-none flex-wrap gap-y-0 rounded-[var(--radius-group)] hover:bg-hover [&::-webkit-details-marker]:hidden">
              <ChevronRight
                aria-hidden
                className="size-5 text-muted-foreground transition-transform group-open:rotate-90"
              />
              <h2 className="min-w-0 flex-1 truncate font-medium">{lesson.title ?? t('recordings.untitled')}</h2>
              <When at={lesson.startedAt} />
            </summary>
            <div className="flex flex-col gap-5 border-t border-separator p-4">
              <div>
                <p className="mb-2.5 text-sm text-muted-foreground">{t('recordings.pick')}</p>
                <div className="flex flex-wrap gap-2">
                  {lesson.devices.map((d) => (
                    <Button
                      key={d.deviceId}
                      variant="secondary"
                      aria-pressed={open?.lessonId === lesson.lessonId && open.deviceId === d.deviceId}
                      className="aria-pressed:border-primary aria-pressed:bg-selection aria-pressed:text-primary"
                      onClick={() =>
                        setOpen({
                          lessonId: lesson.lessonId,
                          deviceId: d.deviceId,
                          // Davom etayotgan darsda oxirgi bo'lak hali yo'lda: u kelib, ochiq videoni o'zgartirib yubormasin.
                          to:
                            lesson.endedAt ??
                            new Date(
                              Math.max(Date.now(), Date.parse(lesson.startedAt) + 60_000) - 30_000,
                            ).toISOString(),
                        })
                      }
                    >
                      <Play />
                      {d.hostname ?? t('recordings.unknownDevice')}
                    </Button>
                  ))}
                </div>
              </div>
              {open?.lessonId === lesson.lessonId && (
                <MergedVideo
                  key={open.deviceId}
                  deviceId={open.deviceId}
                  from={lesson.startedAt}
                  to={open.to}
                  name={
                    lesson.devices.find((d) => d.deviceId === open.deviceId)?.hostname ?? t('recordings.unknownDevice')
                  }
                  time={when(lesson.startedAt)}
                />
              )}
            </div>
          </details>
        ))}
    </div>
  );
}

// Yozuvni HAR DOIM bitta birlashtirilgan, yo'qotishsiz video sifatida ko'rsatadi — bo'lak ro'yxati yo'q (egasi qarori 2026-12-23).
// Server bo'laklarni `ffmpeg -c copy` bilan qayta kodlashsiz ulaydi (MP4, eski yozuvlar WebM). Boshqa kompyuter yoki kun — boshqa key.
function MergedVideo(props: { deviceId: string; from: string; to: string; name: string; time: string }) {
  const t = useT();
  const [state, setState] = useState<'loading' | 'ready' | 'failed' | 'mixed'>('loading');
  const url = `/api/v1/devices/${props.deviceId}/recording.mp4?${new URLSearchParams({ from: props.from, to: props.to })}`;
  // <video> xato sababini aytmaydi. 409 — oraliqda ikki xil formatli bo'lak bor: qayta urinish yordam bermaydi.
  useEffect(() => {
    if (state !== 'failed') return;
    const abort = new AbortController();
    fetch(url, { method: 'HEAD', signal: abort.signal }).then(
      (res) => res.status === 409 && setState('mixed'),
      () => {},
    );
    return () => abort.abort();
  }, [state, url]);
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-lg font-semibold">{props.name}</h3>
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
        {state === 'mixed' ? (
          <p role="alert" className="px-5 text-center">
            {t('recordings.mixed')}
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
