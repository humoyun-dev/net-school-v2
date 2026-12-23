import {
  type AccountActionType,
  type AccountInventory,
  accountInventorySchema,
  type PowerScope,
} from '@netschool/contracts';
import { useEffect, useMemo, useState } from 'react';
import { useAdminSites, useLoad } from '../admin/common.tsx';
import { useApi } from '../api/api-context.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Notice } from '../layout/toolbar.tsx';
import { Button } from '../ui/button.tsx';
import { ChoiceRow } from '../ui/section.tsx';

const MAX_ACCOUNTS = 10;

// Bir xil nom (Windows'da registr farqi yo'q) bitta qator bo'ladi, sonlari qo'shiladi; ko'p uchragani oldin.
function sumByName(items: { name: string; devices: number }[]) {
  const found = new Map<string, { name: string; devices: number }>();
  for (const { name, devices } of items) {
    const entry = found.get(name.toLowerCase());
    if (entry) entry.devices += devices;
    else found.set(name.toLowerCase(), { name, devices });
  }
  return [...found.values()].toSorted((a, b) => b.devices - a.devices || a.name.localeCompare(b.name));
}

const merge = (lists: AccountInventory[]) => ({
  total: lists.reduce((sum, l) => sum + l.devicesTotal, 0),
  reporting: lists.reduce((sum, l) => sum + l.devicesReporting, 0),
  demote: sumByName(lists.flatMap((l) => l.accounts.map((a) => ({ name: a.name, devices: a.adminOnDevices })))),
  restore: sumByName(lists.flatMap((l) => l.demoted)),
});

// Hisob nomi hech qachon qo'lda yozilmaydi: olish — admin inventaridan, qaytarish — hub'ning `demoted` ro'yxatidan.
// Amal turi o'zgarsa ota-komponent `key` bilan qayta mount qiladi (tanlov tozalanadi).
export function AccountPicker(props: {
  type: AccountActionType;
  scope: PowerScope | null;
  onChange: (accounts: string[]) => void;
}) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const { sites, orgWide, error: sitesError } = useAdminSites(['school_admin', 'it_support']);
  const [chosen, setChosen] = useState<string[]>([]);
  const { type, scope, onChange } = props;

  // Ro'yxat tanlangan binolardan. Xona yoki kompyuter tanlansa (inventar binodan mayda bo'linmaydi) — hamma binodan;
  // tashkilot bo'yicha so'rov faqat bosh administratorga ochiq.
  const siteIds = scope?.kind === 'sites' ? scope.siteIds : orgWide ? null : sites?.map((s) => s.id);
  const queries = siteIds === null ? [''] : siteIds?.map((id) => `?siteId=${id}`);
  const inventory = useLoad(queries ? queries.toSorted().join() : null, async (signal) =>
    merge(
      await Promise.all(
        (queries ?? []).map((q) => api.get(`/api/v1/account-actions/inventory${q}`, accountInventorySchema, signal)),
      ),
    ),
  );
  const data = inventory.data;
  const options = data?.[type];
  // Joy o'zgarganda yangi ro'yxatda ham bor hisoblar tanlangan holicha qoladi.
  const picked = useMemo(() => chosen.filter((name) => options?.some((o) => o.name === name)), [chosen, options]);
  useEffect(() => onChange(picked), [picked, onChange]);

  const full = picked.length >= MAX_ACCOUNTS;
  const toggle = (name: string) =>
    setChosen(picked.includes(name) ? picked.filter((x) => x !== name) : [...picked, name]);
  const error = sitesError ?? inventory.error;
  const demote = type === 'demote';
  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="mb-2 text-base font-semibold">{t('account.names')}</legend>
      {demote && <p className="-mt-1 text-sm text-muted-foreground">{t('account.names.hint')}</p>}
      <div className="group-box overflow-hidden">
        {error ? (
          <Notice tone="error" className="py-6">
            {errorText(error)}
          </Notice>
        ) : !data || !options ? (
          <Notice className="py-6">{t('common.loading')}</Notice>
        ) : demote && data.reporting === 0 && data.total > 0 ? (
          <Notice
            className="py-6"
            action={
              <Button variant="secondary" size="sm" onClick={inventory.reload}>
                {t('common.retry')}
              </Button>
            }
          >
            {t('account.noInventory')}
          </Notice>
        ) : options.length === 0 ? (
          <Notice className="py-6">{t(`account.noNames.${type}`)}</Notice>
        ) : (
          <div className="max-h-80 overflow-y-auto">
            {options.map((o) => (
              <ChoiceRow
                key={o.name}
                control={
                  <input
                    type="checkbox"
                    checked={picked.includes(o.name)}
                    disabled={full && !picked.includes(o.name)}
                    onChange={() => toggle(o.name)}
                  />
                }
              >
                <span className="font-medium break-all">{o.name}</span>
                {/* Qaytarishda son ko'rsatilmaydi: hub keyingi qaytarishlarni ayirmaydi. */}
                {demote && (
                  <span className="tabular block text-sm text-muted-foreground">
                    {t('account.adminOn', { n: o.devices })}
                  </span>
                )}
              </ChoiceRow>
            ))}
          </div>
        )}
      </div>
      {full && <p className="text-sm text-muted-foreground">{t('account.limit', { n: MAX_ACCOUNTS })}</p>}
      {demote && data && data.reporting > 0 && data.reporting < data.total && (
        <p className="text-sm text-muted-foreground">{t('account.coverage', { r: data.reporting, t: data.total })}</p>
      )}
    </fieldset>
  );
}
