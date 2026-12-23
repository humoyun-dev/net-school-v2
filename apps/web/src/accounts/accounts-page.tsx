import {
  type AccountActionType,
  type AccountPreview,
  accountActionSchema,
  accountActionTypeSchema,
  accountPreviewSchema,
  type PowerScope,
  type PreviewAccountActionRequest,
} from '@netschool/contracts';
import { useCallback, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useApi } from '../api/api-context.tsx';
import { RequireRole } from '../auth/require-role.tsx';
import { isOrgAdmin, useMe } from '../auth/session.tsx';
import { useT } from '../i18n/i18n.tsx';
import { Toolbar } from '../layout/toolbar.tsx';
import { PowerColumns } from '../power/power-columns.tsx';
import { ScopePicker } from '../power/scope-picker.tsx';
import { useConfirmedFlow } from '../power/use-confirmed-request.tsx';
import { Button } from '../ui/button.tsx';
import { ChoiceRow } from '../ui/section.tsx';
import { AccountPicker } from './account-picker.tsx';
import { AccountDetail, AccountList } from './account-results.tsx';

export function AccountsPage() {
  return (
    <RequireRole anyOf={['school_admin', 'it_support']}>
      <AccountsPanel />
    </RequireRole>
  );
}

// Natija sahifasi URL'da: brauzerning "orqaga" tugmasi formaga qaytaradi.
function AccountsPanel() {
  const [params, setParams] = useSearchParams();
  const action = params.get('action');
  const open = (id: string) => setParams({ action: id });
  return action ? <AccountDetail key={action} id={action} /> : <AccountForm onOpen={open} />;
}

// Dizayn §5.3: nima, qayerda, qaysi hisoblar → preview → tasdiq → har kompyuter natijasi.
function AccountForm(props: { onOpen: (id: string) => void }) {
  const api = useApi();
  const t = useT();
  const orgWide = isOrgAdmin(useMe());
  const [type, setType] = useState<AccountActionType>('demote');
  const [scope, setScope] = useState<PowerScope | null>(null);
  const [accounts, setAccounts] = useState<string[]>([]);
  const onScope = useCallback((s: PowerScope | null) => setScope(s), []);
  const request = useConfirmedFlow<PreviewAccountActionRequest, AccountPreview>(
    {
      preview: (body) => api.send('POST', '/api/v1/account-actions/preview', body, accountPreviewSchema),
      submit: async (body, count, key) => {
        const created = await api.send(
          'POST',
          '/api/v1/account-actions',
          { ...body, confirmDeviceCount: count },
          accountActionSchema,
          { idempotencyKey: key },
        );
        props.onOpen(created.id);
      },
      title: (body) => t(`account.type.${body.type}`),
      facts: (p, body) => (
        <>
          <li>{t('account.confirm.accounts', { names: body.accounts.join(', ') })}</li>
          {/* Qaytarishda admin sonlari "allaqachon admin" ma'nosida — ko'rsatilmaydi. */}
          {body.type === 'demote' && (
            <>
              <li>{t('account.confirm.adminDevices', { n: p.adminDevices })}</li>
              {p.noOtherAdmin > 0 && (
                <li className="font-semibold text-warning">
                  {t('account.confirm.noOtherAdmin', { n: p.noOtherAdmin })}
                </li>
              )}
              {p.remainingAdmins.length > 0 && (
                <li>
                  {t('account.confirm.remaining', {
                    names: p.remainingAdmins.map((a) => `${a.name} (${a.devices})`).join(', '),
                  })}
                </li>
              )}
            </>
          )}
          {p.offline > 0 && <li className="text-muted-foreground">{t('account.confirm.offline', { n: p.offline })}</li>}
          {p.noInventory > 0 && (
            <li className="text-muted-foreground">{t('account.confirm.noInventory', { n: p.noInventory })}</li>
          )}
          <li className="mt-1 text-sm text-muted-foreground">{t('account.confirm.advisory')}</li>
        </>
      ),
    },
    () => {},
  );
  const ready = scope !== null && accounts.length > 0;

  return (
    <>
      <Toolbar title={t('nav.accounts')} subtitle={t('account.subtitle')} />
      <PowerColumns
        form={
          <form
            className="flex flex-col gap-7"
            onChangeCapture={request.invalidate}
            // "Hammasini tanlash" ham tanlovni o'zgartiradi, lekin change hodisasi bermaydi.
            onClickCapture={(e) => (e.target as Element).closest('button[type=button]') && request.invalidate()}
            onSubmit={(e) => {
              e.preventDefault();
              if (scope && ready) void request.preview({ type, scope, accounts });
            }}
          >
            <fieldset>
              <legend className="mb-2 text-base font-semibold">{t('account.type')}</legend>
              <div className="group-box overflow-hidden">
                {accountActionTypeSchema.options.map((o) => (
                  <ChoiceRow
                    key={o}
                    control={
                      <input
                        type="radio"
                        name="account-type"
                        className="mt-0.5 self-start"
                        checked={type === o}
                        onChange={() => setType(o)}
                      />
                    }
                  >
                    <span className="font-medium">{t(`account.type.${o}`)}</span>
                    <span className="mt-0.5 block text-sm text-muted-foreground">{t(`account.about.${o}`)}</span>
                  </ChoiceRow>
                ))}
              </div>
            </fieldset>
            <ScopePicker orgWide={orgWide} onChange={onScope} />
            <AccountPicker key={type} type={type} scope={scope} onChange={setAccounts} />
            {request.error && (
              <p className="text-sm text-destructive" role="alert">
                {request.error}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
              {!ready && <p className="text-sm text-muted-foreground">{t('account.need')}</p>}
              <Button type="submit" disabled={!ready}>
                {t('power.continue')}
              </Button>
            </div>
          </form>
        }
      >
        <AccountList onOpen={props.onOpen} />
      </PowerColumns>
      {request.dialog}
    </>
  );
}
