import {
  type PowerActionType,
  type PowerSchedule,
  type PowerScope,
  powerScheduleSchema,
  type WeeklyRuleInput,
} from '@netschool/contracts';
import { CalendarClock, Plus } from 'lucide-react';
import { type ReactNode, useCallback, useState } from 'react';
import { z } from 'zod';
import { FormDialog, useLoad } from '../admin/common.tsx';
import { useApi } from '../api/api-context.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import type { StringKey } from '../i18n/strings.ts';
import { Notice } from '../layout/toolbar.tsx';
import { Button } from '../ui/button.tsx';
import { DropdownMenuItem, DropdownMenuSeparator } from '../ui/dropdown-menu.tsx';
import { Field, Input, Select } from '../ui/input.tsx';
import { RowMenu } from '../ui/row-menu.tsx';
import { useWhen } from '../ui/when.tsx';
import { Choice } from './choice.tsx';
import { PowerColumns } from './power-columns.tsx';
import { ScopePicker } from './scope-picker.tsx';
import { useScopeText } from './scope-text.ts';
import { TYPE_ICON, TypePicker } from './type-picker.tsx';
import { useConfirmedRequest } from './use-confirmed-request.tsx';

const listSchema = z.object({ schedules: z.array(powerScheduleSchema) });
const DAYS = [1, 2, 3, 4, 5, 6, 7];
const WORKDAYS = [1, 2, 3, 4, 5];
const browserTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export function Schedules(props: { orgWide: boolean }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const when = useWhen();
  const where = useScopeText();
  const schedules = useLoad('power-schedules', (signal) => api.get('/api/v1/power-schedules', listSchema, signal));
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<{ kind: 'edit' | 'delete'; schedule: PowerSchedule } | null>(null);
  const [toggleError, setToggleError] = useState<unknown>(null);
  const list = schedules.data?.schedules;
  const error = toggleError ?? schedules.error;
  const close = () => setOpen(null);

  // "Har ish kuni 19:00 da o'chirish"
  const title = ({ type, rule }: PowerSchedule) => {
    const days = rule.daysOfWeek.toSorted();
    const name = t(`power.type.${type}`);
    return t('power.schedule.title', {
      type: name,
      lower: name.toLowerCase(),
      time: rule.timeOfDay,
      days:
        days.length === DAYS.length
          ? t('power.days.all')
          : days.join() === WORKDAYS.join()
            ? t('power.days.work')
            : t('power.days.list', { days: days.map((d) => t(`power.day.${d}` as StringKey)).join(', ') }),
    });
  };

  const toggle = async (s: PowerSchedule) => {
    setToggleError(null);
    try {
      await api.send('PATCH', `/api/v1/power-schedules/${s.id}`, { enabled: !s.enabled }, powerScheduleSchema);
      schedules.reload();
    } catch (err) {
      setToggleError(err);
    }
  };

  const content = (
    <>
      {error ? (
        <p className="mb-3 text-destructive" role="alert">
          {errorText(error)}
        </p>
      ) : null}
      {!list && !error && <Notice>{t('common.loading')}</Notice>}
      {list?.length === 0 && !adding && (
        <Notice
          icon={<CalendarClock />}
          action={
            <Button onClick={() => setAdding(true)}>
              <Plus />
              {t('power.schedule.add')}
            </Button>
          }
        >
          {t('power.schedules.empty')}
        </Notice>
      )}
      {adding && list && list.length > 0 && (
        <h2 className="mb-2.5 text-lg font-semibold">{t('power.tab.schedules')}</h2>
      )}
      {list && list.length > 0 && (
        <ul className="group-box">
          {list.map((s) => {
            const Icon = TYPE_ICON[s.type];
            return (
              <li key={s.id} className="group-row">
                <Icon aria-hidden className="size-5 shrink-0 text-primary" />
                <div className="min-w-0 flex-1">
                  <p className="font-semibold">{title(s)}</p>
                  <p className="flex flex-wrap gap-x-4 text-sm text-muted-foreground">
                    <span>{where(s.scope)}</span>
                    <span className="tabular">
                      {s.nextRunAt ? t('power.schedule.next', { at: when(s.nextRunAt) }) : t('power.schedule.off')}
                    </span>
                    {s.rule.timezone !== browserTimezone() && (
                      <span>
                        {t('power.timezone')}: {s.rule.timezone}
                      </span>
                    )}
                  </p>
                </div>
                <input
                  type="checkbox"
                  role="switch"
                  aria-label={title(s)}
                  checked={s.enabled}
                  aria-checked={s.enabled}
                  onChange={() => void toggle(s)}
                  className="relative h-6 w-11 cursor-pointer appearance-none rounded-full bg-control-border transition-colors after:absolute after:top-0.5 after:left-0.5 after:size-5 after:rounded-full after:bg-card after:transition-transform checked:bg-primary checked:after:translate-x-5"
                />
                <RowMenu name={title(s)}>
                  <DropdownMenuItem onSelect={() => setOpen({ kind: 'edit', schedule: s })}>
                    {t('power.schedule.edit')}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    className="text-destructive"
                    onSelect={() => setOpen({ kind: 'delete', schedule: s })}
                  >
                    {t('power.schedule.delete')}
                  </DropdownMenuItem>
                </RowMenu>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );

  return (
    <>
      {adding ? (
        <ScheduleForm orgWide={props.orgWide} onDone={schedules.reload} onClose={() => setAdding(false)}>
          {content}
        </ScheduleForm>
      ) : (
        <div className="page">
          <div>
            {list && list.length > 0 && (
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                <p className="text-muted-foreground">{t('power.schedules.hint')}</p>
                <Button onClick={() => setAdding(true)}>
                  <Plus />
                  {t('power.schedule.add')}
                </Button>
              </div>
            )}
            {content}
          </div>
        </div>
      )}
      {open?.kind === 'edit' && (
        <EditDialog
          schedule={open.schedule}
          description={title(open.schedule)}
          onDone={schedules.reload}
          onClose={close}
        />
      )}
      {open?.kind === 'delete' && (
        <FormDialog
          title={t('power.schedule.deleteTitle')}
          description={title(open.schedule)}
          submitLabel={t('power.schedule.delete')}
          destructive
          onSubmit={async () => {
            await api.send('DELETE', `/api/v1/power-schedules/${open.schedule.id}`, undefined, null);
            schedules.reload();
          }}
          onClose={close}
        />
      )}
    </>
  );
}

function ScheduleForm(props: { orgWide: boolean; onDone: () => void; onClose: () => void; children: ReactNode }) {
  const api = useApi();
  const t = useT();
  const [type, setType] = useState<PowerActionType>('shutdown');
  const [scope, setScope] = useState<PowerScope | null>(null);
  const [scopeNames, setScopeNames] = useState<string[]>([]);
  const [rule, setRule] = useState<WeeklyRuleInput>(() => ({
    daysOfWeek: [],
    timeOfDay: '19:00',
    timezone: browserTimezone(),
  }));
  const onScope = useCallback((s: PowerScope | null, names: string[]) => {
    setScope(s);
    setScopeNames(names);
  }, []);
  const request = useConfirmedRequest(
    scopeNames,
    (body, count, key, { previewToken }) =>
      api.send(
        'POST',
        '/api/v1/power-schedules',
        { ...body, confirmDeviceCount: count, previewToken },
        powerScheduleSchema,
        { idempotencyKey: key },
      ),
    () => {
      props.onDone();
      props.onClose();
    },
  );
  const missing = !scope ? t('power.need.scope') : rule.daysOfWeek.length === 0 ? t('power.need.days') : null;
  return (
    <PowerColumns
      form={
        <form
          className="power-form flex flex-col gap-6"
          onChangeCapture={request.invalidate}
          // "Hammasini tanlash" va "Ish kunlari" ham tanlovni o'zgartiradi, lekin change hodisasi bermaydi.
          onClickCapture={(e) => (e.target as Element).closest('button[type=button]') && request.invalidate()}
          onSubmit={(e) => {
            e.preventDefault();
            if (scope) void request.preview({ type, scope, rule });
          }}
        >
          <div className="flex items-center justify-between gap-3">
            <h2 className="font-display text-xl font-semibold">{t('power.schedule.new')}</h2>
            <Button variant="secondary" size="sm" onClick={props.onClose}>
              {t('common.cancel')}
            </Button>
          </div>
          <TypePicker value={type} onChange={setType} />
          <ScopePicker orgWide={props.orgWide} onChange={onScope} />
          <RuleFields rule={rule} onChange={setRule} />
          <div className="flex flex-col gap-2">
            {request.error && (
              <p className="text-destructive" role="alert">
                {request.error}
              </p>
            )}
            <Button type="submit" size="lg" disabled={missing !== null}>
              {t('power.schedule.save')}
            </Button>
            {missing && <p className="text-center text-sm text-muted-foreground">{missing}</p>}
          </div>
        </form>
      }
    >
      {props.children}
      {request.dialog}
    </PowerColumns>
  );
}

// Tur va ko'lam o'zgarmaydi (server qoidasi): buning uchun yangi jadval qo'shiladi.
function EditDialog(props: { schedule: PowerSchedule; description: string; onDone: () => void; onClose: () => void }) {
  const api = useApi();
  const t = useT();
  const [rule, setRule] = useState<WeeklyRuleInput>(props.schedule.rule);
  return (
    <FormDialog
      title={t('power.schedule.edit')}
      description={props.description}
      submitLabel={t('common.save')}
      disabled={rule.daysOfWeek.length === 0}
      onSubmit={async () => {
        await api.send('PATCH', `/api/v1/power-schedules/${props.schedule.id}`, { rule }, powerScheduleSchema);
        props.onDone();
      }}
      onClose={props.onClose}
    >
      <RuleFields rule={rule} onChange={setRule} />
    </FormDialog>
  );
}

function RuleFields({ rule, onChange }: { rule: WeeklyRuleInput; onChange: (rule: WeeklyRuleInput) => void }) {
  const t = useT();
  const days = rule.daysOfWeek;
  return (
    <>
      <fieldset>
        <legend className="mb-2 text-base font-semibold">{t('power.days')}</legend>
        <div className="grid grid-cols-7 gap-1.5">
          {DAYS.map((d) => (
            <Choice
              key={d}
              type="checkbox"
              name="days"
              checked={days.includes(d)}
              onChange={() =>
                onChange({
                  ...rule,
                  daysOfWeek: (days.includes(d) ? days.filter((x) => x !== d) : [...days, d]).toSorted(),
                })
              }
              className="justify-center px-0"
            >
              {t(`power.day.${d}` as StringKey)}
            </Choice>
          ))}
        </div>
        <Button
          variant="link"
          size="sm"
          className="mt-2 px-0"
          onClick={() => onChange({ ...rule, daysOfWeek: WORKDAYS })}
        >
          {t('power.days.pickWork')}
        </Button>
      </fieldset>
      <div className="flex gap-3">
        <Field label={t('power.time')}>
          <Input
            type="time"
            className="tabular w-auto"
            value={rule.timeOfDay}
            onChange={(e) => onChange({ ...rule, timeOfDay: e.target.value })}
            required
          />
        </Field>
        <Field label={t('power.timezone')} className="min-w-0 flex-1">
          <Select
            className="w-full"
            value={rule.timezone}
            onChange={(e) => onChange({ ...rule, timezone: e.target.value })}
          >
            {/* Brauzer bergan nom eski taxallus bo'lib, ro'yxatda bo'lmasligi mumkin. */}
            {[...new Set([rule.timezone, ...Intl.supportedValuesOf('timeZone')])].map((zone) => (
              <option key={zone}>{zone}</option>
            ))}
          </Select>
        </Field>
      </div>
    </>
  );
}
