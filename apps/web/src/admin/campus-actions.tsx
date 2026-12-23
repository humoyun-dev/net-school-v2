import {
  type CampusAction,
  type CampusHub,
  type CampusSnapshot,
  campusActionSchema,
  type PowerActionType,
  type PowerScope,
  type SoftwareType,
  softwarePackageSchema,
} from '@netschool/contracts';
import { Package, Power, RefreshCw, ShieldCheck } from 'lucide-react';
import { type ReactNode, useCallback, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { z } from 'zod';
import { ApiProvider, useApi } from '../api/api-context.tsx';
import type { Api } from '../api/client.ts';
import { useIntent } from '../api/intent.ts';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { type StringKey, strings } from '../i18n/strings.ts';
import { Notice } from '../layout/toolbar.tsx';
import { BaselineFields, blocksApps, documentOf, formOf } from '../policies/baseline-fields.tsx';
import { ScopePicker } from '../power/scope-picker.tsx';
import { TypePicker } from '../power/type-picker.tsx';
import { useConfirmedFlow } from '../power/use-confirmed-request.tsx';
import { Badge } from '../ui/badge.tsx';
import { Button, buttonVariants } from '../ui/button.tsx';
import { Field, Input, Select } from '../ui/input.tsx';
import { ChoiceRow } from '../ui/section.tsx';
import { toast } from '../ui/toast.tsx';
import { When } from '../ui/when.tsx';
import { useLoad } from './common.tsx';

const listSchema = z.object({ actions: z.array(campusActionSchema) });
const packagesSchema = z.object({ packages: z.array(softwarePackageSchema) });
const LIMIT = 50;

type Kind = CampusAction['kind'];
type Scope = Exclude<PowerScope, { kind: 'organization' }>;
// Tanlangan joy va uning nomlari (nomlar faqat tasdiq oynasi uchun, serverga ketmaydi).
type Target = { scope: Scope; names: string[] };
type Site = CampusSnapshot['sites'][number];
interface FormProps {
  hub: CampusHub;
  snapshot: CampusSnapshot;
  send: (body: unknown, key: string) => Promise<CampusAction>;
  onSent: () => void;
}

const KINDS = [
  { kind: 'power', icon: Power },
  { kind: 'software', icon: Package },
  { kind: 'baseline', icon: ShieldCheck },
] as const;

const STATUS_TONE: Record<CampusAction['status'], 'neutral' | 'info' | 'success' | 'warning' | 'danger'> = {
  pending: 'neutral',
  delivered: 'info',
  done: 'success',
  failed: 'danger',
  rejected: 'danger',
  expired: 'warning',
  cancelled: 'neutral',
};

const inScope = (scope: Scope, d: CampusSnapshot['devices'][number]) =>
  scope.kind === 'sites'
    ? scope.siteIds.includes(d.siteId)
    : scope.kind === 'rooms'
      ? d.roomId !== null && scope.roomIds.includes(d.roomId)
      : scope.deviceIds.includes(d.id);

// "Amallar" bo'limi: chapda yangi amal (nima, qayerda, tasdiq), o'ngda yuborilganlar natijasi.
// `blocked` — eskirgan yoki uzilgan kampusga yangi amal yuborilmaydi (server baribir 409 beradi).
export function CampusActions(props: {
  hub: CampusHub;
  snapshot: CampusSnapshot;
  blocked: 'stale' | 'revoked' | null;
}) {
  const api = useApi();
  const t = useT();
  const { hub, snapshot, blocked } = props;
  const base = `/api/v1/campus-hubs/${hub.id}/actions`;
  const list = useLoad(`actions:${hub.id}`, (signal) => api.get(`${base}?limit=${LIMIT}`, listSchema, signal));
  // Yuborilgach forma boshidan boshlanadi: o'sha amal bilmasdan ikkinchi marta yuborilmasin.
  const [sent, setSent] = useState(0);

  return (
    <div className="page-split">
      {blocked ? (
        <p role="status" className="rounded-[var(--radius-control)] bg-hand/15 px-4 py-3 text-warning">
          {t(`campuses.actions.${blocked}`)}
        </p>
      ) : snapshot.sites.length === 0 ? (
        <Notice>{t('campuses.noSites')}</Notice>
      ) : (
        <NewAction
          key={sent}
          hub={hub}
          snapshot={snapshot}
          send={(body, key) => api.send('POST', base, body, campusActionSchema, { idempotencyKey: key })}
          onSent={() => {
            setSent((n) => n + 1);
            list.reload();
          }}
        />
      )}
      <SentActions
        snapshot={snapshot}
        base={base}
        actions={list.data?.actions ?? null}
        error={list.error}
        reload={list.reload}
      />
    </div>
  );
}

function NewAction(props: FormProps) {
  const t = useT();
  const [kind, setKind] = useState<Kind>('power');
  return (
    <section className="flex min-w-0 flex-col gap-6">
      <fieldset>
        <legend className="mb-2.5 text-lg font-semibold">{t('campuses.actions.new')}</legend>
        <div className="group-box overflow-hidden">
          {KINDS.map(({ kind: k, icon: Icon }) => (
            <ChoiceRow
              key={k}
              control={<input type="radio" name="campus-action" checked={kind === k} onChange={() => setKind(k)} />}
              trailing={<Icon aria-hidden className="size-5 text-muted-foreground" />}
            >
              <span className="block font-medium">{t(`campuses.actions.${k}`)}</span>
              <span className="block text-sm text-muted-foreground">{t(`campuses.actions.${k}.hint`)}</span>
            </ChoiceRow>
          ))}
        </div>
      </fieldset>
      {kind === 'power' ? (
        <PowerForm {...props} />
      ) : kind === 'software' ? (
        <SoftwareForm {...props} />
      ) : (
        <BaselineForm {...props} />
      )}
    </section>
  );
}

function ActionForm(props: {
  submitLabel: string;
  disabled: boolean;
  // Tugma nega o'chiqligi.
  hint?: string | null;
  error: string | null;
  onChange: () => void;
  onSubmit: () => void;
  children: ReactNode;
}) {
  return (
    <form
      className="flex flex-col gap-5"
      onChangeCapture={props.onChange}
      onSubmit={(e) => {
        e.preventDefault();
        props.onSubmit();
      }}
    >
      {props.children}
      {props.error && (
        <p className="text-destructive" role="alert">
          {props.error}
        </p>
      )}
      <div className="flex flex-col gap-2">
        <Button type="submit" size="lg" disabled={props.disabled}>
          {props.submitLabel}
        </Button>
        {props.hint && <p className="text-center text-sm text-muted-foreground">{props.hint}</p>}
      </div>
    </form>
  );
}

// ScopePicker joylarni API'dan o'qiydi. Bu yerda o'sha so'rovlarga markaz emas, kampus snapshot'i javob beradi:
// markaz faqat snapshot'dagi ID'larni qabul qiladi.
function CampusScope(props: { snapshot: CampusSnapshot; onChange: (target: Target | null) => void }) {
  const api = useApi();
  const { snapshot, onChange } = props;
  const campusApi = useMemo<Api>(
    () => ({
      ...api,
      get: async <T,>(path: string) => {
        const [, siteId] = /^\/api\/v1\/sites\/([^/]+)\//.exec(path) ?? [];
        return {
          sites: snapshot.sites,
          rooms: snapshot.rooms.filter((r) => r.siteId === siteId),
          devices: snapshot.devices.filter((d) => d.siteId === siteId),
        } as T;
      },
    }),
    [api, snapshot],
  );
  const change = useCallback(
    (scope: PowerScope | null, names: string[]) =>
      onChange(scope && scope.kind !== 'organization' ? { scope, names } : null),
    [onChange],
  );
  return (
    <ApiProvider api={campusApi}>
      <ScopePicker orgWide={false} onChange={change} />
    </ApiProvider>
  );
}

// Tasdiq oynasi: qaysi kampus, qayerda va qachon bajarilishi. Son snapshot'dan: markaz shu snapshot'ga qarab ko'lamni
// tekshiradi, kampus o'z soniga solishtiradi.
function Facts(props: { hub: CampusHub; names: string[]; hint: string }) {
  return (
    <>
      <li className="max-h-24 overflow-auto break-words">{`${props.hub.name}: ${props.names.join(', ')}`}</li>
      <li className="text-muted-foreground">{props.hint}</li>
    </>
  );
}

function PowerForm({ hub, snapshot, send, onSent }: FormProps) {
  const t = useT();
  const [type, setType] = useState<PowerActionType>('shutdown');
  const [target, setTarget] = useState<Target | null>(null);
  const flow = useConfirmedFlow<Target & { type: PowerActionType }, { deviceCount: number }>(
    {
      preview: async ({ scope }) => ({ deviceCount: snapshot.devices.filter((d) => inScope(scope, d)).length }),
      submit: (r, count, key) =>
        send({ kind: 'power', payload: { type: r.type, scope: r.scope, confirmDeviceCount: count } }, key),
      title: (r) => t('power.confirm.title', { type: t(`power.do.${r.type}`) }),
      facts: (_, r) => <Facts hub={hub} names={r.names} hint={t('campuses.actions.hint')} />,
    },
    onSent,
  );
  return (
    <>
      <ActionForm
        submitLabel={t(`power.do.${type}`)}
        disabled={!target}
        hint={target ? null : t('power.need.scope')}
        error={flow.error}
        onChange={flow.invalidate}
        onSubmit={() => target && void flow.preview({ ...target, type })}
      >
        <TypePicker value={type} onChange={setType} />
        <CampusScope snapshot={snapshot} onChange={setTarget} />
      </ActionForm>
      {flow.dialog}
    </>
  );
}

// Markaz katalogidagi paketni kampusga yuborish. NetSchool relizi faqat `update`, MSI — install/uninstall.
function SoftwareForm({ hub, snapshot, send, onSent }: FormProps) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const catalog = useLoad('packages', (signal) => api.get('/api/v1/software/packages', packagesSchema, signal));
  const [msiType, setMsiType] = useState<SoftwareType>('install');
  const [chosen, setChosen] = useState('');
  const [batch, setBatch] = useState('10');
  const [target, setTarget] = useState<Target | null>(null);
  const packages = catalog.data?.packages ?? [];
  const pkg = packages.find((p) => p.id === chosen) ?? packages[0];
  const types: SoftwareType[] = pkg?.kind === 'netschool' ? ['update'] : ['install', 'uninstall'];
  const type: SoftwareType = pkg?.kind === 'netschool' ? 'update' : msiType;
  const batchSize = Number(batch);
  const batchValid = Number.isInteger(batchSize) && batchSize >= 1 && batchSize <= 500;
  const flow = useConfirmedFlow<
    Target & { type: SoftwareType; packageId: string; packageName: string; batchSize: number },
    { deviceCount: number }
  >(
    {
      preview: async ({ scope }) => ({ deviceCount: snapshot.devices.filter((d) => inScope(scope, d)).length }),
      submit: ({ names: _names, packageName: _name, ...r }, count, key) =>
        send({ kind: 'software', payload: { ...r, confirmDeviceCount: count } }, key),
      title: (r) => t('software.confirm.title', { type: t(`software.type.${r.type}`), name: r.packageName }),
      facts: (_, r) => <Facts hub={hub} names={r.names} hint={t('campuses.actions.hint')} />,
    },
    onSent,
  );
  if (!pkg)
    return catalog.error ? (
      <Notice tone="error">{errorText(catalog.error)}</Notice>
    ) : !catalog.data ? (
      <Notice>{t('common.loading')}</Notice>
    ) : (
      <Notice
        icon={<Package />}
        action={
          <Link className={buttonVariants({ variant: 'secondary' })} to="/software">
            {t('campuses.actions.toCatalog')}
          </Link>
        }
      >
        {t('software.catalog.empty')}
      </Notice>
    );
  return (
    <>
      <ActionForm
        submitLabel={t('power.continue')}
        disabled={!target || !batchValid}
        hint={target ? null : t('power.need.scope')}
        error={flow.error}
        onChange={flow.invalidate}
        onSubmit={() =>
          target &&
          void flow.preview({
            ...target,
            type,
            packageId: pkg.id,
            packageName: `${pkg.name} ${pkg.version}`,
            batchSize,
          })
        }
      >
        <Field label={t('software.package')}>
          <Select value={pkg.id} onChange={(e) => setChosen(e.target.value)} className="w-full">
            {packages.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} {p.version}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t('power.type')}>
          <Select value={type} onChange={(e) => setMsiType(e.target.value as SoftwareType)} className="w-full">
            {types.map((o) => (
              <option key={o} value={o}>
                {t(`software.type.${o}`)}
              </option>
            ))}
          </Select>
        </Field>
        <CampusScope snapshot={snapshot} onChange={setTarget} />
        <details>
          <summary className="w-fit font-medium text-primary">{t('software.more')}</summary>
          <Field label={t('software.atOnce')} className="mt-3">
            <Input
              type="number"
              min={1}
              max={500}
              className="w-28"
              value={batch}
              onChange={(e) => setBatch(e.target.value)}
            />
          </Field>
          <p className="mt-1.5 text-sm text-muted-foreground">{t('software.atOnce.hint')}</p>
          {!batchValid && (
            <p className="mt-1.5 text-sm text-destructive" role="alert">
              {t('software.atOnce.range')}
            </p>
          )}
        </details>
      </ActionForm>
      {flow.dialog}
    </>
  );
}

