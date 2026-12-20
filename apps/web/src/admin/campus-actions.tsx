import {
  type CampusAction,
  type CampusSnapshot,
  campusActionSchema,
  type PowerActionType,
  type PowerScope,
  type SoftwareType,
  softwarePackageSchema,
} from '@netschool/contracts';
import { useRef, useState } from 'react';
import { z } from 'zod';
import { useApi } from '../api/api-context.tsx';
import { createIntent } from '../api/intent.ts';
import { useErrorText, useI18n } from '../i18n/i18n.tsx';
import { type StringKey, strings } from '../i18n/strings.ts';
import { Notice } from '../layout/toolbar.tsx';
import { BaselineFields, blocksApps, documentOf, formOf } from '../policies/baseline-fields.tsx';
import { TypePicker } from '../power/type-picker.tsx';
import { useConfirmedFlow } from '../power/use-confirmed-request.tsx';
import { Badge } from '../ui/badge.tsx';
import { Button } from '../ui/button.tsx';
import { Field, Input, Select } from '../ui/input.tsx';
import { ChoiceRow, Section } from '../ui/section.tsx';
import { FormDialog, useLoad } from './common.tsx';

const listSchema = z.object({ actions: z.array(campusActionSchema) });
const packagesSchema = z.object({ packages: z.array(softwarePackageSchema) });
const LIMIT = 50;

type Scope = Exclude<PowerScope, { kind: 'organization' }>;
type Site = CampusSnapshot['sites'][number];
type Flow<R> = { preview: (request: R) => Promise<void> };
type SoftwareReq = {
  type: SoftwareType;
  packageId: string;
  packageName: string; // faqat tasdiq sarlavhasi uchun, serverga ketmaydi
  scope: Scope;
  batchSize: number;
};
type BaselineReq = { site: Site; document: ReturnType<typeof documentOf>['document'] };

const STATUS_TONE: Record<CampusAction['status'], 'neutral' | 'info' | 'success' | 'warning' | 'danger'> = {
  pending: 'neutral',
  delivered: 'info',
  done: 'success',
  failed: 'danger',
  rejected: 'danger',
  expired: 'warning',
  cancelled: 'neutral',
};

// Tasdiq soni snapshot'dan: markaz shu snapshot'ga qarab ko'lamni tekshiradi, kampus o'z soniga solishtiradi.
function countDevices(s: CampusSnapshot, scope: Scope) {
  const has = (ids: string[], id: string | null) => id !== null && ids.includes(id);
  return s.devices.filter((d) =>
    scope.kind === 'sites'
      ? has(scope.siteIds, d.siteId)
      : scope.kind === 'rooms'
        ? has(scope.roomIds, d.roomId)
        : has(scope.deviceIds, d.id),
  ).length;
}

