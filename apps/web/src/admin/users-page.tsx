import { passwordResetResponseSchema, type User, userSchema } from '@netschool/contracts';
import { Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { z } from 'zod';
import { useApi } from '../api/api-context.tsx';
import { RequireRole } from '../auth/require-role.tsx';
import { useMe } from '../auth/session.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Notice, Toolbar } from '../layout/toolbar.tsx';
import { Badge } from '../ui/badge.tsx';
import { Button } from '../ui/button.tsx';
import { cn } from '../ui/cn.ts';
import { Dialog, DialogContent, DialogFooter, DialogTitle } from '../ui/dialog.tsx';
import { DropdownMenuItem, DropdownMenuSeparator } from '../ui/dropdown-menu.tsx';
import { Field, Input, Select } from '../ui/input.tsx';
import { RowMenu } from '../ui/row-menu.tsx';
import { toast } from '../ui/toast.tsx';
import { FormDialog, type Site, useAdminSites, useLoad } from './common.tsx';
import { Copyable, SecretOnce } from './secret-once.tsx';

const usersSchema = z.object({ users: z.array(userSchema) });
type Role = User['roles'][number]['role'];
// Paneldan beriladigan rol: o'quvchi roli bu yerda berilmaydi.
type Grant = { role: Exclude<Role, 'student'>; siteId: string | null };

// 16 belgi, chalkashadigan belgilarsiz: admin parol o'ylab topmaydi.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
export function generatePassword(): string {
  const limit = 256 - (256 % ALPHABET.length);
  let out = '';
  while (out.length < 16) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < limit && out.length < 16) out += ALPHABET[b % ALPHABET.length];
    }
  }
  return out;
}

export function UsersPage() {
  return (
    <RequireRole anyOf={['school_admin']}>
      <UsersPanel />
    </RequireRole>
  );
}

