import {
  type PowerScope,
  type PreviewSoftwareActionRequest,
  type SoftwareAction,
  type SoftwarePackage,
  type SoftwarePreview,
  type SoftwareTargetStatus,
  type SoftwareType,
  softwareActionSchema,
  softwarePackageSchema,
  softwarePreviewSchema,
} from '@netschool/contracts';
import { useCallback, useEffect, useState } from 'react';
import { z } from 'zod';
import { FormDialog, useLoad } from '../admin/common.tsx';
import { useApi } from '../api/api-context.tsx';
import { RequireRole } from '../auth/require-role.tsx';
import { isOrgAdmin, useMe } from '../auth/session.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { type StringKey, strings } from '../i18n/strings.ts';
import { Notice, Toolbar } from '../layout/toolbar.tsx';
import { PowerColumns } from '../power/power-columns.tsx';
import { ScopePicker } from '../power/scope-picker.tsx';
import { useConfirmedFlow } from '../power/use-confirmed-request.tsx';
import { Badge } from '../ui/badge.tsx';
import { Button } from '../ui/button.tsx';
import { Field, Input, Select } from '../ui/input.tsx';
import { Section } from '../ui/section.tsx';

const packagesSchema = z.object({ packages: z.array(softwarePackageSchema) });
const actionsSchema = z.object({ actions: z.array(softwareActionSchema) });
const REFRESH_MS = 5_000;
const STATUS_TONE = { running: 'info', paused: 'warning', completed: 'success', cancelled: 'neutral' } as const;
const TARGET_TONE = {
  queued: 'neutral',
  pending: 'info',
  done: 'success',
  failed: 'danger',
  expired: 'warning',
  cancelled: 'neutral',
} as const;

export function SoftwarePage() {
  return (
    <RequireRole anyOf={['school_admin', 'it_support']}>
      <SoftwarePanel />
    </RequireRole>
  );
}

// Vaqti-vaqti bilan qayta o'qish (natijalar kompyuterlardan keladi).
function useRefresh(reload: () => void) {
  useEffect(() => {
    const timer = setInterval(reload, REFRESH_MS);
    return () => clearInterval(timer);
  }, [reload]);
}

function SoftwarePanel() {
  const api = useApi();
  const t = useT();
  const orgWide = isOrgAdmin(useMe());
  const catalog = useLoad('packages', (signal) => api.get('/api/v1/software/packages', packagesSchema, signal));
  const [opened, setOpened] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  return (
    <>
      <Toolbar title={t('nav.software')} subtitle={t('software.subtitle')} />
      <PowerColumns
        form={
          <div className="flex flex-col gap-5">
            <DeployForm
              packages={catalog.data?.packages ?? []}
              orgWide={orgWide}
              onCreated={(id) => {
                setVersion((v) => v + 1);
                setOpened(id);
              }}
            />
            <Catalog
              packages={catalog.data?.packages}
              error={catalog.error}
              orgWide={orgWide}
              onChanged={catalog.reload}
            />
          </div>
        }
      >
        {opened ? (
          <Detail key={opened} id={opened} onBack={() => setOpened(null)} />
        ) : (
          <History key={version} onOpen={setOpened} />
        )}
      </PowerColumns>
    </>
  );
}

