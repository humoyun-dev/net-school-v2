import { ChevronRight, Clock, DoorOpen, Hand } from 'lucide-react';
import { Link } from 'react-router';
import { minutesLeft } from '../classroom/lesson-state.ts';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Notice, Toolbar } from '../layout/toolbar.tsx';
import { cn } from '../ui/cn.ts';
import { isOn, SeatMap } from './seat-map.tsx';
import { type RoomState, useOverview } from './use-overview.ts';
import { useRooms } from './use-rooms.ts';

// Bosh sahifa: har xonaning hozirgi holati. Dars ketayotgan xonalar oldinda va doska rangida.
export function RoomsPage() {
  const t = useT();
  const errorText = useErrorText();
  const { data, error } = useRooms();
  const overview = useOverview(data);
  const devices = [...overview.values()].flatMap((r) => r.devices);
  const live = (id: string) => (overview.get(id)?.lesson ? 0 : 1);
  return (
    <>
      <Toolbar
        title={t('rooms.title')}
        subtitle={
          devices.length > 0
            ? t('rooms.summary', { total: devices.length, on: devices.filter(isOn).length })
            : t('rooms.subtitle')
        }
      />
      {error ? (
        <Notice tone="error">{errorText(error)}</Notice>
      ) : !data ? (
        <Notice>{t('common.loading')}</Notice>
      ) : data.length === 0 ? (
        <Notice icon={<DoorOpen />}>{t('rooms.empty')}</Notice>
      ) : (
        <div className="flex flex-col gap-9 px-4 pt-2 pb-10 md:px-8">
          {data.map(({ site, rooms }) => (
            <section key={site.id}>
              <h2 className={cn('mb-3 text-lg font-semibold', data.length === 1 && 'sr-only')}>{site.name}</h2>
              <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,310px),1fr))] gap-4">
                {rooms
                  .toSorted((a, b) => live(a.id) - live(b.id))
                  .map((r) => (
                    <RoomCard key={r.id} id={r.id} name={r.name} state={overview.get(r.id)} />
                  ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </>
  );
}

function RoomCard(props: { id: string; name: string; state: RoomState | undefined }) {
  const t = useT();
  const { state } = props;
  const lesson = state?.lesson;
  const left = lesson ? minutesLeft(lesson.scheduledEndAt) : null;
  return (
    <li
      className={cn(
        'relative flex min-h-44 flex-col rounded-[var(--radius-group)] border p-5 transition-colors has-[a:focus-visible]:outline-2 has-[a:focus-visible]:outline-offset-2 has-[a:focus-visible]:outline-primary',
        lesson
          ? 'border-board bg-board text-chalk hover:bg-[#0d332b]'
          : 'border-separator bg-card hover:border-primary',
      )}
    >
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="truncate font-display text-xl font-semibold">
            {/* Butun karta bosiladi: havola ustini yopib turadi, nomi esa faqat xona nomi. */}
            <Link
              to={`/rooms/${props.id}`}
              state={{ name: props.name }}
              className="outline-none after:absolute after:inset-0"
            >
              {props.name}
            </Link>
          </h3>
          <p className={cn('truncate', lesson ? 'text-chalk/85' : 'text-muted-foreground')}>
            {lesson ? (lesson.title ?? t('rooms.live')) : state ? t('rooms.idle') : t('common.loading')}
          </p>
        </div>
        {left === null ? (
          <ChevronRight aria-hidden className="mt-1 size-5 shrink-0 opacity-50" />
        ) : (
          <span className="tabular mt-0.5 flex shrink-0 items-center gap-1.5 text-sm">
            <Clock aria-hidden className="size-4" />
            {left > 0 ? t('lesson.remaining', { n: left }) : t('lesson.overtime')}
          </span>
        )}
      </div>
      {state && (
        <>
          <SeatMap devices={state.devices} help={state.help} className="my-5" />
          <div className="mt-auto flex items-center justify-between gap-3 text-sm">
            <span className={lesson ? 'text-chalk/85' : 'text-muted-foreground'}>
              {state.devices.length > 0
                ? t('rooms.on', { on: state.devices.filter(isOn).length, total: state.devices.length })
                : t('rooms.noDevices')}
            </span>
            {state.help.size > 0 && (
              <span className="flex items-center gap-1.5 rounded-full bg-hand px-2.5 py-1 font-semibold text-[#2b1a00]">
                <Hand aria-hidden className="size-4" />
                {t('rooms.help', { n: state.help.size })}
              </span>
            )}
          </div>
        </>
      )}
    </li>
  );
}
