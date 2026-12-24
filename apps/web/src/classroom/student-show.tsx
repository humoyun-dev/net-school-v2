import { type ShowAccess, startedShowSchema } from '@netschool/contracts';
import { ScreenShareOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useApi } from '../api/api-context.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Button } from '../ui/button.tsx';
import { endShow, holdShow } from './hold-show.ts';

export type Watch = (
  access: ShowAccess,
  video: HTMLVideoElement,
  onLost: (closed: boolean) => void,
) => Promise<{ close(): unknown }>;

const watchScreen: Watch = async (access, video, onLost) => {
  const { DisconnectReason, Room, RoomEvent, Track } = await import('livekit-client');
  const room = new Room();
  room.on(RoomEvent.TrackSubscribed, (track) => {
    if (track.kind === Track.Kind.Video) track.attach(video);
  });
  room.on(RoomEvent.Disconnected, (reason) => onLost(reason === DisconnectReason.ROOM_DELETED));
  // iceServers bo'sh: ommaviy STUN serverlariga so'rov ketmaydi.
  await room.connect(access.url, access.token, { rtcConfig: { iceServers: [] } });
  return { close: () => room.disconnect() };
};

// Kompyuter tasvir bera olmasa hub buni bilmaydi: ko'rsatuv faol, video esa qora turadi.
const PICTURE_HINT_MS = 20_000;

// O'quvchi ekranini sinfga ko'rsatish: o'rnatilganda boshlaydi, olib tashlanganda to'xtatadi. O'qituvchi ham ko'radi.
export function StudentShow(props: {
  lessonId: string;
  deviceId: string;
  hostname: string;
  watch?: Watch;
  onClose: () => void;
}) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const video = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const { lessonId, deviceId } = props;
  const watch = useRef(props.watch ?? watchScreen);
  const text = useRef(errorText);
  text.current = errorText;

  useEffect(() => {
    const url = `/api/v1/lessons/${lessonId}/show`;
    let release: (() => void) | undefined;
    let showId: string | undefined;
    let over = false;
    const stop = () => {
      if (over) return;
      over = true;
      clearTimeout(begin);
      clearTimeout(hint);
      // Hali ulanayotgan bo'lsa hub'dagi ko'rsatuv shu yerda to'xtatiladi, keyin ushlab turuvchi o'zi to'xtatadi.
      if (release) release();
      else if (showId) endShow(api, url, showId);
    };
    const fail = (err: unknown) => {
      if (over) return;
      stop();
      setFailed(text.current(err));
    };
    // Keyingi tick'da: StrictMode'ning darhol olib tashlashi hub'ga boshlash yuborilmasdan bekor qiladi.
    const begin = setTimeout(async () => {
      try {
        const access = await api.send('POST', url, { deviceId }, startedShowSchema);
        showId = access.showId;
        // Javob kelguncha oyna yopilgan: hub'dagi ko'rsatuv ham to'xtaydi.
        if (over) return endShow(api, url, showId);
        const element = video.current;
        if (!element) return;
        const held = await holdShow({
          api,
          url,
          body: { deviceId },
          access,
          connect: (next, onLost) => watch.current(next, element, onLost),
          ended: fail,
        });
        if (over) return void held();
        release = held;
      } catch (err) {
        fail(err);
      }
    });
    const hint = setTimeout(() => {
      if (!video.current?.videoWidth) setWaiting(true);
    }, PICTURE_HINT_MS);
    window.addEventListener('pagehide', stop);
    return () => {
      window.removeEventListener('pagehide', stop);
      stop();
    };
  }, [api, lessonId, deviceId]);

  const title = t('show.student.title', { name: props.hostname });
  return (
    <div
      role="dialog"
      aria-label={title}
      className="fixed inset-x-4 bottom-4 z-30 mx-auto flex max-w-[960px] flex-col gap-2 rounded-[var(--radius-window)] bg-card p-4 shadow-window"
    >
      <div className="flex items-center gap-3">
        <p className="min-w-0 flex-1 truncate text-lg font-semibold">{title}</p>
        <Button variant="destructive" onClick={props.onClose}>
          <ScreenShareOff />
          {t('show.stop')}
        </Button>
      </div>
      {failed ? (
        <p className="text-sm text-destructive" role="alert">
          {failed}
        </p>
      ) : (
        <>
          {waiting && (
            <p className="text-sm text-muted-foreground" role="status">
              {t('show.student.waiting')}
            </p>
          )}
          <video
            ref={video}
            autoPlay
            muted
            playsInline
            onLoadedData={() => setWaiting(false)}
            className="max-h-[60vh] w-full rounded-[8px] bg-black object-contain"
          />
        </>
      )}
    </div>
  );
}
