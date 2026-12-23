import { type PowerAction, type PowerTarget, powerActionSchema } from '@netschool/contracts';
import { ArrowLeft } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useApi } from '../api/api-context.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Notice } from '../layout/toolbar.tsx';
import { Badge } from '../ui/badge.tsx';
import { Button } from '../ui/button.tsx';
import { When } from '../ui/when.tsx';
import { Result } from './action-list.tsx';
import { useScopeText } from './scope-text.ts';
import { TARGET_TONE } from './tones.ts';
import { TYPE_ICON } from './type-picker.tsx';

const REFRESH_MS = 2_000;
const live = (a: PowerAction | null) => !a || a.status === 'running' || a.status === 'scheduled';
// Muammolilar birinchi: yuzta kompyuter ichidan qidirilmasin.
const ORDER = ['failed', 'unknown', 'sent', 'pending', 'succeeded', 'cancelled'] as const;

// Har kompyuter natijasi; ishlayotgan amal 2 s da yangilanadi, tugagach to'xtaydi.
export function ActionDetail(props: { id: string; onBack: () => void }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const where = useScopeText();
  const [action, setAction] = useState<PowerAction | null>(null);
  const [error, setError] = useState<unknown>(null);

  // Zanjirli so'rov: ishlayotgan/rejalashtirilgan amal 2 s da yangilanadi, tugagach to'xtaydi.
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const a = await api.get(`/api/v1/power-actions/${props.id}`, powerActionSchema, abort.signal);
        setAction(a);
        setError(null);
        if (live(a)) timer = setTimeout(load, REFRESH_MS);
      } catch (err) {
        if (abort.signal.aborted) return;
        setError(err);
        timer = setTimeout(load, REFRESH_MS);
      }
    };
    void load();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [api, props.id]);

  async function cancel() {
    try {
      setAction(await api.send('POST', `/api/v1/power-actions/${props.id}/cancel`, undefined, powerActionSchema));
    } catch (err) {
      setError(err);
    }
  }

  const why = (x: PowerTarget) =>
    [
      x.reason ? t(`power.reason.${x.reason}`) : x.status === 'unknown' && t('power.unknownHint'),
      x.forcedAt && t('power.forcedHint'),
    ]
      .filter(Boolean)
      .join('. ');
  // Bir xil natija va sabab bitta guruh: sabab har kompyuterda takrorlanmaydi.
  const groups = ORDER.flatMap((status) => {
    const same = (action?.targets ?? []).filter((x) => x.status === status);
    return [...new Set(same.map(why))].map((reason) => ({
      status,
      reason,
      computers: same.filter((x) => why(x) === reason),
    }));
  });
  const Icon = action ? TYPE_ICON[action.type] : null;
  return (
    <section className="flex flex-col gap-4">
      <Button variant="link" className="h-auto self-start px-0" onClick={props.onBack}>
        <ArrowLeft />
        {t('power.recent')}
      </Button>
      {error ? (
        <p className="text-destructive" role="alert">
          {errorText(error)}
        </p>
      ) : null}
      {!action && !error && <Notice>{t('common.loading')}</Notice>}
      {action && (
        <>
          <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
            <div className="min-w-[min(100%,320px)] flex-1">
              <h2 className="flex items-center gap-2.5 font-display text-xl font-semibold">
                {Icon && <Icon aria-hidden className="size-6 shrink-0 text-primary" />}
                {t(`power.type.${action.type}`)}
              </h2>
              <p className="mt-1">{where(action.scope)}</p>
              <p className="flex flex-wrap gap-x-4">
                <When at={action.runAt} />
                <Result action={action} />
              </p>
            </div>
            {live(action) && (
              <Button variant="secondary" onClick={() => void cancel()}>
                {t('power.cancel')}
              </Button>
            )}
          </div>
          {groups.length > 0 && (
            <div className="group-box">
              {groups.map((g) => (
                <section
                  key={`${g.status} ${g.reason}`}
                  className={`power-${g.status} flex flex-col gap-2.5 border-separator p-4 [&+&]:border-t`}
                >
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                    <h3>
                      <Badge tone={TARGET_TONE[g.status]} className="tabular">
                        {t(`power.target.${g.status}`)}: {g.computers.length}
                      </Badge>
                    </h3>
                    {g.reason && <p className="text-sm text-muted-foreground">{g.reason}</p>}
                  </div>
                  <ul className="grid grid-cols-[repeat(auto-fill,minmax(130px,1fr))] gap-x-4 gap-y-1.5 font-medium">
                    {g.computers.map((x) => (
                      <li key={x.deviceId} className="truncate" title={x.hostname}>
                        {x.hostname}
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