// "Amallar" bo'limi: quvvat amali, bino bazaviy siyosati va yuborilgan amallar ro'yxati.
// `blocked` — eskirgan yoki uzilgan kampusga yangi amal yuborilmaydi (server baribir 409 beradi).
export function CampusActions(props: { hubId: string; snapshot: CampusSnapshot; blocked: 'stale' | 'revoked' | null }) {
  const api = useApi();
  const { t } = useI18n();
  const { snapshot, hubId, blocked } = props;
  const base = `/api/v1/campus-hubs/${hubId}/actions`;
  const list = useLoad(`actions:${hubId}`, (signal) => api.get(`${base}?limit=${LIMIT}`, listSchema, signal));
  const [dialog, setDialog] = useState<'power' | 'software' | Site | null>(null);

  const powerFlow = useConfirmedFlow<{ type: PowerActionType; scope: Scope }, { deviceCount: number }>(
    {
      preview: async ({ scope }) => ({ deviceCount: countDevices(snapshot, scope) }),
      submit: (r, count, key) =>
        api.send('POST', base, { kind: 'power', payload: { ...r, confirmDeviceCount: count } }, campusActionSchema, {
          idempotencyKey: key,
        }),
      title: ({ type }) => t('power.confirm.title', { type: t(`power.type.${type}`) }),
      facts: () => <li className="text-muted-foreground">{t('campuses.actions.hint')}</li>,
    },
    list.reload,
  );
  const softwareFlow = useConfirmedFlow<SoftwareReq, { deviceCount: number }>(
    {
      preview: async ({ scope }) => ({ deviceCount: countDevices(snapshot, scope) }),
      submit: ({ packageName: _name, ...r }, count, key) =>
        api.send('POST', base, { kind: 'software', payload: { ...r, confirmDeviceCount: count } }, campusActionSchema, {
          idempotencyKey: key,
        }),
      title: (r) => t('software.confirm.title', { type: t(`software.type.${r.type}`), name: r.packageName }),
      facts: () => <li className="text-muted-foreground">{t('campuses.actions.hint')}</li>,
    },
    list.reload,
  );
  const baselineFlow = useConfirmedFlow<BaselineReq, { deviceCount: number }>(
    {
      preview: async ({ site }) => ({ deviceCount: snapshot.devices.filter((d) => d.siteId === site.id).length }),
      submit: (r, count, key) =>
        api.send('POST', base, { kind: 'baseline', payload: baselinePayload(r, count) }, campusActionSchema, {
          idempotencyKey: key,
        }),
      title: () => t('policy.confirm.title'),
      facts: () => <li className="text-muted-foreground">{t('policy.confirm.hint')}</li>,
    },
    list.reload,
  );

  return (
    <Section
      title={t('campuses.actions')}
      footer={blocked ? <span role="status">{t(`campuses.actions.${blocked}`)}</span> : undefined}
    >
      <div className="group-row">
        <Button disabled={blocked !== null} onClick={() => setDialog('power')}>
          {t('campuses.actions.power')}
        </Button>
        <Button disabled={blocked !== null} onClick={() => setDialog('software')}>
          {t('campuses.actions.software')}
        </Button>
      </div>
      {snapshot.sites.map((site) => (
        <div key={site.id} className="group-row flex-wrap text-[13px]">
          <span className="min-w-0 flex-1 truncate font-medium">{site.name}</span>
          <span className="tabular text-muted-foreground">{site.baseline ? `v${site.baseline.version}` : ''}</span>
          <Button
            variant="secondary"
            size="sm"
            disabled={blocked !== null}
            aria-label={t('campuses.actions.baseline', { site: site.name })}
            onClick={() => setDialog(site)}
          >
            {t('campuses.actions.baseline.short')}
          </Button>
        </div>
      ))}
      <ActionsList
        snapshot={snapshot}
        base={base}
        actions={list.data?.actions ?? null}
        error={list.error}
        reload={list.reload}
      />
      {dialog === 'power' && <PowerDialog snapshot={snapshot} flow={powerFlow} onClose={() => setDialog(null)} />}
      {dialog === 'software' && (
        <SoftwareDialog snapshot={snapshot} flow={softwareFlow} onClose={() => setDialog(null)} />
      )}
      {dialog && dialog !== 'power' && dialog !== 'software' && (
        <BaselineDialog
          site={dialog}
          url={base}
          flow={baselineFlow}
          onSent={list.reload}
          onClose={() => setDialog(null)}
        />
      )}
      {powerFlow.dialog}
      {softwareFlow.dialog}
      {baselineFlow.dialog}
    </Section>
  );
}

const baselinePayload = ({ site, document }: BaselineReq, confirmDeviceCount?: number) => ({
  siteId: site.id,
  expectedVersion: site.baseline?.version ?? null,
  document,
  // Faqat dastur taqiqini yoqishda (kampus o'z qurilmalar soniga solishtiradi).
  ...(confirmDeviceCount !== undefined ? { confirmDeviceCount } : {}),
});

// Ko'lam tanlash (binolar/xonalar/kompyuterlar) kampus snapshot'idan: quvvat va dastur dialoglari uchun umumiy.
function useScopeChoice(snapshot: CampusSnapshot) {
  const { t } = useI18n();
  const [kind, setKind] = useState<Scope['kind']>('sites');
  const [chosen, setChosen] = useState<string[]>([]);
  const siteName = (id: string) => snapshot.sites.find((s) => s.id === id)?.name;
  const items: { id: string; name: string; site?: string }[] =
    kind === 'sites'
      ? snapshot.sites
      : kind === 'rooms'
        ? snapshot.rooms.map((r) => ({ id: r.id, name: r.name, site: siteName(r.siteId) }))
        : snapshot.devices.map((d) => ({ id: d.id, name: d.hostname, site: siteName(d.siteId) }));
  const scope: Scope | null =
    chosen.length === 0
      ? null
      : kind === 'sites'
        ? { kind, siteIds: chosen }
        : kind === 'rooms'
          ? { kind, roomIds: chosen }
          : { kind, deviceIds: chosen };
  const toggle = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
  const fields = (
    <>
      <fieldset className="flex flex-col gap-1.5">
        <legend className="px-3.5 pb-1.5 text-[12px] font-semibold text-muted-foreground">{t('power.scope')}</legend>
        <div className="group-box">
          {(['sites', 'rooms', 'devices'] as const).map((k) => (
            <ChoiceRow
              key={k}
              control={
                <input
                  type="radio"
                  name="campus-scope-kind"
                  checked={kind === k}
                  onChange={() => {
                    setKind(k);
                    setChosen([]);
                  }}
                />
              }
            >
              {t(`power.scope.${k}`)}
            </ChoiceRow>
          ))}
        </div>
      </fieldset>
      <fieldset className="group-box max-h-64 overflow-y-auto">
        <legend className="sr-only">{`${t('power.scope')}: ${t(`power.scope.${kind}`)}`}</legend>
        {items.map((item) => (
          <ChoiceRow
            key={item.id}
            control={<input type="checkbox" checked={chosen.includes(item.id)} onChange={() => toggle(item.id)} />}
            trailing={item.site ? <span className="text-[11px] text-muted-foreground">{item.site}</span> : undefined}
          >
            {item.name}
          </ChoiceRow>
        ))}
      </fieldset>
    </>
  );
  return { scope, fields };
}

