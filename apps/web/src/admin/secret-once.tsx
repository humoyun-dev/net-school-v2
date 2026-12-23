import { Check, Copy, TriangleAlert } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { useT } from '../i18n/i18n.tsx';
import { Button } from '../ui/button.tsx';
import { cn } from '../ui/cn.ts';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '../ui/dialog.tsx';

export function CopyButton(props: { text: string; label?: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="secondary"
      size="sm"
      onClick={() => {
        // Clipboard yo'q yoki rad etilsa tugma holati o'zgarmaydi — matnni qo'lda belgilash mumkin.
        navigator.clipboard?.writeText(props.text).then(
          () => setCopied(true),
          () => {},
        );
      }}
    >
      {copied ? <Check /> : <Copy />}
      {copied ? t('common.copied') : (props.label ?? t('common.copy'))}
    </Button>
  );
}

// Nusxalanadigan qiymat (bosilsa butunlay belgilanadi). command — terminal buyrug'i yoki ko'p qatorli matn;
// children — xuddi shu matnning ichida biror qismi ajratilgan ko'rinishi.
export function Copyable(props: {
  text: string;
  label?: string;
  command?: boolean;
  testId?: string;
  children?: ReactNode;
}) {
  const Tag = props.command ? 'pre' : 'code';
  return (
    <div className="flex flex-col items-start gap-2 sm:flex-row">
      <Tag
        data-testid={props.testId}
        className={cn(
          'w-full min-w-0 flex-1 rounded-[var(--radius-control)] bg-hover px-3 py-1.5 font-mono break-all whitespace-pre-wrap select-all',
          props.command && 'text-sm',
        )}
      >
        {props.children ?? props.text}
      </Tag>
      <CopyButton text={props.text} label={props.label} />
    </div>
  );
}

// Bir marta ko'rsatiladigan maxfiy qiymat (parol, token): faqat shu dialog ochiqligida xotirada turadi.
export function SecretOnce(props: { title: string; hint?: ReactNode; onClose: () => void; children: ReactNode }) {
  const t = useT();
  return (
    <Dialog open>
      {/* Qiymat qayta olinmaydi: fonga bosish yoki Escape yopmaydi, faqat "Yopish". */}
      <DialogContent
        className="w-[min(94vw,640px)]"
        onEscapeKeyDown={(e) => e.preventDefault()}
        onInteractOutside={(e) => e.preventDefault()}
      >
        <DialogTitle>{props.title}</DialogTitle>
        <DialogDescription className="mt-4 flex gap-2.5 rounded-[var(--radius-control)] bg-hand/15 px-4 py-3 font-medium text-warning">
          <TriangleAlert aria-hidden className="mt-0.5 size-[18px] shrink-0" />
          {t('secret.once')}
        </DialogDescription>
        {props.hint && <p className="mt-4">{props.hint}</p>}
        <div className="mt-4 flex flex-col gap-3">{props.children}</div>
        <DialogFooter>
          <Button variant="secondary" onClick={props.onClose}>
            {t('common.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
