import {
  type CampusAuditEvent,
  type CampusHub,
  type CampusPairing,
  type CampusSnapshot,
  campusAuditPageSchema,
  campusHubDetailSchema,
  campusHubSchema,
  campusPairingSchema,
} from '@netschool/contracts';
import { ChevronLeft, ChevronRight, Network, Plus } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { z } from 'zod';
import { useApi } from '../api/api-context.tsx';
import { isOrgAdmin, useMe } from '../auth/session.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { type StringKey, strings } from '../i18n/strings.ts';
import { Notice, Toolbar } from '../layout/toolbar.tsx';
import { Badge, StatusDot } from '../ui/badge.tsx';
import { Button } from '../ui/button.tsx';
import { cn } from '../ui/cn.ts';
import { DropdownMenuItem } from '../ui/dropdown-menu.tsx';
import { Field, Input } from '../ui/input.tsx';
import { RowMenu } from '../ui/row-menu.tsx';
import { Section } from '../ui/section.tsx';
import { Segmented } from '../ui/segmented.tsx';
import { useWhen, When } from '../ui/when.tsx';
import { CampusActions } from './campus-actions.tsx';
import { FormDialog, useLoad } from './common.tsx';
import { CopyButton, SecretOnce } from './secret-once.tsx';

const hubsSchema = z.array(campusHubSchema);
const AUDIT_LIMIT = 50;

// Faqat butun tashkilot IT admini (UI darajasida; server baribir 403 beradi).
export function CampusesPage() {
  const me = useMe();
  const t = useT();
  if (!isOrgAdmin(me)) return <Notice>{t('common.forbidden')}</Notice>;
  return <CampusesPanel />;
}

const statusOf = (h: CampusHub) =>
  h.revokedAt ? 'revoked' : !h.claimedAt ? 'pending' : h.stale ? 'stale' : ('fresh' as const);
const STATUS_TONE = { revoked: 'neutral', pending: 'info', stale: 'warning', fresh: 'success' } as const;
const DOT_TONE = { revoked: 'neutral', pending: 'neutral', stale: 'warning', fresh: 'success' } as const;

