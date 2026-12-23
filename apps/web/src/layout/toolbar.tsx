import type { ReactNode } from 'react';
import { cn } from '../ui/cn.ts';

// Sahifa boshi (telefonda yopishmaydi: ekran kichik): katta sarlavha chapda, amallar o'ngda; `below` — sarlavha ostidagi qator (filtr, buyruqlar).
export function Toolbar(props: {
  title: ReactNode;
  subtitle?: ReactNode;
  leading?: ReactNode;
  children?: ReactNode;
  below?: ReactNode;
  className?: string;
}) {
  return (
    <header className={cn('top-0 z-20 bg-window md:sticky px-4 pt-6 pb-4 md:px-8', props.className)}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        {props.leading}
        {/* Tor ekranda sarlavha qisqaradi, amallar esa shu qatorda qoladi; telefonda uzun nom kesilmaydi. */}
        <div className="flex min-w-0 flex-col max-xl:flex-1 max-xl:basis-40">
          <h1 className="font-display text-2xl md:truncate font-semibold tracking-tight">{props.title}</h1>
          {props.subtitle && <div className="text-base text-muted-foreground xl:truncate">{props.subtitle}</div>}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">{props.children}</div>
      </div>
      {props.below && <div className="mt-4">{props.below}</div>}
    </header>
  );
}

// Bo'sh holat, yuklanish va xato: markaziy matn; `action` — keyingi qadam.
export function Notice(props: {
  children: ReactNode;
  tone?: 'muted' | 'error';
  icon?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col items-center gap-3 px-5 py-12 text-center', props.className)}>
      {props.icon && (
        <span className="grid size-12 place-items-center rounded-full bg-hover text-muted-foreground [&_svg]:size-6">
          {props.icon}
        </span>
      )}
      <p
        role={props.tone === 'error' ? 'alert' : undefined}
        className={cn('max-w-[52ch]', props.tone === 'error' ? 'text-destructive' : 'text-muted-foreground')}
      >
        {props.children}
      </p>
      {props.action}
    </div>
  );
}
