import {
  type PowerScope,
  type PreviewSoftwareActionRequest,
  type SoftwarePackage,
  type SoftwarePreview,
  type SoftwareType,
  softwareActionSchema,
  softwarePackageSchema,
  softwarePreviewSchema,
} from '@netschool/contracts';
import { ChevronLeft, FileUp, Package, Plus } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { z } from 'zod';
import { FormDialog, useLoad } from '../admin/common.tsx';
import { useApi } from '../api/api-context.tsx';
import { ApiFailure } from '../api/client.ts';
import { RequireRole } from '../auth/require-role.tsx';
import { isOrgAdmin, useMe } from '../auth/session.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { type StringKey, strings } from '../i18n/strings.ts';
import { Notice, Toolbar } from '../layout/toolbar.tsx';
import { ScopePicker } from '../power/scope-picker.tsx';
import { useConfirmedFlow } from '../power/use-confirmed-request.tsx';
import { Badge } from '../ui/badge.tsx';
import { Button } from '../ui/button.tsx';
import { cn } from '../ui/cn.ts';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '../ui/dialog.tsx';
import { DropdownMenuItem, DropdownMenuSeparator } from '../ui/dropdown-menu.tsx';
import { Field, Input, inputClass } from '../ui/input.tsx';
import { RowMenu } from '../ui/row-menu.tsx';
import { When } from '../ui/when.tsx';
import { Progress, TargetGroups } from './progress.tsx';

const packagesSchema = z.object({ packages: z.array(softwarePackageSchema) });
const actionsSchema = z.object({ actions: z.array(softwareActionSchema) });
const REFRESH_MS = 5_000;
const STATUS_TONE = { running: 'info', paused: 'warning', completed: 'success', cancelled: 'neutral' } as const;

const labelOf = (p: SoftwarePackage) => `${p.name} ${p.version}`;
const megabytes = (bytes: number) => Math.max(bytes / 1_000_000, 0.1).toFixed(1);

export function SoftwarePage() {
  return (
    <RequireRole anyOf={['school_admin', 'it_support']}>
      <SoftwarePanel />
    </RequireRole>
  );
}

// Vaqti-vaqti bilan qayta o'qish (natijalar kompyuterlardan keladi).
function useRefresh(reload: () => void, on = true) {
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(reload, REFRESH_MS);
    return () => clearInterval(timer);
  }, [reload, on]);
}

type Open = { kind: 'upload' } | { kind: 'retire' | SoftwareType; pkg: SoftwarePackage };

function SoftwarePanel() {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const orgWide = isOrgAdmin(useMe());
  const catalog = useLoad('packages', (signal) => api.get('/api/v1/software/packages', packagesSchema, signal));
  const [open, setOpen] = useState<Open | null>(null);
  // Natija sahifasi URL'da: brauzerning "orqaga" tugmasi ro'yxatga qaytaradi.
  const [params, setParams] = useSearchParams();
  const action = params.get('action');
  if (action) return <Detail key={action} id={action} />;
  const packages = catalog.data?.packages;
  const close = () => setOpen(null);
  // Ro'yxatga faqat bosh administrator yozadi (server ham tekshiradi). Ro'yxat bo'sh bo'lsa tugma o'sha joyda turadi.
  const add = orgWide && (
    <Button onClick={() => setOpen({ kind: 'upload' })}>
      <Plus />
      {t('software.add')}
    </Button>
  );

  return (
    <>
      <Toolbar title={t('nav.software')} subtitle={t('software.subtitle')}>
        {packages?.length !== 0 && add}
      </Toolbar>
      <div className="page xl:flex-row xl:items-start">
        <section className="min-w-0 xl:flex-1">
          <h2 className="mb-2.5 text-lg font-semibold">{t('software.catalog')}</h2>
          <div className="group-box">
            {catalog.error ? (
              <Notice tone="error">{errorText(catalog.error)}</Notice>
            ) : !packages ? (
              <Notice>{t('common.loading')}</Notice>
            ) : packages.length === 0 ? (
              <Notice icon={<Package />} action={add}>
                {t(orgWide ? 'software.none' : 'software.none.it')}
              </Notice>
            ) : (
              <ul>
                {packages.map((p) => (
                  <PackageRow key={p.id} pkg={p} orgWide={orgWide} onOpen={(kind) => setOpen({ kind, pkg: p })} />
                ))}
              </ul>
            )}
          </div>
          {packages?.some((p) => p.kind === 'netschool') && (
            <p className="mt-2 text-sm text-muted-foreground">{t('software.releases.hint')}</p>
          )}
        </section>
        <History hideEmpty={!packages?.length} onOpen={(id) => setParams({ action: id })} />
      </div>
      {open?.kind === 'upload' && <UploadDialog onDone={catalog.reload} onClose={close} />}
      {open?.kind === 'retire' && (
        <FormDialog
          title={t('software.confirm.title', { type: t('software.act.retire'), name: labelOf(open.pkg) })}
          description={t('software.retire.confirm')}
          submitLabel={t('software.act.retire')}
          destructive
          onSubmit={async () => {
            await api.send('DELETE', `/api/v1/software/packages/${open.pkg.id}`, undefined, null);
            catalog.reload();
          }}
          onClose={close}
        />
      )}
      {open && open.kind !== 'upload' && open.kind !== 'retire' && (
        <DeployDialog
          pkg={open.pkg}
          type={open.kind}
          orgWide={orgWide}
          onCreated={(id) => {
            close();
            setParams({ action: id });
          }}
          onClose={close}
        />
      )}
    </>
  );
}