const baselineOf = (site: Site | undefined) => site?.baseline?.document;

function BaselineForm({ hub, snapshot, send, onSent }: FormProps) {
  const t = useT();
  const errorText = useErrorText();
  const [siteId, setSiteId] = useState(snapshot.sites[0]?.id);
  const site = snapshot.sites.find((s) => s.id === siteId);
  const [form, setForm] = useState(() => formOf(baselineOf(site)));
  const { document, invalid, appsInvalid } = documentOf(form);
  // confirmDeviceCount — faqat dastur taqiqini yoqishda (kampus o'z qurilmalar soniga solishtiradi).
  const body = (confirm?: { confirmDeviceCount: number }) => ({
    kind: 'baseline',
    payload: { siteId, expectedVersion: site?.baseline?.version ?? null, document, ...confirm },
  });
  // Tarmoq xatosidan keyin qayta yuborish o'sha Idempotency-Key bilan.
  const direct = useIntent((key) => send(body(), key));
  const flow = useConfirmedFlow<null, { deviceCount: number }>(
    {
      preview: async () => ({ deviceCount: snapshot.devices.filter((d) => d.siteId === siteId).length }),
      submit: (_, count, key) => send(body({ confirmDeviceCount: count }), key),
      title: () => t('policy.confirm.title'),
      facts: () => <Facts hub={hub} names={[site?.name ?? '']} hint={t('policy.confirm.hint')} />,
    },
    onSent,
  );
  async function submit() {
    // Dastur taqiqi o'chiqdan yoqiqqa o'tsa — bino qurilmalar sonini tasdiqlash (spec §5.1).
    if (blocksApps(document) && !blocksApps(baselineOf(site))) return flow.preview(null);
    if (!(await direct.run(JSON.stringify(body())))) return;
    toast(t('common.accepted'));
    onSent();
  }
  const error =
    invalid !== null
      ? t('policy.invalidPattern', { p: invalid })
      : (flow.error ?? (direct.error ? errorText(direct.error) : null));
  return (
    <>
      <ActionForm
        submitLabel={t('campuses.actions.send')}
        disabled={invalid !== null || appsInvalid || direct.pending}
        error={error}
        onChange={flow.invalidate}
        onSubmit={() => void submit()}
      >
        <Field label={t('users.site')}>
          <Select
            className="w-full"
            value={siteId}
            onChange={(e) => {
              setSiteId(e.target.value);
              setForm(formOf(baselineOf(snapshot.sites.find((s) => s.id === e.target.value))));
            }}
          >
            {snapshot.sites.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
        <BaselineFields form={form} onChange={setForm} />
      </ActionForm>
      {flow.dialog}
    </>
  );
}

function SentActions(props: {
  snapshot: CampusSnapshot;
  base: string;
  actions: CampusAction[] | null;
  error: unknown;
  reload: () => void;
}) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const [failed, setFailed] = useState<unknown>(null);
  const { snapshot, actions, error, reload } = props;
  const cancel = async (a: CampusAction) => {
    setFailed(null);
    try {
      await api.send('POST', `${props.base}/${a.id}/cancel`, undefined, null);
    } catch (err) {
      setFailed(err);
    }
    reload();
  };
  // Kod ma'nosi amal turiga bog'liq bo'lishi mumkin (software'da conflict — ko'lamda kompyuter yo'q, baseline'da —
  // versiya o'zgargan): avval tur bo'yicha matn.
  const codeText = (kind: Kind, code: string) => {
    const keys = [
      `campuses.actions.code.${kind}.${code}`,
      `campuses.actions.code.${code}`,
      `error.${code}`,
      `error.conflict.${code}`,
    ];
    const key = keys.find((k) => k in strings.uz) as StringKey | undefined;
    return key ? t(key) : code;
  };
  // Faqat nol bo'lmagan sonlar: "5 tadan 2 tasida bajarildi, 1 tasida bajarilmadi".
  const countText = (s: Record<string, unknown>) => {
    const num = (k: string) => (typeof s[k] === 'number' ? s[k] : 0);
    const rest = (['failed', 'unknown', 'pending'] as const)
      .filter((k) => num(k) > 0)
      .map((k) => t(`campuses.actions.n.${k}`, { n: num(k) }));
    // Dasturda "done", quvvatda "succeeded".
    const done = num('done') + num('succeeded');
    return [t('campuses.actions.n.done', { n: done, total: num('total') }), ...rest].join(', ');
  };
  const resultText = (a: CampusAction) => {
    if (!a.result) return null;
    const { code, summary } = a.result;
    // Yuklash bosqichida sonlar hali yo'q — faqat bosqich.
    if (!code && summary.stage === 'downloading') return t('campuses.actions.stage.downloading');
    return [typeof summary.total === 'number' && countText(summary), code && codeText(a.kind, code)]
      .filter(Boolean)
      .join('. ');
  };
  // Nima va qayerda. payload markazda tekshirilgan, lekin nom snapshot'dan yo'qolgan bo'lishi mumkin.
  const describe = (a: CampusAction) => {
    const p = a.payload as {
      type?: string;
      siteId?: string;
      package?: { name: string; version: string };
      scope?: { siteIds?: string[]; roomIds?: string[]; deviceIds?: string[] };
    };
    const pick = (ids: string[] | undefined, items: { id: string; name: string }[]) =>
      items.filter((i) => ids?.includes(i.id)).map((i) => i.name);
    const where = [
      ...pick(a.kind === 'baseline' && p.siteId ? [p.siteId] : p.scope?.siteIds, snapshot.sites),
      ...pick(p.scope?.roomIds, snapshot.rooms),
      ...pick(
        p.scope?.deviceIds,
        snapshot.devices.map((d) => ({ id: d.id, name: d.hostname })),
      ),
    ].join(', ');
    const what =
      a.kind === 'baseline'
        ? t('campuses.actions.baseline')
        : a.kind === 'power'
          ? t(`power.do.${p.type as PowerActionType}`)
          : t('software.confirm.title', {
              type: t(`software.type.${p.type as SoftwareType}`),
              name: p.package ? `${p.package.name} ${p.package.version}` : '',
            });
    return { what, where };
  };
  const err = failed ?? error;
  return (
    <section className="min-w-0">
      <div className="mb-2.5 flex items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">{t('campuses.actions.list')}</h2>
        <Button variant="ghost" size="sm" className="-my-1" onClick={reload}>
          <RefreshCw />
          {t('campuses.actions.refresh')}
        </Button>
      </div>
      <div className="group-box">
        {err ? <Notice tone="error">{errorText(err)}</Notice> : null}
        {!actions && !err && <Notice>{t('common.loading')}</Notice>}
        {actions?.length === 0 && <Notice>{t('campuses.actions.empty')}</Notice>}
        {actions && actions.length > 0 && (
          <ul aria-label={t('campuses.actions.list')}>
            {actions.map((a) => {
              const { what, where } = describe(a);
              const result = resultText(a);
              return (
                <li key={a.id} className="group-row flex-wrap items-start gap-y-2 py-3.5 sm:flex-nowrap">
                  <div className="min-w-0 flex-1 max-sm:basis-full">
                    <p className="font-medium break-words">{what}</p>
                    <p className="truncate text-sm text-muted-foreground" title={where}>
                      {where}
                    </p>
                    {result && <p className="mt-1 text-sm">{result}</p>}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2 sm:flex-col sm:items-end">
                    <Badge tone={STATUS_TONE[a.status]}>{t(`campuses.actions.status.${a.status}`)}</Badge>
                    <When at={a.createdAt} />
                    {a.status === 'pending' && (
                      <Button
                        variant="secondary"
                        size="sm"
                        aria-label={t('campuses.actions.cancel', { action: what })}
                        onClick={() => void cancel(a)}
                      >
                        {t('common.cancel')}
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
