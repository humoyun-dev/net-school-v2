import * as Menu from '@radix-ui/react-dropdown-menu';
import type { ComponentProps } from 'react';
import { cn } from './cn.ts';

// shadcn DropdownMenu: oq quti, tanlangan qator och fonda.
export const DropdownMenu = Menu.Root;
export const DropdownMenuTrigger = Menu.Trigger;
export const DropdownMenuRadioGroup = Menu.RadioGroup;

// container: menyu shu element ichida chiziladi (masalan to'liq ekrandagi oyna — body'ga chizilsa ko'rinmaydi).
export function DropdownMenuContent({
  className,
  sideOffset = 6,
  container,
  ...props
}: ComponentProps<typeof Menu.Content> & { container?: HTMLElement | null }) {
  return (
    <Menu.Portal container={container}>
      <Menu.Content
        sideOffset={sideOffset}
        className={cn(
          'z-50 min-w-48 rounded-[12px] bg-card p-1.5 text-base shadow-window data-[state=open]:animate-in data-[state=open]:fade-in-0',
          className,
        )}
        {...props}
      />
    </Menu.Portal>
  );
}

const itemClass =
  'flex cursor-pointer select-none items-center gap-2.5 rounded-[8px] px-3 py-2 -outline-offset-2 data-[highlighted]:bg-selection [&_svg]:size-[18px] [&_svg]:shrink-0';

export function DropdownMenuItem({ className, ...props }: ComponentProps<typeof Menu.Item>) {
  return <Menu.Item className={cn(itemClass, className)} {...props} />;
}

export function DropdownMenuRadioItem({ className, children, ...props }: ComponentProps<typeof Menu.RadioItem>) {
  return (
    <Menu.RadioItem className={cn(itemClass, 'relative pl-8', className)} {...props}>
      <Menu.ItemIndicator className="absolute left-3">✓</Menu.ItemIndicator>
      {children}
    </Menu.RadioItem>
  );
}

export function DropdownMenuLabel({ className, ...props }: ComponentProps<typeof Menu.Label>) {
  return (
    <Menu.Label className={cn('px-3 pt-2 pb-1 text-sm font-medium text-muted-foreground', className)} {...props} />
  );
}

export function DropdownMenuSeparator({ className, ...props }: ComponentProps<typeof Menu.Separator>) {
  return <Menu.Separator className={cn('mx-1 my-1 h-px bg-separator', className)} {...props} />;
}
