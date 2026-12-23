import type { ReactNode } from 'react';
import { cn } from './cn.ts';

// Bo'lim: sarlavha + oq guruh qutisi. Bola — group-row qatorlari; erkin matn/forma o'z px-4 py-4 chetini beradi.
export function Section(props: { title?: ReactNode; children: ReactNode; className?: string; footer?: ReactNode }) {
  return (
    <section className={cn('flex flex-col gap-2.5', props.className)}>
      {props.title && <h2 className="text-lg font-semibold">{props.title}</h2>}
      <div className="group-box">{props.children}</div>
      {props.footer && <div className="text-sm text-muted-foreground">{props.footer}</div>}
    </section>
  );
}

// Guruh qatori: radio/checkbox va yorliq bitta <label> ichida.
export function ChoiceRow(props: { children: ReactNode; control: ReactNode; trailing?: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: boshqaruv elementi children/props orqali keladi
    <label className="group-row hover:bg-hover">
      {props.control}
      <span className="flex-1">{props.children}</span>
      {props.trailing}
    </label>
  );
}
