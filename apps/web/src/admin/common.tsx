import { type MeResponse, siteSchema } from '@netschool/contracts';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { useApi } from '../api/api-context.tsx';
import { isOrgAdmin, useMe } from '../auth/session.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '../ui/dialog.tsx';
import { toast } from '../ui/toast.tsx';

const sitesSchema = z.object({ sites: z.array(siteSchema) });
export type Site = z.infer<typeof siteSchema>;
type Role = MeResponse['assignments'][number]['role'];

// So'rov + qayta yuklash. `key` o'zgarsa yoki reload() chaqirilsa qayta o'qiladi; null key — hali o'qilmaydi.
export function useLoad<T>(key: string | null, load: (signal: AbortSignal) => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [version, setVersion] = useState(0);
  const loader = useRef(load);
  loader.current = load;
  const loaded = useRef<string | null>(null);
  useEffect(() => {
    if (key === null) return;
    // Boshqa kalit — eski natija ko'rsatilmasin; reload'da esa ekran miltillamaydi.
    if (loaded.current !== key) {
      setData(null);
      setError(null);
    }
    loaded.current = key;
    const abort = new AbortController();
    loader.current(abort.signal).then(
      (value) => {
        if (abort.signal.aborted) return;
        setData(value);
        setError(null);
      },
      (err) => !abort.signal.aborted && setError(err),
    );
    return () => abort.abort();
  }, [key, version]);
  const reload = useCallback(() => setVersion((v) => v + 1), []);
  const current = key !== null && loaded.current === key;
  return { data: current ? data : null, error: current ? error : null, reload };
}

// Actor shu rollardan biriga ega bo'lgan binolar (UI darajasida; server baribir tekshiradi).
export function useAdminSites(roles: Role[]) {
  const api = useApi();
  const me = useMe();
  const orgWide = isOrgAdmin(me);
  const all = useLoad('sites', (signal) => api.get('/api/v1/sites', sitesSchema, signal));
  const mine =
    all.data?.sites.filter((s) => orgWide || me.assignments.some((a) => a.siteId === s.id && roles.includes(a.role))) ??
    null;
  return { sites: mine, orgWide, error: all.error, reload: all.reload };
}

export const canManageSite = (me: MeResponse, siteId: string) =>
  isOrgAdmin(me) || me.assignments.some((a) => a.role === 'school_admin' && a.siteId === siteId);

// Forma/tasdiq dialogi: onSubmit yiqilsa xato dialogda qoladi, muvaffaqiyatda yopiladi. So'rov ketayotganda yopilmaydi:
// aks holda xatosi hech qayerda ko'rinmay qolardi.
export function FormDialog(props: {
  title: string;
  description?: ReactNode;
  submitLabel: string;
  destructive?: boolean;
  disabled?: boolean;
  className?: string;
  // Ortidan bir martalik kod/parol oynasi ochiladi: "Bajarildi" uning ustiga chiqmasin.
  quiet?: boolean;
  onSubmit: () => Promise<void>;
  onClose: () => void;
  children?: ReactNode;
}) {
  const t = useT();
  const errorText = useErrorText();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open onOpenChange={(open) => !open && !pending && props.onClose()}>
      <DialogContent aria-describedby={undefined} className={props.className}>
        <DialogTitle>{props.title}</DialogTitle>
        {props.description && <DialogDescription className="mt-1">{props.description}</DialogDescription>}
        <form
          className="mt-5 flex flex-col gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setPending(true);
            setError(null);
            try {
              await props.onSubmit();
              if (!props.quiet) toast(t('common.done'));
              props.onClose();
            } catch (err) {
              setError(errorText(err));
              setPending(false);
            }
          }}
        >
          {props.children}
          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}
          <DialogFooter className="mt-2">
            <Button variant="secondary" disabled={pending} onClick={props.onClose}>
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              variant={props.destructive ? 'destructive' : 'default'}
              disabled={pending || props.disabled}
            >
              {props.submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
