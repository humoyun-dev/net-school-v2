import { mediaInfoSchema, type ShowAccess, startedShowSchema } from '@netschool/contracts';
import { ScreenShare, ScreenShareOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useLoad } from '../admin/common.tsx';
import { useApi } from '../api/api-context.tsx';
import { ApiFailure } from '../api/client.ts';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Button } from '../ui/button.tsx';

export type Capture = () => Promise<MediaStream>;
export type Publish = (
  access: ShowAccess,
  track: MediaStreamTrack,
  onLost: () => void,
) => Promise<{ close(): Promise<void> }>;

// Hub ko'rsatuvni 30 s yangilanmasa tugatadi.
const RENEW_MS = 10_000;

// Ekran 15 kadr/s: matn va sichqoncha uchun yetarli, sinf tarmog'ini kam yuklaydi (spec §11: ~2 Mbit/s).
const captureScreen: Capture = () => navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15 }, audio: false });

// livekit-client faqat ko'rsatuv boshlanganda yuklanadi.
const publishScreen: Publish = async (access, track, onLost) => {
  const { Room, RoomEvent, Track } = await import('livekit-client');
  const room = new Room();
  room.on(RoomEvent.Disconnected, onLost);
  // iceServers bo'sh: ommaviy STUN serverlariga so'rov ketmaydi.
  await room.connect(access.url, access.token, { rtcConfig: { iceServers: [] } });
  await room.localParticipant.publishTrack(track, { source: Track.Source.ScreenShare, simulcast: false });
  return { close: () => room.disconnect() };
};

// O'qituvchi ekranini sinfga uzatish. Hub'da media server sozlanmagan bo'lsa ko'rinmaydi.
export function ShowControl(props: {
  lessonId: string;
  capture?: Capture;
  publish?: Publish;
  // O'qituvchi o'z ekranini ko'rsatayotganda o'quvchi ekranini tanlash yashiriladi (bir darsda bitta ko'rsatuv).
  onActive?: (active: boolean) => void;
}) {
  const api = useApi();
  const t = useT();
  const errorText = useErrorText();
  const media = useLoad('media', (signal) => api.get('/api/v1/media', mediaInfoSchema, signal));
  const [state, setState] = useState<'idle' | 'starting' | 'showing'>('idle');
  const [failed, setFailed] = useState<string | null>(null);
  const { onActive } = props;
  useEffect(() => onActive?.(state !== 'idle'), [state, onActive]);
  const running = useRef<(() => void) | null>(null);
  // Desktop qobig'i (faqat o'qituvchi ilovasida): tray ulashish holatini ko'rsatadi.
  useEffect(() => {
    window.netschoolDesktop?.sharing(state === 'showing');
  }, [state]);
  const url = `/api/v1/lessons/${props.lessonId}/show`;
  const alive = useRef(true);
  // Sahifadan chiqilsa, dars almashsa yoki tab yopilsa/yangilansa ko'rsatuv to'xtaydi.
  useEffect(() => {
    alive.current = true;
    const leave = () => running.current?.();
    window.addEventListener('pagehide', leave);
    // Trayning "to'xtatish" bandi panelning o'z stop'ini chaqiradi.
    const off = window.netschoolDesktop?.onStop(leave);
    return () => {
      alive.current = false;
      window.removeEventListener('pagehide', leave);
      off?.();
      leave();
      // Unmount'dan keyin holat effekti ishlamaydi: tray belgisini o'zimiz o'chiramiz.
      window.netschoolDesktop?.sharing(false);
    };
  }, []);

  const start = async () => {
    setFailed(null);
    setState('starting');
    let track: MediaStreamTrack | undefined;
    try {
      // Brauzer ekran tanlash oynasini faqat bosishdan keyin darhol ochadi: avval ekran, keyin hub.
      track = (await (props.capture ?? captureScreen)()).getVideoTracks()[0];
    } catch {
      setState('idle');
      return;
    }
    if (!track) return setState('idle');
    const screen = track;
    const end = () =>
      api.send('DELETE', `${url}?showId=${showId}`, undefined, null, { keepalive: true }).catch(() => {});
    let showId: string | undefined;
    let lost = false;
    try {
      const access = await api.send('POST', url, {}, startedShowSchema);
      showId = access.showId;
      let stop = () => {
        lost = true;
      };
      const session = await (props.publish ?? publishScreen)(access, screen, () => stop());
      let renew: ReturnType<typeof setInterval> | undefined;
      stop = () => {
        if (running.current !== stop) return;
        running.current = null;
        clearInterval(renew);
        screen.stop();
        void session.close().catch(() => {});
        void end();
        setState('idle');
      };
      running.current = stop;
      // Ulanish davomida sahifadan chiqilgan yoki aloqa uzilgan bo'lsa hech narsa uzatilmay qolsin.
      if (!alive.current || lost) {
        stop();
        return;
      }
      screen.onended = stop;
      renew = setInterval(() => {
        // Hub ko'rsatuvni tugatgan bo'lsa (eskirgan, dars yopilgan) panel ham to'xtaydi.
        api.send('POST', `${url}/renew?showId=${access.showId}`, {}, null).catch((err: unknown) => {
          if (err instanceof ApiFailure && err.status < 500) stop();
        });
      }, RENEW_MS);
      setState('showing');
    } catch (err) {
      screen.stop();
      if (showId) void end();
      setFailed(errorText(err));
      setState('idle');
    }
  };

  if (!media.data?.enabled) return null;
  return (
    <>
      {state === 'showing' ? (
        <Button variant="destructive" onClick={() => running.current?.()}>
          <ScreenShareOff />
          {t('show.stop')}
        </Button>
      ) : (
        <Button variant="secondary" disabled={state === 'starting'} onClick={() => void start()}>
          <ScreenShare />
          {t('show.start')}
        </Button>
      )}
      {failed && (
        <span className="text-[12px] text-destructive" role="alert">
          {failed}
        </span>
      )}
    </>
  );
}
