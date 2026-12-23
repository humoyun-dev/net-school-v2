import { remoteSessionSchema, remoteTicketSchema } from '@netschool/contracts';
import {
  RemoteSessionController,
  type RenewTimer,
  type ViewerApi,
  ViewerApiError,
  type ViewerMode,
  type ViewerState,
  workerRenewTimer,
} from '@netschool/remote-viewer';
import { Eye, Keyboard, LoaderCircle, Maximize, MousePointer2, RotateCw, X as XIcon } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useApi } from '../api/api-context.tsx';
import { type Api, ApiFailure } from '../api/client.ts';
import { useT } from '../i18n/i18n.tsx';
import type { StringKey } from '../i18n/strings.ts';
import { Badge, StatusDot } from '../ui/badge.tsx';
import { Button } from '../ui/button.tsx';
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu.tsx';
import { TileActions, TileButton } from './device-tile.tsx';

// Gateway ko'prigidagi ro'yxat bilan bir xil (viewer-embed.ts KEY_COMBOS): Mac/brauzer ushlaydigan Windows kombinatsiyalari.
const KEY_COMBOS = ['start', 'taskbar', 'lock', 'desktop', 'explorer', 'alt_tab', 'alt_f4', 'task_manager'] as const;
type KeyCombo = (typeof KEY_COMBOS)[number];

// Keyboard Lock API (Chrome/Edge) TS lib.dom'da yo'q.
type KeyboardLock = { lock?: () => Promise<void>; unlock?: () => void };
const keyboardOf = (nav: Navigator): KeyboardLock | undefined =>
  (nav as Navigator & { keyboard?: KeyboardLock }).keyboard;

// apps/web Api → viewer paketi interfeysi; HTTP xatolari ViewerApiError bo'ladi.
export function viewerApi(api: Api): ViewerApi {
  const wrap = async <T,>(p: Promise<T>): Promise<T> => {
    try {
      return await p;
    } catch (err) {
      if (err instanceof ApiFailure) throw new ViewerApiError(err.status, err.code);
      throw err;
    }
  };
  return {
    openSession: (lessonId, deviceId, mode, key) =>
      wrap(
        // Darssiz (admin) sessiya qurilma yo'li orqali ochiladi: dars yo'q, shuning uchun lessonId ham yo'q.
        lessonId === null
          ? api.send('POST', `/api/v1/devices/${deviceId}/remote-sessions`, { mode }, remoteSessionSchema, {
              idempotencyKey: key,
            })
          : api.send('POST', `/api/v1/lessons/${lessonId}/remote-sessions`, { deviceId, mode }, remoteSessionSchema, {
              idempotencyKey: key,
            }),
      ),
    ticket: (sessionId) =>
      wrap(api.send('POST', `/api/v1/remote-sessions/${sessionId}/ticket`, undefined, remoteTicketSchema)),
    renew: (sessionId, fencing) =>
      wrap(
        api.send(
          'POST',
          `/api/v1/remote-sessions/${sessionId}/renew`,
          fencing === undefined ? {} : { fencing },
          remoteSessionSchema,
        ),
      ),
    close: async (sessionId) => {
      await wrap(api.send('DELETE', `/api/v1/remote-sessions/${sessionId}`, undefined, null, { keepalive: true }));
    },
  };
}

const defaultTimer = (): RenewTimer =>
  workerRenewTimer(() => new Worker(new URL('./renew.worker.ts', import.meta.url), { type: 'module' }));

