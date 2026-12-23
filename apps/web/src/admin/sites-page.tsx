import { roomSchema, roomTeacherSchema, siteSchema, userSchema } from '@netschool/contracts';
import { Building2, DoorOpen, Plus, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { z } from 'zod';
import { useApi } from '../api/api-context.tsx';
import { RequireRole } from '../auth/require-role.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Notice, Toolbar } from '../layout/toolbar.tsx';
import { Badge } from '../ui/badge.tsx';
import { Button, buttonVariants } from '../ui/button.tsx';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '../ui/dialog.tsx';
import { DropdownMenuItem } from '../ui/dropdown-menu.tsx';
import { Field, Input } from '../ui/input.tsx';
import { RowMenu } from '../ui/row-menu.tsx';
import { ChoiceRow, Section } from '../ui/section.tsx';
import { FormDialog, type Site, useAdminSites, useLoad } from './common.tsx';

const roomsSchema = z.object({ rooms: z.array(roomSchema) });
const teachersSchema = z.object({ teachers: z.array(roomTeacherSchema) });
const usersSchema = z.object({ users: z.array(userSchema) });
type Room = z.infer<typeof roomSchema>;

export function SitesPage() {
  return (
    <RequireRole anyOf={['school_admin']}>
      <SitesPanel />
    </RequireRole>
  );
}

// Nom so'raydigan bitta maydonli dialog (bino, xona, domen).
function NameDialog(props: {
  title: string;
  label: string;
  initial?: string;
  hint?: string;
  allowEmpty?: boolean;
  onSave: (value: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const t = useT();
  const [value, setValue] = useState(props.initial ?? '');
  return (
    <FormDialog
      title={props.title}
      description={props.hint}
      submitLabel={t('common.save')}
      disabled={!props.allowEmpty && value.trim() === ''}
      onSubmit={async () => {
        await props.onSave(value.trim());
      }}
      onClose={props.onClose}
    >
      <Field label={props.label}>
        <Input value={value} maxLength={100} autoFocus onChange={(e) => setValue(e.target.value)} />
      </Field>
    </FormDialog>
  );
}

function SitesPanel() {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const { sites, orgWide, error, reload } = useAdminSites(['school_admin']);
  const [selected, setSelected] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const site = sites?.find((s) => s.id === selected) ?? sites?.[0];
  const add = orgWide && (
    <Button variant={site ? 'secondary' : 'default'} onClick={() => setAdding(true)}>
      <Plus />
      {t('sites.add')}
    </Button>
  );

  return (
    <>
      <Toolbar title={t('nav.sites')} subtitle={t('sites.subtitle')}>
        {site && add}
      </Toolbar>
      {error ? <Notice tone="error">{errorText(error)}</Notice> : null}
      {!sites && !error && <Notice>{t('common.loading')}</Notice>}
      {sites && !site && (
        <Notice icon={<Building2 />} action={add}>
          {t('sites.empty')}
        </Notice>
      )}
      {sites && site && (
        <div className="page lg:flex-row lg:items-start">
          {sites.length > 1 && (
            <ul className="flex shrink-0 flex-wrap gap-1.5 lg:w-56 lg:flex-col">
              {sites.map((s) => (
                <li key={s.id} className="max-w-full">
                  <button
                    type="button"
                    aria-current={s.id === site.id}
                    className="flex min-h-10 w-full items-center rounded-[var(--radius-control)] px-3 py-2 text-left font-medium hover:bg-hover aria-[current=true]:bg-selection aria-[current=true]:text-primary max-lg:border max-lg:border-separator max-lg:bg-card"
                    onClick={() => setSelected(s.id)}
                  >
                    {s.name}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <SiteDetail key={site.id} site={site} orgWide={orgWide} onChanged={reload} />
        </div>
      )}
      {adding && (
        <NameDialog
          title={t('sites.add')}
          label={t('sites.name')}
          onSave={async (name) => {
            // Yangi bino darhol tanlanadi: keyingi qadam — uning xonalari.
            setSelected((await api.send('POST', '/api/v1/sites', { name }, siteSchema)).id);
            reload();
          }}
          onClose={() => setAdding(false)}
        />
      )}
    </>
  );
}

function SiteDetail(props: { site: Site; orgWide: boolean; onChanged: () => void }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const { site } = props;
  const [dialog, setDialog] = useState<'rename' | 'domain' | 'room' | null>(null);
  const [renaming, setRenaming] = useState<Room | null>(null);
  const [assigning, setAssigning] = useState<Room | null>(null);
  // Xonalar va har birining o'qituvchilari birga o'qiladi.
  const rooms = useLoad(site.id, async (signal) => {
    const { rooms: list } = await api.get(`/api/v1/sites/${site.id}/rooms`, roomsSchema, signal);
    return Promise.all(
      list.map(async (room) => ({
        room,
        teachers: (await api.get(`/api/v1/rooms/${room.id}/teachers`, teachersSchema, signal)).teachers,
      })),
    );
  });
  const close = () => setDialog(null);
  const addRoom = (
    <Button onClick={() => setDialog('room')}>
      <Plus />
      {t('sites.room.add')}
    </Button>
  );

  return (
    <div className="flex w-full min-w-0 flex-1 flex-col gap-8">
      <section className="flex flex-col gap-4">
        <h2 className="font-display text-xl font-semibold break-words">{site.name}</h2>
        {site.meshDomainId === null && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-[var(--radius-control)] bg-hand/15 px-4 py-3 text-warning">
            <TriangleAlert aria-hidden className="size-5 shrink-0" />
            <p className="min-w-52 flex-1">
              {t('sites.domain.missing')} {!props.orgWide && t('sites.domain.ask')}
            </p>
            {props.orgWide && (
              <Button variant="secondary" onClick={() => setDialog('domain')}>
                {t('sites.domain.set')}
              </Button>
            )}
          </div>
        )}
        <div className="flex min-h-10 flex-wrap items-center justify-between gap-3">
          <h3 className="text-lg font-semibold">{t('sites.rooms')}</h3>
          {rooms.data && rooms.data.length > 0 && addRoom}
        </div>
        {rooms.error ? <Notice tone="error">{errorText(rooms.error)}</Notice> : null}
        {!rooms.data && !rooms.error && <Notice>{t('common.loading')}</Notice>}
        {rooms.data?.length === 0 && (
          <Notice icon={<DoorOpen />} action={addRoom}>
            {t('sites.rooms.empty')}
          </Notice>
        )}
        {rooms.data && rooms.data.length > 0 && (
          <ul className="group-box @container">
            {rooms.data.map(({ room, teachers }) => (
              <li key={room.id} className="group-row flex-wrap gap-y-1.5">
                <span className="min-w-0 flex-1 truncate font-medium @2xl:w-44 @2xl:flex-none">{room.name}</span>
                <span className="min-w-0 @max-2xl:order-last @max-2xl:w-full @2xl:flex-1">
                  {teachers.length > 0 ? (
                    <span className="text-muted-foreground">{teachers.map((x) => x.displayName).join(', ')}</span>
                  ) : (
                    <Badge tone="warning">{t('sites.room.noTeachers')}</Badge>
                  )}
                </span>
                <span className="flex items-center gap-1">
                  <Button
                    variant="secondary"
                    size="sm"
                    aria-label={t(teachers.length > 0 ? 'sites.room.teachers' : 'sites.room.assign', {
                      name: room.name,
                    })}
                    onClick={() => setAssigning(room)}
                  >
                    {t(teachers.length > 0 ? 'sites.act.teachers' : 'sites.act.assign')}
                  </Button>
                  <RowMenu name={room.name}>
                    <DropdownMenuItem onSelect={() => setRenaming(room)}>{t('sites.act.rename')}</DropdownMenuItem>
                  </RowMenu>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {props.orgWide && (
        <Section title={t('sites.settings')}>
          <div className="group-row flex-wrap">
            <span className="min-w-0 flex-1 break-words">
              <span className="text-muted-foreground">{t('sites.name')}:</span> {site.name}
            </span>
            <Button
              variant="secondary"
              size="sm"
              aria-label={t('sites.act.rename')}
              onClick={() => setDialog('rename')}
            >
              {t('sites.act.change')}
            </Button>
          </div>
          {site.meshDomainId !== null && (
            <div className="group-row flex-wrap">
              <span className="min-w-0 flex-1 break-words">
                <span className="text-muted-foreground">{t('sites.domain')}:</span>{' '}
                {site.meshDomainId || t('sites.domain.default')}
                <span className="block text-sm text-muted-foreground">{t('sites.domain.why')}</span>
              </span>
              <Button
                variant="secondary"
                size="sm"
                aria-label={t('sites.domain.change')}
                onClick={() => setDialog('domain')}
              >
                {t('sites.act.change')}
              </Button>
            </div>
          )}
        </Section>
      )}

      {dialog === 'rename' && (
        <NameDialog
          title={t('sites.rename')}
          label={t('sites.name')}
          initial={site.name}
          onSave={async (name) => {
            await api.send('PATCH', `/api/v1/sites/${site.id}`, { name }, null);
            props.onChanged();
          }}
          onClose={close}
        />
      )}
      {dialog === 'domain' && (
        <NameDialog
          title={t(site.meshDomainId === null ? 'sites.domain.set' : 'sites.domain.change')}
          label={t('sites.domain')}
          hint={t('sites.domain.hint')}
          initial={site.meshDomainId ?? ''}
          allowEmpty
          onSave={async (meshDomainId) => {
            await api.send('PUT', `/api/v1/sites/${site.id}/mesh-domain`, { meshDomainId }, null);
            props.onChanged();
          }}
          onClose={close}
        />
      )}
      {dialog === 'room' && (
        <NameDialog
          title={t('sites.room.add')}
          label={t('sites.name')}
          onSave={async (name) => {
            await api.send('POST', `/api/v1/sites/${site.id}/rooms`, { name }, null);
            rooms.reload();
          }}
          onClose={close}
        />
      )}
      {renaming && (
        <NameDialog
          title={t('sites.room.rename', { name: renaming.name })}
          label={t('sites.name')}
          initial={renaming.name}
          onSave={async (name) => {
            await api.send('PATCH', `/api/v1/rooms/${renaming.id}`, { name }, null);
            rooms.reload();
          }}
          onClose={() => setRenaming(null)}
        />
      )}
      {assigning && (
        <TeachersDialog siteId={site.id} room={assigning} onChanged={rooms.reload} onClose={() => setAssigning(null)} />
      )}
    </div>
  );
}

function TeachersDialog(props: { siteId: string; room: Room; onChanged: () => void; onClose: () => void }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const [failed, setFailed] = useState<string | null>(null);
  // Belgi bosilishi bilan o'zgaradi; server rad etsa qaytariladi.
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  const state = useLoad(props.room.id, async (signal) => {
    const [{ users }, { teachers }] = await Promise.all([
      api.get(`/api/v1/users?siteId=${props.siteId}`, usersSchema, signal),
      api.get(`/api/v1/rooms/${props.room.id}/teachers`, teachersSchema, signal),
    ]);
    const candidates = users.filter((u) => u.roles.some((r) => r.role === 'teacher' && r.siteId === props.siteId));
    return { candidates, assigned: new Set(teachers.map((x) => x.userId)) };
  });
  const toggle = async (userId: string, assigned: boolean) => {
    setFailed(null);
    setChosen((c) => ({ ...c, [userId]: assigned }));
    try {
      await api.send(assigned ? 'PUT' : 'DELETE', `/api/v1/rooms/${props.room.id}/teachers/${userId}`, undefined, null);
    } catch (err) {
      setFailed(errorText(err));
      setChosen((c) => ({ ...c, [userId]: !assigned }));
    }
    props.onChanged();
  };
  const problem = failed ?? (state.error ? errorText(state.error) : null);
  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent>
        <DialogTitle>{t('sites.room.teachers', { name: props.room.name })}</DialogTitle>
        <DialogDescription className="mt-1">{t('sites.room.teachers.hint')}</DialogDescription>
        {!state.data && !state.error && <Notice>{t('common.loading')}</Notice>}
        {state.data?.candidates.length === 0 && (
          <Notice
            action={
              <Link className={buttonVariants({ variant: 'secondary' })} to="/admin/users">
                {t('nav.users')}
              </Link>
            }
          >
            {t('sites.room.noCandidates')}
          </Notice>
        )}
        {state.data && state.data.candidates.length > 0 && (
          <div className="group-box mt-5 max-h-[50dvh] overflow-y-auto">
            {state.data.candidates.map((u) => (
              <ChoiceRow
                key={u.id}
                control={
                  <input
                    type="checkbox"
                    checked={chosen[u.id] ?? state.data?.assigned.has(u.id) ?? false}
                    onChange={(e) => void toggle(u.id, e.target.checked)}
                  />
                }
              >
                {u.displayName}
              </ChoiceRow>
            ))}
          </div>
        )}
        {problem && (
          <p className="mt-3 text-sm text-destructive" role="alert">
            {problem}
          </p>
        )}
        <DialogFooter>
          <Button variant="secondary" onClick={props.onClose}>
            {t('common.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
