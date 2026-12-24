import { deviceSchema, type PowerScope, roomSchema, siteSchema } from '@netschool/contracts';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { useApi } from '../api/api-context.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Notice } from '../layout/toolbar.tsx';
import { Button } from '../ui/button.tsx';
import { Input, Select } from '../ui/input.tsx';
import { Choice } from './choice.tsx';

const sitesSchema = z.object({ sites: z.array(siteSchema) });
const roomsSchema = z.object({ rooms: z.array(roomSchema) });
const devicesSchema = z.object({ devices: z.array(deviceSchema) });

type Kind = PowerScope['kind'];
interface Item {
  id: string;
  name: string;
}

// Shundan uzun ro'yxatda qidiruv maydoni ko'rsatiladi.
const SEARCH_FROM = 9;

// Ko'lam: butun universitet (faqat org admin), binolar, bitta binodagi xonalar yoki kompyuterlar.
// kinds — taklif qilinadigan ko'lamlar (berilmasa orgWide bo'yicha); site — bino tayyor bo'lsa tanlagich ko'rsatilmaydi.
export function ScopePicker(props: {
  orgWide: boolean;
  onChange: (scope: PowerScope | null, names: string[]) => void;
  kinds?: Kind[];
  site?: string;
}) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const [kind, setKind] = useState<Kind>(props.kinds?.[0] ?? 'sites');
  const [sites, setSites] = useState<Item[]>([]);
  const [pickedSite, setSite] = useState<string>('');
  const site = props.site ?? pickedSite;
  const [items, setItems] = useState<Item[]>([]);
  const [chosen, setChosen] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [sitesError, setSitesError] = useState<unknown>(null);
  const [itemsError, setItemsError] = useState<unknown>(null);
  // "Qayta urinish" bosilganda ikkala so'rov ham qayta yuboriladi.
  const [attempt, setAttempt] = useState(0);
  const { onChange } = props;

  useEffect(() => {
    setSitesError(null);
    const abort = new AbortController();
    api
      .get('/api/v1/sites', sitesSchema, abort.signal)
      .then((r) => {
        setSites(r.sites);
        setSite((s) => s || (r.sites[0]?.id ?? ''));
      })
      .catch((err: unknown) => !abort.signal.aborted && setSitesError(err));
    return () => abort.abort();
  }, [api, attempt]);

  useEffect(() => {
    setItems([]);
    setItemsError(null);
    setQuery('');
    if ((kind !== 'rooms' && kind !== 'devices') || !site) return;
    const abort = new AbortController();
    const load =
      kind === 'rooms'
        ? api.get(`/api/v1/sites/${site}/rooms`, roomsSchema, abort.signal).then((r) => r.rooms)
        : api
            .get(`/api/v1/sites/${site}/devices`, devicesSchema, abort.signal)
            .then((r) => r.devices.map((d) => ({ id: d.id, name: d.hostname })));
    load.then(setItems).catch((err: unknown) => !abort.signal.aborted && setItemsError(err));
    return () => abort.abort();
  }, [api, kind, site, attempt]);

  const list = kind === 'sites' ? sites : items;
  // Bino tashqaridan berilgan bo'lsa binolar ro'yxati kerak emas, butun universitet uchun esa hech narsa yuklanmaydi.
  const error = kind === 'organization' ? null : (itemsError ?? (props.site === undefined ? sitesError : null));
  useEffect(() => {
    const names = list.filter((item) => chosen.includes(item.id)).map((item) => item.name);
    if (kind === 'organization') onChange({ kind: 'organization' }, []);
    else if (chosen.length === 0) onChange(null, []);
    else if (kind === 'sites') onChange({ kind, siteIds: chosen }, names);
    else if (kind === 'rooms') onChange({ kind, roomIds: chosen }, names);
    else onChange({ kind, deviceIds: chosen }, names);
  }, [kind, chosen, list, onChange]);

  const kinds: Kind[] =
    props.kinds ?? (props.orgWide ? ['organization', 'sites', 'rooms', 'devices'] : ['sites', 'rooms', 'devices']);
  const toggle = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
  const found = list.filter((item) => item.name.toLowerCase().includes(query.trim().toLowerCase()));
  const allChosen = found.length > 0 && found.every((item) => chosen.includes(item.id));
  return (
    <fieldset className="scope-picker flex flex-col gap-3">
      <legend className="mb-2 text-base font-semibold">{t('power.scope')}</legend>
      <div className="flex flex-wrap gap-2">
        {kinds.map((k) => (
          <Choice
            key={k}
            type="radio"
            name="scope-kind"
            className="px-2.5"
            checked={kind === k}
            onChange={() => {
              setKind(k);
              setChosen([]);
            }}
          >
            {t(`power.scope.${k}`)}
          </Choice>
        ))}
      </div>
      {props.site === undefined && sites.length > 1 && (kind === 'rooms' || kind === 'devices') && (
        <Select
          aria-label={t('power.site')}
          className="w-full"
          value={site}
          onChange={(e) => {
            setSite(e.target.value);
            setChosen([]);
          }}
        >
          {sites.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </Select>
      )}
      {error !== null && (
        <Notice
          tone="error"
          className="group-box py-6"
          action={
            <Button variant="secondary" size="sm" onClick={() => setAttempt((n) => n + 1)}>
              {t('common.retry')}
            </Button>
          }
        >
          {errorText(error)}
        </Notice>
      )}
      {kind !== 'organization' && list.length > 0 && (
        <div className="group-box overflow-hidden">
          {list.length >= SEARCH_FROM && (
            <Input
              type="search"
              aria-label={t('common.search')}
              placeholder={t('common.search')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="rounded-none border-0 border-b border-separator focus-visible:ring-0"
            />
          )}
          <div className="choices grid max-h-72 grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-1 overflow-y-auto p-1.5">
            {found.map((item) => (
              <label
                key={item.id}
                className="flex min-h-10 min-w-0 items-center gap-2.5 rounded-[8px] px-2.5 hover:bg-hover has-[:checked]:bg-selection"
              >
                <input type="checkbox" checked={chosen.includes(item.id)} onChange={() => toggle(item.id)} />
                <span className="min-w-0 wrap-anywhere">{item.name}</span>
              </label>
            ))}
            {found.length === 0 && <p className="px-2.5 py-3 text-muted-foreground">{t('common.notFound')}</p>}
          </div>
          <div className="flex min-h-11 items-center justify-between gap-3 border-t border-separator pr-1.5 pl-4 text-sm text-muted-foreground">
            <span className="tabular">{t('scope.chosen', { n: chosen.length })}</span>
            <Button
              variant="ghost"
              size="sm"
              disabled={found.length === 0}
              onClick={() => {
                const ids = found.map((item) => item.id);
                setChosen((c) => (allChosen ? c.filter((id) => !ids.includes(id)) : [...new Set([...c, ...ids])]));
              }}
            >
              {t(allChosen ? 'scope.clear' : 'scope.all')}
            </Button>
          </div>
        </div>
      )}
    </fieldset>
  );
}
