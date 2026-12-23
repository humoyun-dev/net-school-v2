import { type PowerPreview, type PreviewPowerRequest, powerPreviewSchema } from '@netschool/contracts';
import { type ReactNode, useRef, useState } from 'react';
import { useApi } from '../api/api-context.tsx';
import { ApiFailure } from '../api/client.ts';
import { createIntent } from '../api/intent.ts';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import type { StringKey } from '../i18n/strings.ts';
import { toast } from '../ui/toast.tsx';
import { useWhen } from '../ui/when.tsx';
import { ConfirmDialog } from './confirm-dialog.tsx';

interface Flow<R, P> {
  preview: (request: R) => Promise<P>;
  submit: (request: R, count: number, key: string, preview: P) => Promise<unknown>;
  title: (request: R) => string;
  facts: (preview: P, request: R) => ReactNode;
}

// Preview → tasdiq oynasi → yuborish. 409 confirmation_required: son o'zgargan — preview yangilanadi, qayta yoziladi.
export function useConfirmedFlow<R, P extends { deviceCount: number }>(flow: Flow<R, P>, onDone: () => void) {
  const t = useT();
  const errorText = useErrorText();
  const [open, setOpen] = useState<{ request: R; preview: P; run: () => Promise<unknown> } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);

  function invalidate() {
    generation.current++;
    setOpen(null);
    setError(null);
    setPending(false);
  }

  async function preview(request: R) {
    const version = ++generation.current;
    setError(null);
    try {
      const p = await flow.preview(request);
      if (version !== generation.current) return;
      const intent = createIntent((key) => flow.submit(request, p.deviceCount, key, p));
      setOpen({ request, preview: p, run: intent.run });
    } catch (err) {
      if (version !== generation.current) return;
      setOpen(null);
      setError(errorText(err));
    }
  }

  async function confirm() {
    if (!open || pending) return;
    let version = generation.current;
    setPending(true);
    setError(null);
    try {
      await open.run();
      if (version !== generation.current) return;
      setOpen(null);
      toast(t('common.accepted'));
      onDone();
    } catch (err) {
      if (version !== generation.current) return;
      if (err instanceof ApiFailure && err.code === 'confirmation_required') {
        version++;
        await preview(open.request);
        if (generation.current === version) setError(t('error.confirmation_required'));
      } else {
        setError(errorText(err));
      }
    } finally {
      if (generation.current === version) setPending(false);
    }
  }

  const dialog = open ? (
    <ConfirmDialog
      title={flow.title(open.request)}
      preview={open.preview}
      facts={flow.facts(open.preview, open.request)}
      pending={pending}
      error={error}
      onConfirm={() => void confirm()}
      onCancel={invalidate}
    />
  ) : null;
  return { invalidate, preview, dialog, error: open ? null : error };
}

// Quvvat amali va jadvali uchun.
export function useConfirmedRequest(
  scopeNames: string[],
  submit: (request: PreviewPowerRequest, count: number, key: string, preview: PowerPreview) => Promise<unknown>,
  onDone: () => void,
) {
  const api = useApi();
  const t = useT();
  const when = useWhen();
  return useConfirmedFlow<PreviewPowerRequest, PowerPreview & { scopeNames: string[] }>(
    {
      preview: async (request) => ({
        ...(await api.send('POST', '/api/v1/power-actions/preview', request, powerPreviewSchema)),
        scopeNames,
      }),
      submit,
      title: ({ type }) => t('power.confirm.title', { type: t(`power.type.${type}`) }),
      facts: (p, request) => (
        <>
          <li className="max-h-24 overflow-auto break-words">
            {[t(`power.scope.${request.scope.kind}`), ...p.scopeNames].join(', ')}
          </li>
          <li>
            {'rule' in request
              ? `${request.rule.daysOfWeek.map((d) => t(`power.day.${d}` as StringKey)).join(', ')}, ${request.rule.timeOfDay} (${request.rule.timezone})`
              : request.runAt
                ? when(request.runAt)
                : t('power.now')}
          </li>
          {p.unbound > 0 && <li className="text-muted-foreground">{t('power.confirm.unbound', { n: p.unbound })}</li>}
          <li className="text-muted-foreground">
            {p.agentOnline === null || p.agentOffline === null
              ? t('power.confirm.noMesh')
              : t('power.confirm.agents', { on: p.agentOnline, off: p.agentOffline })}
          </li>
        </>
      ),
    },
    onDone,
  );
}
