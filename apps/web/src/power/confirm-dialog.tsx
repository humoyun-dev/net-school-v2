import { TriangleAlert } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { useT } from '../i18n/i18n.tsx';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogContent, DialogFooter, DialogTitle } from '../ui/dialog.tsx';
import { Field, Input } from '../ui/input.tsx';

// Ko'p qurilmali amal: admin sonni qo'lda yozadi, faqat aynan teng bo'lsa tasdiqlash yoqiladi (spec §7.1).
export function ConfirmDialog(props: {
  title: string;
  preview: { deviceCount: number; eligibleCount?: number | undefined };
  // Sondan keyingi qo'shimcha qatorlar (<li>).
  facts: ReactNode;
  pending: boolean;
  error: string | null;
  onConfirm: (count: number) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [typed, setTyped] = useState('');
  const { preview } = props;
  // Son o'zgarsa (409 confirmation_required) yozilgani tozalanadi: admin yangi sonni qayta yozadi.
  const [seen, setSeen] = useState(preview);
  if (seen !== preview) {
    setSeen(preview);
    setTyped('');
  }
  const many = preview.deviceCount > 1 && preview.eligibleCount !== 0;
  const ready =
    preview.eligibleCount !== 0 && preview.deviceCount > 0 && (!many || typed.trim() === String(preview.deviceCount));
  return (
    <Dialog open onOpenChange={(open) => !open && props.onCancel()}>
      <DialogContent aria-describedby={undefined} className="modal flex flex-col">
        <div className="flex items-center gap-3">
          <span className="grid size-11 shrink-0 place-items-center rounded-full bg-hand/20 text-warning">
            <TriangleAlert aria-hidden className="size-6" />
          </span>
          <DialogTitle>{props.title}</DialogTitle>
        </div>
        {preview.deviceCount === 0 ? (
          <p className="mt-4 text-muted-foreground">{t('power.confirm.none')}</p>
        ) : (
          <ul className="facts mt-4 flex flex-col gap-1 rounded-[var(--radius-control)] bg-window px-4 py-3">
            <li>
              <strong className="tabular font-semibold">{t('power.confirm.count', { n: preview.deviceCount })}</strong>
            </li>
            {props.facts}
          </ul>
        )}
        {many && (
          <Field label={t('power.confirm.typeCount')} className="mt-4">
            <Input inputMode="numeric" className="tabular" value={typed} onChange={(e) => setTyped(e.target.value)} />
          </Field>
        )}
        {props.error && (
          <p className="mt-3 text-destructive" role="alert">
            {props.error}
          </p>
        )}
        <DialogFooter className="mt-6">
          <Button variant="secondary" onClick={props.onCancel}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="destructive"
            disabled={!ready || props.pending}
            onClick={() => props.onConfirm(preview.deviceCount)}
          >
            {t('common.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
