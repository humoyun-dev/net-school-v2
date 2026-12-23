import { type PowerActionType, type PowerScope, powerActionSchema } from '@netschool/contracts';
import { useCallback, useState } from 'react';
import { useApi } from '../api/api-context.tsx';
import { RequireRole } from '../auth/require-role.tsx';
import { isOrgAdmin, useMe } from '../auth/session.tsx';
import { useT } from '../i18n/i18n.tsx';
import { Toolbar } from '../layout/toolbar.tsx';
import { Button } from '../ui/button.tsx';
import { cn } from '../ui/cn.ts';
import { Input } from '../ui/input.tsx';
import { Segmented } from '../ui/segmented.tsx';
import { ActionDetail } from './action-detail.tsx';
import { ActionList } from './action-list.tsx';
import { Choice } from './choice.tsx';
import { PowerColumns } from './power-columns.tsx';
import { Schedules } from './schedules.tsx';
import { ScopePicker } from './scope-picker.tsx';
import { TYPE_ICON, TypePicker } from './type-picker.tsx';
import { useConfirmedRequest } from './use-confirmed-request.tsx';

export function PowerPage() {
  return (
    <RequireRole anyOf={['school_admin', 'it_support']}>
      <PowerPanel />
    </RequireRole>
  );
}

function PowerPanel() {
  const t = useT();
  const me = useMe();
  const orgWide = isOrgAdmin(me);
  const [tab, setTab] = useState<'actions' | 'schedules'>('actions');
  return (
    <>
      <Toolbar title={t('nav.power')} subtitle={t('power.subtitle')}>
        <Segmented
          label={t('nav.power')}
          value={tab}
          onChange={setTab}
          options={[
            { value: 'actions', label: t('power.tab.actions') },
            { value: 'schedules', label: t('power.tab.schedules') },
          ]}
        />
      </Toolbar>
      {tab === 'actions' ? <Actions orgWide={orgWide} /> : <Schedules orgWide={orgWide} />}
    </>
  );
}

function Actions(props: { orgWide: boolean }) {
  const api = useApi();
  const t = useT();
  const [type, setType] = useState<PowerActionType>('shutdown');
  const [scope, setScope] = useState<PowerScope | null>(null);
  const [when, setWhen] = useState<'now' | 'at'>('now');
  const [at, setAt] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [opened, setOpened] = useState<string | null>(null);
  const [scopeNames, setScopeNames] = useState<string[]>([]);
  const onScope = useCallback((s: PowerScope | null, names: string[]) => {
    setScope(s);
    setScopeNames(names);
  }, []);
  const runAt = when === 'at' && at ? new Date(at).toISOString() : undefined;
  // Tugma nega o'chiqligi yonida aytiladi; o'tib ketgan vaqtni server baribir rad etadi.
  const missing = !scope
    ? t('power.need.scope')
    : when === 'at' && !runAt
      ? t('power.need.time')
      : runAt && Date.parse(runAt) < Date.now()
        ? t('power.need.future')
        : null;
  const request = useConfirmedRequest(
    scopeNames,
    async (body, count, key, { previewToken }) => {
      const created = await api.send(
        'POST',
        '/api/v1/power-actions',
        { ...body, confirmDeviceCount: count, previewToken },
        powerActionSchema,
        { idempotencyKey: key },
      );
      setOpened(created.id);
      return created;
    },
    () => setRefresh((n) => n + 1),
  );

  const Icon = TYPE_ICON[type];
  return (
    <PowerColumns
      form={
        <form
          // Bir ustunli ekranda ochilgan natija forma o'rnida turadi (pastda qolib ketmasin).
          className={cn('power-form flex flex-col gap-6', opened && 'max-xl:hidden')}
          onChangeCapture={request.invalidate}
          // "Hammasini tanlash" ham tanlovni o'zgartiradi, lekin change hodisasi bermaydi.
          onClickCapture={(e) => (e.target as Element).closest('button[type=button]') && request.invalidate()}
          onSubmit={(e) => {
            e.preventDefault();
            if (scope) void request.preview({ type, scope, ...(runAt ? { runAt } : {}) });
          }}
        >
          <TypePicker value={type} onChange={setType} />
          <ScopePicker orgWide={props.orgWide} onChange={onScope} />
          <fieldset>
            <legend className="mb-2 text-base font-semibold">{t('power.when')}</legend>
            <div className="flex flex-wrap gap-2">
              {(['now', 'at'] as const).map((w) => (
                <Choice key={w} type="radio" name="when" checked={when === w} onChange={() => setWhen(w)}>
                  {t(`power.${w}`)}
                </Choice>
              ))}
              {when === 'at' && (
                <Input
                  type="datetime-local"
                  aria-label={t('power.time')}
                  className="tabular w-auto"
                  value={at}
                  onChange={(e) => setAt(e.target.value)}
                  required
                />
              )}
            </div>
          </fieldset>
          <div className="flex flex-col gap-2">
            {request.error && (
              <p className="text-destructive" role="alert">
                {request.error}
              </p>
            )}
            <Button type="submit" size="lg" disabled={missing !== null}>
              <Icon />
              {t(`power.do.${type}`)}
            </Button>
            {missing && <p className="text-center text-sm text-muted-foreground">{missing}</p>}
          </div>
        </form>
      }
    >
      {opened ? (
        <ActionDetail id={opened} onBack={() => setOpened(null)} />
      ) : (
        <ActionList key={refresh} onOpen={setOpened} />
      )}
      {request.dialog}
    </PowerColumns>
  );
}
