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
import { Button } from '../ui/button.tsx';
import { Field, Select } from '../ui/input.tsx';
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
      <PowerColumns form={<ExamForm orgWide={orgWide} onDone={list.reload} />}>
        <EnabledList data={list.data} error={list.error} />
      </PowerColumns>
    </>
  );
}

function ExamForm(props: { orgWide: boolean; onDone: () => void }) {
  const api = useApi();
  const t = useT();
  const [enabled, setEnabled] = useState(true);
  const [scope, setScope] = useState<PowerScope | null>(null);
  const onScope = useCallback((s: PowerScope | null) => setScope(s), []);
  // Qurilma soni — ko'lam bo'yicha quvvat preview'idan (imtihon yozuvining alohida preview'i yo'q;
  // ko'lam bir xil powerScope). Yuborish /exam-recordings'ga confirmDeviceCount bilan (409 → qayta).
  const request = useConfirmedFlow<{ scope: PowerScope; enabled: boolean }, PowerPreview>(
    {
      preview: ({ scope }) =>
        api.send('POST', '/api/v1/power-actions/preview', { type: 'reboot', scope }, powerPreviewSchema),
      // Javob ishlatilmaydi (muvaffaqiyatda ro'yxat qayta o'qiladi), shuning uchun sxema yo'q.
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
    props.onDone,
  );

  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (scope) void request.preview({ scope, enabled });
      }}
    >
      <h2 className="font-display text-[15px] font-semibold">{t('nav.examRecording')}</h2>
      <Field label={t('exam.mode')}>
        <Select value={enabled ? 'on' : 'off'} onChange={(e) => setEnabled(e.target.value === 'on')}>
          <option value="on">{t('exam.enable')}</option>
          <option value="off">{t('exam.disable')}</option>
        </Select>
      </Field>
      <ScopePicker orgWide={props.orgWide} onChange={onScope} />
      {request.error && (
        <p className="text-[12px] text-destructive" role="alert">
          {request.error}
        </p>
      )}
      <div className="flex justify-end">
        <Button type="submit" disabled={!scope}>
          {t('power.continue')}
        </Button>
      </div>
      {request.dialog}
    </form>
  );
}

function EnabledList(props: { data: ExamRecordingList | null; error: unknown }) {
  const t = useT();
  const errorText = useErrorText();
  if (props.error) return <Notice tone="error">{errorText(props.error)}</Notice>;
  if (!props.data) return <Notice>{t('common.loading')}</Notice>;
  return (
    <Section title={t('exam.enabled.title')}>
      {props.data.devices.length === 0 && <Notice>{t('exam.enabled.empty')}</Notice>}
      {props.data.devices.map((d) => (
        <div key={d.deviceId} className="group-row flex-wrap">
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
            {d.hostname ?? t('recordings.unknownDevice')}
          </span>
          <span className="text-[12px] text-muted-foreground">{new Date(d.enabledAt).toLocaleString()}</span>
        </div>
      ))}
    </Section>
  );
}
