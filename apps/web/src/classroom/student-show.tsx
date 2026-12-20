import { type ShowAccess, startedShowSchema } from '@netschool/contracts';
import { ScreenShareOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useApi } from '../api/api-context.tsx';
import { ApiFailure } from '../api/client.ts';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Button } from '../ui/button.tsx';

export type Watch = (access: ShowAccess, video: HTMLVideoElement, onLost: () => void) => Promise<{ close(): unknown }>;

// Hub ko'rsatuvni 30 s yangilanmasa tugatadi.
const RENEW_MS = 10_000;

const watchScreen: Watch = async (access, video, onLost) => {
  const { Room, RoomEvent, Track } = await import('livekit-client');
  const room = new Room();
  room.on(RoomEvent.TrackSubscribed, (track) => {
    if (track.kind === Track.Kind.Video) track.attach(video);
  });
  room.on(RoomEvent.Disconnected, onLost);
  // iceServers bo'sh: ommaviy STUN serverlariga so'rov ketmaydi.
  await room.connect(access.url, access.token, { rtcConfig: { iceServers: [] } });
  return { close: () => room.disconnect() };
};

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
  const { lessonId, deviceId } = props;
  const watch = useRef(props.watch ?? watchScreen);
  const text = useRef(errorText);
  text.current = errorText;

  useEffect(() => {
    const url = `/api/v1/lessons/${lessonId}/show`;
    let session: { close(): unknown } | null = null;
    let renew: ReturnType<typeof setInterval> | undefined;
    let showId: string | undefined;
    let over = false;
    const stop = () => {
      if (over) return;
      over = true;
      clearTimeout(begin);
      clearInterval(renew);
      void session?.close();
      if (showId)
        void api.send('DELETE', `${url}?showId=${showId}`, undefined, null, { keepalive: true }).catch(() => {});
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
        if (over) return void api.send('DELETE', `${url}?showId=${showId}`, undefined, null).catch(() => {});
        const element = video.current;
        if (!element) return;
        const opened = await watch.current(access, element, () => fail(new Error('media lost')));
        if (over) return void opened.close();
        session = opened;
        renew = setInterval(() => {
          api.send('POST', `${url}/renew?showId=${access.showId}`, {}, null).catch((err: unknown) => {
            if (err instanceof ApiFailure && err.status < 500) fail(err);
          });
        }, RENEW_MS);
      } catch (err) {
        fail(err);
      }
    });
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
      className="fixed inset-x-4 bottom-4 z-30 mx-auto flex max-w-[960px] flex-col gap-2 rounded-[var(--radius-window)] bg-card p-3 text-foreground shadow-window"
    >
      <div className="flex items-center gap-3">
        <p className="min-w-0 flex-1 truncate text-[13px] font-semibold">{title}</p>
        <Button variant="destructive" onClick={props.onClose}>
          <ScreenShareOff />
          {t('show.stop')}
        </Button>
      </div>
      {failed ? (
        <p className="text-[12px] text-destructive" role="alert">
          {failed}
        </p>
      ) : (
        <video ref={video} autoPlay muted playsInline className="max-h-[60vh] w-full bg-black object-contain" />
      )}
    </div>
  );
}
