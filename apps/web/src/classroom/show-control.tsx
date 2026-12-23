import { mediaInfoSchema, type ShowAccess, startedShowSchema } from '@netschool/contracts';
import { ScreenShare, ScreenShareOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useLoad } from '../admin/common.tsx';
import { useApi } from '../api/api-context.tsx';
import { useErrorText, useT } from '../i18n/i18n.tsx';
import { Button } from '../ui/button.tsx';
import { endShow, holdShow } from './hold-show.ts';

export type Capture = () => Promise<MediaStream>;
export type Publish = (
  access: ShowAccess,
  track: MediaStreamTrack,
  onLost: (closed: boolean) => void,
) => Promise<{ close(): Promise<void> }>;

// Ekran 15 kadr/s: matn va sichqoncha uchun yetarli, sinf tarmog'ini kam yuklaydi (spec §11). Nisbat saqlanib 1080p gacha
// kichraytiriladi: .NET o'quvchi kattasini ochmaydi, Retina ekran esa shu bitreytda xira chiqadi.
const captureScreen: Capture = () =>
  navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: 15, width: { max: 1920 }, height: { max: 1080 } },
    audio: false,
  });

// .NET o'quvchi (`native/media`) faqat H.264 ni ochadi. SDK brauzer uni kodlay olishini tekshirmaydi.
const canEncodeH264 = () =>
  RTCRtpSender.getCapabilities('video')?.codecs.some((c) => c.mimeType.toLowerCase() === 'video/h264') ?? false;

// livekit-client faqat ko'rsatuv boshlanganda yuklanadi.
const publishScreen: Publish = async (access, track, onLost) => {
  const { DisconnectReason, Room, RoomEvent, Track } = await import('livekit-client');
  // Ekran oqimi ulanishdan uzoq yashaydi: SDK uni uzilganda to'xtatmasin (qayta ulanishda shu oqim uzatiladi).
  const room = new Room({ stopLocalTrackOnUnpublish: false });
  room.on(RoomEvent.Disconnected, (reason) => onLost(reason === DisconnectReason.ROOM_DELETED));
  // iceServers bo'sh: ommaviy STUN serverlariga so'rov ketmaydi.
  await room.connect(access.url, access.token, { rtcConfig: { iceServers: [] } });
  // Sukutdagi "ekran" rejimida Chromium H.264 kodlovchisi QP 26 dan pastga tushmaydi: to'xtab turgan matn atrofida shovqin qoladi.
  // O'lchangan (1080p, matn): PSNR 34 dan 42 dB ga, aylantirishda farq yo'q. 1 Mbit/s dan past tarmoqda esa kadr tezligi yomonroq.
  track.contentHint = 'motion';
  await room.localParticipant.publishTrack(track, {
    source: Track.Source.ScreenShare,
    simulcast: false,
    videoCodec: 'h264',
    // Sukutda SDK VP8 zaxirasini ham taklif qiladi: bitta mos kelmagan tomoshabin butun sinfni unga o'tkazardi.
    backupCodec: false,
    // Tarmoq yetmasa matn xiralashmaydi, kadr tezligi pasayadi.
    degradationPreference: 'maintain-resolution',
    screenShareEncoding: { maxBitrate: 4_000_000, maxFramerate: 15 },
  });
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
    if (!canEncodeH264()) return setFailed(t('show.noH264'));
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
    let showId: string | undefined;
    let lost = false;
    try {
      const access = await api.send('POST', url, {}, startedShowSchema);
      showId = access.showId;
      let stop = () => {
        lost = true;
      };
      const release = await holdShow({
        api,
        url,
        body: {},
        access,
        connect: (next, onLost) => (props.publish ?? publishScreen)(next, screen, onLost),
        ended: () => stop(),
      });
      stop = () => {
        if (running.current !== stop) return;
        running.current = null;
        release();
        screen.stop();
        setState('idle');
      };
      running.current = stop;
      // Ulanish davomida sahifadan chiqilgan yoki ko'rsatuv yopilgan bo'lsa hech narsa uzatilmay qolsin.
      if (!alive.current || lost) {
        stop();
        return;
      }
      screen.onended = stop;
      setState('showing');
    } catch (err) {
      screen.stop();
      if (showId) endShow(api, url, showId);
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
        <Button
          variant="secondary"
          title={t('show.start')}
          disabled={state === 'starting'}
          onClick={() => void start()}
        >
          <ScreenShare />
          <span className="md:max-xl:sr-only">{t('show.start')}</span>
        </Button>
      )}
      {failed && (
        <span className="text-sm text-destructive" role="alert">
          {failed}
        </span>
      )}
    </>
  );
}