function DeployForm(props: { packages: SoftwarePackage[]; orgWide: boolean; onCreated: (id: string) => void }) {
  const api = useApi();
  const t = useT();
  const [msiType, setType] = useState<SoftwareType>('install');
  const [chosen, setChosen] = useState('');
  const [batch, setBatch] = useState('10');
  const [scope, setScope] = useState<PowerScope | null>(null);
  const onScope = useCallback((s: PowerScope | null) => setScope(s), []);
  // NetSchool relizini faqat bosh administrator tarqatadi (server ham rad etadi).
  const packages = props.packages.filter((p) => props.orgWide || p.kind !== 'netschool');
  const packageId = packages.some((p) => p.id === chosen) ? chosen : (packages[0]?.id ?? '');
  const release = packages.find((p) => p.id === packageId)?.kind === 'netschool';
  const type: SoftwareType = release ? 'update' : msiType;
  const types: SoftwareType[] = release ? ['update'] : ['install', 'uninstall'];
  const batchSize = Number(batch);
  const label = (id: string) => {
    const p = props.packages.find((x) => x.id === id);
    return p ? `${p.name} ${p.version}` : '';
  };
  const request = useConfirmedFlow<PreviewSoftwareActionRequest, SoftwarePreview>(
    {
      preview: (body) => api.send('POST', '/api/v1/software/actions/preview', body, softwarePreviewSchema),
      submit: async (body, count, key) => {
        const created = await api.send(
          'POST',
          '/api/v1/software/actions',
          { ...body, confirmDeviceCount: count },
          softwareActionSchema,
          { idempotencyKey: key },
        );
        props.onCreated(created.id);
      },
      title: (body) =>
        t('software.confirm.title', { type: t(`software.type.${body.type}`), name: label(body.packageId) }),
      facts: (p) => (
        <>
          {p.eligibleCount !== undefined && <li>{t('software.confirm.eligible', { n: p.eligibleCount })}</li>}
          {p.eligibleCount === 0 && <li role="alert">{t('error.conflict.no_eligible_devices')}</li>}
          {p.osMismatch !== undefined && <li>{t('software.confirm.osMismatch', { n: p.osMismatch })}</li>}
          {p.archMismatch !== undefined && <li>{t('software.confirm.archMismatch', { n: p.archMismatch })}</li>}
          <li className="text-muted-foreground">{t('software.confirm.noHelper', { n: p.noHelper })}</li>
          <li className="text-muted-foreground">{t('software.confirm.outdated', { n: p.outdated })}</li>
          <li className="text-muted-foreground">{t('software.confirm.offline', { n: p.offline })}</li>
        </>
      ),
    },
    () => {},
  );
  const ready = scope !== null && packageId !== '' && Number.isInteger(batchSize) && batchSize >= 1 && batchSize <= 500;

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) void request.preview({ type, packageId, scope, batchSize });
      }}
    >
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
        <Select value={type} onChange={(e) => setType(e.target.value as SoftwareType)}>
          {types.map((o) => (
            <option key={o} value={o}>
              {t(`software.type.${o}`)}
            </option>
          ))}
        </Select>
      </Field>
      <ScopePicker orgWide={props.orgWide} onChange={onScope} />
      <Field label={t('software.batch')}>
        <Input type="number" min={1} max={500} value={batch} onChange={(e) => setBatch(e.target.value)} />
      </Field>
      <p className="text-[11px] text-muted-foreground">{t('software.batch.hint')}</p>
      {request.error && (
        <p className="text-[12px] text-destructive" role="alert">
          {request.error}
        </p>
      )}
      <div className="flex justify-end">
        <Button type="submit" disabled={!ready}>
          {t('power.continue')}
        </Button>
      </div>
      {request.dialog}
    </form>
  );
}

function Catalog(props: {
  packages: SoftwarePackage[] | undefined;
  error: unknown;
  orgWide: boolean;
  onChanged: () => void;
}) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const [retiring, setRetiring] = useState<SoftwarePackage | null>(null);
  return (
    <>
      <Section title={t('software.catalog')}>
        {props.error ? <Notice tone="error">{errorText(props.error)}</Notice> : null}
        {props.packages?.length === 0 && <Notice>{t('software.catalog.empty')}</Notice>}
        {props.packages?.map((p) => (
          <div key={p.id} className="group-row flex-wrap">
            <span className="min-w-0 flex-1 truncate text-[13px]" title={`${p.fileName} · ${p.sha256}`}>
              {p.name} · {p.version} · {(p.size / 1_000_000).toFixed(1)} MB
            </span>
            {/* Katalogga faqat org admin yozadi (server ham tekshiradi). */}
            {props.orgWide && (
              <Button variant="ghost" size="sm" onClick={() => setRetiring(p)}>
                {t('software.retire', { name: p.name })}
              </Button>
            )}
          </div>
        ))}
      </Section>
      {props.orgWide && <Upload onDone={props.onChanged} />}
      {retiring && (
        <FormDialog
          title={t('software.retire', { name: retiring.name })}
          description={t('software.retire.confirm')}
          submitLabel={t('common.confirm')}
          destructive
          onSubmit={async () => {
            await api.send('DELETE', `/api/v1/software/packages/${retiring.id}`, undefined, null);
            props.onChanged();
          }}
          onClose={() => setRetiring(null)}
        />
      )}
    </>
  );
}

function Upload(props: { onDone: () => void }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [version, setVersion] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Fayl tanlagich boshqarilmaydi: muvaffaqiyatdan keyin forma qayta yaratiladi.
  const [round, setRound] = useState(0);
  // Relizning nomi va versiyasini hub imzolangan manifestdan oladi: yozish shart emas.
  const release = file?.name.toLowerCase().endsWith('.nsu') ?? false;
  const ready = file !== null && (release || (name.trim() !== '' && version.trim() !== '')) && !busy;
  return (
    <form
      key={round}
      className="flex flex-col gap-3"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!file) return;
        setBusy(true);
        setError(null);
        const query = new URLSearchParams({
          name: release ? 'NetSchool' : name.trim(),
          version: release ? '-' : version.trim(),
          fileName: file.name,
        });
        try {
          await api.upload(`/api/v1/software/packages?${query}`, file, softwarePackageSchema);
          setFile(null);
          setName('');
          setVersion('');
          setRound((r) => r + 1);
          props.onDone();
        } catch (err) {
          setError(errorText(err));
        }
        setBusy(false);
      }}
    >
      <Field label={t('software.file')}>
        <input
          type="file"
          accept=".msi,.deb,.rpm,.pkg,.nsu"
          className="text-[12px]"
          onChange={(e) => setFile(e.target.files?.[0] ?? null)}
        />
      </Field>
      <Field label={t('sites.name')}>
        <Input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label={t('software.version')}>
        <Input value={version} maxLength={50} onChange={(e) => setVersion(e.target.value)} />
      </Field>
      <p className="text-[11px] text-muted-foreground">{t('software.upload.hint')}</p>
      {error && (
        <p className="text-[12px] text-destructive" role="alert">
          {error}
        </p>
      )}
      <div className="flex justify-end">
        <Button type="submit" variant="secondary" disabled={!ready}>
          {busy ? t('software.uploading') : t('software.upload')}
        </Button>
      </div>
    </form>
  );
}

