import type { ComponentProps } from 'react';
import { cn } from './cn.ts';

export const inputClass =
  'h-10 w-full min-w-0 rounded-[var(--radius-control)] border border-control-border bg-control px-3 text-base text-foreground outline-none transition-shadow placeholder:text-muted-foreground focus-visible:border-primary focus-visible:ring-[3px] focus-visible:ring-primary/25 disabled:opacity-50';

export function Input({ className, ...props }: ComponentProps<'input'>) {
  return <input className={cn(inputClass, className)} {...props} />;
}

export function Select({ className, ...props }: ComponentProps<'select'>) {
  return <select className={cn(inputClass, 'select w-auto max-w-full pr-9', className)} {...props} />;
}

// Yorliq maydonni o'rab oladi (getByLabelText ishlashi uchun aynan <label>).
export function Field({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: boshqaruv elementi children/props orqali keladi
    <label className={cn('flex flex-col gap-1.5', className)}>
      <span className="field-label">{label}</span>
      {children}
    </label>
  );
}
