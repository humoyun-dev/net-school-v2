import {
  type Exam,
  type ExamRecordingList,
  examRecordingListSchema,
  type PowerPreview,
  type PowerScope,
  powerPreviewSchema,
} from '@netschool/contracts';
import { CircleDot, CircleOff, Play, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useApi } from '../api/api-context.tsx';
import { ApiFailure } from '../api/client.ts';
import { RequireRole } from '../auth/require-role.tsx';
import { isOrgAdmin, useMe } from '../auth/session.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Notice, Toolbar } from '../layout/toolbar.tsx';
import { ScopePicker } from '../power/scope-picker.tsx';
import { useConfirmedFlow } from '../power/use-confirmed-request.tsx';
import { isOn } from '../rooms/seat-map.tsx';
import { Badge } from '../ui/badge.tsx';
import { Button } from '../ui/button.tsx';
import { cn } from '../ui/cn.ts';
import { useWhen } from '../ui/when.tsx';
import { useLoad } from './common.tsx';
import { usePlaces, VideoList } from './recordings-page.tsx';

const REFRESH_MS = 15_000;

type Recorded = ExamRecordingList['devices'][number];
// Yozuv yoqilgan kompyuterning ahvoli. Onlaynlik yetarli emas: video kelayotganini hub `state` da aytadi.
type Status = Recorded['state'] | 'offline';
const STATUS_TONE = { recording: 'success', starting: 'info', silent: 'warning', offline: 'warning' } as const;

