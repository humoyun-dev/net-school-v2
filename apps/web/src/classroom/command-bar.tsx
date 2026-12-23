import { commandSchema, type IssueCommandRequest } from '@netschool/contracts';
import { Lock, LockOpen, Send, Users, X } from 'lucide-react';
import { useState } from 'react';
import { useApi } from '../api/api-context.tsx';
import { useIntent } from '../api/intent.ts';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Button } from '../ui/button.tsx';
import { cn } from '../ui/cn.ts';
import { inputClass } from '../ui/input.tsx';

const LOCK_TEXT_MAX = 200;

// Buyruqlar qatori (sarlavha ostida, doim ko'rinadi): hammaga yoki tanlanganlarga xabar, bloklash, ochish.
// Bitta matn maydoni: "Yuborish" uni xabar qiladi, "Matn bilan bloklash" blok ekranida ko'rsatadi.
// Har tugma — alohida niyat (o'z Idempotency-Key'i).
export function CommandBar(props: { lessonId: string; selected: string[]; onClearSelection: () => void }) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const [text, setText] = useState('');
  const typed = text.trim();
  // Blok matni qisqaroq: sig'masa kompyuterlar matnsiz bloklanadi (tugma nomi ham shunga qarab o'zgaradi).
  const lockText = typed.length <= LOCK_TEXT_MAX ? typed : '';
  const targets = props.selected.length > 0 ? { targetDeviceIds: props.selected } : {};
  const issue = (body: IssueCommandRequest) => (key: string) =>
    api.send('POST', `/api/v1/lessons/${props.lessonId}/commands`, body, commandSchema, { idempotencyKey: key });
  const messageBody: IssueCommandRequest = { type: 'message.show', payload: { text: typed }, ...targets };
  const lockBody: IssueCommandRequest = {
    type: 'overlay.lock',
    payload: lockText ? { message: lockText } : {},
    ...targets,
  };
  const unlockBody: IssueCommandRequest = { type: 'overlay.unlock', payload: {}, ...targets };
  const message = useIntent(issue(messageBody));
  const lock = useIntent(issue(lockBody));
  const unlock = useIntent(issue(unlockBody));
  const error = message.error ?? lock.error ?? unlock.error;
  const scoped = props.selected.length > 0;
  return (
    <section className="command-bar">
      <div className="flex flex-wrap items-center gap-2">
        <div
          className={cn(
            'scope flex h-10 items-center gap-2 rounded-[var(--radius-control)] px-3.5 font-medium',
            scoped ? 'bg-primary text-primary-foreground' : 'bg-hover',
          )}
        >
          <Users aria-hidden className="size-[18px]" />
          {scoped ? t('cmd.scopeSelected', { n: props.selected.length }) : t('cmd.scopeAll')}
          {scoped && (
            <button
              type="button"
              aria-label={t('grid.clearSelection')}
              title={t('grid.clearSelection')}
              onClick={props.onClearSelection}
              className="-mr-1.5 grid size-7 place-items-center rounded-[6px] hover:bg-white/20"
            >
              <X className="size-4" />
            </button>
          )}
        </div>
        <form
          className="flex min-w-[min(100%,300px)] flex-1 items-center gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (typed && (await message.run(JSON.stringify(messageBody)))) setText('');
          }}
        >
          <input
            aria-label={t('cmd.message')}
            placeholder={t('cmd.messagePlaceholder')}
            className={inputClass}
            value={text}
            maxLength={500}
            onChange={(e) => setText(e.target.value)}
          />
          <Button type="submit" title={t('cmd.send')} disabled={!typed || message.pending}>
            <Send />
            <span className="md:max-xl:sr-only">{t('cmd.send')}</span>
          </Button>
        </form>
        <Button
          variant="secondary"
          disabled={lock.pending}
          onClick={async () => {
            if ((await lock.run(JSON.stringify(lockBody))) && lockText) setText('');
          }}
        >
          <Lock />
          {lockText ? t('cmd.lockWithText') : t('cmd.lock')}
        </Button>
        <Button
          variant="secondary"
          disabled={unlock.pending}
          onClick={() => void unlock.run(JSON.stringify(unlockBody))}
        >
          <LockOpen />
          {t('cmd.unlock')}
        </Button>
      </div>
      {error ? (
        <p className="mt-2 text-destructive" role="alert">
          {errorText(error)}
        </p>
      ) : null}
    </section>
  );
}
