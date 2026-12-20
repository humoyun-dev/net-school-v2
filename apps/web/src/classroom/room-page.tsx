import { lessonSchema, mediaInfoSchema } from '@netschool/contracts';
import { ChevronLeft, Clock, Monitor, Play, ScreenShare } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router';
import { useLoad } from '../admin/common.tsx';
import { useApi } from '../api/api-context.tsx';
import { useIntent } from '../api/intent.ts';
import { useMe } from '../auth/session.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Toolbar } from '../layout/toolbar.tsx';
import { useRooms } from '../rooms/use-rooms.ts';
import { Badge } from '../ui/badge.tsx';
import { Button } from '../ui/button.tsx';
import { cn } from '../ui/cn.ts';
import { Field, Input } from '../ui/input.tsx';
import { CommandBar } from './command-bar.tsx';
import { CommandResults } from './command-results.tsx';
import { DeviceTile } from './device-tile.tsx';
import { LessonFilesPanel } from './lesson-files-panel.tsx';
import { type LessonState, latestResultFor } from './lesson-state.ts';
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

interface RoomProps {
  createFeed?: FeedFactory;
  renderActions?: (deviceId: string, lessonId: string | null, hostname: string) => ReactNode;
}

export function RoomPage(props: RoomProps) {
  const { roomId = '' } = useParams();
  const me = useMe();
  const rooms = useRooms();
  const [state, refresh] = useLessonEvents(roomId);
  const devices = useRoomDevices(roomId);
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

  return (
    <div className="room flex min-h-full flex-col">
      {viewer.panel}
      <Toolbar
        title={name}
        subtitle={lesson ? <span className="lesson-title">{lesson.title}</span> : undefined}
        leading={
          <Button asChild variant="ghost" size="icon" aria-label={t('nav.rooms')}>
            <Link to="/rooms">
              <ChevronLeft />
            </Link>
          </Button>
        }
      >
        {lesson && <Remaining endsAt={lesson.scheduledEndAt} />}
        {lesson && (
          <Badge className="tabular">
            <Monitor className="size-3" />
            {t('grid.count', { n: shown.length })}
          </Badge>
        )}
        {lesson && canCommand && <CommandResults commands={[...state.commands.values()]} />}
        {lesson && canCommand && <WebPolicyControl lessonId={lesson.id} />}
        {lesson && canCommand && !presenting && (
          <ShowControl key={lesson.id} lessonId={lesson.id} onActive={setShowingMine} />
        )}
        {lesson && canCommand && !confirmEnd && (
          <Button variant="secondary" onClick={() => setConfirmEnd(true)}>
            {t('lesson.end')}
          </Button>
        )}
        {lesson && confirmEnd && (
          <>
            <Button variant="destructive" disabled={ending} onClick={() => void endAndRestart.run()}>
              {t('lesson.endRestart')}
            </Button>
            <Button variant="secondary" disabled={ending} onClick={() => void endOnly.run()}>
              {t('lesson.endOnly')}
            </Button>
            <Button variant="ghost" onClick={() => setConfirmEnd(false)}>
              {t('common.cancel')}
            </Button>
          </>
        )}
      </Toolbar>

      <div className="flex flex-1 flex-col bg-stage px-5 pt-6 pb-4 text-stage-foreground">
        <RestartBanner roomId={roomId} lessonStatus={state.lesson?.status} />
        {!lesson && (
          <form
            key={roomId}
            className="start-lesson mx-auto mb-8 w-full max-w-[440px] rounded-[var(--radius-window)] bg-card p-5 text-foreground shadow-window"
            onSubmit={(e) => {
              e.preventDefault();
              void start.run(JSON.stringify([roomId, title.trim(), duration, recordingChoice.current?.checked]));
            }}
          >
            <h2 className="font-display text-[15px] font-semibold">
              {state.lesson?.status === 'ended' ? t('lesson.ended') : t('lesson.none')}
            </h2>
            <p className="mt-0.5 text-[12px] text-muted-foreground">{t('lesson.startHint')}</p>
            <div className="mt-4 grid grid-cols-[1fr_120px] gap-3">
              <Field label={t('lesson.titleLabel')}>
                <Input value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} />
              </Field>
              <Field label={t('lesson.duration')}>
                <Input
                  type="number"
                  min={5}
                  max={480}
                  value={duration}
                  className="tabular"
                  onChange={(e) => setDuration(Number(e.target.value))}
                />
              </Field>
            </div>
            <label className="mt-3 flex items-center gap-2 text-sm">
              <input ref={recordingChoice} type="checkbox" disabled={start.pending} />
              {t('lesson.authorizeRecording')}
            </label>
            {start.error ? (
              <p className="mt-3 text-[12px] text-destructive" role="alert">
                {errorText(start.error)}
              </p>
            ) : null}
            <Button type="submit" size="lg" className="mt-4 w-full" disabled={start.pending}>
              <Play />
              {t('lesson.start')}
            </Button>
          </form>
        )}

        {lesson && !canCommand && (
          <p className="mb-4 text-center text-[13px] text-stage-muted">{t('lesson.otherTeacher')}</p>
        )}
        {endError ? (
          <p className="mb-4 text-center text-[13px] text-destructive" role="alert">
            {errorText(endError)}
          </p>
        ) : null}
        {lesson && shown.length === 0 && (
          <p className="py-16 text-center text-[13px] text-stage-muted">{t('grid.empty')}</p>
        )}

        <div
          className={cn(
            'grid grid-cols-[repeat(auto-fill,minmax(250px,1fr))] gap-x-5 gap-y-7',
            !lesson && !isAdmin && 'opacity-55',
          )}
        >
          {shown.map((d) => {
            const result = latestResultFor(state, d.id);
            const commandable = canCommand && (!lesson || members.has(d.id));
            return (
              <DeviceTile
                key={d.id}
                device={d}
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
                          size="icon"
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

        {lesson && canCommand && presenting && (
          <StudentShow
            key={`${lesson.id}:${presenting.id}`}
            lessonId={lesson.id}
            deviceId={presenting.id}
            hostname={presenting.hostname}
            onClose={() => setPresenting(null)}
          />
        )}
        <div className="flex-1" />
        <LessonFilesPanel roomId={roomId} lessonId={lesson?.id ?? null} canShare={canCommand} />
        {lesson && canCommand && (
          <CommandBar lessonId={lesson.id} selected={selected} onClearSelection={() => setSelected([])} />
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
  if (!props.endsAt) return null;
  const minutes = Math.ceil((Date.parse(props.endsAt) - now) / 60_000);
  return (
    <Badge tone={minutes <= 5 ? 'warning' : 'info'} className="tabular">
      <Clock className="size-3" />
      {minutes > 0 ? t('lesson.remaining', { n: minutes }) : t('lesson.overtime')}
    </Badge>
  );
}
