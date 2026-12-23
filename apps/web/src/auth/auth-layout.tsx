import { type ComponentProps, type FormEvent, type ReactNode, useId, useState } from 'react';
import { useT } from '../i18n/i18n.tsx';
import { AppIcon } from '../ui/app-icon.tsx';
import { Button } from '../ui/button.tsx';
import { cn } from '../ui/cn.ts';
import { Input } from '../ui/input.tsx';

// Bezak sinfi: 4 qator, 6 tadan o'rin (o'rtada yo'lak) — yoniq o'rinlar va qo'l ko'targan bitta o'quvchi.
const SEATS = Array.from({ length: 24 }, (_, seat) => seat);
const LIT = new Set([1, 2, 6, 7, 9, 13, 16, 20, 21, 22]);
const HAND = 10;

// Login va parol sahifalari: chapda doska (telefonda — ingichka tasma), o'ngda bitta forma.
export function AuthLayout(props: {
  title: string;
  intro?: string;
  error: string | null;
  submitLabel: string;
  pending: boolean;
  onSubmit: (e: FormEvent) => void;
  children: ReactNode;
  footer?: string;
}) {
  const t = useT();
  return (
    <div className="flex min-h-dvh flex-col bg-card lg:grid lg:grid-cols-2">
      <div className="flex items-center gap-3 bg-board px-4 py-3 text-chalk lg:flex-col lg:items-start lg:justify-between lg:gap-10 lg:p-12 xl:p-16">
        <div className="flex items-center gap-3 lg:gap-4">
          <AppIcon className="bg-chalk/10 lg:size-12 lg:rounded-[14px]" />
          <span className="font-display text-lg font-semibold tracking-tight lg:text-2xl">{t('app.title')}</span>
        </div>
        <div
          aria-hidden
          className="hidden grid-cols-[22px_22px_36px_22px_22px_22px] gap-x-2 gap-y-3 lg:grid lg:[zoom:2.2] xl:[zoom:2.9]"
        >
          {SEATS.map((seat) => (
            <span key={seat} className={cn('seat', LIT.has(seat) && 'seat-on', seat === HAND && 'seat-help')} />
          ))}
        </div>
        <p className="hidden max-w-[34ch] font-display text-xl text-chalk/90 lg:block">{t('login.subtitle')}</p>
      </div>
      <main className="flex flex-1 justify-center px-4 py-10 sm:py-20 lg:items-center lg:py-10">
        <form onSubmit={props.onSubmit} className="flex w-full max-w-[380px] flex-col gap-5">
          <div>
            <h1 className="font-display text-2xl font-semibold tracking-tight">{props.title}</h1>
            {props.intro && <p className="mt-1.5 text-muted-foreground">{props.intro}</p>}
          </div>
          {props.children}
          {props.error && (
            <p role="alert" className="rounded-[var(--radius-control)] bg-destructive/10 px-4 py-3 text-destructive">
              {props.error}
            </p>
          )}
          <Button type="submit" size="lg" disabled={props.pending} className="mt-1 w-full">
            {props.submitLabel}
          </Button>
          {props.footer && <p className="text-sm text-muted-foreground">{props.footer}</p>}
        </form>
      </main>
    </div>
  );
}

// Yorliq maydon ustida, izoh ostida. Parol maydonida ko'rsatish/yashirish tugmasi bor; u <label> ichida emas,
// nomida "parol" so'zi ham yo'q: yorliq bo'yicha aynan maydon topiladi.
export function AuthField({
  label,
  hint,
  type,
  ...input
}: ComponentProps<'input'> & { label: string; hint?: ReactNode }) {
  const t = useT();
  const id = useId();
  const [shown, setShown] = useState(false);
  const secret = type === 'password';
  return (
    <div className="flex flex-col gap-1.5">
      <label id={`${id}-label`} htmlFor={id} className="field-label">
        {label}
      </label>
      <div className="relative">
        <Input
          id={id}
          type={shown ? 'text' : type}
          aria-describedby={hint ? `${id}-hint` : undefined}
          className={cn('h-12', secret && 'pr-28')}
          required
          {...input}
        />
        {secret && (
          <Button
            variant="ghost"
            size="sm"
            aria-describedby={`${id}-label`}
            className="absolute top-2 right-2 text-primary"
            onClick={() => setShown(!shown)}
          >
            {t(shown ? 'login.hide' : 'login.show')}
          </Button>
        )}
      </div>
      {hint && (
        <div id={`${id}-hint`} className="text-sm text-muted-foreground">
          {hint}
        </div>
      )}
    </div>
  );
}
