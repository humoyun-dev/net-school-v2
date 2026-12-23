import {
  Building2,
  ChevronsUpDown,
  CircleDot,
  History,
  LayoutGrid,
  LogOut,
  type LucideIcon,
  Menu,
  Monitor,
  Network,
  Package,
  Power,
  ShieldCheck,
  UserCog,
  Users,
  Video,
} from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { hasRole, isOrgAdmin, useMe, useSession } from '../auth/session.tsx';
import { useI18n } from '../i18n/i18n.tsx';
import { LOCALES, type Locale, type StringKey } from '../i18n/strings.ts';
import { RoomsContext, useMyRooms } from '../rooms/use-rooms.ts';
import { AppIcon } from '../ui/app-icon.tsx';
import { Button } from '../ui/button.tsx';
import { cn } from '../ui/cn.ts';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu.tsx';
import { Toaster } from '../ui/toast.tsx';
import { TooltipProvider } from '../ui/tooltip.tsx';

const LOCALE_NAMES: Record<Locale, string> = { uz: "O'zbekcha", ru: 'Русский', en: 'English' };

type NavItem = [to: string, icon: LucideIcon, label: StringKey];
// Kunlik ish yuqorida, kamdan-kam sozlanadigani pastda.
const MANAGE: NavItem[] = [
  ['/admin/devices', Monitor, 'nav.devices'],
  ['/software', Package, 'nav.software'],
  ['/policies', ShieldCheck, 'nav.policies'],
  ['/accounts', Users, 'nav.accounts'],
  ['/power', Power, 'nav.power'],
];
const WATCH: NavItem[] = [
  ['/admin/exam-recording', CircleDot, 'nav.examRecording'],
  ['/admin/recordings', Video, 'nav.recordings'],
];
const ORG: NavItem[] = [
  ['/admin/sites', Building2, 'nav.sites'],
  ['/admin/users', UserCog, 'nav.users'],
  ['/admin/campuses', Network, 'nav.campuses'],
  ['/admin/audit', History, 'nav.audit'],
];

function SidebarLink(props: { to: string; icon?: ReactNode; children: ReactNode; state?: unknown; end?: boolean }) {
  return (
    <NavLink
      to={props.to}
      end={props.end}
      state={props.state}
      className={({ isActive }) =>
        cn(
          'flex min-h-10 items-center gap-3 rounded-[10px] px-3 text-base text-foreground transition-colors hover:bg-hover [&_svg]:size-5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground',
          !props.icon && 'pl-11',
          isActive && 'bg-selection font-semibold text-primary hover:bg-selection [&_svg]:text-primary',
        )
      }
    >
      {props.icon}
      <span className="truncate">{props.children}</span>
    </NavLink>
  );
}

function NavGroup(props: { label: StringKey; items: NavItem[] }) {
  const { t } = useI18n();
  return (
    <div>
      <div className="px-3 pt-5 pb-1.5 text-sm text-muted-foreground">{t(props.label)}</div>
      {props.items.map(([to, Icon, label]) => (
        <SidebarLink key={to} to={to} icon={<Icon />}>
          {t(label)}
        </SidebarLink>
      ))}
    </div>
  );
}

function UserMenu() {
  const me = useMe();
  const { logout } = useSession();
  const { t, locale, setLocale } = useI18n();
  const navigate = useNavigate();
  const initials = me.user.displayName
    .split(/\s+/)
    .map((p) => p[0] ?? '')
    .join('')
    .slice(0, 2)
    .toUpperCase();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={t('nav.account')}
        className="flex w-full items-center gap-3 rounded-[10px] px-2 py-2 text-left hover:bg-hover"
      >
        <span className="grid size-9 place-items-center rounded-full bg-selection text-sm font-semibold text-primary">
          {initials}
        </span>
        <span className="min-w-0 flex-1 truncate font-medium">{me.user.displayName}</span>
        <ChevronsUpDown className="size-4 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-60">
        <DropdownMenuLabel>{t('locale.label')}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={locale} onValueChange={(v) => setLocale(v as Locale)}>
          {LOCALES.map((l) => (
            <DropdownMenuRadioItem key={l} value={l}>
              {LOCALE_NAMES[l]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={async () => {
            await logout();
            navigate('/login', { replace: true });
          }}
        >
          <LogOut />
          {t('nav.logout')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function Shell() {
  const me = useMe();
  const { t } = useI18n();
  const rooms = useMyRooms();
  const { key } = useLocation();
  // Telefonda menyu faqat ochilgan joyida ochiq turadi: har qanday o'tish (orqaga ham) uni yopadi.
  const [menuAt, setMenuAt] = useState<string | null>(null);
  if (menuAt !== null && menuAt !== key) setMenuAt(null);
  const menuOpen = menuAt === key;
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMenuAt(null);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [menuOpen]);
  const staff = hasRole(me, ['school_admin', 'it_support']);
  const isAdmin = hasRole(me, ['school_admin']);
  const org = isOrgAdmin(me) ? ORG : ORG.filter(([to]) => to !== '/admin/campuses');
  return (
    <TooltipProvider>
      <RoomsContext.Provider value={rooms}>
        <div className="flex min-h-dvh flex-col md:h-dvh md:flex-row">
          <div className="flex h-14 items-center gap-2 border-b border-separator bg-sidebar px-2 md:hidden">
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('nav.menu')}
              aria-expanded={menuOpen}
              onClick={() => setMenuAt(key)}
            >
              <Menu />
            </Button>
            <span className="font-display text-lg font-semibold">{t('app.title')}</span>
          </div>
          {menuOpen && (
            <button
              type="button"
              aria-label={t('common.close')}
              onClick={() => setMenuAt(null)}
              className="fixed inset-0 z-30 bg-[#13201c]/40 md:hidden"
            />
          )}
          <aside
            className={cn(
              'flex w-64 shrink-0 flex-col border-r border-separator bg-sidebar max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:shadow-window',
              !menuOpen && 'max-md:hidden',
            )}
          >
            <div className="flex items-center gap-3 px-5 pt-5 pb-4">
              <AppIcon />
              <span className="font-display text-lg font-semibold tracking-tight">{t('app.title')}</span>
            </div>
            <nav aria-label={t('app.title')} className="flex-1 overflow-y-auto px-3 pb-4">
              <SidebarLink end={!staff} to="/rooms" icon={<LayoutGrid />}>
                {t('nav.rooms')}
              </SidebarLink>
              {/* O'qituvchining xonalari kam: menyudan bir bosishda. Admin uchun Xonalar sahifasi yetarli. */}
              {!staff &&
                rooms.data?.flatMap((s) =>
                  s.rooms.map((r) => (
                    <SidebarLink key={r.id} to={`/rooms/${r.id}`} state={{ name: r.name }}>
                      {r.name}
                    </SidebarLink>
                  )),
                )}
              {staff && <NavGroup label="nav.manage" items={MANAGE} />}
              {isAdmin && <NavGroup label="nav.groupWatch" items={WATCH} />}
              {isAdmin && <NavGroup label="nav.groupOrg" items={org} />}
            </nav>
            <div className="border-t border-separator p-3">
              <UserMenu />
            </div>
          </aside>
          {/* scroll-p*: Tab bilan tanlangan narsa yopishgan sarlavha yoki saqlash paneli ostida qolmaydi. */}
          <main
            onFocus={() => setMenuAt(null)}
            className="relative min-w-0 flex-1 md:scroll-pt-84 md:scroll-pb-24 md:overflow-y-auto"
          >
            <Outlet />
          </main>
          <Toaster />
        </div>
      </RoomsContext.Provider>
    </TooltipProvider>
  );
}
