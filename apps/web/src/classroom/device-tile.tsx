import type { Device } from '@netschool/contracts';
import { Check, Hand, Lock, MonitorOff, TriangleAlert } from 'lucide-react';
import { useT } from '../i18n/i18n.tsx';
import { type StringKey, strings } from '../i18n/strings.ts';
import { hhmm } from '../policies/hhmm.ts';
import { isOn } from '../rooms/seat-map.tsx';
import { StatusDot } from '../ui/badge.tsx';
import { Button } from '../ui/button.tsx';
import { cn } from '../ui/cn.ts';
import { Tooltip } from '../ui/tooltip.tsx';

export interface TileResult {
  type: 'message.show' | 'overlay.lock' | 'overlay.unlock' | 'file.deliver';
  status: string;
}

const FAILED = new Set(['failed', 'expired']);

// O'quvchi ekrani: rasm, ostida nom va amallar. Hammasi joyida bo'lsa boshqa yozuv yo'q — faqat muammo yoziladi.
export function DeviceTile(props: {
  device: Device;
  frameUrl: string | null;
  help: { id: string } | null;
  result: TileResult | null;
  selected: boolean;
  canCommand: boolean;
  onToggle: () => void;
  onClearHelp: (helpId: string) => void;
  actions?: React.ReactNode;
  // Rasmsiz ko'rinish: dars yo'q va jonli oqim ham yo'q (o'qituvchi darsdan oldin).
  compact?: boolean;
  // Siyosat holati (applied bo'lsa ko'rsatilmaydi); reasons — qo'llanmagan qoidalar kodlari.
  policy?: { status: 'pending' | 'partial' | 'failed' | 'suspended'; reasons: string[]; until?: string } | null;
}) {
  const t = useT();
  const { device, help, result, policy } = props;
  const on = isOn(device);
  // Rasmsiz plitkada o'chiqlik faqat nuqta rangi bilan qolmasin.
  const offlineText = props.compact && !on;
  // Ekran yozuvi uzilgan (Win+L, UAC, ekran o'zgarishi): Companion shu darsda qayta urinadi, panel buni ko'rsatadi.
  const recordingStopped = device.capabilities?.capabilities?.['classroom.recording']?.state === 'degraded';
  // Bloklash hubda turadi: buyruq muddati o'tsa ham kompyuter yoqilishi bilan bloklanadi (ADR 0006), bu xato emas.
  const lockWaits = device.locked && result?.type === 'overlay.lock' && result.status === 'expired';
  const chromeos = device.capabilities?.os === 'chromeos';
  // Receipt kodi matnga; noma'lum kod (yoki kodsiz qoida kaliti) o'zicha qoladi.
  const reasonText = (code: string) => {
    const key = `policy.code.${code}`;
    return key in strings.uz ? t(key as StringKey) : code;
  };
  return (
    <article
      className={cn(
        'tile flex min-w-0 flex-col rounded-[var(--radius-group)] border border-separator bg-card p-2',
        props.selected && 'tile-selected border-primary bg-selection ring-1 ring-primary',
        help && 'tile-help border-hand ring-2 ring-hand',
      )}
    >
      {!props.compact && (
        <div className="relative aspect-video overflow-hidden rounded-[8px] bg-hover">
          {props.frameUrl ? (
            <img src={props.frameUrl} alt={device.hostname} className="size-full object-cover" />
          ) : (
            <div className="grid size-full place-items-center text-muted-foreground">
              <div className="flex flex-col items-center gap-1.5 text-sm">
                <MonitorOff aria-hidden className="size-6 opacity-60" />
                {on ? t('tile.noFrame') : t(`presence.${device.companion.presence}`)}
              </div>
            </div>
          )}
          {props.canCommand && (
            <label className="absolute top-2 left-2 grid size-8 place-items-center rounded-[8px] bg-white/92 shadow-control">
              <input
                type="checkbox"
                aria-label={t('grid.select', { name: device.hostname })}
                checked={props.selected}
                onChange={props.onToggle}
              />
            </label>
          )}
          {help && (
            <div className="absolute inset-x-0 bottom-0 flex items-center gap-2 bg-hand py-1 pr-1 pl-2.5 text-sm font-semibold text-[#2b1a00]">
              <Hand aria-hidden className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{t('help.raised')}</span>
              {props.canCommand && (
                <button
                  type="button"
                  aria-label={t('help.clear')}
                  title={t('help.clear')}
                  className="grid size-7 shrink-0 place-items-center rounded-[6px] bg-white/45 hover:bg-white/75"
                  onClick={() => props.onClearHelp(help.id)}
                >
                  <Check aria-hidden className="size-4" />
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <div className={cn('flex min-h-9 min-w-0 items-center gap-2 pl-1.5', !props.compact && 'mt-1')}>
        <StatusDot tone={on ? 'success' : 'neutral'} />
        {/* Kesilmaydi: DESKTOP-XXXXXXX nomlar bir-biridan faqat oxiri bilan farq qiladi. */}
        <strong className="min-w-0 flex-1 wrap-anywhere font-semibold">{device.hostname}</strong>
        {!offlineText && <span className="sr-only">{t(`presence.${device.companion.presence}`)}</span>}
        {props.actions}
      </div>
      <ul className="badges flex flex-col gap-0.5 px-1.5 text-sm text-muted-foreground empty:hidden [&>li:last-child]:pb-1">
        {device.ip && <li className="tabular">{device.ip}</li>}
        {/* Chromebook'da MeshAgent yo'q va blok faqat yumshoq (kengaytma) — o'qituvchi buni plitkadan biladi. */}
        {chromeos && <li>{t('tile.chromeos')}</li>}
        {offlineText && <li>{t(`presence.${device.companion.presence}`)}</li>}
        {!chromeos && on && device.agent !== 'online' && <li>{t(`agent.${device.agent}`)}</li>}
        {device.locked && (
          <li className="flex items-center gap-1.5 font-medium text-foreground">
            <Lock aria-hidden className="size-4 shrink-0" />
            {t(on ? 'tile.locked' : 'tile.lockedOffline')}
          </li>
        )}
        {recordingStopped && (
          <li className="text-warning" title={t('tile.recordingStoppedHint')}>
            {t('tile.recordingStopped')}
          </li>
        )}
        {/* Darsdan oldin kutilayotgan cheklov o'qituvchiga hech narsa demaydi. */}
        {policy && !(props.compact && policy.status === 'pending') && (
          <li
            className={policy.status === 'pending' ? undefined : 'text-warning'}
            title={policy.reasons.map(reasonText).join('; ')}
          >
            {t(`policy.status.${policy.status}`, { time: policy.until ? hhmm(policy.until) : '' })}
            {/* Sensorli ekranda izoh (title) ochilmaydi: sababi plitkaning o'zida. */}
            {!props.compact && policy.status !== 'pending' && policy.reasons.length > 0 && (
              <span className="block text-muted-foreground">{policy.reasons.map(reasonText).join('; ')}</span>
            )}
          </li>
        )}
        {result && !lockWaits && (
          <li
            className={cn(
              'result flex items-center gap-1.5',
              result.status === 'succeeded' && 'text-success',
              FAILED.has(result.status) && 'font-medium text-destructive',
            )}
          >
            {result.status === 'succeeded' && <Check aria-hidden className="size-4" />}
            {FAILED.has(result.status) && <TriangleAlert aria-hidden className="size-4" />}
            {t(`cmd.type.${result.type}` as StringKey)}: {t(`target.${result.status}` as StringKey)}
          </li>
        )}
      </ul>
    </article>
  );
}

// Plitka va ro'yxat qatoridagi kichik tugmalar (Ko'rish / Boshqarish): belgi, nomi — izoh va ekran o'quvchida.
export function TileActions(props: { children: React.ReactNode }) {
  return <div className="tile-actions flex shrink-0">{props.children}</div>;
}

export function TileButton(props: { icon: React.ReactNode; label: string; onClick: () => void }) {
  return (
    <Tooltip label={props.label}>
      <Button
        size="iconSm"
        variant="ghost"
        aria-label={props.label}
        onClick={props.onClick}
        className="text-muted-foreground hover:text-foreground"
      >
        {props.icon}
      </Button>
    </Tooltip>
  );
}
