import { WALLPAPER_MAX_BYTES, type WallpaperImage, wallpaperImageSchema } from '@netschool/contracts';
import { ImageUp } from 'lucide-react';
import { useState } from 'react';
import { useApi } from '../api/api-context.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Button, buttonVariants } from '../ui/button.tsx';
import { cn } from '../ui/cn.ts';

// Oboi rasmi: yuklash, kichik ko'rinish, olib tashlash. Rasm hub'ga darhol yuklanadi, siyosatga esa faqat "Saqlash"
// bilan tushadi (bazaviy siyosatning o'z If-Match oqimi).
export function WallpaperImageField(props: {
  value: WallpaperImage | null;
  // Bino o'z rasmini tanlamagan bo'lsa amaldagi tashkilot rasmi.
  inherited: WallpaperImage | null;
  siteId: string | null;
  onChange: (image: WallpaperImage | null) => void;
}) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Yuklangan, lekin hali saqlanmagan rasm hub'dan o'qilmaydi: fayl o'zidan ko'rsatiladi.
  const [local, setLocal] = useState<{ sha256: string; url: string } | null>(null);
  const { value } = props;
  const shown = value ?? props.inherited;
  const query = props.siteId ? `?siteId=${props.siteId}` : '';

  const pick = async (file: File) => {
    setError(null);
    if (file.size === 0 || file.size > WALLPAPER_MAX_BYTES || !/^image\/(jpeg|png)$/.test(file.type)) {
      setError(t('policy.wallpaper.invalid'));
      return;
    }
    // Sarlavhasi to'g'ri, lekin buzuq fayl hub orqali kompyuterlarga tarqalmasin: brauzer uni dekodlay olishi shart.
    if (typeof createImageBitmap === 'function') {
      try {
        (await createImageBitmap(file)).close();
      } catch {
        setError(t('policy.wallpaper.invalid'));
        return;
      }
    }
    setBusy(true);
    try {
      const image = await api.upload(`/api/v1/policies/wallpaper-image${query}`, file, wallpaperImageSchema);
      if (typeof URL.createObjectURL === 'function') setLocal({ sha256: image.sha256, url: URL.createObjectURL(file) });
      props.onChange(image);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="group-row flex-wrap items-start gap-x-6 py-3.5">
      <div className="flex min-w-56 flex-1 flex-col gap-0.5">
        <h3 className="font-medium">{t('policy.wallpaper')}</h3>
        <p className="text-sm text-muted-foreground">
          {t(!value && shown ? 'policy.wallpaper.inherited' : 'policy.wallpaper.hint')}
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <label
            className={cn(
              buttonVariants({ variant: 'secondary', size: 'sm' }),
              'relative has-[:disabled]:opacity-45 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-primary',
            )}
          >
            <ImageUp />
            {t('policy.wallpaper.choose')}
            <input
              type="file"
              accept="image/jpeg,image/png"
              className="sr-only"
              disabled={busy}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void pick(file);
                // Xuddi shu fayl qayta tanlansa ham change kelsin.
                e.target.value = '';
              }}
            />
          </label>
          {value && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => props.onChange(null)}>
              {t('policy.wallpaper.remove')}
            </Button>
          )}
        </div>
        {error && (
          <p role="alert" className="mt-1 text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
      {shown && (
        <img
          src={local?.sha256 === shown.sha256 ? local.url : `/api/v1/policies/wallpaper-image/${shown.sha256}${query}`}
          alt={t('policy.wallpaper.preview')}
          className="h-24 w-40 rounded-[var(--radius-control)] border border-separator object-cover"
        />
      )}
    </div>
  );
}