// Yarim tundan o'tgan imtihon har kuni alohida video (egasi qarori, 2026-12-25), yangisi birinchi: bir haftalik yozuvni bitta
// videoga ulash juda sekin. Bir kunlik imtihon o'zgarmaydi.
function byDay(exams: Exam[]) {
  return exams
    .flatMap((exam) => {
      const days = [];
      const started = Date.parse(exam.startedAt);
      const ended = exam.endedAt ? Date.parse(exam.endedAt) : Date.now();
      // To'xtatilgandan keyin bo'lak boshlanmaydi: oxirgisi yarim tundan oshib tugasa ham bo'sh kun qo'shilmasin.
      const end = Math.min(ended, Math.max(...exam.devices.map((d) => Date.parse(d.to))));
      let from = started;
      do {
        const midnight = new Date(from).setHours(24, 0, 0, 0);
        const first = from === started;
        const startedAt = new Date(from).toISOString();
        days.push({
          id: `${exam.startedAt}/${startedAt}`,
          exam: exam.startedAt,
          startedAt,
          endedAt: ended >= midnight ? new Date(midnight).toISOString() : exam.endedAt,
          devices: exam.devices
            .filter((d) => Date.parse(d.from) < midnight && (first || Date.parse(d.to) > from))
            .map((d) => ({
              ...d,
              // Birinchi bo'lak imtihon yoqilishidan sal oldin boshlangan bo'lishi mumkin.
              from: first ? d.from : new Date(Math.max(from, Date.parse(d.from))).toISOString(),
              to: new Date(Math.min(midnight, Date.parse(d.to))).toISOString(),
            })),
        });
        from = midnight;
      } while (from < end);
      return days.filter((d) => d.devices.length > 0);
    })
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

export function ExamRecordingPage() {
  return (
    <RequireRole anyOf={['school_admin']}>
      <ExamRecordingPanel />
    </RequireRole>
  );
}

function ExamRecordingPanel() {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const orgWide = isOrgAdmin(useMe());
  const list = useLoad('exam-recordings', (signal) =>
    api.get('/api/v1/exam-recordings', examRecordingListSchema, signal),
  );
  // Xona nomi va aloqa faqat bezak: yuklanmasa ham ro'yxat va "To'xtatish" ishlayveradi.
  const { places, error: placesError, reload: reloadPlaces } = usePlaces();
  // "Hozir yozilmoqda" jonli javob: video kelishi ham, aloqa ham eskirib qolmasin.
  const reloadList = list.reload;
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.hidden) return;
      reloadList();
      reloadPlaces();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [reloadList, reloadPlaces]);
  // Yoqilgach forma bo'shatiladi: tanlov qolsa, hali yoqilmagandek ko'rinadi.
  const [round, setRound] = useState(0);
  const form = (
    <TurnOnForm
      key={round}
      orgWide={orgWide}
      onDone={() => {
        list.reload();
        reloadPlaces();
        setRound((r) => r + 1);
      }}
    />
  );

  const recorded = list.data?.devices ?? [];
  const exams = byDay(list.data?.exams ?? []);
  const [show, setShow] = useState<{ id: string; deviceId: string; click: number }>();
  const videos = useRef<HTMLElement>(null);
  useEffect(() => {
    if (show) videos.current?.scrollIntoView?.({ block: 'start' });
  }, [show]);
  const known = new Map(places?.flatMap((p) => p.devices).map((d) => [d.id, d]));
  const groups = (places ?? [])
    .map((place) => ({ place, devices: recorded.filter((r) => place.devices.some((d) => d.id === r.deviceId)) }))
    .filter((g) => g.devices.length > 0);
  const unplaced = recorded.filter((r) => !known.has(r.deviceId));
  const statusOf = (r: Recorded): Status => {
    const d = known.get(r.deviceId);
    return d !== undefined && !isOn(d) ? 'offline' : r.state;
  };
  const counts = { recording: 0, starting: 0, silent: 0, offline: 0 };
  for (const r of recorded) counts[statusOf(r)] += 1;
  const manySites = new Set(places?.map((p) => p.site.id)).size > 1;
  const roomsOf = (devices: { deviceId: string }[]) =>
    (places ?? [])
      .filter((p) => devices.some((d) => p.devices.some((x) => x.id === d.deviceId)))
      .map((p) => p.name ?? t('devices.noRoom'))
      .join(', ');
  const row = (r: Recorded) => {
    const exam = exams.find((e) => e.exam === r.enabledAt && e.devices.some((d) => d.deviceId === r.deviceId));
    return (
      <RecordedRow
        key={r.deviceId}
        device={r}
        onView={exam && (() => setShow((s) => ({ id: exam.id, deviceId: r.deviceId, click: (s?.click ?? 0) + 1 })))}
        status={statusOf(r)}
        onDone={list.reload}
      />
    );
  };

  return (
    <>
      <Toolbar title={t('nav.examRecording')} subtitle={t('exam.subtitle')} />
      <div className="page">
        {/* Avtomatik yangilanish bir marta yiqilsa ro'yxat va ochiq oyna qoladi, lekin sarlavhada eski "yozilmoqda" turmaydi. */}
        {list.error ? <Notice tone="error">{errorText(list.error)}</Notice> : null}
        {!list.data || (!places && !placesError) ? (
          !list.error && <Notice>{t('common.loading')}</Notice>
        ) : (
          <>
            {!list.error && <NowBanner counts={counts} />}
            {counts.silent > 0 && (
              <p
                role="alert"
                className="flex items-start gap-2.5 rounded-[var(--radius-control)] bg-hand/15 px-4 py-3 text-warning"
              >
                <TriangleAlert aria-hidden className="mt-0.5 size-5 shrink-0" />
                <span>
                  <strong className="font-semibold">{t('exam.silent', { n: counts.silent })}</strong>{' '}
                  {t('exam.silentHint')}
                </span>
              </p>
            )}
            {recorded.length === 0 ? (
              <div className="max-w-[640px]">{form}</div>
            ) : (
              // Yozuv ketayotganda ro'yxat birinchi (telefonda ham): odam bu yerga ko'rish yoki to'xtatish uchun kiradi.
              <div className="grid items-start gap-x-10 gap-y-9 xl:grid-cols-[minmax(0,1fr)_minmax(0,400px)]">
                <div className="flex min-w-0 flex-col gap-7">
                  {groups.map(({ place, devices }) => (
                    <section key={place.id}>
                      <div className="mb-2.5 flex flex-wrap items-baseline gap-x-3">
                        <h3 className="text-lg font-semibold">{place.name ?? t('devices.noRoom')}</h3>
                        <span className="tabular text-sm text-muted-foreground">
                          {manySites && `${place.site.name}, `}
                          {t('exam.group', { n: devices.length, total: place.devices.length })}
                        </span>
                      </div>
                      <ul className="group-box">{devices.map(row)}</ul>
                    </section>
                  ))}
                  {unplaced.length > 0 && <ul className="group-box">{unplaced.map(row)}</ul>}
                </div>
                {form}
              </div>
            )}
            {exams.length > 0 && (
              <section ref={videos} className="scroll-mt-32">
                <h2 className="mb-2.5 text-lg font-semibold">{t('exam.videos')}</h2>
                <VideoList
                  key={show?.click}
                  show={show}
                  items={exams.map((e) => ({
                    ...e,
                    title: roomsOf(e.devices) || t('exam.untitled'),
                  }))}
                />
              </section>
            )}
          </>
        )}
      </div>
    </>
  );
}

