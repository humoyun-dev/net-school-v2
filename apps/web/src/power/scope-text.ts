import type { PowerScope } from '@netschool/contracts';
import { useT } from '../i18n/i18n.tsx';
import { useRooms } from '../rooms/use-rooms.ts';

const NAMED = 3;

// Ko'lam matni: uchtagacha nom ("101-xona, 102-xona"); ko'p yoki nomi noma'lum bo'lsa — soni ("5 ta xona").
export function scopeText(
  t: ReturnType<typeof useT>,
  kind: PowerScope['kind'],
  names: (string | undefined)[],
  count = names.length,
): string {
  if (kind === 'organization') return t('power.scope.organization');
  if (count > NAMED || names.length !== count || names.includes(undefined))
    return t(`power.count.${kind}`, { n: count });
  return names.join(', ');
}

// Nomlar Shell yuklagan xonalardan; kompyuterlar uchun faqat soni.
export function useScopeText(): (scope: PowerScope) => string {
  const t = useT();
  const { data } = useRooms();
  return (scope) => {
    if (scope.kind === 'organization') return scopeText(t, scope.kind, []);
    if (scope.kind === 'devices') return scopeText(t, scope.kind, [], scope.deviceIds.length);
    const names =
      scope.kind === 'sites'
        ? scope.siteIds.map((id) => data?.find((s) => s.site.id === id)?.site.name)
        : scope.roomIds.map((id) => data?.flatMap((s) => s.rooms).find((r) => r.id === id)?.name);
    return scopeText(t, scope.kind, names);
  };
}
