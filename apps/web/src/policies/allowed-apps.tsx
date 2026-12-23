import { allowedAppSchema, MAX_ALLOWED_APPS } from '@netschool/contracts';
import { Plus, Trash2 } from 'lucide-react';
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

// P2h: dastur taqiqidan istisno (imzo bo'yicha). Satrlarni olish: Get-AppLockerFileInformation.
export function AllowedAppsEditor({
  rows,
  onChange,
  invalid,
  active,
}: {
  rows: AllowedAppRow[];
  onChange: (rows: AllowedAppRow[]) => void;
  invalid: boolean;
  // Taqiq amaldami: o'chiq bo'lsa ro'yxat saqlanadi, lekin hech narsa qilmaydi.
  active: boolean;
}) {
  const t = useT();
  const set = (i: number, key: keyof AllowedAppRow, value: string) => {
    const patch: Partial<AllowedAppRow> = { [key]: value };
    // AppLocker satri "NASHRIYOT\MAHSULOT\FAYL,versiya": to'liq qo'yilsa ikki maydonga o'zi bo'linadi.
    const [publisher, product] = value.split('\\');
    if (key === 'publisher' && product) Object.assign(patch, { publisher, product });
    onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  };
  const cell = (i: number, key: keyof AllowedAppRow, maxLength: number, placeholder: string) => (
    <label className={cn('flex min-w-0 flex-col gap-1', key !== 'name' && '@max-lg:col-span-2')}>
      <span className={cn('text-sm text-muted-foreground', i > 0 && '@lg:sr-only')}>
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
  return (
    // Ustunlar ekran emas, quti kengligiga qarab: kampus dialogi keng ekranda ham tor.
    <div className="@container flex flex-col gap-3">
      <div>
        <h3 className="font-medium">{t('policy.allowedApps')}</h3>
        <p className="text-sm text-muted-foreground">
          {t(active ? 'policy.allowedAppsHint' : 'policy.allowedApps.off')}
        </p>
      </div>
      {rows.map((_, i) => (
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
    </div>
  );
}
