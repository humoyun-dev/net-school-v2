import type { Device } from '@netschool/contracts';
import { cn } from '../ui/cn.ts';

export const isOn = (d: Device) => d.companion.presence === 'online';

// Xona xaritasi: har kompyuter bitta kichik ekran. Bezak emas, lekin aniq sonlar yonida matn bilan ham yoziladi.
export function SeatMap(props: { devices: Device[]; help?: Set<string>; className?: string }) {
  const sorted = props.devices.toSorted((a, b) => a.hostname.localeCompare(b.hostname, 'en', { numeric: true }));
  return (
    <div aria-hidden className={cn('flex flex-wrap gap-x-1.5 gap-y-2', props.className)}>
      {sorted.map((d) => (
        <span
          key={d.id}
          title={d.hostname}
          className={cn('seat', isOn(d) && 'seat-on', props.help?.has(d.id) && 'seat-help')}
        />
      ))}
    </div>
  );
}