function CampusesPanel() {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const when = useWhen();
  const hubs = useLoad('campus-hubs', (signal) => api.get('/api/v1/campus-hubs', hubsSchema, signal));
  // Ochilgan kampus URL'da: brauzerning "orqaga" tugmasi ro'yxatga qaytaradi.
  const [params] = useSearchParams();
  const selected = hubs.data?.find((h) => h.id === params.get('campus'));
  const [dialog, setDialog] = useState<'add' | CampusHub | null>(null);
  const [issued, setIssued] = useState<CampusPairing | null>(null);
  const add = (
    <Button onClick={() => setDialog('add')}>
      <Plus />
      {t('campuses.add')}
    </Button>
  );

  if (selected) return <CampusDetail key={selected.id} hub={selected} />;
  return (
    <>
      <Toolbar title={t('nav.campuses')} subtitle={t('campuses.subtitle')}>
        {hubs.data?.length !== 0 && add}
      </Toolbar>
      <div className="page">
        {hubs.error ? <Notice tone="error">{errorText(hubs.error)}</Notice> : null}
        {!hubs.data && !hubs.error && <Notice>{t('common.loading')}</Notice>}
        {hubs.data?.length === 0 && (
          <Notice icon={<Network />} action={add}>
            {t('campuses.empty')}
          </Notice>
        )}
        {hubs.data && hubs.data.length > 0 && (
          <ul aria-label={t('nav.campuses')} className="group-box overflow-hidden">
            {hubs.data.map((h) => (
              <CampusRow key={h.id} hub={h} onRevoke={() => setDialog(h)} />
            ))}
          </ul>
        )}
      </div>
      {dialog === 'add' && (
        <PairingDialog
          onIssued={(pairing) => {
            setIssued(pairing);
            hubs.reload();
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog && dialog !== 'add' && (
        <FormDialog
          title={t('campuses.revoke', { name: dialog.name })}
          description={t('campuses.revoke.confirm')}
          submitLabel={t('campuses.revoke.short')}
          destructive
          onSubmit={async () => {
            await api.send('POST', `/api/v1/campus-hubs/${dialog.id}/revoke`, undefined, null);
            hubs.reload();
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {issued && (
        <SecretOnce
          title={t('campuses.token.title', { name: issued.name })}
          hint={t('campuses.token.hint', { time: when(issued.expiresAt) })}
          onClose={() => setIssued(null)}
        >
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 break-all text-sm select-all">{issued.token}</code>
            <CopyButton text={issued.token} />
          </div>
        </SecretOnce>
      )}
    </>
  );
}

// Butun qator bosiladi (havola ustini yopib turadi); "⋯" menyusi uning ustida.
function CampusRow({ hub, onRevoke }: { hub: CampusHub; onRevoke: () => void }) {
  const t = useT();
  const status = statusOf(hub);
  const failed = hub.policyFailed > 0;
  return (
    <li className="group-row relative flex-wrap gap-y-1.5 py-3.5 transition-colors hover:bg-hover has-[a:focus-visible]:outline-2 has-[a:focus-visible]:-outline-offset-2 has-[a:focus-visible]:outline-primary">
      <StatusDot tone={failed && status === 'fresh' ? 'warning' : DOT_TONE[status]} />
      <Link
        to={`?campus=${hub.id}`}
        className="min-w-0 flex-1 font-medium break-words outline-none after:absolute after:inset-0"
      >
        {hub.name}
      </Link>
      <span className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5 text-sm text-muted-foreground max-xl:order-last max-xl:w-full max-xl:pl-5 xl:w-[41rem]">
        <span className="xl:w-56">
          {status !== 'fresh' ? (
            <Badge tone={STATUS_TONE[status]}>{t(`campuses.${status}`)}</Badge>
          ) : failed ? (
            <Badge tone="warning">{t('campuses.failed', { n: hub.policyFailed })}</Badge>
          ) : (
            t('campuses.fresh')
          )}
        </span>
        {status !== 'pending' && (
          <>
            <span className="tabular xl:w-40">
              <ComputerCount total={hub.devices.total} on={status === 'fresh' ? hub.devices.online : null} />
            </span>
            <LastContact hub={hub} />
          </>
        )}
      </span>
      <span className="relative w-8">
        {!hub.revokedAt && (
          <RowMenu name={hub.name}>
            <DropdownMenuItem className="text-destructive" onSelect={onRevoke}>
              {t('campuses.revoke.short')}
            </DropdownMenuItem>
          </RowMenu>
        )}
      </span>
      <ChevronRight aria-hidden className="size-5 text-muted-foreground" />
    </li>
  );
}

function LastContact({ hub }: { hub: CampusHub }) {
  const t = useT();
  return (
    <span>
      {t('campuses.lastContact')}: {hub.lastSyncAt ? <When at={hub.lastSyncAt} /> : t('campuses.never')}
    </span>
  );
}

// Aloqa yo'q kampusda oxirgi "yoniq" soni hozirgi holat emas (on === null): faqat jami son.
function ComputerCount({ total, on }: { total: number; on: number | null }) {
  const t = useT();
  if (total === 0) return t('rooms.noDevices');
  return on === null ? t('campuses.total', { n: total }) : t('rooms.on', { on, total });
}

function PairingDialog(props: { onIssued: (pairing: CampusPairing) => void; onClose: () => void }) {
  const api = useApi();
  const t = useT();
  const [name, setName] = useState('');
  return (
    <FormDialog
      title={t('campuses.add')}
      description={t('campuses.add.hint')}
      submitLabel={t('campuses.add.submit')}
      quiet
      disabled={name.trim() === ''}
      onSubmit={async () => {
        props.onIssued(
          await api.send('POST', '/api/v1/campus-hubs/pairings', { name: name.trim() }, campusPairingSchema),
        );
      }}
      onClose={props.onClose}
    >
      <Field label={t('campuses.name')}>
        <Input value={name} maxLength={100} autoFocus onChange={(e) => setName(e.target.value)} />
      </Field>
    </FormDialog>
  );
}

type Tab = 'state' | 'actions' | 'history';

function CampusDetail({ hub }: { hub: CampusHub }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const when = useWhen();
  const [tab, setTab] = useState<Tab>('state');
  const detail = useLoad(hub.id, (signal) => api.get(`/api/v1/campus-hubs/${hub.id}`, campusHubDetailSchema, signal));
  const current = detail.data ?? hub;
  const snapshot = detail.data?.snapshot;
  const blocked = current.revokedAt ? 'revoked' : current.stale ? 'stale' : null;

  return (
    <>
      <Toolbar
        title={hub.name}
        subtitle={
          <>
            {t(`campuses.${statusOf(current)}`)}. <LastContact hub={current} />
          </>
        }
        leading={
          <Button asChild variant="ghost" size="icon" aria-label={t('campuses.back')} className="-ml-2">
            <Link to="?" title={t('campuses.back')}>
              <ChevronLeft />
            </Link>
          </Button>
        }
        below={
          <Segmented<Tab>
            label={hub.name}
            value={tab}
            onChange={setTab}
            options={[
              { value: 'state', label: t('campuses.tab.state') },
              { value: 'actions', label: t('campuses.actions') },
              { value: 'history', label: t('campuses.audit') },
            ]}
          />
        }
      />
      {tab === 'history' ? (
        <AuditHistory hubId={hub.id} />
      ) : !detail.data ? (
        <Notice tone={detail.error ? 'error' : 'muted'}>
          {detail.error ? errorText(detail.error) : t('common.loading')}
        </Notice>
      ) : !snapshot ? (
        <Notice icon={<Network />}>{t('campuses.noSnapshot')}</Notice>
      ) : tab === 'actions' ? (
        <CampusActions hub={hub} snapshot={snapshot} blocked={blocked} />
      ) : (
        <div className="page">
          {blocked && (
            <p className="rounded-[var(--radius-control)] bg-hand/15 px-4 py-3 text-warning">
              {t(blocked === 'stale' ? 'campuses.asOf' : 'campuses.asOfRevoked', {
                time: when(detail.data.snapshotAt ?? snapshot.takenAt),
              })}
            </p>
          )}
          <dl className="group-box grid grid-cols-2 gap-x-6 gap-y-4 p-5 sm:grid-cols-3">
            <Fact label={t('campuses.computers')}>
              <ComputerCount total={detail.data.devices.total} on={blocked ? null : detail.data.devices.online} />
            </Fact>
            <Fact label={t('campuses.lessons')}>
              {blocked
                ? t('campuses.dev.unknown')
                : snapshot.activeLessons > 0
                  ? t('campuses.lessons.n', { n: snapshot.activeLessons })
                  : t('campuses.lessons.none')}
            </Fact>
            <Fact label={t('campuses.hubVersion')}>{snapshot.hubVersion}</Fact>
          </dl>
          <SnapshotSites snapshot={snapshot} live={!blocked} />
        </div>
      )}
    </>
  );
}

function Fact(props: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-sm text-muted-foreground">{props.label}</dt>
      <dd className="tabular font-medium break-words">{props.children}</dd>
    </div>
  );
}

type SnapshotDevice = CampusSnapshot['devices'][number];

function SnapshotSites({ snapshot, live }: { snapshot: CampusSnapshot; live: boolean }) {
  const t = useT();
  if (snapshot.sites.length === 0) return <Notice>{t('campuses.noSites')}</Notice>;
  return snapshot.sites.map((site) => {
    const devices = snapshot.devices.filter((d) => d.siteId === site.id);
    const rooms = snapshot.rooms.filter((r) => r.siteId === site.id);
    const loose = devices.filter((d) => d.roomId === null);
    return (
      <Section key={site.id} title={site.name}>
        {rooms.map((r) => (
          <RoomDevices key={r.id} name={r.name} devices={devices.filter((d) => d.roomId === r.id)} live={live} />
        ))}
        {(loose.length > 0 || rooms.length === 0) && (
          <RoomDevices name={t('campuses.noRoom')} devices={loose} live={live} />
        )}
      </Section>
    );
  });
}

// Xona bir qatorda (xona xaritasi va soni bilan); bosilsa kompyuterlari ochiladi.
function RoomDevices(props: { name: string; devices: SnapshotDevice[]; live: boolean }) {
  const t = useT();
  const { devices, live } = props;
  const failed = devices.reduce((sum, d) => sum + (d.policy?.failed ?? 0), 0);
  if (devices.length === 0)
    return (
      <p className="group-row flex-wrap border-separator not-first:border-t pl-12">
        <span className="min-w-0 flex-1 truncate font-medium">{props.name}</span>
        <span className="text-sm text-muted-foreground">{t('rooms.noDevices')}</span>
      </p>
    );
  return (
    <details className="group overflow-hidden border-separator not-first:border-t first:rounded-t-[13px] last:rounded-b-[13px]">
      <summary className="group-row list-none flex-wrap gap-y-1.5 hover:bg-hover [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden className="size-5 text-muted-foreground transition-transform group-open:rotate-90" />
        <span className="min-w-0 flex-1 truncate font-medium xl:w-44 xl:flex-none">{props.name}</span>
        <span aria-hidden className="flex flex-wrap gap-x-1.5 gap-y-2 max-xl:hidden xl:flex-1">
          {live &&
            devices.map((d) => <span key={d.id} title={d.hostname} className={cn('seat', d.online && 'seat-on')} />)}
        </span>
        <span className="tabular flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground max-md:w-full max-md:pl-8">
          {failed > 0 && <Badge tone="warning">{t('campuses.failed', { n: failed })}</Badge>}
          <ComputerCount total={devices.length} on={live ? devices.filter((d) => d.online).length : null} />
        </span>
      </summary>
      <ul aria-label={props.name} className="border-t border-separator bg-window">
        {devices.map((d) => (
          <DeviceRow key={d.id} device={d} live={live} />
        ))}
      </ul>
    </details>
  );
}

// Aloqa yo'q kampusda oxirgi holatdagi "yoniq" hozirgisi emas: "holati noma'lum".
function DeviceRow({ device: d, live }: { device: SnapshotDevice; live: boolean }) {
  const t = useT();
  const state = !live
    ? 'campuses.dev.unknown'
    : d.online
      ? 'presence.online'
      : d.lastSeenAt
        ? 'presence.stale'
        : 'presence.never';
  return (
    <li className="group-row min-h-12 flex-wrap gap-y-1 md:pl-12">
      <StatusDot tone={live && d.online ? 'success' : 'neutral'} />
      <span className="min-w-0 flex-1 truncate font-medium xl:w-52 xl:flex-none">{d.hostname}</span>
      <span className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-1 text-sm text-muted-foreground max-xl:w-full max-xl:pl-5 xl:flex-1">
        <span className="xl:w-40">{t(state)}</span>
        <span className="max-xl:empty:hidden xl:w-32">{d.os}</span>
        <span className="tabular max-xl:empty:hidden xl:w-28">
          {d.helperVersion && t('devices.helper', { version: d.helperVersion })}
        </span>
        {!(live && d.online) && d.lastSeenAt && (
          <span>
            {t('campuses.lastContact')}: <When at={d.lastSeenAt} />
          </span>
        )}
        {d.policy && d.policy.failed > 0 && (
          <Badge tone="warning">{t('campuses.failed', { n: d.policy.failed })}</Badge>
        )}
        {d.policy && d.policy.pending > 0 && <span>{t('campuses.dev.pending', { n: d.policy.pending })}</span>}
        {d.policy && d.policy.unsupported > 0 && (
          <span>{t('campuses.dev.unsupported', { n: d.policy.unsupported })}</span>
        )}
      </span>
    </li>
  );
}

function AuditHistory({ hubId }: { hubId: string }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const url = (before?: { at: string; id: string }) =>
    `/api/v1/campus-hubs/${hubId}/audit?limit=${AUDIT_LIMIT}${before ? `&before=${encodeURIComponent(before.at)},${before.id}` : ''}`;
  const first = useLoad(hubId, (signal) => api.get(url(), campusAuditPageSchema, signal));
  // Eski sahifalar birinchi sahifaga qo'shiladi; birinchi sahifa o'zgarsa (qayta yuklash) tozalanadi.
  const [more, setMore] = useState<z.infer<typeof campusAuditPageSchema> | null>(null);
  const [failed, setFailed] = useState<unknown>(null);
  const events = [...(first.data?.events ?? []), ...(more?.events ?? [])];
  const next = more ? more.next : (first.data?.next ?? null);
  const loadMore = async () => {
    if (!next) return;
    setFailed(null);
    try {
      const page = await api.get(url(next), campusAuditPageSchema);
      setMore((m) => ({ events: [...(m?.events ?? []), ...page.events], next: page.next }));
    } catch (err) {
      setFailed(err);
    }
  };
  // Kampus foydalanuvchisi markazda yo'q: ismi faqat `details`da bo'lsa ma'lum.
  const actor = (e: CampusAuditEvent) => {
    const name = e.details.actorName ?? e.details.displayName;
    if (typeof name === 'string' && name) return name;
    return t(e.actorUserId ? 'campuses.audit.actor' : 'audit.system');
  };
  const known = (key: string) => (key in strings.uz ? (key as StringKey) : undefined);
  // "Amallar tarixi" sahifasidagi iboralar. Yangi versiyadagi kampus markaz hali bilmaydigan amalni yuborishi mumkin:
  // unda kodi ko'rinadi.
  const what = (e: CampusAuditEvent) => {
    const area = known(`audit.group.${e.action.split('.')[0]}`);
    if (e.result === 'denied' && area) return t('audit.denied', { area: t(area) });
    const suffix = e.result === 'failed' ? '_failed' : e.details.enabled === false ? '_off' : '';
    const key = known(`audit.a.${e.action}${suffix}`) ?? known(`audit.a.${e.action}`);
    if (!key) return e.action;
    const type = String(e.details.type ?? '');
    const typeKey = known(`power.type.${type}`) ?? known(`cmd.type.${type}`);
    return t(key, { type: typeKey ? t(typeKey) : type });
  };
  const error = failed ?? first.error;

  return (
    <div className="page">
      {error ? <Notice tone="error">{errorText(error)}</Notice> : null}
      {!first.data && !error && <Notice>{t('common.loading')}</Notice>}
      {first.data && events.length === 0 && <Notice>{t('audit.empty')}</Notice>}
      {events.length > 0 && (
        <ul aria-label={t('campuses.audit')} className="group-box">
          {events.map((e) => (
            <li key={e.id} className="group-row flex-wrap gap-y-1">
              <span className="min-w-0 flex-1 basis-full font-medium break-words sm:basis-60">{what(e)}</span>
              {(e.result === 'denied' || e.result === 'failed') && (
                <Badge tone="danger">{t(`audit.result.${e.result}`)}</Badge>
              )}
              <span className="min-w-0 truncate text-sm text-muted-foreground md:w-56">{actor(e)}</span>
              <When at={e.at} className="max-sm:ml-auto md:w-32 md:text-right" />
            </li>
          ))}
        </ul>
      )}
      {next && (
        <Button variant="secondary" className="self-start" onClick={() => void loadMore()}>
          {t('audit.more')}
        </Button>
      )}
    </div>
  );
}