// Sahifadagi birinchi javob: hozir yozilyaptimi? Faqat videosi hubga kelayotgan kompyuter "yozilmoqda" deb sanaladi.
function NowBanner({ counts }: { counts: Record<Status, number> }) {
  const t = useT();
  const { recording, starting, silent, offline } = counts;
  const total = recording + starting + silent + offline;
  const Icon = total > 0 ? CircleDot : CircleOff;
  const [title, hint] =
    total === 0
      ? [t('exam.now.none'), t('exam.now.noneHint')]
      : recording > 0
        ? [t('exam.now.on', { n: recording }), t('exam.now.onHint')]
        : starting > 0
          ? [t('exam.now.starting', { n: starting }), t('exam.now.startingHint')]
          : silent > 0
            ? [t('exam.now.silent'), null]
            : [t('exam.now.waiting'), t('exam.now.waitingHint')];
  const rest = [
    recording > 0 && starting > 0 && t('exam.now.moreStarting', { n: starting }),
    recording + starting + silent > 0 && offline > 0 && t('exam.now.offline', { n: offline }),
  ].filter(Boolean);
  const text = rest.length > 0 ? rest.join('. ') : hint;
  return (
    <div
      role="status"
      className={cn(
        'flex items-center gap-4 rounded-[var(--radius-group)] border px-5 py-5 md:px-6',
        total > 0 ? 'border-board bg-board text-chalk' : 'border-separator bg-card',
      )}
    >
      <Icon
        aria-hidden
        className={cn('size-9 shrink-0', recording > 0 && 'animate-pulse', total === 0 && 'text-muted-foreground')}
      />
      <div className="min-w-0">
        <h2 className="font-display text-xl font-semibold md:text-2xl">{title}</h2>
        {text && <p className={cn('mt-0.5', total > 0 ? 'text-chalk/85' : 'text-muted-foreground')}>{text}</p>}
      </div>
    </div>
  );
}

// Faqat YOQISH: joy tanlanadi, bitta tugma. To'xtatish ro'yxatda, har kompyuter alohida — tasodifan o'chmaydi.
function TurnOnForm(props: { orgWide: boolean; onDone: () => void }) {
  const t = useT();
  const [chosen, setChosen] = useState<{ scope: PowerScope; names: string[] } | null>(null);
  const onScope = useCallback((scope: PowerScope | null, names: string[]) => setChosen(scope && { scope, names }), []);
  const request = useExamToggle(props.onDone);
  return (
    <form
      className="flex min-w-0 flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (chosen) void request.preview({ ...chosen, enabled: true });
      }}
    >
      <div>
        <h2 className="text-lg font-semibold">{t('exam.turnOn.title')}</h2>
        <p className="mt-1 text-muted-foreground">{t('exam.turnOn.hint')}</p>
      </div>
      {/* Imtihon odatda xonada o'tadi, shuning uchun xonalar birinchi. */}
      <ScopePicker
        orgWide={props.orgWide}
        kinds={['rooms', 'devices', 'sites', ...(props.orgWide ? (['organization'] as const) : [])]}
        onChange={onScope}
      />
      {request.error && (
        <p className="text-destructive" role="alert">
          {request.error}
        </p>
      )}
      <Button type="submit" size="lg" disabled={!chosen}>
        <CircleDot />
        {t('exam.enable')}
      </Button>
      {request.dialog}
    </form>
  );
}

