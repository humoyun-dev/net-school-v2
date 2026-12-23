import {
  baselinePolicyResponseSchema,
  type PolicyVersion,
  policyImpactSchema,
  policyVersionSchema,
  policyVersionsResponseSchema,
} from '@netschool/contracts';
import { useCallback, useEffect, useState } from 'react';
import type { z } from 'zod';
import { useAdminSites } from '../admin/common.tsx';
import { useApi } from '../api/api-context.tsx';
import { ApiFailure } from '../api/client.ts';
import { RequireRole } from '../auth/require-role.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Notice, Toolbar } from '../layout/toolbar.tsx';
import { useConfirmedFlow } from '../power/use-confirmed-request.tsx';
import { Badge } from '../ui/badge.tsx';
import { Button } from '../ui/button.tsx';
import { Select } from '../ui/input.tsx';
import { Section } from '../ui/section.tsx';
import { toast } from '../ui/toast.tsx';
import { useWhen, When } from '../ui/when.tsx';
import { BaselineFields, type BaselineForm, blocksApps, documentOf, formOf, inheritedOf } from './baseline-fields.tsx';
import { SuspensionsSection } from './suspensions.tsx';

type Loaded = z.infer<typeof baselinePolicyResponseSchema> & { versions: PolicyVersion[] };
// Yozish so'rovi (saqlash yoki tiklash); `confirmDeviceCount` tasdiqdan keyin qo'shiladi.
interface Req {
  method: 'PUT' | 'POST';
  path: string;
  body: unknown;
}

export function PoliciesPage() {
  return (
    <RequireRole anyOf={['school_admin', 'it_support']}>
      <PoliciesPanel />
    </RequireRole>
  );
}

