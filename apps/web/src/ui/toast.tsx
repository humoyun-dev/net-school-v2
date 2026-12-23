import { CircleCheck } from 'lucide-react';
import { useEffect, useState } from 'react';

// Muvaffaqiyat xabari: istalgan joydan toast('…'); Shell'dagi bitta Toaster ko'rsatadi.
const bus = new EventTarget();
export const toast = (text: string) => bus.dispatchEvent(new CustomEvent('toast', { detail: text }));

export function Toaster() {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const show = (e: Event) => {
      setText((e as CustomEvent<string>).detail);
      clearTimeout(timer);
      timer = setTimeout(() => setText(null), 4_000);
    };
    bus.addEventListener('toast', show);
    return () => {
      clearTimeout(timer);
      bus.removeEventListener('toast', show);
    };
  }, []);
  return (
    <div role="status" className="pointer-events-none fixed inset-x-4 bottom-6 z-[60] flex justify-center">
      {text && (
        <p className="flex items-center gap-2.5 rounded-[var(--radius-group)] bg-board px-4 py-3 font-medium text-chalk shadow-window animate-in fade-in-0 slide-in-from-bottom-2">
          <CircleCheck className="size-5 text-[#a9e5cb]" />
          {text}
        </p>
      )}
    </div>
  );
}
