import { type PowerAction, powerActionSchema } from '@netschool/contracts';
import { ChevronRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { useApi } from '../api/api-context.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Notice } from '../layout/toolbar.tsx';
import { cn } from '../ui/cn.ts';
import { When } from '../ui/when.tsx';
import { useScopeText } from './scope-text.ts';
import { TYPE_ICON } from './type-picker.tsx';

const listSchema = z.object({ actions: z.array(powerActionSchema) });
const REFRESH_MS = 5_000;

// Yangi amaldan keyin ota-komponent `key` bilan qayta mount qiladi (ro'yxat darhol yangilanadi).
export function ActionList(props: { onOpen: (id: string) => void }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const where = useScopeText();
  const [actions, setActions] = useState<PowerAction[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        setActions((await api.get('/api/v1/power-actions?limit=50', listSchema, abort.signal)).actions);
      } catch (err) {
        // Ro'yxat bor bo'lsa oxirgi holat qoladi, keyingi so'rovda qayta urinadi.
        if (!abort.signal.aborted) setError(err);
      }
      if (!abort.signal.aborted) timer = setTimeout(load, REFRESH_MS);
    };
    void load();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [api]);
  return (
    <section className="flex flex-col gap-2.5">
      <h2 className="text-lg font-semibold">{t('power.recent')}</h2>
      <div className="group-box overflow-hidden">
        {!actions ? (
          <Notice tone={error ? 'error' : 'muted'}>{error ? errorText(error) : t('common.loading')}</Notice>
        ) : actions.length === 0 ? (
          <Notice>{t('power.recent.empty')}</Notice>
        ) : (
          <ul>
            {actions.map((a) => {
              const Icon = TYPE_ICON[a.type];
              return (
                <li key={a.id} className="group-row p-0">
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left outline-offset-[-2px] hover:bg-hover"
                    onClick={() => props.onOpen(a.id)}
                  >
                    <Icon aria-hidden className="size-5 shrink-0 text-primary" />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span>
                        <strong className="font-semibold">{t(`power.type.${a.type}`)}</strong>
                        <span className="ml-2">{where(a.scope)}</span>
                      </span>
                      <span className="flex flex-wrap gap-x-4 text-sm">
                        <When at={a.runAt} />
                        <Result action={a} />
                      </span>
                    </span>
                    <ChevronRight aria-hidden className="size-5 shrink-0 text-muted-foreground/70" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}

// Natija bitta jumlada: "Bajarilmoqda, 5 tasida bajarildi, 1 tasida bajarilmadi". Nol sonlar aytilmaydi.
export function Result({ action }: { action: PowerAction }) {
  const t = useT();
  const counts = (['succeeded', 'failed', 'unknown'] as const)
    .filter((s) => (action.summary[s] ?? 0) > 0)
    .map((s) => ({ text: t(`power.result.${s}`, { n: action.summary[s] ?? 0 }), color: COLOR[s] }));
  const status = { text: t(`power.status.${action.status}`), color: action.status === 'missed' && 'text-warning' };
  const parts = action.status === 'completed' && counts.length > 0 ? counts : [status, ...counts];
  return (
    <span className="tabular text-sm text-muted-foreground">
      {parts.map((p, i) => (
        <span key={p.text}>
          {i > 0 && ', '}
          <span className={cn('inline-block', p.color)}>{p.text}</span>
        </span>
      ))}
    </span>
  );
}

const COLOR = { succeeded: '', failed: 'text-destructive', unknown: 'text-warning' };
