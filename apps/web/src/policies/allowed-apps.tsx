import { allowedAppSchema, MAX_ALLOWED_APPS, type PolicyApp, policyAppsSchema } from '@netschool/contracts';
import { Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useApi } from '../api/api-context.tsx';
import { useT } from '../i18n/i18n.tsx';
import { Button } from '../ui/button.tsx';
import { cn } from '../ui/cn.ts';
import { Input } from '../ui/input.tsx';

export interface AllowedAppRow {
  name: string;
  publisher: string;
  product: string;
}

// To'liq bo'sh qatorlar tashlanadi; qolganlari server bilan bir xil chegaralar bo'yicha tekshiriladi.
export function parseAllowedApps(rows: AllowedAppRow[]): { apps: AllowedAppRow[]; invalid: boolean } {
  const filled = rows
    .map((r) => ({ name: r.name.trim(), publisher: r.publisher.trim(), product: r.product.trim() }))
    .filter((r) => r.name !== '' || r.publisher !== '' || r.product !== '');
  const ok = filled.length <= MAX_ALLOWED_APPS && filled.every((r) => allowedAppSchema.safeParse(r).success);
  return { apps: filled, invalid: !ok };
}

// AppLocker nashriyot va mahsulotni harf kattaligiga qaramay solishtiradi.
export const sameApp = (a: AllowedAppRow, b: Pick<PolicyApp, 'publisher' | 'product'>) =>
  a.publisher.trim().toUpperCase() === b.publisher?.toUpperCase() &&
  a.product.trim().toUpperCase() === b.product?.toUpperCase();

// "O=TELEGRAM FZ-LLC, L=DUBAI, C=AE" dan odam o'qiydigan qismi.
const companyOf = (publisher: string) => publisher.slice(2).split(/, (?=[A-Z]+=)/)[0];

// Shu ko'lamdagi kompyuterlar yuborgan dasturlar. null: olinmadi (eski hub) yoki kampus formasi, faqat qo'lda kiritiladi.
function usePcApps(hub?: { siteId: string | null }): PolicyApp[] | null {
  const api = useApi();
  const [apps, setApps] = useState<PolicyApp[] | null>(null);
  const query = hub && (hub.siteId ? `?siteId=${hub.siteId}` : '');
  useEffect(() => {
    if (query === undefined) return;
    const abort = new AbortController();
    api
      .get(`/api/v1/policies/apps${query}`, policyAppsSchema, abort.signal)
      .then((r) => !abort.signal.aborted && setApps(r.apps))
      .catch(() => undefined);
    return () => abort.abort();
  }, [api, query]);
  return apps;
}

function PcApps({
  apps,
  rows,
  inherited,
  onChange,
}: {
  apps: PolicyApp[];
  rows: AllowedAppRow[];
  inherited: AllowedAppRow[];
  onChange: (rows: AllowedAppRow[]) => void;
}) {
  const t = useT();
  const [search, setSearch] = useState('');
  if (apps.length === 0) return <p className="text-sm text-muted-foreground">{t('policy.apps.empty')}</p>;
  const wanted = search.trim().toLowerCase();
  const found = apps
    .filter((a) => `${a.name} ${a.publisher ?? ''} ${a.product ?? ''}`.toLowerCase().includes(wanted))
    .sort((a, b) => a.name.localeCompare(b.name));
  const groups = [
    ['canAllow', found.filter((a) => a.publisher !== null)],
    ['unsigned', found.filter((a) => a.publisher === null && !a.works)],
    ['works', found.filter((a) => a.publisher === null && a.works)],
  ] as const;
  return (
    <div className="flex flex-col gap-2">
      <Input
        type="search"
        aria-label={t('policy.apps.search')}
        placeholder={t('policy.apps.search')}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        // Enter qidiruvda butun siyosatni saqlab yubormasin.
        onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
      />
      <div className="max-h-80 overflow-y-auto rounded-[var(--radius-control)] border border-separator">
        {found.length === 0 && <p className="p-3 text-sm text-muted-foreground">{t('policy.apps.notFound')}</p>}
        {groups.map(([group, list]) =>
          list.length === 0 ? null : (
            <section key={group} aria-label={t(`policy.apps.${group}`)}>
              <h4 className="border-b border-separator bg-hover px-3 py-1.5 text-sm font-medium">
                {t(`policy.apps.${group}`)}
              </h4>
              <ul>
                {list.map((a) => {
                  const fromOrg = inherited.some((r) => sameApp(r, a));
                  const checked = group === 'canAllow' && rows.some((r) => sameApp(r, a));
                  const Row = group === 'canAllow' ? 'label' : 'div';
                  return (
                    <li key={`${a.name}\n${a.publisher}\n${a.product}`} className="border-b border-separator">
                      <Row className="flex min-h-11 items-center gap-3 px-3 py-1.5">
                        {group === 'canAllow' && (
                          <input
                            type="checkbox"
                            aria-label={a.name}
                            checked={checked || fromOrg}
                            disabled={!checked && (fromOrg || rows.length >= MAX_ALLOWED_APPS)}
                            onChange={() =>
                              onChange(
                                checked
                                  ? rows.filter((r) => !sameApp(r, a))
                                  : [...rows, { name: a.name, publisher: a.publisher ?? '', product: a.product ?? '' }],
                              )
                            }
                          />
                        )}
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="wrap-anywhere">{a.name}</span>
                          {a.publisher && (
                            <span className="text-sm wrap-anywhere text-muted-foreground">
                              {companyOf(a.publisher)}, {a.product}
                            </span>
                          )}
                          {fromOrg && <span className="text-sm text-muted-foreground">{t('policy.inherited')}</span>}
                        </span>
                        <span className="shrink-0 text-sm text-muted-foreground">
                          {t('policy.apps.count', { n: a.deviceCount })}
                        </span>
                      </Row>
                    </li>
                  );
                })}
              </ul>
            </section>
          ),
        )}
      </div>
    </div>
  );
}

