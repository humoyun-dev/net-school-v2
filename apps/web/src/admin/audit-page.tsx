import { type AuditEvent, auditEventSchema, deviceSchema, roomSchema, userSchema } from '@netschool/contracts';
import { ChevronDown, History, Search } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { z } from 'zod';
import { useApi } from '../api/api-context.tsx';
import { RequireRole } from '../auth/require-role.tsx';
import { useErrorText, useI18n, useT } from '../i18n/i18n.tsx';
import { type StringKey, strings } from '../i18n/strings.ts';
import { Notice, Toolbar } from '../layout/toolbar.tsx';
import { hhmm } from '../policies/hhmm.ts';
import { scopeText } from '../power/scope-text.ts';
import { Badge } from '../ui/badge.tsx';
import { Button } from '../ui/button.tsx';
import { cn } from '../ui/cn.ts';
import { Field, Select } from '../ui/input.tsx';
import { useWhen } from '../ui/when.tsx';
import { useAdminSites, useLoad } from './common.tsx';

const pageSchema = z.object({ events: z.array(auditEventSchema), nextCursor: z.string().nullable() });
const usersSchema = z.object({ users: z.array(userSchema) });
const roomsSchema = z.object({ rooms: z.array(roomSchema) });
const devicesSchema = z.object({ devices: z.array(deviceSchema) });
// `details` shakli shartnomada yo'q: har maydon alohida tekshiriladi, mos kelmagani tashlab ketiladi.
const text = z.string().optional().catch(undefined);
const detailsSchema = z.object({
  type: text,
  name: text,
  version: text,
  deviceId: text,
  roomId: text,
  scope: z
    .object({
      kind: z.enum(['organization', 'sites', 'rooms', 'devices']),
      ids: z.array(z.string()).default([]),
      count: z.number().default(0),
    })
    .optional()
    .catch(undefined),
});

// Hub yozadigan amal guruhlari (`<guruh>.<amal>`).
const GROUPS = [
  'user',
  'role',
  'auth',
  'site',
  'room',
  'enrollment',
  'device',
  'lesson',
  'command',
  'power',
  'policy',
  'account',
  'software',
  'remote_session',
  'recording',
  'campus',
  'mesh',
  'hub',
] as const;

export function AuditPage() {
  return (
    <RequireRole anyOf={['school_admin']}>
      <AuditPanel />
    </RequireRole>
  );
}

