import { lessonSchema, mediaInfoSchema } from '@netschool/contracts';
import { ChevronLeft, Clock, MonitorX, Play, RotateCw, ScreenShare } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router';
import { useLoad } from '../admin/common.tsx';
import { useApi } from '../api/api-context.tsx';
import { useIntent } from '../api/intent.ts';
import { useMe } from '../auth/session.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Notice, Toolbar } from '../layout/toolbar.tsx';
import { isOn } from '../rooms/seat-map.tsx';
import { useRooms } from '../rooms/use-rooms.ts';
import { Badge } from '../ui/badge.tsx';
import { Button } from '../ui/button.tsx';
import { cn } from '../ui/cn.ts';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog.tsx';
import { Field, Input } from '../ui/input.tsx';
import { CommandBar } from './command-bar.tsx';
import { CommandResults } from './command-results.tsx';
import { DeviceTile } from './device-tile.tsx';
import { LessonFilesPanel } from './lesson-files-panel.tsx';
import { type LessonState, latestResultFor, minutesLeft } from './lesson-state.ts';
import { useRemoteViewer } from './remote-panel.tsx';
import { RestartBanner } from './restart-banner.tsx';
import { ShowControl } from './show-control.tsx';
import { StudentShow } from './student-show.tsx';
import { ThumbnailFeed } from './thumbnail-feed.ts';
import { useRoomDevices } from './use-devices.ts';
import { useLessonEvents } from './use-events.ts';
import { usePolicyStatus } from './use-policy-status.ts';
import { WebPolicyControl } from './web-policy-control.tsx';

export type FeedFactory = (
  streamPath: string,
  onFrame: (deviceId: string, url: string) => void,
  accept: (deviceId: string) => boolean,
) => { close(): void };

const defaultFeed: FeedFactory = (streamPath, onFrame, accept) =>
  new ThumbnailFeed(`${location.origin.replace(/^http/, 'ws')}${streamPath}`, onFrame, {
    accept,
    onUnauthenticated: () => location.assign(`/login?next=${encodeURIComponent(location.pathname)}`),
  });

// Odatdagi dars, juftlik va qo'sh dars.
const DURATIONS = [45, 80, 90];

interface RoomProps {
  createFeed?: FeedFactory;
  renderActions?: (deviceId: string, lessonId: string | null, hostname: string) => ReactNode;
}

export function RoomPage(props: RoomProps) {
  const { roomId = '' } = useParams();
  const me = useMe();
  const rooms = useRooms();
  const [state, refresh] = useLessonEvents(roomId);
  const devices = useRoomDevices(roomId, state.commands.size);
  const [frames, setFrames] = useState<Record<string, string>>({});
  const lesson = state.lesson?.status === 'active' ? state.lesson : null;
  const members = useMemo(() => new Set(lesson?.deviceIds ?? []), [lesson?.deviceIds]);
  const membersRef = useRef(members);
  membersRef.current = members;
  // Server qoidasi bilan bir xil: dars egasi yoki shu site'ning (yoki butun tashkilotning) school_admin'i.
  const canCommand =
    !!lesson &&
    (lesson.teacherUserId === me.user.id ||
      me.assignments.some((a) => a.role === 'school_admin' && (a.siteId === null || a.siteId === lesson.siteId)));
  // Xona site'i qurilmalardan (ro'yxat yuklanmasa ham), bo'lmasa xonalar ro'yxatidan: boshqa site admini jonli ko'rinishsiz.
  const roomSiteId = devices[0]?.siteId ?? rooms.data?.find((s) => s.rooms.some((r) => r.id === roomId))?.site.id;
  const isAdmin = me.assignments.some(
    (a) => a.role === 'school_admin' && (a.siteId === null || a.siteId === roomSiteId),
  );
  const createFeed = props.createFeed ?? defaultFeed;

  const lessonId = lesson?.id ?? null;
  // Admin: dars bo'lsa ham bo'lmasa ham xona oqimi (xonadagi hamma qurilma); o'qituvchi: faqat dars oqimi.
  const streamPath = isAdmin
    ? `/api/v1/rooms/${roomId}/thumbnails/stream`
    : lessonId && canCommand
      ? `/api/v1/lessons/${lessonId}/thumbnails/stream`
      : null;
  useEffect(() => {
    if (!streamPath) return;
    const feed = createFeed(
      streamPath,
      (deviceId, url) => setFrames((f) => ({ ...f, [deviceId]: url })),
      isAdmin ? () => true : (deviceId) => membersRef.current.has(deviceId),
    );
    return () => {
      feed.close();
      setFrames({});
    };
  }, [streamPath, isAdmin, createFeed]);

  const shown = lesson && !isAdmin ? devices.filter((d) => members.has(d.id)) : devices;
  return (
    <LessonView
      key={lessonId ?? 'idle'}
      renderActions={props.renderActions}
      roomId={roomId}
      state={state}
      refresh={refresh}
      shown={shown}
      frames={frames}
      canCommand={canCommand}
      isAdmin={isAdmin}
      members={members}
    />
  );
}