function useRoleName(sites: Site[]) {
  const t = useT();
  return (r: { role: Role; siteId: string | null }) =>
    `${t(`role.${r.role}`)}, ${r.siteId === null ? t('role.orgWide') : (sites.find((s) => s.id === r.siteId)?.name ?? '…')}`;
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join('');

// Rol + bino tanlagich. Org admin "Butun universitet"ni faqat admin roliga tanlay oladi.
function RoleFields(props: { sites: Site[]; orgWide: boolean; value: Grant; onChange: (value: Grant) => void }) {
  const t = useT();
  // Bino admini school_admin bera olmaydi (authorize qoidasi).
  const roles: Grant['role'][] = props.orgWide ? ['teacher', 'it_support', 'school_admin'] : ['teacher', 'it_support'];
  const first = props.sites[0]?.id ?? null;
  return (
    <div className="grid gap-x-3 gap-y-4 sm:grid-cols-2">
      <Field label={t('users.role')}>
        <Select
          className="w-full"
          value={props.value.role}
          onChange={(e) => {
            const role = e.target.value as Grant['role'];
            props.onChange({
              role,
              siteId: role === 'school_admin' ? props.value.siteId : (props.value.siteId ?? first),
            });
          }}
        >
          {roles.map((r) => (
            <option key={r} value={r}>
              {t(`role.${r}`)}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={t('users.site')}>
        <Select
          className="w-full"
          value={props.value.siteId ?? ''}
          onChange={(e) => props.onChange({ ...props.value, siteId: e.target.value || null })}
        >
          {props.orgWide && props.value.role === 'school_admin' && <option value="">{t('role.orgWide')}</option>}
          {props.sites.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </Select>
      </Field>
      <p className="text-sm text-muted-foreground sm:col-span-2">{t(`role.${props.value.role}.hint`)}</p>
    </div>
  );
}

type Open =
  | { kind: 'create' }
  | { kind: 'roles'; user: User }
  | { kind: 'reset'; user: User }
  | { kind: 'disable'; user: User }
  | { kind: 'password'; name: string; username: string; password: string };

function UsersPanel() {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const me = useMe();
  const { sites, orgWide, error: sitesError } = useAdminSites(['school_admin']);
  const [filter, setFilter] = useState('');
  const [role, setRole] = useState<Role | ''>('');
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<Open | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const roleName = useRoleName(sites ?? []);
  // Org admin default "Hammasi"; bino admini faqat o'z binosi (API shuni talab qiladi).
  const siteId = filter || (orgWide ? '' : (sites?.[0]?.id ?? null));
  const users = useLoad(siteId === null ? null : `users:${siteId}`, (signal) =>
    api.get(`/api/v1/users${siteId ? `?siteId=${siteId}` : ''}`, usersSchema, signal),
  );
  const needle = search.trim().toLowerCase();
  const shown = users.data?.users.filter(
    (u) =>
      (role === '' || u.roles.some((r) => r.role === role)) &&
      (u.displayName.toLowerCase().includes(needle) || u.username.toLowerCase().includes(needle)),
  );
  const close = () => setOpen(null);
  const enable = async (u: User) => {
    setFailed(null);
    try {
      await api.send('PATCH', `/api/v1/users/${u.id}`, { disabled: false }, null);
      toast(t('common.done'));
      users.reload();
    } catch (err) {
      setFailed(errorText(err));
    }
  };
  const problem = failed ?? (sitesError || users.error ? errorText(sitesError ?? users.error) : null);

  return (
    <>
      <Toolbar
        title={t('nav.users')}
        subtitle={t('users.subtitle')}
        below={
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative min-w-[min(100%,240px)] flex-1 md:max-w-80">
              <Search aria-hidden className="absolute top-3 left-3 size-4 text-muted-foreground" />
              <Input
                type="search"
                aria-label={t('users.search')}
                placeholder={t('users.search')}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-9"
              />
            </label>
            <Select aria-label={t('users.role')} value={role} onChange={(e) => setRole(e.target.value as Role | '')}>
              <option value="">{t('users.allRoles')}</option>
              {(['teacher', 'it_support', 'school_admin'] as const).map((r) => (
                <option key={r} value={r}>
                  {t(`role.${r}`)}
                </option>
              ))}
            </Select>
            {(sites?.length ?? 0) > 1 && (
              <Select aria-label={t('users.site')} value={siteId ?? ''} onChange={(e) => setFilter(e.target.value)}>
                {orgWide && <option value="">{t('users.allSites')}</option>}
                {sites?.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </Select>
            )}
          </div>
        }
      >
        <Button disabled={!sites?.length} onClick={() => setOpen({ kind: 'create' })}>
          <Plus />
          {t('users.add')}
        </Button>
      </Toolbar>
      <div className="page gap-3">
        {problem && <Notice tone="error">{problem}</Notice>}
        {sites?.length === 0 && (
          <p className="rounded-[var(--radius-control)] bg-hand/15 px-4 py-3 text-warning">
            {t('users.noSites')}{' '}
            <Link className="font-medium underline underline-offset-4" to="/admin/sites">
              {t('nav.sites')}
            </Link>
          </p>
        )}
        {!users.data && !problem && <Notice>{t('common.loading')}</Notice>}
        {shown?.length === 0 && (
          <Notice
            icon={<Search />}
            action={
              <Button
                variant="secondary"
                onClick={() => {
                  setSearch('');
                  setRole('');
                  setFilter('');
                }}
              >
                {t('common.clearFilters')}
              </Button>
            }
          >
            {t('common.notFound')}
          </Notice>
        )}
        {shown && shown.length > 0 && (
          <ul className="group-box @container">
            {shown.map((u) => (
              <li key={u.id} className="group-row flex-wrap gap-y-1.5">
                <span
                  aria-hidden
                  className={cn(
                    'grid size-10 shrink-0 place-items-center rounded-full text-sm font-semibold',
                    u.disabled ? 'bg-hover text-muted-foreground' : 'bg-selection text-primary',
                  )}
                >
                  {initials(u.displayName)}
                </span>
                <span className="min-w-0 flex-1 @2xl:w-60 @2xl:flex-none">
                  <span className={cn('block truncate font-medium', u.disabled && 'text-muted-foreground')}>
                    {u.displayName}
                  </span>
                  <span className="block truncate text-sm text-muted-foreground">{u.username}</span>
                </span>
                <span className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-1 text-muted-foreground @max-2xl:order-last @max-2xl:w-full @max-2xl:pl-13 @2xl:flex-1">
                  {u.roles.map((r) => (
                    <span key={r.id}>{roleName(r)}</span>
                  ))}
                  {u.roles.length === 0 && <Badge tone="warning">{t('users.noRoles')}</Badge>}
                  {u.disabled && <Badge tone="danger">{t('users.disabled')}</Badge>}
                </span>
                <span className="flex items-center gap-1">
                  <Button
                    variant="secondary"
                    size="sm"
                    aria-label={t('users.roles', { name: u.displayName })}
                    onClick={() => setOpen({ kind: 'roles', user: u })}
                  >
                    {t('users.act.roles')}
                  </Button>
                  {/* Hub o'z hisobiga bu amallarni rad etadi (self_action): menyu o'rnida "Siz". */}
                  {u.id === me.user.id ? (
                    <span className="w-8 text-center text-sm text-muted-foreground">{t('users.you')}</span>
                  ) : (
                    <RowMenu name={u.displayName}>
                      <DropdownMenuItem onSelect={() => setOpen({ kind: 'reset', user: u })}>
                        {t('users.act.reset')}
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      {u.disabled ? (
                        <DropdownMenuItem onSelect={() => void enable(u)}>{t('users.act.enable')}</DropdownMenuItem>
                      ) : (
                        <DropdownMenuItem
                          className="text-destructive"
                          onSelect={() => setOpen({ kind: 'disable', user: u })}
                        >
                          {t('users.act.disable')}
                        </DropdownMenuItem>
                      )}
                    </RowMenu>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
        {siteId && <p className="text-sm text-muted-foreground">{t('users.rolesHere')}</p>}
      </div>

      {open?.kind === 'create' && sites && (
        <CreateUser
          sites={sites}
          orgWide={orgWide}
          onCreated={(name, username, password) => {
            users.reload();
            setOpen({ kind: 'password', name, username, password });
          }}
          onClose={() => setOpen((o) => (o?.kind === 'create' ? null : o))}
        />
      )}
      {open?.kind === 'roles' && sites && (
        <RolesDialog
          user={users.data?.users.find((u) => u.id === open.user.id) ?? open.user}
          sites={sites}
          orgWide={orgWide}
          onChanged={users.reload}
          onClose={close}
        />
      )}
      {open?.kind === 'reset' && (
        <FormDialog
          title={t('users.reset', { name: open.user.displayName })}
          description={t('users.reset.confirm')}
          submitLabel={t('users.act.reset')}
          quiet
          destructive
          onSubmit={async () => {
            const { password } = await api.send(
              'POST',
              `/api/v1/users/${open.user.id}/password-reset`,
              {},
              passwordResetResponseSchema,
            );
            setOpen({ kind: 'password', name: open.user.displayName, username: open.user.username, password });
          }}
          onClose={() => setOpen((o) => (o?.kind === 'reset' ? null : o))}
        />
      )}
      {open?.kind === 'disable' && (
        <FormDialog
          title={t('users.disable', { name: open.user.displayName })}
          description={t('users.disable.confirm')}
          submitLabel={t('users.act.disable')}
          destructive
          onSubmit={async () => {
            await api.send('PATCH', `/api/v1/users/${open.user.id}`, { disabled: true }, null);
            users.reload();
          }}
          onClose={close}
        />
      )}
      {open?.kind === 'password' && (
        <SecretOnce
          title={t('users.password.title', { name: open.name })}
          hint={t('users.password.hint')}
          onClose={close}
        >
          <p>
            {t('users.username')}: <b className="font-semibold">{open.username}</b>
          </p>
          <Copyable text={open.password} />
        </SecretOnce>
      )}
    </>
  );
}

function CreateUser(props: {
  sites: Site[];
  orgWide: boolean;
  onCreated: (name: string, username: string, password: string) => void;
  onClose: () => void;
}) {
  const api = useApi();
  const t = useT();
  const [displayName, setDisplayName] = useState('');
  const [username, setUsername] = useState('');
  const [role, setRole] = useState<Grant>({
    role: 'teacher',
    siteId: props.sites[0]?.id ?? null,
  });
  return (
    <FormDialog
      title={t('users.add')}
      submitLabel={t('common.add')}
      quiet
      disabled={!displayName.trim() || !/^[a-z0-9][a-z0-9._-]{2,63}$/i.test(username)}
      onSubmit={async () => {
        const password = generatePassword();
        await api.send(
          'POST',
          '/api/v1/users',
          { username, displayName: displayName.trim(), password, roles: [role] },
          null,
        );
        props.onCreated(displayName.trim(), username, password);
      }}
      onClose={props.onClose}
    >
      <Field label={t('users.name')}>
        <Input value={displayName} maxLength={100} autoFocus onChange={(e) => setDisplayName(e.target.value)} />
      </Field>
      <div className="flex flex-col gap-1.5">
        <Field label={t('users.username')}>
          <Input
            value={username}
            maxLength={64}
            autoComplete="off"
            aria-describedby="username-hint"
            onChange={(e) => setUsername(e.target.value)}
          />
        </Field>
        <p id="username-hint" className="text-sm text-muted-foreground">
          {t('users.username.hint')}
        </p>
      </div>
      <RoleFields sites={props.sites} orgWide={props.orgWide} value={role} onChange={setRole} />
    </FormDialog>
  );
}

// Rollar: qo'shish darhol, olish — shu dialog ichida tasdiq bilan.
function RolesDialog(props: {
  user: User;
  sites: Site[];
  orgWide: boolean;
  onChanged: () => void;
  onClose: () => void;
}) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const roleName = useRoleName(props.sites);
  const [role, setRole] = useState<Grant>({
    role: 'teacher',
    siteId: props.sites[0]?.id ?? null,
  });
  const [removing, setRemoving] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const run = async (send: () => Promise<unknown>) => {
    setFailed(null);
    try {
      await send();
      toast(t('common.done'));
      props.onChanged();
    } catch (err) {
      setFailed(errorText(err));
    }
    setRemoving(null);
  };
  const base = `/api/v1/users/${props.user.id}/roles`;
  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent aria-describedby={undefined} className="w-[min(94vw,540px)]">
        <DialogTitle>{t('users.roles', { name: props.user.displayName })}</DialogTitle>
        {props.user.roles.length === 0 ? (
          <p className="mt-2 text-muted-foreground">{t('users.noRoles')}</p>
        ) : (
          <ul className="group-box mt-4">
            {props.user.roles.map((r) => (
              <li key={r.id} className="group-row flex-wrap">
                <span className="min-w-0 flex-1">{roleName(r)}</span>
                {removing === r.id ? (
                  <span className="flex w-full flex-wrap items-center gap-2 text-sm">
                    <span className="min-w-52 flex-1">{t('users.role.removeConfirm')}</span>
                    <Button variant="secondary" size="sm" onClick={() => setRemoving(null)}>
                      {t('common.cancel')}
                    </Button>
                    <Button
                      variant="destructive"
                      size="sm"
                      onClick={() => void run(() => api.send('DELETE', `${base}/${r.id}`, undefined, null))}
                    >
                      {t('users.act.removeRole')}
                    </Button>
                  </span>
                ) : (
                  <Button
                    variant="danger"
                    size="sm"
                    aria-label={t('users.role.remove', { role: roleName(r) })}
                    onClick={() => setRemoving(r.id)}
                  >
                    {t('users.act.removeRole')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        <h3 className="mt-6 mb-3 text-lg font-semibold">{t('users.role.more')}</h3>
        <RoleFields sites={props.sites} orgWide={props.orgWide} value={role} onChange={setRole} />
        <Button variant="secondary" className="mt-3" onClick={() => void run(() => api.send('POST', base, role, null))}>
          {t('users.role.add')}
        </Button>
        {failed && (
          <p className="mt-3 text-sm text-destructive" role="alert">
            {failed}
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
