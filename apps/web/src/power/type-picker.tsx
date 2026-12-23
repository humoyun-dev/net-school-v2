import type { PowerActionType } from '@netschool/contracts';
import { Moon, Power, RotateCcw, Sunrise } from 'lucide-react';
import { useT } from '../i18n/i18n.tsx';
import { Choice } from './choice.tsx';

// Tartib — ekrandagi tartib: eng ko'p ishlatiladigan ikkitasi birinchi qatorda.
export const TYPE_ICON = { shutdown: Power, wake: Sunrise, reboot: RotateCcw, sleep: Moon } as const;

// Amal turi: to'rtta ikonali tugma (radio guruh).
export function TypePicker(props: { value: PowerActionType; onChange: (t: PowerActionType) => void }) {
  const t = useT();
  return (
    <fieldset>
      <legend className="mb-2 text-base font-semibold">{t('power.type')}</legend>
      <div className="grid grid-cols-2 gap-2">
        {(Object.keys(TYPE_ICON) as PowerActionType[]).map((type) => {
          const Icon = TYPE_ICON[type];
          return (
            <Choice
              key={type}
              type="radio"
              name="power-type"
              checked={props.value === type}
              onChange={() => props.onChange(type)}
              className="h-auto min-h-14 py-2"
            >
              <Icon aria-hidden className="size-5 shrink-0 text-primary" />
              {t(`power.type.${type}`)}
            </Choice>
          );
        })}
      </div>
    </fieldset>
  );
}