// P2h: dastur taqiqidan istisno (imzo bo'yicha). Kompyuterlar yuborgan ro'yxatdan belgilanadi; ro'yxatda yo'g'i qo'lda
// (Get-AppLockerFileInformation).
export function AllowedAppsEditor({
  rows,
  onChange,
  invalid,
  active,
  hub,
}: {
  rows: AllowedAppRow[];
  onChange: (rows: AllowedAppRow[]) => void;
  invalid: boolean;
  // Taqiq amaldami: o'chiq bo'lsa ro'yxat saqlanadi, lekin hech narsa qilmaydi.
  active: boolean;
  // Yo'q bo'lsa (kampus) kompyuterlar ro'yxati so'ralmaydi.
  hub?: { siteId: string | null; inherited: { allowedApps: AllowedAppRow[] } };
}) {
  const t = useT();
  const apps = usePcApps(hub);
  // Ro'yxatda aynan shu nom bilan belgilangan dastur qo'lda kiritilganlar orasida takrorlanmaydi.
  const manual = rows.flatMap((r, i) => (apps?.some((a) => a.name === r.name.trim() && sameApp(r, a)) ? [] : [i]));
  const set = (i: number, key: keyof AllowedAppRow, value: string) => {
    const patch: Partial<AllowedAppRow> = { [key]: value };
    // AppLocker satri "NASHRIYOT\MAHSULOT\FAYL,versiya": to'liq qo'yilsa ikki maydonga o'zi bo'linadi.
    const [publisher, product] = value.split('\\');
    if (key === 'publisher' && product) Object.assign(patch, { publisher, product });
    onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  };
  const cell = (i: number, key: keyof AllowedAppRow, maxLength: number, placeholder: string) => (
    <label className={cn('flex min-w-0 flex-col gap-1', key !== 'name' && '@max-lg:col-span-2')}>
      <span className={cn('text-sm text-muted-foreground', i !== manual[0] && '@lg:sr-only')}>
        {t(`policy.allowedApps.${key}`)}
      </span>
      <Input
        aria-label={`${t(`policy.allowedApps.${key}`)} ${i + 1}`}
        placeholder={placeholder}
        maxLength={maxLength}
        value={rows[i]?.[key]}
        onChange={(e) => set(i, key, e.target.value)}
      />
    </label>
  );
  const byHand = (
    <>
      {manual.map((i) => (
        <div
          key={i}
          className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2 @max-lg:border-b @max-lg:border-separator @max-lg:pb-4 @lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_minmax(0,1.2fr)_auto]"
        >
          {cell(i, 'name', 80, 'Telegram')}
          {cell(i, 'publisher', 400, 'O=TELEGRAM FZ-LLC, L=DUBAI, C=AE')}
          {cell(i, 'product', 200, 'TELEGRAM DESKTOP')}
          <Button
            variant="ghost"
            size="icon"
            aria-label={`${t('policy.allowedApps.remove')} ${i + 1}`}
            title={t('policy.allowedApps.remove')}
            className="text-muted-foreground hover:text-destructive @max-lg:col-start-2 @max-lg:row-start-1"
            onClick={() => onChange(rows.filter((_r, j) => j !== i))}
          >
            <Trash2 />
          </Button>
        </div>
      ))}
      {invalid ? (
        // Yozish paytida qizil xato emas, yo'l-yo'riq: xato saqlashga uringanda chiqadi.
        <p role="status" className="text-sm text-warning">
          {t('policy.allowedApps.invalid')}
        </p>
      ) : null}
      <Button
        size="sm"
        variant="secondary"
        className="self-start"
        disabled={rows.length >= MAX_ALLOWED_APPS}
        onClick={() => onChange([...rows, { name: '', publisher: '', product: '' }])}
      >
        <Plus />
        {t('policy.allowedApps.add')}
      </Button>
      <details className="text-sm">
        <summary className="w-fit font-medium text-primary">{t('policy.allowedApps.how')}</summary>
        <ol className="mt-2 flex list-decimal flex-col gap-2 pl-5 text-muted-foreground">
          <li>
            {t('policy.allowedApps.how1')}
            <code className="mt-1 block w-fit max-w-full rounded-[6px] bg-hover px-2 py-1 break-words text-foreground">
              Get-AppLockerFileInformation -Path "C:\Zoom\Zoom.exe"
            </code>
          </li>
          <li>{t('policy.allowedApps.how2')}</li>
          <li>{t('policy.allowedApps.how3')}</li>
        </ol>
      </details>
    </>
  );
  return (
    // Ustunlar ekran emas, quti kengligiga qarab: kampus dialogi keng ekranda ham tor.
    <div className="@container flex flex-col gap-3">
      <div>
        <h3 className="font-medium">{t('policy.allowedApps')}</h3>
        <p className="text-sm text-muted-foreground">
          {t(active ? 'policy.allowedAppsHint' : 'policy.allowedApps.off')}
        </p>
      </div>
      {apps && <PcApps apps={apps} rows={rows} inherited={hub?.inherited.allowedApps ?? []} onChange={onChange} />}
      {apps ? (
        <details open={manual.length > 0} className="text-sm">
          <summary className="w-fit font-medium text-primary">{t('policy.apps.manual')}</summary>
          <div className="mt-3 flex flex-col gap-3 text-base">{byHand}</div>
        </details>
      ) : (
        byHand
      )}
    </div>
  );
}
