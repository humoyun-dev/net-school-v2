import * as DialogPrimitive from '@radix-ui/react-dialog';
import { type ComponentProps, useState } from 'react';
import { cn } from './cn.ts';

// shadcn Dialog: xira fon, markazda yumaloq oyna, tugmalar o'ngda.
export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

export function DialogContent({
  className,
  children,
  overlayClassName,
  ...props
}: ComponentProps<typeof DialogPrimitive.Content> & { overlayClassName?: string }) {
  // Oynalar Trigger'siz ochiladi: yopilganda fokus ochgan tugmaga (menyudan ochilgan bo'lsa — menyu tugmasiga) qaytadi.
  const [opener] = useState(() => {
    const menu = document.activeElement?.closest('[role=menu]')?.getAttribute('aria-labelledby');
    return menu ? document.getElementById(menu) : (document.activeElement as HTMLElement | null);
  });
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay
        className={cn(
          'fixed inset-0 z-50 bg-[#13201c]/40 data-[state=open]:animate-in data-[state=open]:fade-in-0',
          overlayClassName,
        )}
      />
      <DialogPrimitive.Content
        className={cn(
          'fixed top-1/2 left-1/2 z-50 max-h-[92dvh] w-[min(94vw,480px)] overflow-y-auto -translate-x-1/2 -translate-y-1/2 rounded-[var(--radius-window)] bg-card p-6 shadow-window outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-[0.97]',
          className,
        )}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          opener?.focus();
        }}
        {...props}
      >
        {children}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export function DialogTitle({ className, ...props }: ComponentProps<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title className={cn('font-display text-xl font-semibold', className)} {...props} />;
}

export function DialogDescription({ className, ...props }: ComponentProps<typeof DialogPrimitive.Description>) {
  return <DialogPrimitive.Description className={cn('text-base text-muted-foreground', className)} {...props} />;
}

export function DialogFooter({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('mt-5 flex justify-end gap-2', className)} {...props} />;
}
