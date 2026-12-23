import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';
import { cn } from './cn.ts';

export const badgeVariants = cva(
  'inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-0.5 text-sm font-medium',
  {
    variants: {
      tone: {
        neutral: 'bg-hover text-muted-foreground',
        success: 'bg-success/10 text-success',
        warning: 'bg-hand/20 text-warning',
        danger: 'bg-destructive/10 text-destructive',
        info: 'bg-selection text-primary',
      },
    },
    defaultVariants: { tone: 'neutral' },
  },
);

export function Badge({ className, tone, ...props }: ComponentProps<'span'> & VariantProps<typeof badgeVariants>) {
  return <span className={cn(badgeVariants({ tone }), className)} {...props} />;
}

// Holat nuqtasi (sidebar/plitkalardagi kichik doira).
export function StatusDot({
  tone,
  className,
}: {
  tone: 'success' | 'warning' | 'danger' | 'neutral';
  className?: string;
}) {
  const color = {
    success: 'bg-lit',
    warning: 'bg-hand',
    danger: 'bg-destructive',
    neutral: 'bg-muted-foreground/50',
  }[tone];
  return <span aria-hidden className={cn('inline-block size-2 shrink-0 rounded-full', color, className)} />;
}
