import { cn } from './cn.ts';

// Ilova belgisi: doska ustidagi to'rtta o'rin — uchtasi yoniq, bittasi qo'l ko'targan (xona xaritasining kichik nusxasi).
export function AppIcon({ className }: { className?: string }) {
  return (
    <span aria-hidden className={cn('grid size-9 place-items-center rounded-[10px] bg-board', className)}>
      <span className="grid size-[56%] grid-cols-2 gap-[14%] [&>i]:rounded-[22%] [&>i]:bg-[#a9e5cb]">
        <i />
        <i className="!bg-hand" />
        <i />
        <i />
      </span>
    </span>
  );
}
