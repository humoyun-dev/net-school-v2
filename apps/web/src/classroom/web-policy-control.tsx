import { lessonPolicyResponseSchema, policyVersionSchema } from '@netschool/contracts';
import { Globe } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useApi } from '../api/api-context.tsx';
import { ApiFailure } from '../api/client.ts';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { parsePatterns } from '../policies/patterns.ts';
import { Button } from '../ui/button.tsx';
import { Field, inputClass } from '../ui/input.tsx';
import { toast } from '../ui/toast.tsx';

type Mode = 'off' | 'allowlist' | 'blocklist';
const MODES: Mode[] = ['off', 'allowlist', 'blocklist'];
const SITES_EXAMPLE = '*.wikipedia.org\n*.khanacademy.org';

// Dars web siyosati (o'qituvchi): o'chiq / faqat shu saytlar / shu saytlar bloklangan. Bazaviy blok doim ustun
// (hub va extension tomonida); bu yerda faqat dars qatlami versiyalanadi.
export function WebPolicyControl(props: { lessonId: string }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>('off');
  const [text, setText] = useState('');
  const [version, setVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    api
      .get(`/api/v1/lessons/${props.lessonId}/policy`, lessonPolicyResponseSchema, abort.signal)
      .then((r) => {
        const doc = r.current?.document as { web?: { mode?: Mode; patterns?: string[] } } | undefined;
        setVersion(r.current?.version ?? 0);
        setMode(doc?.web?.mode ?? 'off');
        setText((doc?.web?.patterns ?? []).join('\n'));
      })
      .catch(() => undefined);
    return () => abort.abort();
  }, [api, open, props.lessonId]);

  const save = async () => {
    const parsed = parsePatterns(text);
    if (parsed.invalid !== null) {
      setError(t('policy.invalidPattern', { p: parsed.invalid }));
      return;
    }
    setPending(true);
    setError(null);
    try {
      const saved = await api.send(
        'PUT',
        `/api/v1/lessons/${props.lessonId}/policy`,
        { schemaVersion: 1, web: { mode, patterns: parsed.patterns } },
        policyVersionSchema,
        { headers: { 'if-match': String(version) } },
      );
      setVersion(saved.version);
      setOpen(false);
      toast(t('common.done'));
    } catch (err) {
      setError(err instanceof ApiFailure && err.code === 'conflict' ? t('policy.conflict') : errorText(err));
    } finally {
      setPending(false);
    }
  };

  return (
    // Tor ekranda oyna tugmaga emas, ekran chetlariga tekislanadi: aks holda chapdan kesilib qoladi.
    <div className="lg:relative">
      <Button variant="secondary" title={t('policy.web')} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Globe />
        <span className="md:max-xl:sr-only">{t('policy.web')}</span>
      </Button>
      {open && (
        <form
          className="absolute inset-x-4 z-20 mt-2 flex flex-col gap-4 lg:right-0 lg:left-auto lg:w-[360px] rounded-[var(--radius-group)] bg-card p-5 shadow-window"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <fieldset className="flex flex-col">
            <legend className="mb-2 font-semibold">{t('policy.web.mode')}</legend>
            {MODES.map((m) => (
              <label key={m} className="flex min-h-10 items-center gap-3">
                <input type="radio" name="web-mode" checked={mode === m} onChange={() => setMode(m)} />
                {t(`policy.web.mode.${m}`)}
              </label>
            ))}
          </fieldset>
          {mode !== 'off' && (
            <div className="flex flex-col gap-1.5">
              <Field label={t('policy.web.patterns')}>
                <textarea
                  className={`${inputClass} h-28 py-2`}
                  placeholder={SITES_EXAMPLE}
                  spellCheck={false}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                />
              </Field>
              <p className="text-sm text-muted-foreground">{t('policy.sitesHint')}</p>
              {mode === 'allowlist' && text.trim() === '' && (
                <p className="text-sm text-warning">{t('policy.web.emptyAllow')}</p>
              )}
            </div>
          )}
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <div className="flex items-center gap-4">
            <p className="flex-1 text-sm text-muted-foreground">{t('policy.web.lessonOnly')}</p>
            <Button type="submit" disabled={pending}>
              {t('common.save')}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