function RecordedRow(props: {
  device: Recorded;
  onView: (() => void) | undefined;
  status: Status;
  onDone: () => void;
}) {
  const t = useT();
  const when = useWhen();
  const request = useExamToggle(props.onDone);
  const { deviceId, enabledAt } = props.device;
  const name = props.device.hostname ?? t('recordings.unknownDevice');
  return (
    <li className="group-row flex-wrap gap-y-1">
      <div className="min-w-0 flex-1 basis-36">
        <div className="flex flex-wrap items-center gap-x-2.5">
          <span className="truncate font-medium">{name}</span>
          <Badge tone={STATUS_TONE[props.status]}>
            {t(props.status === 'offline' ? 'presence.stale' : `exam.state.${props.status}`)}
          </Badge>
        </div>
        <span className="tabular text-sm text-muted-foreground">{t('exam.since', { when: when(enabledAt) })}</span>
      </div>
      {props.onView && (
        <Button
          variant="ghost"
          size="sm"
          aria-label={`${t('exam.view')}: ${name}`}
          title={t('exam.view')}
          onClick={props.onView}
        >
          <Play />
          <span className="max-sm:hidden">{t('exam.view')}</span>
        </Button>
      )}
      <Button
        variant="danger"
        size="sm"
        aria-label={`${t('exam.disable')}: ${name}`}
        onClick={() =>
          void request.preview({ scope: { kind: 'devices', deviceIds: [deviceId] }, enabled: false, names: [name] })
        }
      >
        {t('exam.disable')}
      </Button>
      {request.error && (
        <p className="w-full text-sm text-destructive" role="alert">
          {request.error}
        </p>
      )}
      {request.dialog}
    </li>
  );
}

// Imtihon yozuvini yoqish/o'chirish oqimi (son tasdiqli). Qurilma soni quvvat preview'idan (alohida preview yo'q).
// Ko'lam bir xil powerScope; o'chirish ham tasdiq oynasidan o'tadi — tasodifan o'chmasligi uchun.
function useExamToggle(onDone: () => void) {
  const api = useApi();
  const t = useT();
  return useConfirmedFlow<{ scope: PowerScope; enabled: boolean; names: string[] }, PowerPreview>(
    {
      preview: ({ scope }) =>
        api.send('POST', '/api/v1/power-actions/preview', { type: 'reboot', scope }, powerPreviewSchema),
      submit: (body, count, key) =>
        api
          .send(
            'POST',
            '/api/v1/exam-recordings',
            { scope: body.scope, enabled: body.enabled, confirmDeviceCount: count },
            null,
            { idempotencyKey: key },
          )
          .catch((err: unknown) => {
            // Umumiy matn "kompyuterda mavjud emas" deydi, bu yerda esa yozuv hubning o'zida o'chirilgan.
            if (err instanceof ApiFailure && err.code === 'capability_unavailable')
              throw new ApiFailure(err.status, err.code, err.message, err.correlationId, 'exam');
            throw err;
          }),
      title: ({ enabled }) => t(enabled ? 'exam.confirm.on' : 'exam.confirm.off'),
      facts: (_preview, { scope, enabled, names }) => (
        <>
          <li className="max-h-24 overflow-auto break-words">
            {names.length > 0 ? names.join(', ') : t(`power.scope.${scope.kind}`)}
          </li>
          <li className="text-muted-foreground">{t(enabled ? 'exam.now.onHint' : 'exam.confirm.offHint')}</li>
        </>
      ),
    },
    onDone,
  );
}