function PackageRow(props: {
  pkg: SoftwarePackage;
  orgWide: boolean;
  onOpen: (kind: 'retire' | SoftwareType) => void;
}) {
  const t = useT();
  const { pkg, orgWide, onOpen } = props;
  const release = pkg.kind === 'netschool';
  const main = release ? 'update' : 'install';
  return (
    <li className="group-row py-3">
      <span className="grid size-10 shrink-0 place-items-center rounded-[10px] bg-selection text-primary max-md:hidden">
        <Package aria-hidden className="size-5" />
      </span>
      <div className="min-w-0 flex-1" title={`${pkg.fileName}\nSHA-256: ${pkg.sha256}`}>
        <p className="font-medium break-words">
          {pkg.name} <span className="tabular font-normal text-muted-foreground">{pkg.version}</span>
        </p>
        <p className="tabular text-sm text-muted-foreground">
          {t(`software.kind.${pkg.kind}`)},{' '}
          <span className="whitespace-nowrap">{t('software.size', { n: megabytes(pkg.size) })}</span>
        </p>
      </div>
      {/* NetSchool'ning o'zini faqat bosh administrator yangilaydi (server ham rad etadi). */}
      {release && !orgWide ? (
        <span className="max-w-40 text-right text-sm text-muted-foreground">{t('software.orgOnly')}</span>
      ) : (
        <span className="flex items-center gap-1">
          <Button
            size="sm"
            variant="secondary"
            aria-label={t('software.confirm.title', { type: t(`software.act.${main}`), name: labelOf(pkg) })}
            onClick={() => onOpen(main)}
          >
            {t(`software.act.${main}`)}
          </Button>
          <RowMenu name={labelOf(pkg)}>
            {!release && (
              <DropdownMenuItem onSelect={() => onOpen('uninstall')}>{t('software.act.uninstall')}</DropdownMenuItem>
            )}
            {!release && orgWide && <DropdownMenuSeparator />}
            {orgWide && (
              <DropdownMenuItem className="text-destructive" onSelect={() => onOpen('retire')}>
                {t('software.act.retire')}
              </DropdownMenuItem>
            )}
          </RowMenu>
        </span>
      )}
    </li>
  );
}