function Counts(props: { summary: SoftwareAction['summary'] }) {
  const t = useT();
  return (
    <span className="tabular flex flex-wrap gap-1">
      {(Object.keys(TARGET_TONE) as SoftwareTargetStatus[])
        .filter((s) => (props.summary[s] ?? 0) > 0)
        .map((s) => (
          <Badge key={s} tone={TARGET_TONE[s]}>
            {t(`software.target.${s}`)}: {props.summary[s]}
          </Badge>
        ))}
    </span>
  );
}

function History(props: { onOpen: (id: string) => void }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const list = useLoad('actions', (signal) => api.get('/api/v1/software/actions', actionsSchema, signal));
  useRefresh(list.reload);
  if (!list.data)
    return list.error ? <Notice tone="error">{errorText(list.error)}</Notice> : <Notice>{t('common.loading')}</Notice>;
  return (
    <Section title={t('software.history')}>
      {list.data.actions.length === 0 && <Notice>{t('software.history.empty')}</Notice>}
      {list.data.actions.map((a) => (
        <button
          key={a.id}
          type="button"
          className="group-row w-full flex-wrap text-left hover:bg-hover"
          onClick={() => props.onOpen(a.id)}
        >
          <span className="text-[13px] font-medium">
            {a.packageName} {a.packageVersion}
          </span>
          <span className="text-[12px] text-muted-foreground">{t(`software.type.${a.type}`)}</span>
          <Badge tone={STATUS_TONE[a.status]}>{t(`software.status.${a.status}`)}</Badge>
          <span className="ml-auto">
            <Counts summary={a.summary} />
          </span>
        </button>
      ))}
    </Section>
  );
}

function Detail(props: { id: string; onBack: () => void }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const base = `/api/v1/software/actions/${props.id}`;
  const action = useLoad(props.id, (signal) => api.get(base, softwareActionSchema, signal));
  useRefresh(action.reload);
  const [failed, setFailed] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const resume = async () => {
    setFailed(null);
    try {
      await api.send('POST', `${base}/resume`, {}, null);
    } catch (err) {
      setFailed(errorText(err));
    }
    action.reload();
  };
  const codeText = (code: string) => {
    const msi = /^msi_(\d+)$/.exec(code);
    if (msi) return t('software.code.msi', { n: msi[1] ?? '' });
    const key = `software.code.${code}` as StringKey;
    return key in strings.uz ? t(key) : code;
  };
  const a = action.data;
  const problem = failed ?? (action.error ? errorText(action.error) : null);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="ghost" size="sm" onClick={props.onBack}>
          ← {t('software.back')}
        </Button>
        {a && <Badge tone={STATUS_TONE[a.status]}>{t(`software.status.${a.status}`)}</Badge>}
        <span className="ml-auto flex gap-2">
          {a?.status === 'paused' && (
            <Button size="sm" onClick={() => void resume()}>
              {t('software.resume')}
            </Button>
          )}
          {(a?.status === 'paused' || a?.status === 'running') && (
            <Button variant="destructive" size="sm" onClick={() => setCancelling(true)}>
              {t('software.cancel')}
            </Button>
          )}
        </span>
      </div>
      {cancelling && (
        <FormDialog
          title={t('software.cancel')}
          description={t('software.cancel.confirm')}
          submitLabel={t('common.confirm')}
          destructive
          onSubmit={async () => {
            await api.send('POST', `${base}/cancel`, {}, null);
            action.reload();
          }}
          onClose={() => setCancelling(false)}
        />
      )}
      {problem && <Notice tone="error">{problem}</Notice>}
      {!a && !problem && <Notice>{t('common.loading')}</Notice>}
      {a && (
        <Section title={`${a.packageName} ${a.packageVersion} · ${t(`software.type.${a.type}`)}`}>
          <div className="group-row">
            <Counts summary={a.summary} />
          </div>
          {a.targets?.map((x) => (
            <div key={x.deviceId} className="group-row flex-wrap text-[12px]">
              <span className="w-40 truncate text-[13px]">{x.hostname}</span>
              <Badge tone={TARGET_TONE[x.status]}>{t(`software.target.${x.status}`)}</Badge>
              {x.code && <span className="text-muted-foreground">{codeText(x.code)}</span>}
              {x.rebootRequired && <span className="text-warning">{t('software.reboot')}</span>}
            </div>
          ))}
        </Section>
      )}
    </div>
  );
}
