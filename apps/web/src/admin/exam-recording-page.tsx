import {
  type ExamRecordingList,
  examRecordingListSchema,
  type PowerPreview,
  type PowerScope,
  powerPreviewSchema,
} from '@netschool/contracts';
import { useCallback, useState } from 'react';
import { useApi } from '../api/api-context.tsx';
import { RequireRole } from '../auth/require-role.tsx';
import { isOrgAdmin, useMe } from '../auth/session.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Notice, Toolbar } from '../layout/toolbar.tsx';
import { PowerColumns } from '../power/power-columns.tsx';
import { ScopePicker } from '../power/scope-picker.tsx';
import { useConfirmedFlow } from '../power/use-confirmed-request.tsx';
import { Badge } from '../ui/badge.tsx';
import { Button } from '../ui/button.tsx';
import { Section } from '../ui/section.tsx';
import { useLoad } from './common.tsx';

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
  const orgWide = isOrgAdmin(useMe());
  const list = useLoad('exam-recordings', (signal) =>
    api.get('/api/v1/exam-recordings', examRecordingListSchema, signal),
  );
  return (
    <>
      <Toolbar title={t('nav.examRecording')} subtitle={t('exam.subtitle')} />
      <PowerColumns form={<TurnOnForm orgWide={orgWide} onDone={list.reload} />}>
        <EnabledList data={list.data} error={list.error} onDone={list.reload} />
      </PowerColumns>
    </>
  );
}

// Faqat YOQISH: ko'lam tanlanadi, bitta tugma. O'chirish o'ng ro'yxatda, har kompyuter alohida — tasodifan o'chmaydi.
function TurnOnForm(props: { orgWide: boolean; onDone: () => void }) {
  const t = useT();
  const [scope, setScope] = useState<PowerScope | null>(null);
  const onScope = useCallback((s: PowerScope | null) => setScope(s), []);
  const request = useExamToggle(props.onDone);
  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (scope) void request.preview({ scope, enabled: true });
      }}
    >
      <div>
        <h2 className="font-display text-[15px] font-semibold">{t('exam.turnOn.title')}</h2>
        <p className="mt-1 text-[12px] text-muted-foreground">{t('exam.turnOn.hint')}</p>
      </div>
      <ScopePicker orgWide={props.orgWide} onChange={onScope} />
      {request.error && (
        <p className="text-[12px] text-destructive" role="alert">
          {request.error}
        </p>
      )}
      <div className="flex justify-end">
        <Button type="submit" disabled={!scope}>
          {t('exam.enable')}
        </Button>
      </div>
      {request.dialog}
    </form>
  );
}

// Hozir yozayotgan kompyuterlar: yashil belgi + har birida qizil «O'chirish» (tasdiq bilan).
function EnabledList(props: { data: ExamRecordingList | null; error: unknown; onDone: () => void }) {
  const t = useT();
  const errorText = useErrorText();
  const disable = useExamToggle(props.onDone);
  if (props.error) return <Notice tone="error">{errorText(props.error)}</Notice>;
  if (!props.data) return <Notice>{t('common.loading')}</Notice>;
  return (
    <Section title={t('exam.enabled.title')}>
      {props.data.devices.length === 0 && <Notice>{t('exam.enabled.empty')}</Notice>}
      {props.data.devices.map((d) => (
        <div key={d.deviceId} className="group-row flex-wrap items-center gap-2">
          <Badge tone="success">● {t('exam.recording')}</Badge>
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
            {d.hostname ?? t('recordings.unknownDevice')}
          </span>
          <span className="text-[12px] text-muted-foreground">{new Date(d.enabledAt).toLocaleString()}</span>
          <Button
            variant="destructive"
            size="sm"
            onClick={() =>
              void disable.preview({ scope: { kind: 'devices', deviceIds: [d.deviceId] }, enabled: false })
            }
          >
            {t('exam.disable')}
          </Button>
        </div>
      ))}
      {disable.error && (
        <p className="mt-2 text-[12px] text-destructive" role="alert">
          {disable.error}
        </p>
      )}
      {disable.dialog}
    </Section>
  );
}

// Imtihon yozuvini yoqish/o'chirish oqimi (son tasdiqli). Qurilma soni quvvat preview'idan (alohida preview yo'q).
// Ko'lam bir xil powerScope; o'chirish ham tasdiq oynasidan o'tadi — tasodifan o'chmasligi uchun.
function useExamToggle(onDone: () => void) {
  const api = useApi();
  const t = useT();
  return useConfirmedFlow<{ scope: PowerScope; enabled: boolean }, PowerPreview>(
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
      facts: () => null,
    },
    onDone,
  );
}
