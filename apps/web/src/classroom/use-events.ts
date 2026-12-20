import { commandSchema, eventsResponseSchema } from '@netschool/contracts';
import { useEffect, useReducer, useState } from 'react';
import { useApi } from '../api/api-context.tsx';
import { ApiFailure } from '../api/client.ts';
import { applyCommand, applyPage, emptyLessonState, type LessonState } from './lesson-state.ts';

// Xona voqealari: snapshot + long-poll (wait=25). Xato → 1–30 s backoff. Sahifadan chiqilganda bekor bo'ladi.
export function useLessonEvents(roomId: string): [LessonState, () => void] {
  const api = useApi();
  const [state, setState] = useState<LessonState>(emptyLessonState);

  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const abort = new AbortController();
    let local = emptyLessonState();
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          abort.signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        abort.signal.addEventListener('abort', done, { once: true });
      });
    (async () => {
      let backoff = 1_000;
      while (!abort.signal.aborted) {
        try {
          const after = local.cursor === null ? '' : `&after=${local.cursor}&wait=25`;
          const page = await api.get(
            `/api/v1/events?roomId=${encodeURIComponent(roomId)}${after}`,
            eventsResponseSchema,
            abort.signal,
          );
          let next = applyPage(local, page);
          for (const commandId of next.missingCommands) {
            next = applyCommand(next, await api.get(`/api/v1/commands/${commandId}`, commandSchema, abort.signal));
          }
          if (abort.signal.aborted) return;
          const repeatedSnapshot = page.resync && local.cursor === page.cursor;
          local = next;
          setState(next);
          if (repeatedSnapshot) await sleep(1_000);
          backoff = 1_000;
        } catch (err) {
          if (abort.signal.aborted) return;
          if (err instanceof ApiFailure && err.status === 401) return;
          await sleep(backoff);
          backoff = Math.min(30_000, backoff * 2);
        }
      }
    })();
    return () => abort.abort();
  }, [api, roomId, revision]);

  return [state, refresh];
}
