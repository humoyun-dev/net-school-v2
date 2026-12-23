import {
  type ExamRecordingList,
  examRecordingListSchema,
  type PowerPreview,
  type PowerScope,
  powerPreviewSchema,
} from '@netschool/contracts';
import { CircleDot, CircleOff, Play } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useApi } from '../api/api-context.tsx';
import { RequireRole } from '../auth/require-role.tsx';
import { isOrgAdmin, useMe } from '../auth/session.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Notice, Toolbar } from '../layout/toolbar.tsx';
import { ScopePicker } from '../power/scope-picker.tsx';
import { useConfirmedFlow } from '../power/use-confirmed-request.tsx';
import { isOn } from '../rooms/seat-map.tsx';
import { Badge } from '../ui/badge.tsx';
import { Button, buttonVariants } from '../ui/button.tsx';
import { cn } from '../ui/cn.ts';
import { useWhen } from '../ui/when.tsx';
import { useLoad } from './common.tsx';
import { usePlaces } from './recordings-page.tsx';

const REFRESH_MS = 15_000;

type Recorded = ExamRecordingList['devices'][number];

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
  // "Hozir yozilmoqda" jonli javob: aloqa holati eskirib qolmasin.
  useEffect(() => {
    const timer = setInterval(() => !document.hidden && reloadPlaces(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [reloadPlaces]);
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
  const known = new Map(places?.flatMap((p) => p.devices).map((d) => [d.id, d]));
  const groups = (places ?? [])
    .map((place) => ({ place, devices: recorded.filter((r) => place.devices.some((d) => d.id === r.deviceId)) }))
    .filter((g) => g.devices.length > 0);
  const unplaced = recorded.filter((r) => !known.has(r.deviceId));
  const isOffline = (r: Recorded) => {
    const d = known.get(r.deviceId);
    return d !== undefined && !isOn(d);
  };
  const manySites = new Set(places?.map((p) => p.site.id)).size > 1;
  const row = (r: Recorded, link?: string) => (
    <RecordedRow key={r.deviceId} device={r} link={link} offline={isOffline(r)} onDone={list.reload} />
  );

  return (
    <>
      <Toolbar title={t('nav.examRecording')} subtitle={t('exam.subtitle')} />
      <div className="page">
        {list.error ? (
          <Notice tone="error">{errorText(list.error)}</Notice>
        ) : !list.data || (!places && !placesError) ? (
          <Notice>{t('common.loading')}</Notice>
        ) : (
          <>
            <NowBanner total={recorded.length} offline={recorded.filter(isOffline).length} />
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
                      <ul className="group-box">
                        {devices.map((r) =>
                          row(
                            r,
                            `/admin/recordings?${new URLSearchParams({ site: place.site.id, room: place.id, pc: r.deviceId })}`,
                          ),
                        )}
                      </ul>
                    </section>
                  ))}
                  {unplaced.length > 0 && <ul className="group-box">{unplaced.map((r) => row(r))}</ul>}
                </div>
                {form}
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
}

// Sahifadagi birinchi javob: hozir yozilyaptimi? Aloqasi yo'q kompyuter "yozilmoqda" deb sanalmaydi.
function NowBanner(props: { total: number; offline: number }) {
  const t = useT();
  const live = props.total - props.offline;
  const Icon = props.total > 0 ? CircleDot : CircleOff;
  return (
    <div
      role="status"
      className={cn(
        'flex items-center gap-4 rounded-[var(--radius-group)] border px-5 py-5 md:px-6',
        props.total > 0 ? 'border-board bg-board text-chalk' : 'border-separator bg-card',
      )}
    >
      <Icon
        aria-hidden
        className={cn('size-9 shrink-0', live > 0 && 'animate-pulse', props.total === 0 && 'text-muted-foreground')}
      />
      <div className="min-w-0">
        <h2 className="font-display text-xl font-semibold md:text-2xl">
          {props.total === 0 ? t('exam.now.none') : live > 0 ? t('exam.now.on', { n: live }) : t('exam.now.waiting')}
        </h2>
        <p className={cn('mt-0.5', props.total > 0 ? 'text-chalk/85' : 'text-muted-foreground')}>
          {props.total === 0
            ? t('exam.now.noneHint')
            : live > 0 && props.offline > 0
              ? t('exam.now.offline', { n: props.offline })
              : t(live > 0 ? 'exam.now.onHint' : 'exam.now.waitingHint')}
        </p>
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

function RecordedRow(props: { device: Recorded; link: string | undefined; offline: boolean; onDone: () => void }) {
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
          {props.offline && <Badge tone="warning">{t('presence.stale')}</Badge>}
        </div>
        <span className="tabular text-sm text-muted-foreground">{t('exam.since', { when: when(enabledAt) })}</span>
      </div>
      {props.link && (
        <Link
          to={props.link}
          aria-label={`${t('exam.view')}: ${name}`}
          title={t('exam.view')}
          className={buttonVariants({ variant: 'ghost', size: 'sm' })}
        >
          <Play />
          <span className="max-sm:hidden">{t('exam.view')}</span>
        </Link>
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
        api.send(
          'POST',
          '/api/v1/exam-recordings',
          { scope: body.scope, enabled: body.enabled, confirmDeviceCount: count },
          null,
          { idempotencyKey: key },
        ),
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