function PowerDialog(props: {
  snapshot: CampusSnapshot;
  flow: Flow<{ type: PowerActionType; scope: Scope }>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [type, setType] = useState<PowerActionType>('shutdown');
  const { scope, fields } = useScopeChoice(props.snapshot);
  return (
    <FormDialog
      title={t('campuses.actions.power')}
      submitLabel={t('campuses.actions.next')}
      className="max-h-[90vh] w-[min(92vw,520px)] overflow-y-auto"
      disabled={scope === null}
      onSubmit={async () => {
        if (scope) await props.flow.preview({ type, scope });
      }}
      onClose={props.onClose}
    >
      <TypePicker value={type} onChange={setType} />
      {fields}
    </FormDialog>
  );
}

// Markaz katalogidagi paketni kampusga yuborish. NetSchool relizi faqat `update`, MSI — install/uninstall.
function SoftwareDialog(props: { snapshot: CampusSnapshot; flow: Flow<SoftwareReq>; onClose: () => void }) {
  const api = useApi();
  const { t } = useI18n();
  const errorText = useErrorText();
  const catalog = useLoad('packages', (signal) => api.get('/api/v1/software/packages', packagesSchema, signal));
  const [msiType, setMsiType] = useState<SoftwareType>('install');
  const [chosen, setChosen] = useState('');
  const [batch, setBatch] = useState('10');
  const { scope, fields } = useScopeChoice(props.snapshot);
  const packages = catalog.data?.packages ?? [];
  const packageId = packages.some((p) => p.id === chosen) ? chosen : (packages[0]?.id ?? '');
  const release = packages.find((p) => p.id === packageId)?.kind === 'netschool';
  const type: SoftwareType = release ? 'update' : msiType;
  const types: SoftwareType[] = release ? ['update'] : ['install', 'uninstall'];
  const batchSize = Number(batch);
  const ready = scope !== null && packageId !== '' && Number.isInteger(batchSize) && batchSize >= 1 && batchSize <= 500;
  return (
    <FormDialog
      title={t('campuses.actions.software')}
      submitLabel={t('campuses.actions.next')}
      className="max-h-[90vh] w-[min(92vw,520px)] overflow-y-auto"
      disabled={!ready}
      onSubmit={async () => {
        if (ready) {
          const p = packages.find((x) => x.id === packageId);
          await props.flow.preview({
            type,
            packageId,
            packageName: p ? `${p.name} ${p.version}` : '',
            scope,
            batchSize,
          });
        }
      }}
      onClose={props.onClose}
    >
      {catalog.error ? <Notice tone="error">{errorText(catalog.error)}</Notice> : null}
      {catalog.data && packages.length === 0 && <Notice>{t('software.catalog.empty')}</Notice>}
      <Field label={t('software.package')}>
        <Select value={packageId} onChange={(e) => setChosen(e.target.value)}>
          {packages.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} {p.version}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t('software.deploy')}>
        <Select value={type} onChange={(e) => setMsiType(e.target.value as SoftwareType)}>
          {types.map((o) => (
            <option key={o} value={o}>
              {t(`software.type.${o}`)}
            </option>
          ))}
        </Select>
      </Field>
      {fields}
      <Field label={t('software.batch')}>
        <Input type="number" min={1} max={500} value={batch} onChange={(e) => setBatch(e.target.value)} />
      </Field>
      <p className="text-[11px] text-muted-foreground">{t('software.batch.hint')}</p>
    </FormDialog>
  );
}