export function RemotePanel(props: {
  lessonId: string | null;
  deviceId: string;
  label: string;
  mode: ViewerMode;
  onClose: () => void;
  timer?: () => RenewTimer;
}) {
  const api = useApi();
  const t = useT();
  const [state, setState] = useState<ViewerState>({ kind: 'opening' });
  const makeTimer = props.timer ?? defaultTimer;
  // Har mount o'z controller'i (StrictMode'da ikki marta mount bo'lsa ham birinchisi to'liq yopiladi).
  useEffect(() => {
    const controller = new RemoteSessionController({
      api: viewerApi(api),
      timer: makeTimer(),
      idempotencyKey: () => crypto.randomUUID(),
    });
    const off = controller.subscribe(setState);
    void controller.open(props.lessonId, props.deviceId, props.mode);
    // Sahifadan chiqilganda ham sessiya yopiladi (keepalive DELETE).
    const onHide = () => void controller.close();
    addEventListener('pagehide', onHide);
    return () => {
      off();
      removeEventListener('pagehide', onHide);
      void controller.close();
    };
  }, [api, makeTimer, props.lessonId, props.deviceId, props.mode]);

  const title = t('remote.title', { name: props.label });
  const frameRef = useRef<HTMLIFrameElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [immersive, setImmersive] = useState(false);
  // To'liq ekran + Keyboard Lock (Chrome/Edge): Cmd+E, Cmd+L kabi brauzer kombinatsiyalari ham Windows'ga ketadi.
  // Chiqish — Esc ni bosib turish (brauzer qoidasi) yoki yopish tugmasi. Keyboard Lock yo'q brauzerda faqat to'liq ekran.
  const enterImmersive = async () => {
    const panel = panelRef.current;
    if (!panel?.requestFullscreen) return;
    await panel.requestFullscreen();
    await keyboardOf(navigator)
      ?.lock?.()
      .catch(() => {});
    setImmersive(true);
    frameRef.current?.focus();
  };
  useEffect(() => {
    const onChange = () => {
      if (document.fullscreenElement) return;
      keyboardOf(navigator)?.unlock?.();
      setImmersive(false);
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      if (document.fullscreenElement) void document.exitFullscreen?.().catch(() => {});
      keyboardOf(navigator)?.unlock?.();
    };
  }, []);
  const [link, setLink] = useState<'connecting' | 'connected' | 'disconnected'>('connecting');
  const viewerOrigin = state.kind === 'open' ? new URL(state.url).origin : null;
  // Gateway ko'prigi (viewer-embed): faqat shu iframe va gateway origin'idan kelgan holat qabul qilinadi.
  useEffect(() => {
    if (!viewerOrigin) return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== viewerOrigin || event.source !== frameRef.current?.contentWindow) return;
      const data = event.data as { source?: unknown; state?: unknown } | null;
      if (data?.source !== 'netschool-viewer') return;
      if (data.state === 'connecting' || data.state === 'connected' || data.state === 'disconnected')
        setLink(data.state);
    };
    addEventListener('message', onMessage);
    return () => removeEventListener('message', onMessage);
  }, [viewerOrigin]);
  const command = (name: 'connect' | 'cad' | 'focus') => {
    if (viewerOrigin)
      frameRef.current?.contentWindow?.postMessage({ target: 'netschool-viewer', command: name }, viewerOrigin);
  };
  // Menyu yopilgach fokus ekranga qaytadi (aks holda keyingi tugmalar panelda qoladi).
  const sendKeys = (combo: KeyCombo) => {
    if (!viewerOrigin) return;
    frameRef.current?.contentWindow?.postMessage({ target: 'netschool-viewer', command: 'keys', combo }, viewerOrigin);
    setTimeout(() => frameRef.current?.focus(), 0);
  };
  // Boshqarish rejimida ulangan zahoti klaviatura ekranga yo'naladi (aks holda fokus panel tugmasida qoladi va
  // MeshCentral canvas'i bosilganda ham fokus olmaydi).
  const focusViewer = props.mode === 'control' && link === 'connected';
  useEffect(() => {
    if (!focusViewer || !viewerOrigin) return;
    frameRef.current?.focus();
    frameRef.current?.contentWindow?.postMessage({ target: 'netschool-viewer', command: 'focus' }, viewerOrigin);
  }, [focusViewer, viewerOrigin]);
  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent
        ref={panelRef}
        aria-describedby={undefined}
        className="remote-panel flex h-[min(90vh,940px)] w-[min(96vw,1480px)] flex-col overflow-hidden p-0 [&:fullscreen]:top-0 [&:fullscreen]:left-0 [&:fullscreen]:h-screen [&:fullscreen]:w-screen [&:fullscreen]:max-w-none [&:fullscreen]:translate-x-0 [&:fullscreen]:translate-y-0 [&:fullscreen]:rounded-none"
        overlayClassName="bg-[#13201c]/60"
      >
        <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-separator py-2 pr-2 pl-5">
          <DialogTitle className="text-lg">{title}</DialogTitle>
          <Badge tone={props.mode === 'control' ? 'warning' : 'info'} className="mode">
            {props.mode === 'control' ? <MousePointer2 className="size-3.5" /> : <Eye className="size-3.5" />}
            {t(props.mode === 'control' ? 'remote.control' : 'remote.view')}
          </Badge>
          {state.kind === 'open' && (
            <div className="ml-auto flex items-center gap-2">
              <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
                <StatusDot tone={link === 'connected' ? 'success' : link === 'disconnected' ? 'danger' : 'warning'} />
                {link === 'connected'
                  ? t('remote.state.connected')
                  : link === 'disconnected'
                    ? t('remote.state.disconnected')
                    : t('remote.opening')}
              </span>
              {link === 'disconnected' && (
                <Button size="sm" variant="secondary" onClick={() => command('connect')}>
                  <RotateCw />
                  {t('remote.reconnect')}
                </Button>
              )}
              {props.mode === 'control' && link === 'connected' && !immersive && (
                <Button size="sm" variant="secondary" onClick={() => void enterImmersive()}>
                  <Maximize />
                  {t('remote.fullscreen')}
                </Button>
              )}
              {immersive && (
                <span className="hidden text-xs text-muted-foreground md:inline">{t('remote.fullscreenHint')}</span>
              )}
              {props.mode === 'control' && link === 'connected' && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button size="sm" variant="secondary">
                      <Keyboard />
                      {t('remote.keys')}
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-64" container={panelRef.current}>
                    <DropdownMenuItem onSelect={() => command('cad')}>{t('remote.cad')}</DropdownMenuItem>
                    {KEY_COMBOS.map((combo) => (
                      <DropdownMenuItem key={combo} onSelect={() => sendKeys(combo)}>
                        {t(`remote.key.${combo}`)}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
          )}
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('remote.close')}
            title={t('remote.close')}
            onClick={props.onClose}
            className={state.kind === 'open' ? undefined : 'ml-auto'}
          >
            <XIcon />
          </Button>
        </header>
        <div className="relative flex flex-1 bg-black">
          {state.kind === 'opening' && (
            <p className="m-auto flex items-center gap-2 text-base text-white/70">
              <LoaderCircle className="size-4 animate-spin" />
              {t('remote.opening')}
            </p>
          )}
          {state.kind === 'closed' && (
            <p className="m-auto text-center text-base text-white/85" role="alert">
              {t(`remote.closed.${state.reason}` as StringKey)}
            </p>
          )}
          {state.kind === 'open' && (
            <iframe
              ref={frameRef}
              title={props.label}
              src={state.url}
              className="size-full flex-1 border-0"
              sandbox="allow-scripts allow-same-origin allow-forms allow-pointer-lock"
              allow="clipboard-read; clipboard-write; fullscreen"
              referrerPolicy="no-referrer"
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

// Sinf sahifasi uchun: plitka tugmalari va bitta ochiq panel.
export function useRemoteViewer(timer?: () => RenewTimer): {
  actions: (deviceId: string, lessonId: string | null, label: string) => ReactNode;
  panel: ReactNode;
} {
  const t = useT();
  const [open, setOpen] = useState<{
    deviceId: string;
    lessonId: string | null;
    label: string;
    mode: ViewerMode;
  } | null>(null);
  const close = useCallback(() => setOpen(null), []);
  return {
    actions: (deviceId, lessonId, label) => (
      <TileActions>
        <TileButton
          icon={<Eye />}
          label={t('remote.view')}
          onClick={() => setOpen({ deviceId, lessonId, label, mode: 'view' })}
        />
        <TileButton
          icon={<MousePointer2 />}
          label={t('remote.control')}
          onClick={() => setOpen({ deviceId, lessonId, label, mode: 'control' })}
        />
      </TileActions>
    ),
    panel: open ? <RemotePanel key={`${open.deviceId}-${open.mode}`} {...open} onClose={close} timer={timer} /> : null,
  };
}
