import type { WallpaperImage } from '@netschool/contracts';
import { Check, TriangleAlert } from 'lucide-react';
import { useId } from 'react';
import { useT } from '../i18n/i18n.tsx';
import { Field, inputClass } from '../ui/input.tsx';
import { Section } from '../ui/section.tsx';
import { type AllowedAppRow, AllowedAppsEditor, parseAllowedApps, sameApp } from './allowed-apps.tsx';
import { parsePatterns } from './patterns.ts';
import { WallpaperImageField } from './wallpaper-image.tsx';

export interface BaselineForm {
  blocked: string;
  managed: boolean;
  incognito: boolean;
  devTools: boolean;
  standardUser: boolean;
  blockAppInstall: boolean;
  lockWallpaper: boolean;
  allowedApps: AllowedAppRow[];
  wallpaperImage: WallpaperImage | null;
}

export const blocksApps = (doc: unknown) =>
  (doc as { os?: { blockAppInstall?: boolean } } | null)?.os?.blockAppInstall === true;

// Hujjat (faqat shu ko'lamning o'zi) → forma; meros qolgan qiymatlar alohida "amaldagi" ro'yxatda ko'rinadi.
export function formOf(doc: unknown): BaselineForm {
  const d = (doc ?? {}) as {
    web?: { blocked?: string[] };
    browser?: { managed?: boolean; incognito?: string; devTools?: string };
    os?: {
      standardUser?: boolean;
      blockAppInstall?: boolean;
      lockWallpaper?: boolean;
      allowedApps?: AllowedAppRow[];
      wallpaperImage?: WallpaperImage | null;
    };
  };
  return {
    blocked: (d.web?.blocked ?? []).join('\n'),
    managed: d.browser?.managed === true,
    incognito: d.browser?.incognito === 'disabled',
    devTools: d.browser?.devTools === 'disabled',
    standardUser: d.os?.standardUser === true,
    blockAppInstall: d.os?.blockAppInstall === true,
    lockWallpaper: d.os?.lockWallpaper === true,
    allowedApps: d.os?.allowedApps ?? [],
    wallpaperImage: d.os?.wallpaperImage ?? null,
  };
}

// Forma → hujjat; noto'g'ri sayt andozasi bo'lsa `invalid` shu andoza, noto'g'ri istisno qatori bo'lsa `appsInvalid`.
export function documentOf(form: BaselineForm) {
  const parsed = parsePatterns(form.blocked);
  const allowed = parseAllowedApps(form.allowedApps);
  return {
    invalid: parsed.invalid,
    appsInvalid: allowed.invalid,
    document: {
      schemaVersion: 1 as const,
      web: { blocked: parsed.patterns },
      browser: {
        managed: form.managed,
        incognito: form.incognito ? ('disabled' as const) : ('allowed' as const),
        devTools: form.devTools ? ('disabled' as const) : ('allowed' as const),
      },
      os: {
        standardUser: form.standardUser,
        blockAppInstall: form.blockAppInstall,
        lockWallpaper: form.lockWallpaper,
        allowedApps: allowed.apps,
        // Rasm yo'q bo'lsa kalit yozilmaydi: hujjat mazmuni (va hash'i) eskisidek qoladi.
        ...(form.wallpaperImage ? { wallpaperImage: form.wallpaperImage } : {}),
      },
    },
  };
}

// Binoda amal qiladigan, lekin binoning o'z hujjatida yo'q (ya'ni tashkilotdan kelgan) cheklovlar.
export function inheritedOf(effective: unknown, own: unknown): BaselineForm {
  const all = formOf(effective);
  const mine = formOf(own);
  const sites = mine.blocked.split('\n');
  return {
    blocked: all.blocked
      .split('\n')
      .filter((s) => !sites.includes(s))
      .join('\n'),
    managed: all.managed && !mine.managed,
    incognito: all.incognito && !mine.incognito,
    devTools: all.devTools && !mine.devTools,
    standardUser: all.standardUser && !mine.standardUser,
    blockAppInstall: all.blockAppInstall && !mine.blockAppInstall,
    lockWallpaper: all.lockWallpaper && !mine.lockWallpaper,
    allowedApps: all.allowedApps.filter((a) => !mine.allowedApps.some((m) => sameApp(m, a))),
    wallpaperImage: mine.wallpaperImage ? null : all.wallpaperImage,
  };
}