// Dastur va amal qatordan ma'lum: bu yerda faqat "qayerda" so'raladi, keyin umumiy tasdiq oynasi.
function DeployDialog(props: {
  pkg: SoftwarePackage;
  type: SoftwareType;
  orgWide: boolean;
  onCreated: (id: string) => void;
  onClose: () => void;
}) {
  const api = useApi();
  const t = useT();
  const { pkg, type } = props;
  const [batch, setBatch] = useState('10');
  const [scope, setScope] = useState<PowerScope | null>(null);
  const onScope = useCallback((s: PowerScope | null) => setScope(s), []);
  const batchSize = Number(batch);
  const batchValid = Number.isInteger(batchSize) && batchSize >= 1 && batchSize <= 500;
  const title = t('software.confirm.title', { type: t(`software.act.${type}`), name: labelOf(pkg) });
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
      title: () => title,
      facts: (p) => (
        <>
          {p.eligibleCount !== undefined && p.eligibleCount < p.deviceCount && (
            <li>{t('software.confirm.eligible', { n: p.eligibleCount })}</li>
          )}
          {p.eligibleCount === 0 && (
            <li role="alert" className="font-medium text-destructive">
              {t('software.confirm.none')}
            </li>
          )}
          {(['osMismatch', 'archMismatch', 'noHelper', 'outdated', 'offline'] as const).map(
            (k) =>
              (p[k] ?? 0) > 0 && (
                <li key={k} className="text-muted-foreground">
                  {t(`software.confirm.${k}`, { n: p[k] ?? 0 })}
                </li>
              ),
          )}
        </>
      ),
    },
    () => {},
  );

  // Tasdiq oynasi ustida ochiladi: ostidagi qadam ko'rinmaydi, lekin "Bekor qilish" unga tanlovi bilan qaytaradi.
  const under = request.dialog ? 'invisible' : '';
  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent aria-describedby={undefined} className={cn('w-[min(94vw,560px)]', under)} overlayClassName={under}>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="mt-1">{t(`software.about.${type}`)}</DialogDescription>
        <form
          className="mt-5 flex flex-col gap-5"
          onChangeCapture={request.invalidate}
          // "Hammasini tanlash" ham tanlovni o'zgartiradi, lekin change hodisasi bermaydi.
          onClickCapture={(e) => (e.target as Element).closest('button[type=button]') && request.invalidate()}
          onSubmit={(e) => {
            e.preventDefault();
            if (scope && batchValid) void request.preview({ type, packageId: pkg.id, scope, batchSize });
          }}
        >
          <ScopePicker orgWide={props.orgWide} onChange={onScope} />
          <details>
            <summary className="w-fit font-medium text-primary">{t('software.more')}</summary>
            <div className="mt-3 flex flex-col gap-1.5">
              <Field label={t('software.atOnce')}>
                <Input
                  type="number"
                  min={1}
                  max={500}
                  className="w-28"
                  value={batch}
                  onChange={(e) => setBatch(e.target.value)}
                />
              </Field>
              <p className="text-sm text-muted-foreground">{t('software.atOnce.hint')}</p>
              {!batchValid && (
                <p className="text-sm text-destructive" role="alert">
                  {t('software.atOnce.range')}
                </p>
              )}
            </div>
          </details>
          {request.error && (
            <p className="text-sm text-destructive" role="alert">
              {request.error}
            </p>
          )}
          <DialogFooter className="mt-0">
            <Button variant="secondary" onClick={props.onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={!scope || !batchValid}>
              {t('power.continue')}
            </Button>
          </DialogFooter>
        </form>
        {/* Formadan tashqarida: tasdiq oynasidagi yozuv onChangeCapture'ga tushib oynani yopib qo'ymasin. */}
        {request.dialog}
      </DialogContent>
    </Dialog>
  );
}

function UploadDialog(props: { onDone: () => void; onClose: () => void }) {
  const api = useApi();
  const t = useT();
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [version, setVersion] = useState('');
  const [busy, setBusy] = useState(false);
  // Relizning nomi va versiyasini hub imzolangan manifestdan oladi: yozish shart emas.
  const release = file?.name.toLowerCase().endsWith('.nsu') ?? false;
  return (
    <FormDialog
      title={t('software.add')}
      description={t('software.add.about')}
      submitLabel={busy ? t('software.uploading') : t('common.add')}
      disabled={!file || (!release && (name.trim() === '' || version.trim() === ''))}
      onSubmit={async () => {
        if (!file) return;
        setBusy(true);
        const query = new URLSearchParams({
          name: release ? 'NetSchool' : name.trim(),
          version: release ? '-' : version.trim(),
          fileName: file.name,
        });
        try {
          await api.upload(`/api/v1/software/packages?${query}`, file, softwarePackageSchema);
          props.onDone();
        } finally {
          setBusy(false);
        }
      }}
      onClose={props.onClose}
    >
      <Field label={t('software.file')}>
        <span
          className={cn(
            inputClass,
            'relative flex items-center gap-2.5 has-[:focus-visible]:border-primary has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-primary/25',
          )}
        >
          <FileUp aria-hidden className="size-[18px] shrink-0 text-primary" />
          <span className={cn('truncate', !file && 'text-muted-foreground')}>
            {file?.name ?? t('software.file.choose')}
          </span>
          {/* Shaffof, butun maydonni qoplaydi: bosish ham, faylni sudrab tashlash ham ishlaydi. */}
          <input
            type="file"
            accept=".msi,.deb,.rpm,.pkg,.nsu"
            aria-label={t('software.file')}
            disabled={busy}
            className="absolute inset-0 size-full cursor-pointer opacity-0"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </span>
        <span className="text-sm text-muted-foreground">{t('software.file.kinds')}</span>
      </Field>
      {release ? (
        <p className="text-muted-foreground">{t('software.release.hint')}</p>
      ) : (
        <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-3">
          <Field label={t('software.name')}>
            <Input value={name} maxLength={100} disabled={busy} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label={t('software.version')}>
            <Input value={version} maxLength={50} disabled={busy} onChange={(e) => setVersion(e.target.value)} />
          </Field>
        </div>
      )}
      <p className="text-sm text-muted-foreground">{t('software.upload.hint')}</p>
      {busy && (
        <div role="status" className="flex flex-col gap-2 text-sm">
          <span aria-hidden className="h-1.5 animate-pulse rounded-full bg-primary" />
          {t('software.uploading.hint')}
        </div>
      )}
    </FormDialog>
  );
}