function AuditPanel() {
  const api = useApi();
  const { t } = useI18n();
  const { sites, orgWide } = useAdminSites(['school_admin']);
  const [filter, setFilter] = useState('');
  const [actor, setActor] = useState('');
  const [group, setGroup] = useState('');
  const siteId = filter || (orgWide ? '' : (sites?.[0]?.id ?? null));
  // Aktyor ro'yxati va obyekt nomlari: tanlangan ko'lamdagi foydalanuvchilar, xonalar va kompyuterlar.
  const objects = useLoad(siteId === null || !sites ? null : `names:${siteId}`, async (signal) => {
    const scope = siteId ? sites?.filter((s) => s.id === siteId) : sites;
    const [{ users }, rooms, devices] = await Promise.all([
      api.get(`/api/v1/users${siteId ? `?siteId=${siteId}` : ''}`, usersSchema, signal),
      Promise.all((scope ?? []).map((s) => api.get(`/api/v1/sites/${s.id}/rooms`, roomsSchema, signal))),
      Promise.all((scope ?? []).map((s) => api.get(`/api/v1/sites/${s.id}/devices`, devicesSchema, signal))),
    ]);
    return { users, rooms: rooms.flatMap((r) => r.rooms), devices: devices.flatMap((d) => d.devices) };
  });
  const query = new URLSearchParams();
  if (siteId) query.set('siteId', siteId);
  if (actor) query.set('actorUserId', actor);
  // "Tokenlar" guruhiga ChromeOS tokenlari ham kiradi.
  if (group) query.set('action', group === 'enrollment' ? 'enrollment.*,chromeos_token.*' : `${group}.*`);
  // `*` va `,` URL'da ruxsatli belgi: o'qilishi oson qolsin.
  const search = query.toString().replaceAll('%2A', '*').replaceAll('%2C', ',');

  const names = new Map([
    ...(sites ?? []).map((s) => [s.id, s.name] as const),
    ...(objects.data?.rooms ?? []).map((r) => [r.id, r.name] as const),
    ...(objects.data?.devices ?? []).map((d) => [d.id, d.hostname] as const),
    ...(objects.data?.users ?? []).map((u) => [u.id, u.displayName] as const),
  ]);

  return (
    <>
      <Toolbar
        title={t('nav.audit')}
        subtitle={t('audit.subtitle')}
        below={
          <div className="grid grid-cols-2 gap-3 md:flex">
            <Field label={t('users.site')} className="min-w-0 md:w-52">
              <Select
                className="w-full"
                value={siteId ?? ''}
                onChange={(e) => {
                  setFilter(e.target.value);
                  setActor('');
                }}
              >
                {orgWide && <option value="">{t('common.all')}</option>}
                {sites?.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={t('audit.actor')} className="min-w-0 md:w-52">
              <Select className="w-full" value={actor} onChange={(e) => setActor(e.target.value)}>
                <option value="">{t('common.all')}</option>
                {objects.data?.users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.displayName}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={t('audit.group')} className="min-w-0 max-md:col-span-2 md:w-60">
              <Select className="w-full" value={group} onChange={(e) => setGroup(e.target.value)}>
                <option value="">{t('common.all')}</option>
                {GROUPS.map((g) => (
                  <option key={g} value={g}>
                    {t(`audit.group.${g}`)}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        }
      />
      {siteId !== null && sites && (
        <Journal
          key={search}
          search={search}
          names={names}
          empty={
            filter || actor || group ? (
              <Notice
                icon={<Search />}
                action={
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setFilter('');
                      setActor('');
                      setGroup('');
                    }}
                  >
                    {t('common.clearFilters')}
                  </Button>
                }
              >
                {t('common.notFound')}
              </Notice>
            ) : (
              <Notice icon={<History />}>{t('audit.none')}</Notice>
            )
          }
        />
      )}
    </>
  );
}

function Journal(props: { search: string; names: Map<string, string>; empty: ReactNode }) {
  const api = useApi();
  const { t } = useI18n();
  const errorText = useErrorText();
  const when = useWhen();
  // Keyingi sahifalar birinchi sahifaga qo'shiladi; filtr o'zgarsa komponent qayta yaratiladi (key).
  const [more, setMore] = useState<{ events: AuditEvent[]; nextCursor: string | null } | null>(null);
  const [failed, setFailed] = useState<unknown>(null);
  const [open, setOpen] = useState<string | null>(null);
  const url = (before?: string) => {
    const parts = [props.search, before ? `before=${encodeURIComponent(before)}` : ''].filter(Boolean).join('&');
    return `/api/v1/audit-events${parts ? `?${parts}` : ''}`;
  };
  const first = useLoad(url(), (signal) => api.get(url(), pageSchema, signal));
  const events = [...(first.data?.events ?? []), ...(more?.events ?? [])];
  const next = more ? more.nextCursor : (first.data?.nextCursor ?? null);
  const loadMore = async () => {
    if (!next) return;
    setFailed(null);
    try {
      const page = await api.get(url(next), pageSchema);
      setMore((m) => ({ events: [...(m?.events ?? []), ...page.events], nextCursor: page.nextCursor }));
    } catch (err) {
      setFailed(err);
    }
  };

  const known = (key: string) => (key in strings.uz ? (key as StringKey) : undefined);
  const what = (e: AuditEvent) => {
    const group = e.action.split('.')[0];
    // Rad etilganda amal bajarilmagan (kod — so'ralgan ruxsat nomi): "Xona yaratildi" deyilmaydi.
    const area = known(`audit.group.${group}`);
    if (e.result === 'denied' && area) return t('audit.denied', { area: t(area) });
    const variant = e.result === 'failed' ? '_failed' : e.details.enabled === false ? '_off' : '';
    const key = known(`audit.a.${e.action}${variant}`) ?? known(`audit.a.${e.action}`);
    if (!key) return e.action;
    const { type } = detailsSchema.parse(e.details);
    const typeKey = known(`power.type.${type}`) ?? known(`cmd.type.${type}`);
    return t(key, { type: typeKey ? t(typeKey) : (type ?? '') });
  };
  // Nima ustida: nomi ma'lum bo'lsa — nomi, bo'lmasa qaysi bino. Xom id faqat tafsilotda.
  const target = (e: AuditEvent) => {
    const name = (id: string | null | undefined) => (id ? props.names.get(id) : undefined);
    const d = detailsSchema.parse(e.details);
    const own = [e.targetId === e.actorUserId ? undefined : name(e.targetId), name(d.roomId)].filter(Boolean);
    if (own.length > 0) return own.join(', ');
    if (d.name) return [d.name, d.version].filter(Boolean).join(' ');
    const device = name(d.deviceId);
    if (device) return device;
    // Amal yakuni yozuvida ko'lam yo'q; u shu amalning so'rov yozuvida. Faqat *_action: boshqa turlarda targetId id emas.
    const scope =
      d.scope ??
      events
        .filter((x) => e.targetType?.endsWith('_action') && x.targetId === e.targetId)
        .map((x) => detailsSchema.parse(x.details).scope)
        .find(Boolean);
    if (scope) return scopeText(t, scope.kind, scope.ids.map(name), scope.count);
    return name(e.siteId) ?? '';
  };

  const days: { day: string; events: AuditEvent[] }[] = [];
  for (const e of events) {
    // useWhen oxiri doim ", HH:MM" — kun nomi undan oldingi qism.
    const day = when(e.at).slice(0, -', 00:00'.length);
    if (days.at(-1)?.day !== day) days.push({ day, events: [] });
    days.at(-1)?.events.push(e);
  }
  const error = failed ?? first.error;

  return (
    <div className="page">
      {!first.data && !error && <Notice>{t('common.loading')}</Notice>}
      {first.data && events.length === 0 && props.empty}
      {days.map((g) => (
        <section key={g.day}>
          <h2 className="mb-2.5 text-lg font-semibold">{g.day}</h2>
          <ul className="group-box overflow-hidden">
            {g.events.map((e) => (
              <li key={e.id} className="border-separator [&+&]:border-t">
                <button
                  type="button"
                  aria-expanded={open === e.id}
                  className="flex w-full items-center gap-4 px-4 py-3 text-left outline-offset-[-2px] hover:bg-hover"
                  onClick={() => setOpen(open === e.id ? null : e.id)}
                >
                  <time dateTime={e.at} className="tabular shrink-0 text-sm text-muted-foreground max-md:self-start">
                    {hhmm(e.at)}
                  </time>
                  <span className="grid min-w-0 flex-1 gap-x-4 md:grid-cols-[minmax(0,3fr)_minmax(0,5fr)_minmax(0,4fr)] md:items-center">
                    <span className="truncate max-md:order-1 max-md:text-sm max-md:text-muted-foreground">
                      {e.actorName ?? t('audit.system')}
                    </span>
                    <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-medium">
                      {what(e)}
                      {(e.result === 'denied' || e.result === 'failed') && (
                        <Badge tone="danger">{t(`audit.result.${e.result}`)}</Badge>
                      )}
                    </span>
                    <span className="truncate text-muted-foreground max-md:order-2 max-md:text-sm">{target(e)}</span>
                  </span>
                  <ChevronDown
                    aria-hidden
                    className={cn('size-5 shrink-0 text-muted-foreground/70', open === e.id && 'rotate-180')}
                  />
                </button>
                {open === e.id && <Details event={e} />}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {error ? <Notice tone="error">{errorText(error)}</Notice> : null}
      {next && (
        <Button variant="secondary" className="self-center" onClick={() => void loadMore()}>
          {t('audit.more')}
        </Button>
      )}
    </div>
  );
}

// Xom yozuv: qo'llab-quvvatlash so'raganda kerak bo'ladigan kodlar.
function Details({ event: e }: { event: AuditEvent }) {
  const t = useT();
  const rows = [
    [t('audit.time'), new Date(e.at).toLocaleString()],
    [t('audit.action'), e.action],
    [t('audit.target'), [e.targetType, e.targetId].filter(Boolean).join(' ')],
    [t('audit.correlation'), e.correlationId],
  ].filter(([, value]) => value);
  return (
    <div className="border-t border-separator bg-window px-4 py-3 text-sm">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-1">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="break-words">{value}</dd>
          </div>
        ))}
      </dl>
      {Object.keys(e.details).length > 0 && (
        <pre className="mt-3 whitespace-pre-wrap break-words text-xs">{JSON.stringify(e.details, null, 2)}</pre>
      )}
    </div>
  );
}