function PoliciesPanel() {
  const api = useApi();
  const t = useT();
  const when = useWhen();
  const errorText = useErrorText();
  const { sites, orgWide, error: sitesError, reload: reloadSites } = useAdminSites(['school_admin', 'it_support']);
  // null — butun tashkilot (faqat org admin); bino admini birinchi binosidan boshlaydi.
  const [picked, setPicked] = useState<string | null>(null);
  const siteId = picked ?? (orgWide ? null : (sites?.[0]?.id ?? null));
  const [data, setData] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [form, setForm] = useState<BaselineForm>(formOf(null));
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const query = siteId ? `?siteId=${siteId}` : '';
  const current = data?.current ?? null;
  const dirty = JSON.stringify(form) !== JSON.stringify(formOf(current?.document));

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const [base, list] = await Promise.all([
        api.get(`/api/v1/policies/baseline${query}`, baselinePolicyResponseSchema, signal),
        api.get(`/api/v1/policies/baseline/versions${query}`, policyVersionsResponseSchema, signal),
      ]);
      if (signal?.aborted) return;
      setData({ ...base, versions: list.versions });
      setForm(formOf(base.current?.document));
    },
    [api, query],
  );
  // Boshqa ko'lamga o'tganda eski forma ko'rinmaydi: aks holda u yangi ko'lamga saqlanib qolishi mumkin.
  const open = useCallback(
    (signal?: AbortSignal) => {
      if (!orgWide && siteId === null) return;
      setData(null);
      setForm(formOf(null));
      setLoadError(null);
      load(signal).catch((err) => !signal?.aborted && setLoadError(err));
    },
    [load, orgWide, siteId],
  );
  useEffect(() => {
    const abort = new AbortController();
    open(abort.signal);
    return () => abort.abort();
  }, [open]);

  const fail = (err: unknown) => {
    const conflict = err instanceof ApiFailure && err.code === 'conflict';
    setError(conflict ? t('policy.conflict') : errorText(err));
  };

  const submit = async (r: Req, count?: number) => {
    const sep = r.path.includes('?') ? '&' : '?';
    const saved = await api.send(
      r.method,
      count === undefined ? r.path : `${r.path}${sep}confirmDeviceCount=${count}`,
      r.body,
      policyVersionSchema,
      { headers: { 'if-match': String(current?.version ?? 0) } },
    );
    setData((d) => d && { ...d, current: saved });
    setForm(formOf(saved.document));
    await load().catch(() => undefined);
  };
  // Dastur taqiqi o'chiqdan yoqiqqa o'tsa — ta'sir qiladigan qurilmalar sonini tasdiqlash (spec §5.1).
  const confirmFlow = useConfirmedFlow<Req, { deviceCount: number }>(
    {
      preview: () => api.get(`/api/v1/policies/baseline/impact${query}`, policyImpactSchema),
      submit: (r, count) => submit(r, count),
      title: () => t('policy.confirm.title'),
      facts: () => <li className="text-muted-foreground">{t('policy.confirm.hint')}</li>,
    },
    () => undefined,
  );
  const clearError = () => {
    setError(null);
    confirmFlow.invalidate();
  };
  const run = async (r: Req, doc: unknown) => {
    clearError();
    if (blocksApps(doc) && !blocksApps(current?.document)) {
      await confirmFlow.preview(r);
      return;
    }
    setPending(true);
    try {
      await submit(r);
      toast(t('policy.saved'));
    } catch (err) {
      fail(err);
    } finally {
      setPending(false);
    }
  };

  const save = async () => {
    const { document: body, invalid, appsInvalid } = documentOf(form);
    if (invalid !== null) return setError(t('policy.invalidPattern', { p: invalid }));
    if (appsInvalid) return setError(t('policy.appsInvalid'));
    await run({ method: 'PUT', path: `/api/v1/policies/baseline${query}`, body }, body);
  };
  // Hub'dan qayta o'qiladi: boshqa admin o'zgartirgan bo'lsa (409) uning holati chiqadi.
  const discard = async () => {
    clearError();
    setPending(true);
    await load().catch(fail);
    setPending(false);
  };
  const restore = (v: PolicyVersion) =>
    run({ method: 'POST', path: `/api/v1/policies/baseline/versions/${v.id}/restore`, body: undefined }, v.document);
  const describe = (v: PolicyVersion) => {
    const f = formOf(v.document);
    const blocked = f.blocked === '' ? 0 : f.blocked.split('\n').length;
    const rules = Object.values(f).filter((x) => x === true).length;
    const parts = [
      blocked > 0 && t('policy.versions.sites', { n: blocked }),
      rules > 0 && t('policy.versions.rules', { n: rules }),
      v.restoredFrom && t('policy.restoredFrom'),
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(', ') : t('policy.web.mode.off');
  };

  const failed = error ?? confirmFlow.error;
  const notLoaded = loadError ?? sitesError;
  return (
    <div className="flex min-h-full flex-col">
      <Toolbar
        title={t('nav.policies')}
        subtitle={t('policy.subtitle')}
        below={
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <label className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <span className="field-label">{t('policy.scope')}</span>
              <Select
                value={siteId ?? ''}
                disabled={dirty || pending}
                aria-describedby="policy-scope-hint"
                onChange={(e) => {
                  clearError();
                  setPicked(e.target.value === '' ? null : e.target.value);
                }}
              >
                {orgWide && <option value="">{t('policy.scope.org')}</option>}
                {sites?.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </Select>
            </label>
            <p id="policy-scope-hint" className="min-w-64 flex-1 text-sm text-muted-foreground">
              {t(dirty ? 'policy.scope.dirty' : siteId === null ? 'policy.scope.orgHint' : 'policy.scope.siteHint')}
            </p>
          </div>
        }
      />
      {!data ? (
        notLoaded ? (
          <Notice
            tone="error"
            action={
              <Button
                variant="secondary"
                onClick={() => {
                  reloadSites();
                  open();
                }}
              >
                {t('common.retry')}
              </Button>
            }
          >
            {errorText(notLoaded)}
          </Notice>
        ) : (
          <Notice>{t('common.loading')}</Notice>
        )
      ) : (
        <div className="page flex-1 xl:grid xl:grid-cols-[minmax(0,1fr)_380px] xl:content-start xl:items-start xl:gap-8">
          <form
            id="policy-form"
            className="flex flex-col gap-7"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <BaselineFields
              form={form}
              onChange={(next) => {
                clearError();
                setForm(next);
              }}
              hub={{ siteId, inherited: inheritedOf(data.effective, current?.document) }}
            />
          </form>
          <aside className="flex flex-col gap-7">
            {data.effective.os.blockAppInstall &&
              (siteId ? (
                <SuspensionsSection siteId={siteId} />
              ) : (
                <Section title={t('suspend.title')}>
                  <p className="p-4 text-sm text-muted-foreground">{t('suspend.pickSite')}</p>
                </Section>
              ))}
            <Section title={t('policy.versions')}>
              {data.versions.length === 0 ? (
                <p className="p-4 text-sm text-muted-foreground">{t('policy.none')}</p>
              ) : (
                <ul className="max-h-[420px] overflow-y-auto">
                  {data.versions.map((v) => (
                    <li key={v.id} className="group-row flex-wrap">
                      <div className="flex min-w-0 flex-1 flex-col">
                        <When at={v.createdAt} className="font-medium text-foreground" />
                        <span className="text-sm text-muted-foreground first-letter:uppercase">{describe(v)}</span>
                      </div>
                      {v.version === current?.version ? (
                        <Badge>{t('policy.versions.current')}</Badge>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="text-primary"
                          disabled={pending || dirty}
                          aria-label={`${t('policy.restore')}: ${when(v.createdAt)}`}
                          onClick={() => void restore(v)}
                        >
                          {t('policy.restore')}
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </Section>
            {!dirty && failed && (
              <p role="alert" className="text-sm text-destructive">
                {failed}
              </p>
            )}
          </aside>
        </div>
      )}
      {dirty && (
        <div className="sticky bottom-0 z-20 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-separator bg-card px-4 py-3 shadow-window md:px-8">
          <p role={failed ? 'alert' : 'status'} className={failed ? 'text-destructive' : 'font-medium'}>
            {failed ?? t('policy.unsaved')}
          </p>
          <div className="ml-auto flex gap-2">
            <Button variant="secondary" disabled={pending} onClick={() => void discard()}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" form="policy-form" disabled={pending}>
              {t('common.save')}
            </Button>
          </div>
        </div>
      )}
      {confirmFlow.dialog}
    </div>
  );
}
