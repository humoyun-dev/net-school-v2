import type { SoftwareTargetStatus } from '@netschool/contracts';
import type { ReactNode } from 'react';
import { useT } from '../i18n/i18n.tsx';
import { StatusDot } from '../ui/badge.tsx';
import { When } from '../ui/when.tsx';

// Dastur o'rnatish va hisob amallari natijasi bir xil ko'rinadi (hisob holatlari — dasturnikining bir qismi).
interface Target {
  deviceId: string;
  hostname: string;
  status: SoftwareTargetStatus;
  finishedAt: string | null;
  note: ReactNode;
}

// Muammo oldinda: admin aynan shuni qidirib kiradi.
const GROUPS = [
  ['failed', 'danger'],
  ['expired', 'warning'],
  ['pending', 'neutral'],
  ['queued', 'neutral'],
  ['done', 'success'],
  ['cancelled', 'neutral'],
] as const;

// Nechtasi tayyor: chiziq va o'sha sonlar so'z bilan. <button> ichida ham turadi, shuning uchun faqat <span>.
export function Progress(props: { summary: Partial<Record<SoftwareTargetStatus, number>> }) {
  const t = useT();
  const { done = 0, failed = 0, expired = 0, cancelled = 0 } = props.summary;
  const total = Object.values(props.summary).reduce((sum, n) => sum + n, 0);
  const width = (n: number) => ({ width: `${total ? (n / total) * 100 : 0}%` });
  return (
    <span className="flex w-full flex-col gap-2">
      <span aria-hidden className="flex h-1.5 overflow-hidden rounded-full bg-separator">
        <span className="bg-lit" style={width(done)} />
        <span className="bg-destructive" style={width(failed)} />
        <span className="bg-hand" style={width(expired)} />
      </span>
      <span className="tabular flex flex-wrap gap-x-4 text-sm">
        <span>{t('rollout.done', { total, done })}</span>
        {failed > 0 && <span className="font-medium text-destructive">{t('rollout.failed', { n: failed })}</span>}
        {expired > 0 && <span className="font-medium text-warning">{t('rollout.expired', { n: expired })}</span>}
        {cancelled > 0 && <span className="text-muted-foreground">{t('rollout.cancelled', { n: cancelled })}</span>}
      </span>
    </span>
  );
}

// Har kompyuter natijasi, holat bo'yicha guruhlangan.
export function TargetGroups(props: { targets: Target[] }) {
  const t = useT();
  return GROUPS.map(([status, tone]) => {
    const rows = props.targets.filter((x) => x.status === status);
    if (rows.length === 0) return null;
    return (
      <section key={status}>
        <div className="mb-2.5 flex flex-wrap items-baseline gap-x-3">
          <h2 className="text-lg font-semibold">{t(`rollout.target.${status}`)}</h2>
          <span className="tabular text-sm text-muted-foreground">{t('power.confirm.count', { n: rows.length })}</span>
        </div>
        {tone === 'neutral' ? (
          // Bu kompyuterlarda hali aytadigan gap yo'q: faqat nomlari, ixcham.
          <ul className="group-box grid grid-cols-[repeat(auto-fill,minmax(130px,1fr))] gap-x-4 gap-y-2 px-4 py-3.5">
            {rows.map((x) => (
              <li key={x.deviceId} className="truncate">
                {x.hostname}
              </li>
            ))}
          </ul>
        ) : (
          <ul className="group-box">
            {rows.map((x) => (
              <li key={x.deviceId} className="group-row flex-wrap gap-y-1">
                <StatusDot tone={tone} />
                <span className="min-w-0 flex-1 truncate font-medium md:w-52 md:flex-none">{x.hostname}</span>
                <div className="text-sm text-muted-foreground empty:hidden max-md:order-last max-md:w-full max-md:pl-5 md:flex-1">
                  {x.note}
                </div>
                {x.finishedAt && <When at={x.finishedAt} className="ml-auto" />}
              </li>
            ))}
          </ul>
        )}
      </section>
    );
  });
}