// Bitta cheklov — bitta qator: nomi, o'quvchi nimani sezishi, o'ngda yoqib-o'chirgich.
function Setting(props: {
  name: string;
  hint: string;
  warning?: string;
  inherited: boolean | undefined;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const t = useT();
  const id = useId();
  return (
    <label className="group-row items-start gap-6 py-3.5">
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span id={id} className="font-medium">
          {props.name}
        </span>
        <span id={`${id}-hint`} className="flex flex-col gap-1.5 text-sm text-muted-foreground">
          {props.hint}
          {props.warning && (
            <span className="flex items-start gap-1.5 text-warning">
              <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
              {props.warning}
            </span>
          )}
          {props.inherited && (
            <span className="flex items-start gap-1.5 font-medium text-success">
              <Check aria-hidden className="mt-0.5 size-4 shrink-0" />
              {t('policy.inherited')}
            </span>
          )}
        </span>
      </span>
      <input
        type="checkbox"
        aria-labelledby={id}
        aria-describedby={`${id}-hint`}
        className="relative h-6 w-11 cursor-pointer appearance-none rounded-full bg-control-border transition-colors before:absolute before:top-0.5 before:left-0.5 before:size-5 before:rounded-full before:bg-card before:transition-transform checked:bg-primary checked:before:translate-x-5"
        checked={props.checked}
        onChange={(e) => props.onChange(e.target.checked)}
      />
    </label>
  );
}

const SITES_EXAMPLE = '*.tiktok.com\n*.instagram.com\n*.youtube.com/shorts';

// Cheklov maydonlari: Cheklovlar sahifasi va kampus amallari formasi uchun umumiy.
// `hub` berilsa (maktab hub'ining o'z sahifasi) tashkilotdan kelgan cheklovlar va fon rasmi ham ko'rinadi; kampus
// formasida yo'q: rasm baytlari maktab hub'iga yuklanadi, tashkilot qatlami esa markazga ma'lum emas.
export function BaselineFields(props: {
  form: BaselineForm;
  onChange: (form: BaselineForm) => void;
  hub?: { siteId: string | null; inherited: BaselineForm };
}) {
  const t = useT();
  const { form, onChange, hub } = props;
  const setting = (key: Exclude<keyof BaselineForm, 'blocked' | 'allowedApps' | 'wallpaperImage'>) => ({
    inherited: hub?.inherited[key],
    checked: form[key],
    onChange: (on: boolean) => onChange({ ...form, [key]: on }),
  });
  const blocking = form.blockAppInstall || hub?.inherited.blockAppInstall === true;
  return (
    <>
      <Section title={t('policy.web')}>
        <div className="flex flex-col gap-2 p-4">
          <Field label={t('policy.blocked')}>
            <textarea
              className={`${inputClass} h-32 py-2`}
              placeholder={SITES_EXAMPLE}
              spellCheck={false}
              value={form.blocked}
              onChange={(e) => onChange({ ...form, blocked: e.target.value })}
            />
          </Field>
          <p className="text-sm text-muted-foreground">{t('policy.sitesHint')}</p>
          {hub?.inherited.blocked && (
            <p className="text-sm break-words text-muted-foreground">
              {t('policy.inheritedSites')}{' '}
              <span className="text-foreground">{hub.inherited.blocked.split('\n').join(', ')}</span>
            </p>
          )}
        </div>
      </Section>
      <Section title={t('policy.browser')}>
        <Setting name={t('policy.incognito')} hint={t('policy.incognito.hint')} {...setting('incognito')} />
        <Setting name={t('policy.managed')} hint={t('policy.managed.hint')} {...setting('managed')} />
        <Setting name={t('policy.devTools')} hint={t('policy.devTools.hint')} {...setting('devTools')} />
      </Section>
      <Section title={t('policy.os')}>
        <Setting
          name={t('policy.os.standardUser')}
          hint={t('policy.os.standardUser.hint')}
          {...setting('standardUser')}
        />
        <Setting
          name={t('policy.os.blockAppInstall')}
          hint={t('policy.os.blockAppInstall.hint')}
          warning={t('policy.os.blockAppInstall.warning')}
          {...setting('blockAppInstall')}
        />
        {/* Taqiq o'chiq bo'lsa ham yozilgan ro'yxat yashirilmaydi; kampus formasi tashkilot taqiqini bilmaydi. */}
        {(blocking || form.allowedApps.length > 0 || !hub) && (
          <div className="mx-4 mb-4 border-l-2 border-separator pl-4">
            <AllowedAppsEditor
              rows={form.allowedApps}
              invalid={parseAllowedApps(form.allowedApps).invalid}
              active={blocking || !hub}
              hub={hub}
              onChange={(allowedApps) => onChange({ ...form, allowedApps })}
            />
          </div>
        )}
      </Section>
      <Section title={t('policy.desktop')} footer={t('policy.osHint')}>
        {hub && (
          <WallpaperImageField
            value={form.wallpaperImage}
            inherited={hub.inherited.wallpaperImage}
            siteId={hub.siteId}
            onChange={(wallpaperImage) => onChange({ ...form, wallpaperImage })}
          />
        )}
        <Setting
          name={t('policy.os.lockWallpaper')}
          hint={t('policy.os.lockWallpaper.hint')}
          {...setting('lockWallpaper')}
        />
      </Section>
    </>
  );
}
