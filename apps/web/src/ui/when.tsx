import { useI18n } from '../i18n/i18n.tsx';
import type { Locale } from '../i18n/strings.ts';
import { hhmm } from '../policies/hhmm.ts';
import { cn } from './cn.ts';

// Chrome'da o'zbekcha oy nomlari yo'q (Intl tizim tiliga qaytadi), shuning uchun o'zimiznikilar.
const UZ_MONTHS = ['yan', 'fev', 'mar', 'apr', 'may', 'iyn', 'iyl', 'avg', 'sen', 'okt', 'noy', 'dek'];

// Sana qisqa ko'rinishda: "23-dek" / "23 дек." / "Dec 23"; boshqa yil bo'lsa yili bilan.
export function shortDate(at: Date, locale: Locale, now = new Date()): string {
  const year = at.getFullYear() === now.getFullYear() ? undefined : at.getFullYear();
  if (locale === 'uz') return `${at.getDate()}-${UZ_MONTHS[at.getMonth()]}${year ? ` ${year}` : ''}`;
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', ...(year && { year: 'numeric' }) }).format(
    at,
  );
}

const dayOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

// Vaqtni matnga: "Bugun, 23:30", "Kecha, 09:05", "21-dek, 18:00". Matn ichiga (t vars) — whenText, qatorda — <When>.
export function useWhen(): (iso: string) => string {
  const { t, locale } = useI18n();
  return (iso) => {
    const at = new Date(iso);
    const days = Math.round((dayOf(new Date()) - dayOf(at)) / 86_400_000);
    const day = days === 0 ? t('when.today') : days === 1 ? t('when.yesterday') : shortDate(at, locale);
    return `${day}, ${hhmm(iso)}`;
  };
}

// To'liq vaqt (soniyasi bilan) sichqoncha olib borilganda chiqadi.
export function When(props: { at: string; className?: string }) {
  const when = useWhen();
  return (
    <time
      dateTime={props.at}
      title={new Date(props.at).toLocaleString()}
      className={cn('tabular whitespace-nowrap text-sm text-muted-foreground', props.className)}
    >
      {when(props.at)}
    </time>
  );
}
