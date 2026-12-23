import { type Device, deviceSchema, type MeshNode, meshNodeSchema, roomSchema } from '@netschool/contracts';
import { Monitor, Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { z } from 'zod';
import { useApi } from '../api/api-context.tsx';
import { RequireRole } from '../auth/require-role.tsx';
import { useMe } from '../auth/session.tsx';
import { useRemoteViewer } from '../classroom/remote-panel.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Notice, Toolbar } from '../layout/toolbar.tsx';
import { isOn } from '../rooms/seat-map.tsx';
import { Badge, StatusDot } from '../ui/badge.tsx';
import { Button, buttonVariants } from '../ui/button.tsx';
import { DropdownMenuItem, DropdownMenuSeparator } from '../ui/dropdown-menu.tsx';
import { Field, Input, Select } from '../ui/input.tsx';
import { RowMenu } from '../ui/row-menu.tsx';
import { Segmented } from '../ui/segmented.tsx';
import { canManageSite, FormDialog, type Site, useAdminSites, useLoad } from './common.tsx';

const devicesSchema = z.object({ devices: z.array(deviceSchema) });
const roomsSchema = z.object({ rooms: z.array(roomSchema) });
const nodesSchema = z.object({ nodes: z.array(meshNodeSchema) });
type Room = z.infer<typeof roomSchema>;

export function DevicesPage() {
  return (
    <RequireRole anyOf={['school_admin', 'it_support']}>
      <DevicesPanel />
    </RequireRole>
  );
}

type Open = { kind: 'move' | 'bind' | 'unbind' | 'retire'; device: Device };
type Power = 'all' | 'on' | 'off';

function DevicesPanel() {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const me = useMe();
  const { sites, error: sitesError } = useAdminSites(['school_admin', 'it_support']);
  // Bino URL'da: tokenlar sahifasidan qaytganda tanlov saqlanadi.
  const [params, setParams] = useSearchParams();
  const [room, setRoom] = useState('all');
  const [power, setPower] = useState<Power>('all');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<Open | null>(null);
  // Viewer paneli sahifada bitta; tugmalar faqat maktab admini uchun (it_support'da device.manage yo'q).
  const viewer = useRemoteViewer();
  const site = sites?.find((s) => s.id === params.get('site')) ?? sites?.[0];
  const data = useLoad(site ? `devices:${site.id}` : null, async (signal) => {
    const [{ devices }, { rooms }] = await Promise.all([
      api.get(`/api/v1/sites/${site?.id}/devices`, devicesSchema, signal),
      api.get(`/api/v1/sites/${site?.id}/rooms`, roomsSchema, signal),
    ]);
    return { devices, rooms };
  });
  // it_support: faqat ro'yxat va tokenlar (device.manage yo'q).
  const manage = site ? canManageSite(me, site.id) : false;
  const all = data.data?.devices ?? [];
  const shown = all.filter(
    (d) =>
      (room === 'all' || (d.roomId ?? '') === room) &&
      (power === 'all' || isOn(d) === (power === 'on')) &&
      d.hostname.toLowerCase().includes(query.trim().toLowerCase()),
  );
  // Xona bo'yicha guruhlar; xonasizlar oxirida (ularga e'tibor kerak, lekin ro'yxatni bosib ketmasin).
  const groups = [
    ...(data.data?.rooms ?? []).map((r) => ({ id: r.id, name: r.name })),
    { id: null, name: t('devices.noRoom') },
  ]
    .map((g) => ({ ...g, devices: shown.filter((d) => d.roomId === g.id) }))
    .filter((g) => g.devices.length > 0);
  const problem = sitesError || data.error ? errorText(sitesError ?? data.error) : null;
  const close = () => setOpen(null);

  return (
    <>
      <Toolbar
        title={t('nav.devices')}
        subtitle={
          all.length > 0
            ? t('rooms.summary', { total: all.length, on: all.filter(isOn).length })
            : t('devices.subtitle')
        }
        below={
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative min-w-[min(100%,240px)] flex-1 md:max-w-80">
              <Search aria-hidden className="absolute top-3 left-3 size-4 text-muted-foreground" />
              <Input
                type="search"
                aria-label={t('devices.search')}
                placeholder={t('devices.search')}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="pl-9"
              />
            </label>
            {(sites?.length ?? 0) > 1 && (
              <Select
                aria-label={t('users.site')}
                value={site?.id ?? ''}
                onChange={(e) => {
                  setParams({ site: e.target.value });
                  setRoom('all');
                }}
              >
                {sites?.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </Select>
            )}
            <Select aria-label={t('devices.room')} value={room} onChange={(e) => setRoom(e.target.value)}>
              <option value="all">{t('devices.allRooms')}</option>
              {data.data?.rooms.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
              <option value="">{t('devices.noRoom')}</option>
            </Select>
            <Segmented<Power>
              label={t('devices.state')}
              value={power}
              onChange={setPower}
              options={[
                { value: 'all', label: t('common.all') },
                { value: 'on', label: t('devices.state.on') },
                { value: 'off', label: t('devices.state.off') },
              ]}
            />
          </div>
        }
      >
        {site && (
          <Link className={buttonVariants()} to={`/admin/devices/enrollments?site=${site.id}`}>
            <Plus />
            {t('devices.tokens')}
          </Link>
        )}
      </Toolbar>
      <div className="page">
        {problem && <Notice tone="error">{problem}</Notice>}
        {manage && site?.meshDomainId === null && (
          <p className="rounded-[var(--radius-control)] bg-hand/15 px-4 py-3 text-warning">
            {t('devices.bind.noDomain')}
          </p>
        )}
        {!data.data && !problem && <Notice>{t('common.loading')}</Notice>}
        {data.data && all.length === 0 && <Notice icon={<Monitor />}>{t('devices.empty')}</Notice>}
        {all.length > 0 && shown.length === 0 && (
          <Notice
            icon={<Search />}
            action={
              <Button
                variant="secondary"
                onClick={() => {
                  setQuery('');
                  setRoom('all');
                  setPower('all');
                }}
              >
                {t('common.clearFilters')}
              </Button>
            }
          >
            {t('common.notFound')}
          </Notice>
        )}
        {site &&
          groups.map((g) => (
            <section key={g.id ?? 'none'}>
              <div className="mb-2.5 flex items-baseline gap-3">
                <h2 className="text-lg font-semibold">{g.name}</h2>
                <span className="tabular text-sm text-muted-foreground">
                  {t('rooms.on', { on: g.devices.filter(isOn).length, total: g.devices.length })}
                </span>
              </div>
              <ul className="group-box">
                {g.devices.map((d) => (
                  <li key={d.id} className="group-row flex-wrap gap-y-1">
                    <StatusDot tone={isOn(d) ? 'success' : 'neutral'} />
                    <span className="min-w-0 flex-1 truncate font-medium md:w-52 md:flex-none">{d.hostname}</span>
                    <span className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground max-md:order-last max-md:w-full max-md:pl-5 md:flex-1">
                      <span className="md:w-24">{t(`presence.${d.companion.presence}`)}</span>
                      {d.agent !== 'online' && <Badge tone="warning">{t(`agent.${d.agent}`)}</Badge>}
                      {d.helperVersion && (
                        <span className="tabular">{t('devices.helper', { version: d.helperVersion })}</span>
                      )}
                    </span>
                    {manage && (
                      <span className="flex items-center gap-1">
                        {d.agent === 'unbound' ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={site.meshDomainId === null}
                            aria-label={t('devices.bind', { name: d.hostname })}
                            onClick={() => setOpen({ kind: 'bind', device: d })}
                          >
                            {t('devices.act.bind')}
                          </Button>
                        ) : (
                          viewer.actions(d.id, null, d.hostname)
                        )}
                        <RowMenu name={d.hostname}>
                          <DropdownMenuItem onSelect={() => setOpen({ kind: 'move', device: d })}>
                            {t('devices.act.move')}
                          </DropdownMenuItem>
                          {d.agent !== 'unbound' && (
                            <DropdownMenuItem onSelect={() => setOpen({ kind: 'unbind', device: d })}>
                              {t('devices.act.unbind')}
                            </DropdownMenuItem>
                          )}
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            className="text-destructive"
                            onSelect={() => setOpen({ kind: 'retire', device: d })}
                          >
                            {t('devices.act.retire')}
                          </DropdownMenuItem>
                        </RowMenu>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ))}
      </div>

      {viewer.panel}
      {open?.kind === 'move' && (
        <MoveDialog device={open.device} rooms={data.data?.rooms ?? []} onDone={data.reload} onClose={close} />
      )}
      {open?.kind === 'bind' && site && (
        <BindDialog site={site} device={open.device} onDone={data.reload} onClose={close} />
      )}
      {(open?.kind === 'unbind' || open?.kind === 'retire') && (
        <FormDialog
          title={t(open.kind === 'unbind' ? 'devices.unbind' : 'devices.retire', { name: open.device.hostname })}
          description={t(open.kind === 'unbind' ? 'devices.unbind.confirm' : 'devices.retire.confirm')}
          submitLabel={t('common.confirm')}
          destructive
          onSubmit={async () => {
            const suffix = open.kind === 'unbind' ? '/mesh-binding' : '';
            await api.send('DELETE', `/api/v1/devices/${open.device.id}${suffix}`, undefined, null);
            data.reload();
          }}
          onClose={close}
        />
      )}
    </>
  );
}

function MoveDialog(props: { device: Device; rooms: Room[]; onDone: () => void; onClose: () => void }) {
  const api = useApi();
  const t = useT();
  const [roomId, setRoomId] = useState(props.device.roomId ?? '');
  return (
    <FormDialog
      title={t('devices.move', { name: props.device.hostname })}
      submitLabel={t('common.save')}
      onSubmit={async () => {
        await api.send('PUT', `/api/v1/devices/${props.device.id}/room`, { roomId: roomId || null }, null);
        props.onDone();
      }}
      onClose={props.onClose}
    >
      <Field label={t('devices.room')}>
        <Select value={roomId} onChange={(e) => setRoomId(e.target.value)}>
          <option value="">{t('devices.noRoom')}</option>
          {props.rooms.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </Select>
      </Field>
    </FormDialog>
  );
}

// Avtomatik bog'lash yo'q (spec §6): nomi mos node yuqorida taklif qilinadi, admin tasdiqlaydi.
function BindDialog(props: { site: Site; device: Device; onDone: () => void; onClose: () => void }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const host = props.device.hostname.toLowerCase();
  const matches = (n: MeshNode) => (n.hostname ?? n.name).toLowerCase() === host;
  const rank = (n: MeshNode) => (n.boundDeviceId ? 2 : matches(n) ? 0 : 1);
  const nodes = useLoad(`nodes:${props.site.id}`, async (signal) =>
    (await api.get(`/api/v1/sites/${props.site.id}/mesh-nodes`, nodesSchema, signal)).nodes.toSorted(
      (a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name),
    ),
  );
  const [choice, setChoice] = useState('');
  const selected = choice || (nodes.data?.find((n) => !n.boundDeviceId)?.meshNodeId ?? '');
  return (
    <FormDialog
      title={t('devices.bind', { name: props.device.hostname })}
      submitLabel={t('common.confirm')}
      disabled={!selected}
      onSubmit={async () => {
        await api.send('PUT', `/api/v1/devices/${props.device.id}/mesh-binding`, { meshNodeId: selected }, null);
        props.onDone();
      }}
      onClose={props.onClose}
    >
      {nodes.error ? <Notice tone="error">{errorText(nodes.error)}</Notice> : null}
      {nodes.data?.length === 0 && <Notice>{t('devices.bind.none')}</Notice>}
      {nodes.data && nodes.data.length > 0 && (
        <Field label={t('devices.bind.node')}>
          <Select value={selected} onChange={(e) => setChoice(e.target.value)}>
            {nodes.data.map((n) => (
              <option key={n.meshNodeId} value={n.meshNodeId} disabled={n.boundDeviceId !== null}>
                {n.name}
                {n.boundDeviceId ? ` (${t('devices.bind.bound')})` : matches(n) ? ` (${t('devices.bind.match')})` : ''}
              </option>
            ))}
          </Select>
        </Field>
      )}
    </FormDialog>
  );
}