function LessonView(props: {
  roomId: string;
  renderActions: RoomProps['renderActions'];
  state: LessonState;
  refresh(): void;
  shown: ReturnType<typeof useRoomDevices>;
  frames: Record<string, string>;
  canCommand: boolean;
  isAdmin: boolean;
  members: Set<string>;
}) {
  const { roomId, state, refresh, shown, frames, canCommand, isAdmin, members } = props;
  const roomName = (useLocation().state as { name?: string } | null)?.name;
  const api = useApi();
  const rooms = useRooms();
  const t = useT();
  const errorText = useErrorText();
  const policyStatus = usePolicyStatus(roomId);
  const [selected, setSelected] = useState<string[]>([]);
  const [title, setTitle] = useState('');
  const recordingChoice = useRef<HTMLInputElement>(null);
  const [duration, setDuration] = useState(45);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [presenting, setPresenting] = useState<{ id: string; hostname: string } | null>(null);
  const [showingMine, setShowingMine] = useState(false);
  const media = useLoad('media', (signal) => api.get('/api/v1/media', mediaInfoSchema, signal));
  const lesson = state.lesson?.status === 'active' ? state.lesson : null;
  const viewer = useRemoteViewer();
  const renderActions = props.renderActions ?? viewer.actions;

  const start = useIntent(async (key) => {
    const body = {
      ...(title.trim() ? { title: title.trim() } : {}),
      durationMinutes: duration,
      ...(recordingChoice.current?.checked ? { recordingAuthorized: true } : {}),
    };
    const started = await api.send('POST', `/api/v1/rooms/${roomId}/lessons`, body, lessonSchema, {
      idempotencyKey: key,
    });
    if (recordingChoice.current) recordingChoice.current.checked = false;
    refresh();
    return started;
  });
  const endWith = async (restart: boolean, key: string) => {
    if (!lesson) return null;
    const ended = await api.send('POST', `/api/v1/lessons/${lesson.id}/end`, { restart }, lessonSchema, {
      idempotencyKey: key,
    });
    refresh();
    setConfirmEnd(false);
    return ended;
  };
  // Har tanlov alohida niyat: tana boshqa, Idempotency-Key ham boshqa.
  const endAndRestart = useIntent((key) => endWith(true, key));
  const endOnly = useIntent((key) => endWith(false, key));
  const ending = endAndRestart.pending || endOnly.pending;
  const endError = endAndRestart.error ?? endOnly.error;
  const clearHelp = (helpId: string) =>
    api
      .send('DELETE', `/api/v1/help-requests/${helpId}`, undefined, null)
      .then(refresh)
      .catch(() => {});

  const helpByDevice = new Map([...state.help.values()].map((h) => [h.deviceId, h]));
  const name = roomName ?? rooms.data?.flatMap((s) => s.rooms).find((r) => r.id === roomId)?.name ?? t('room.title');

  const on = shown.filter(isOn).length;

  return (
    <div className="room flex min-h-full flex-col">
      {viewer.panel}
      <Toolbar
        title={name}
        className="border-b border-separator bg-card pt-4"
        subtitle={
          <>
            {lesson && (
              <>
                <span className="lesson-title font-medium text-foreground">{lesson.title}</span>
                {lesson.title ? ', ' : ''}
              </>
            )}
            {shown.length > 0 ? t('rooms.on', { on, total: shown.length }) : t('rooms.noDevices')}
          </>
        }
        leading={
          <Button asChild variant="ghost" size="icon" aria-label={t('nav.rooms')} className="-ml-2">
            <Link to="/rooms">
              <ChevronLeft />
            </Link>
          </Button>
        }
        below={
          lesson && canCommand ? (
            <CommandBar lessonId={lesson.id} selected={selected} onClearSelection={() => setSelected([])} />
          ) : undefined
        }
      >
        {lesson && <Remaining endsAt={lesson.scheduledEndAt} />}
        {lesson && canCommand && <CommandResults commands={[...state.commands.values()]} />}
        {lesson && canCommand && <WebPolicyControl lessonId={lesson.id} />}
        {lesson && canCommand && !presenting && (
          <ShowControl key={lesson.id} lessonId={lesson.id} onActive={setShowingMine} />
        )}
        {lesson && canCommand && (
          <Button variant="danger" onClick={() => setConfirmEnd(true)}>
            {t('lesson.end')}
          </Button>
        )}
      </Toolbar>

      {confirmEnd && (
        <Dialog open onOpenChange={setConfirmEnd}>
          <DialogContent>
            <DialogTitle>{t('lesson.end')}</DialogTitle>
            <DialogDescription className="mt-2">{t('lesson.endHint')}</DialogDescription>
            {endError ? (
              <p className="mt-4 text-destructive" role="alert">
                {errorText(endError)}
              </p>
            ) : null}
            <div className="mt-6 flex flex-col gap-2">
              <Button variant="destructive" size="lg" disabled={ending} onClick={() => void endAndRestart.run()}>
                <RotateCw />
                {t('lesson.endRestart')}
              </Button>
              <Button variant="secondary" size="lg" disabled={ending} onClick={() => void endOnly.run()}>
                {t('lesson.endOnly')}
              </Button>
              {/* Fokus xavfsiz tugmada: ikki marta bosilgan Enter xonani qayta yuklab yubormasin. */}
              <Button variant="ghost" size="lg" autoFocus onClick={() => setConfirmEnd(false)}>
                {t('common.cancel')}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}

      <div
        className={cn(
          'flex flex-1 flex-col gap-6 px-4 py-6 md:px-8',
          !lesson && 'xl:grid xl:grid-cols-[360px_minmax(0,1fr)] xl:content-start xl:items-start xl:gap-8',
        )}
      >
        {!lesson && (
          <div className="flex flex-col gap-4 xl:sticky xl:top-28">
            <RestartBanner roomId={roomId} lessonStatus={state.lesson?.status} />
            <form
              key={roomId}
              className="start-lesson group-box flex flex-col gap-5 p-5"
              onSubmit={(e) => {
                e.preventDefault();
                void start.run(JSON.stringify([roomId, title.trim(), duration, recordingChoice.current?.checked]));
              }}
            >
              <div>
                <h2 className="font-display text-xl font-semibold">
                  {state.lesson?.status === 'ended' ? t('lesson.ended') : t('lesson.none')}
                </h2>
                <p className="mt-1 text-muted-foreground">{t('lesson.startHint')}</p>
              </div>
              <Field label={t('lesson.titleLabel')}>
                <Input value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} />
              </Field>
              <div className="flex items-end gap-2">
                <Field label={t('lesson.duration')} className="flex-1">
                  <Input
                    type="number"
                    min={5}
                    max={480}
                    value={duration}
                    className="tabular"
                    onChange={(e) => setDuration(Number(e.target.value))}
                  />
                </Field>
                {DURATIONS.map((n) => (
                  <Button
                    key={n}
                    variant="secondary"
                    aria-pressed={duration === n}
                    onClick={() => setDuration(n)}
                    className="tabular px-3 aria-pressed:border-primary aria-pressed:bg-selection aria-pressed:text-primary"
                  >
                    {n}
                  </Button>
                ))}
              </div>
              <label className="flex items-center gap-3">
                <input ref={recordingChoice} type="checkbox" disabled={start.pending} />
                {t('lesson.authorizeRecording')}
              </label>
              {start.error ? (
                <p className="text-destructive" role="alert">
                  {errorText(start.error)}
                </p>
              ) : null}
              <Button type="submit" size="lg" disabled={start.pending}>
                <Play />
                {t('lesson.start')}
              </Button>
            </form>
          </div>
        )}

        <div className="flex min-w-0 flex-1 flex-col gap-6">
          {lesson && !canCommand && (
            <p className="rounded-[var(--radius-control)] bg-hover px-4 py-3">{t('lesson.otherTeacher')}</p>
          )}
          {lesson && shown.length === 0 && <Notice icon={<MonitorX />}>{t('grid.empty')}</Notice>}
          <div
            className={cn(
              'grid gap-4',
              // Darsdan oldin o'qituvchida jonli rasm yo'q: faqat kompyuterlar ro'yxati.
              !lesson && !isAdmin
                ? 'room-idle grid-cols-[repeat(auto-fill,minmax(190px,1fr))] gap-3'
                : 'grid-cols-[repeat(auto-fill,minmax(min(100%,250px),1fr))]',
            )}
          >
            {shown.map((d) => {
              const result = latestResultFor(state, d.id);
              const commandable = canCommand && (!lesson || members.has(d.id));
              return (
                <DeviceTile
                  key={d.id}
                  device={d}
                  compact={!lesson && !isAdmin}
                  frameUrl={frames[d.id] ?? null}
                  help={lesson ? (helpByDevice.get(d.id) ?? null) : null}
                  result={result ? { type: result.type, status: result.status } : null}
                  selected={selected.includes(d.id)}
                  canCommand={commandable}
                  onToggle={() => setSelected((s) => (s.includes(d.id) ? s.filter((x) => x !== d.id) : [...s, d.id]))}
                  onClearHelp={clearHelp}
                  policy={policyStatus.get(d.id) ?? null}
                  actions={
                    lesson && commandable ? (
                      <>
                        {/* MeshAgent'siz (bog'lanmagan) kompyuterni ko'rib/boshqarib bo'lmaydi: tugma ko'rsatilmaydi. */}
                        {d.agent !== 'unbound' && renderActions(d.id, isAdmin ? null : lesson.id, d.hostname)}
                        {media.data?.enabled && !showingMine && !presenting && (
                          <Button
                            variant="ghost"
                            size="iconSm"
                            className="text-muted-foreground hover:text-foreground"
                            aria-label={`${t('show.student.start')}: ${d.hostname}`}
                            title={t('show.student.start')}
                            onClick={() => setPresenting({ id: d.id, hostname: d.hostname })}
                          >
                            <ScreenShare />
                          </Button>
                        )}
                      </>
                    ) : isAdmin && d.agent !== 'unbound' ? (
                      renderActions(d.id, null, d.hostname)
                    ) : null
                  }
                />
              );
            })}
          </div>
          <LessonFilesPanel roomId={roomId} lessonId={lesson?.id ?? null} canShare={canCommand} />
        </div>

        {lesson && canCommand && presenting && (
          <StudentShow
            key={`${lesson.id}:${presenting.id}`}
            lessonId={lesson.id}
            deviceId={presenting.id}
            hostname={presenting.hostname}
            onClose={() => setPresenting(null)}
          />
        )}
      </div>
    </div>
  );
}

// Dars tugashiga qolgan vaqt (har 15 s yangilanadi).
function Remaining(props: { endsAt: string | null }) {
  const t = useT();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);
  const minutes = minutesLeft(props.endsAt, now);
  if (minutes === null) return null;
  return (
    <Badge
      tone={minutes <= 5 ? 'warning' : 'neutral'}
      className="tabular h-10 gap-2 rounded-[var(--radius-control)] px-3.5 text-base"
    >
      <Clock aria-hidden className="size-[18px]" />
      {minutes > 0 ? t('lesson.remaining', { n: minutes }) : t('lesson.overtime')}
    </Badge>
  );
}