function BaselineDialog(props: {
  site: Site;
  url: string;
  flow: Flow<BaselineReq>;
  onSent: () => void;
  onClose: () => void;
}) {
  const api = useApi();
  const { t } = useI18n();
  const { site } = props;
  const [form, setForm] = useState(() => formOf(site.baseline?.document));
  const { document, invalid, appsInvalid } = documentOf(form);
  const body = useRef<unknown>(null);
  // Bitta dialog — bitta niyat: tarmoq xatosidan keyin qayta yuborish o'sha Idempotency-Key bilan.
  const intent = useRef(
    createIntent((key) => api.send('POST', props.url, body.current, null, { idempotencyKey: key })),
  );
  return (
    <FormDialog
      title={t('campuses.actions.baseline', { site: site.name })}
      submitLabel={t('campuses.actions.send')}
      className="max-h-[90vh] w-[min(92vw,560px)] overflow-y-auto"
      disabled={invalid !== null || appsInvalid}
      onSubmit={async () => {
        const req = { site, document };
        // Dastur taqiqi o'chiqdan yoqiqqa o'tsa — bino qurilmalar sonini tasdiqlash (spec §5.1).
        if (blocksApps(document) && !blocksApps(site.baseline?.document)) return props.flow.preview(req);
        body.current = { kind: 'baseline', payload: baselinePayload(req) };
        await intent.current.run(JSON.stringify(document));
        props.onSent();
      }}
      onClose={props.onClose}
    >
      <BaselineFields form={form} onChange={setForm} />
      {invalid !== null && (
        <p role="alert" className="text-[12px] text-destructive">
          {t('policy.invalidPattern', { p: invalid })}
        </p>
      )}
    </FormDialog>
  );
}

function ActionsList(props: {
  snapshot: CampusSnapshot;
  base: string;
  actions: CampusAction[] | null;
  error: unknown;
  reload: () => void;
}) {
  const api = useApi();
  const { t, locale } = useI18n();
  const errorText = useErrorText();
  const [failed, setFailed] = useState<unknown>(null);
  const { actions, error, reload } = props;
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
  const codeText = (kind: CampusAction['kind'], code: string) => {
    const keys = [
      `campuses.actions.code.${kind}.${code}`,
      `campuses.actions.code.${code}`,
      `error.${code}`,
      `error.conflict.${code}`,
    ];
    const key = keys.find((k) => k in strings.uz) as StringKey | undefined;
    return key ? t(key) : code;
  };
  const resultText = (a: CampusAction) => {
    if (!a.result) return null;
    const s = a.result.summary;
    const num = (k: string) => (typeof s[k] === 'number' ? s[k] : 0);
    const stage = s.stage === 'downloading' || s.stage === 'deploying' ? s.stage : null;
    const parts = [
      stage
        ? // Yuklash bosqichida sonlar hali yo'q — faqat bosqich.
          stage === 'downloading' || typeof s.total !== 'number'
          ? t(`campuses.actions.stage.${stage}`)
          : t('campuses.actions.stage', {
              stage: t(`campuses.actions.stage.${stage}`),
              total: num('total'),
              done: num('done'),
              failed: num('failed'),
              pending: num('pending'),
            })
        : typeof s.total === 'number'
          ? t('campuses.actions.counts', {
              total: num('total'),
              succeeded: num('succeeded'),
              failed: num('failed'),
              unknown: num('unknown'),
            })
          : typeof s.version === 'number'
            ? t('campuses.actions.version', { version: s.version })
            : null,
      a.result.code ? codeText(a.kind, a.result.code) : null,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join('; ') : null;
  };
  const label = (a: CampusAction) => {
    const p = a.payload as { type?: PowerActionType; siteId?: string; package?: { name: string; version: string } };
    if (a.kind === 'software')
      return t('campuses.actions.software.label', { name: p.package ? `${p.package.name} ${p.package.version}` : '' });
    if (a.kind === 'power') return p.type ? t(`power.type.${p.type}`) : t('campuses.actions.power');
    const site = props.snapshot.sites.find((x) => x.id === p.siteId)?.name;
    return t('campuses.actions.baseline', { site: site ?? '' });
  };
  const err = failed ?? error;
  return (
    <>
      {err ? <Notice tone="error">{errorText(err)}</Notice> : null}
      {actions && actions.length === 0 && <Notice>{t('campuses.actions.empty')}</Notice>}
      {actions && actions.length > 0 && (
        <ul aria-label={t('campuses.actions.list')}>
          {actions.map((a) => {
            const text = resultText(a);
            return (
              <li key={a.id} className="group-row flex-wrap text-[12px]">
                <span className="w-36 text-muted-foreground">{new Date(a.createdAt).toLocaleString(locale)}</span>
                <span className="min-w-0 flex-1 truncate font-medium">{label(a)}</span>
                <Badge tone={STATUS_TONE[a.status]}>{t(`campuses.actions.status.${a.status}`)}</Badge>
                {text && <span className="w-full text-muted-foreground">{text}</span>}
                {a.status === 'pending' && (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={t('campuses.actions.cancel', { action: label(a) })}
                    onClick={() => void cancel(a)}
                  >
                    {t('common.cancel')}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div className="group-row">
        <Button variant="secondary" size="sm" onClick={reload}>
          {t('campuses.actions.refresh')}
        </Button>
      </div>
    </>
  );
}
