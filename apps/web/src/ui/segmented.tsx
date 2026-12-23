import { cn } from './cn.ts';

// Bir nechta ko'rinishdan bittasi. role="tab" saqlanadi (Power sahifasi testlari va ekran o'quvchilar uchun).
export function Segmented<T extends string>(props: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  label?: string;
  className?: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={props.label}
      className={cn(
        'inline-flex max-w-full overflow-x-auto rounded-[var(--radius-control)] bg-[#e4eae7] p-1',
        props.className,
      )}
    >
      {props.options.map((o) => {
        const active = o.value === props.value;
        return (
          <button
            key={o.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => props.onChange(o.value)}
            className={cn(
              'h-8 shrink-0 rounded-[6px] px-3.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground',
              active && 'bg-card text-foreground shadow-control',
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