function History(props: { hideEmpty: boolean; onOpen: (id: string) => void }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const list = useLoad('actions', (signal) => api.get('/api/v1/software/actions', actionsSchema, signal));
  useRefresh(list.reload);
  const actions = list.data?.actions;
  // Dastur ham, o'rnatish ham yo'q: bitta bo'sh holat yetarli.
  if (props.hideEmpty && !actions?.length && !list.error) return null;
  return (
    <section className="min-w-0 xl:w-[420px] xl:shrink-0">
      <h2 className="mb-2.5 text-lg font-semibold">{t('software.history')}</h2>
      <div className="group-box overflow-hidden">
        {!actions ? (
          <Notice tone={list.error ? 'error' : 'muted'}>
            {list.error ? errorText(list.error) : t('common.loading')}
          </Notice>
        ) : actions.length === 0 ? (
          <Notice>{t('software.history.empty')}</Notice>
        ) : (
          actions.map((a) => (
            <button
              key={a.id}
              type="button"
              className="group-row w-full flex-col items-stretch gap-2 py-3.5 text-left hover:bg-hover"
              onClick={() => props.onOpen(a.id)}
            >
              <span className="flex items-start gap-3">
                <span className="min-w-0 flex-1 font-medium break-words">
                  {a.packageName} {a.packageVersion}
                </span>
                <Badge tone={STATUS_TONE[a.status]}>{t(`software.status.${a.status}`)}</Badge>
              </span>
              <span className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm text-muted-foreground">
                {t(`software.act.${a.type}`)}
                <When at={a.createdAt} />
              </span>
              <Progress summary={a.summary} />
            </button>
          ))
        )}
      </div>
    </section>
  );
}

function Detail(props: { id: string }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const base = `/api/v1/software/actions/${props.id}`;
  const action = useLoad(props.id, (signal) => api.get(base, softwareActionSchema, signal));
  // 4xx (ruxsat yo'q, topilmadi) takrorlanganda ham o'zgarmaydi, hub esa har rad etishni tarixga yozadi.
  useRefresh(
    action.reload,
    !(action.error instanceof ApiFailure && action.error.status >= 400 && action.error.status < 500),
  );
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
    return key in strings.uz ? t(key) : t('software.code.other', { code });
  };
  const a = action.data;
  const problem = failed ?? (action.error ? errorText(action.error) : null);
  return (
    <>
      <Toolbar
        leading={
          <Button asChild variant="ghost" size="icon" aria-label={t('nav.software')} className="-ml-2">
            <Link to="/software">
              <ChevronLeft />
            </Link>
          </Button>
        }
        title={
          a ? (
            // Uzun nom telefonda kesilmasin.
            <span className="block whitespace-normal">
              {a.packageName} <span className="font-normal text-muted-foreground">{a.packageVersion}</span>
            </span>
          ) : (
            t('nav.software')
          )
        }
        subtitle={
          a && (
            <>
              {t(`software.act.${a.type}`)}
              <When at={a.createdAt} className="ml-3 text-base" />
            </>
          )
        }
      >
        {(a?.status === 'paused' || a?.status === 'running') && (
          <Button variant="danger" onClick={() => setCancelling(true)}>
            {t('software.cancel')}
          </Button>
        )}
        {a?.status === 'paused' && <Button onClick={() => void resume()}>{t('software.resume')}</Button>}
      </Toolbar>
      <div className="page">
        {problem && (
          <p className="text-destructive" role="alert">
            {problem}
          </p>
        )}
        {!a && !problem && <Notice>{t('common.loading')}</Notice>}
        {a && (
          <>
            {a.status === 'paused' && (
              <p className="rounded-[var(--radius-control)] bg-hand/15 px-4 py-3 text-warning">
                {t('software.paused.why')}
              </p>
            )}
            <div className="flex flex-col items-start gap-3">
              <Badge tone={STATUS_TONE[a.status]}>{t(`software.status.${a.status}`)}</Badge>
              <Progress summary={a.summary} />
            </div>
            <TargetGroups
              targets={(a.targets ?? []).map((x) => ({
                ...x,
                note: (
                  <>
                    {x.code && <p>{codeText(x.code)}</p>}
                    {x.rebootRequired && <p className="font-medium text-warning">{t('software.reboot')}</p>}
                  </>
                ),
              }))}
            />
          </>
        )}
      </div>
      {cancelling && (
        <FormDialog
          title={t('software.cancel')}
          description={t('software.cancel.confirm')}
          submitLabel={t('software.cancel')}
          destructive
          onSubmit={async () => {
            await api.send('POST', `${base}/cancel`, {}, null);
            action.reload();
          }}
          onClose={() => setCancelling(false)}
        />
      )}
    </>
  );
}
