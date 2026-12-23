import { type AccountAction, type AccountTarget, accountActionSchema } from '@netschool/contracts';
import { ChevronLeft } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { z } from 'zod';
import { useApi } from '../api/api-context.tsx';
import { ApiFailure } from '../api/client.ts';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Notice, Toolbar } from '../layout/toolbar.tsx';
import { Progress, TargetGroups } from '../software/progress.tsx';
import { Button } from '../ui/button.tsx';
import { When } from '../ui/when.tsx';

const actionsSchema = z.object({ actions: z.array(accountActionSchema) });
const LIST_REFRESH_MS = 5_000;
const DETAIL_REFRESH_MS = 2_000;

export function AccountList(props: { onOpen: (id: string) => void }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const [actions, setActions] = useState<AccountAction[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        setActions((await api.get('/api/v1/account-actions?limit=50', actionsSchema, abort.signal)).actions);
        setError(null);
      } catch (err) {
        if (!abort.signal.aborted) setError(err);
      }
      if (!abort.signal.aborted) timer = setTimeout(load, LIST_REFRESH_MS);
    };
    void load();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [api]);
  return (
    <section>
      <h2 className="mb-2.5 text-lg font-semibold">{t('account.history')}</h2>
      <div className="group-box overflow-hidden">
        {!actions ? (
          <Notice tone={error ? 'error' : 'muted'}>{error ? errorText(error) : t('common.loading')}</Notice>
        ) : actions.length === 0 ? (
          <Notice>{t('account.history.empty')}</Notice>
        ) : (
          actions.map((a) => (
            <button
              key={a.id}
              type="button"
              className="group-row w-full flex-col items-stretch gap-2 py-3.5 text-left hover:bg-hover"
              onClick={() => props.onOpen(a.id)}
            >
              <span className="flex flex-wrap items-baseline gap-x-3">
                <span className="min-w-0 flex-1 font-medium">{t(`account.type.${a.type}`)}</span>
                <When at={a.createdAt} />
              </span>
              <span className="text-sm break-words text-muted-foreground">{a.accounts.join(', ')}</span>
              <Progress summary={a.summary} />
            </button>
          ))
        )}
      </div>
    </section>
  );
}

// Har kompyuter natijasi; kutilayotgani bor ekan 2 s da yangilanadi.
export function AccountDetail(props: { id: string }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const [action, setAction] = useState<AccountAction | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const a = await api.get(`/api/v1/account-actions/${props.id}`, accountActionSchema, abort.signal);
        setAction(a);
        setError(null);
        if (a.summary.pending > 0) timer = setTimeout(load, DETAIL_REFRESH_MS);
      } catch (err) {
        if (abort.signal.aborted) return;
        setError(err);
        // 4xx (ruxsat yo'q, topilmadi) takrorlanganda ham o'zgarmaydi; tarmoq xatosi va 5xx qayta uriniladi.
        if (err instanceof ApiFailure && err.status >= 400 && err.status < 500) return;
        timer = setTimeout(load, DETAIL_REFRESH_MS);
      }
    };
    void load();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [api, props.id]);

  // Bitta hisob tanlangan bo'lsa nomi sarlavhada bor, har qatorda takrorlanmaydi.
  const note = (target: AccountTarget) => (
    <>
      {target.reason && <p>{t(`account.code.${target.reason}`)}</p>}
      {target.results.map((r) => {
        const text = t(r.code ? `account.code.${r.code}` : `rollout.target.${r.outcome}`);
        return <p key={r.account}>{action?.accounts.length === 1 ? text : `${r.account}: ${text}`}</p>;
      })}
    </>
  );
  return (
    <>
      <Toolbar
        leading={
          <Button asChild variant="ghost" size="icon" aria-label={t('nav.accounts')} className="-ml-2">
            <Link to="/accounts">
              <ChevronLeft />
            </Link>
          </Button>
        }
        title={
          // Uzun nom telefonda kesilmasin.
          <span className="block whitespace-normal">
            {action ? t(`account.type.${action.type}`) : t('nav.accounts')}
          </span>
        }
        subtitle={
          action && (
            <>
              {action.accounts.join(', ')}
              <When at={action.createdAt} className="ml-3 text-base" />
            </>
          )
        }
      />
      <div className="page">
        {error ? (
          <p className="text-destructive" role="alert">
            {errorText(error)}
          </p>
        ) : null}
        {!action && !error && <Notice>{t('common.loading')}</Notice>}
        {action && (
          <>
            <Progress summary={action.summary} />
            <TargetGroups targets={(action.targets ?? []).map((x) => ({ ...x, note: note(x) }))} />
          </>
        )}
      </div>
    </>
  );
}
