import { Ellipsis } from 'lucide-react';
import type { ReactNode } from 'react';
import { useT } from '../i18n/i18n.tsx';
import { Button } from './button.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from './dropdown-menu.tsx';

// Ro'yxat qatoridagi "⋯": kam ishlatiladigan amallar. name — qator nomi (ekran o'quvchi qaysi qatorligini aytadi);
// ichida DropdownMenuItem'lar, xavflisi oxirida: DropdownMenuSeparator + className="text-destructive".
export function RowMenu(props: { name: string; children: ReactNode }) {
  const t = useT();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="iconSm"
          aria-label={`${t('common.more')}: ${props.name}`}
          className="text-muted-foreground hover:text-foreground"
        >
          <Ellipsis />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">{props.children}</DropdownMenuContent>
    </DropdownMenu>
  );
}
