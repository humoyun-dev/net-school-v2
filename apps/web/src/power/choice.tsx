import type { ReactNode } from 'react';
import { cn } from '../ui/cn.ts';

// Tanlov tugmasi: haqiqiy radio/checkbox butun tugmani yopib turadi (klaviatura va forma hodisalari saqlanadi).
export function Choice(props: {
  type: 'radio' | 'checkbox';
  name: string;
  checked: boolean;
  onChange: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <label
      className={cn(
        'relative flex h-10 items-center gap-3 rounded-[var(--radius-control)] border px-3.5 font-medium transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-primary',
        props.checked
          ? 'border-primary bg-selection text-primary'
          : 'border-control-border/55 bg-control hover:border-control-border hover:bg-hover',
        props.className,
      )}
    >
      <input
        type={props.type}
        name={props.name}
        className="absolute inset-0 size-full cursor-pointer opacity-0"
        checked={props.checked}
        onChange={props.onChange}
      />
      {props.children}
    </label>
  );
}
