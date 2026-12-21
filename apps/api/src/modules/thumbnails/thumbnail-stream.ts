import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import {
  type Actor,
  authorize,
  type Target,
  THUMBNAIL_INTERVAL_MS,
  THUMBNAIL_STREAM_MAX_BUFFER,
  THUMBNAIL_STREAM_RECHECK_MS,
} from '@netschool/domain';
import { and, eq, isNull } from 'drizzle-orm';
import { type WebSocket, WebSocketServer } from 'ws';
import { Access, type AuditTarget } from '../../common/access.ts';
import { CLOCK, type Clock } from '../../common/clock.ts';
import { isUuid } from '../../common/db-errors.ts';
import { ApiError } from '../../common/errors.ts';
import { clientIpOf, type RequestContext } from '../../common/request-context.ts';
import { refuse, UpgradeRouter } from '../../common/upgrade-router.ts';
import { API_CONFIG, type ApiConfig } from '../../config/config.ts';
import { DB, type Db } from '../../db/client.ts';
import { devices, lessonDevices, lessons, rooms } from '../../db/schema.ts';
import { loadActor } from '../identity/actor.loader.ts';
import { readSessionCookie, SessionService } from '../identity/sessions.ts';
import { ThumbnailStore } from './thumbnail-store.ts';
import { ThumbnailWatch } from './thumbnail-watch.ts';

const STREAM_PATH = /^\/api\/v1\/lessons\/([^/]+)\/thumbnails\/stream$/;
const ROOM_STREAM_PATH = /^\/api\/v1\/rooms\/([^/]+)\/thumbnails\/stream$/;
const PING_INTERVAL_MS = 30_000;

type LessonRow = typeof lessons.$inferSelect;
type RoomRow = typeof rooms.$inferSelect;

interface Viewer {
  ws: WebSocket;
  // Dars oqimi faqat shu dars kadrini oladi; xona oqimi (admin) xonadagi qurilmalarning istalgan kadrini.
  scope: { lessonId: string } | { roomId: string };
  token: string;
  members: Set<string>;
  // Xona oqimi a'zolarni "kuzatilmoqda" qiladi; dars oqimida null.
  release: (() => void) | null;
  lastSent: Map<string, number>;
  pending: Map<string, NodeJS.Timeout>;
  alive: boolean;
}

// Binary xabar: 16 bayt qurilma UUID + JPEG. Sekin klientda (bufer to'lgan) kadr tashlanadi — latest-frame (§11).
export function pushFrame(
  target: { bufferedAmount: number; send(data: Buffer): void },
  deviceId: string,
  jpeg: Buffer,
): 'sent' | 'dropped' {
  if (target.bufferedAmount > THUMBNAIL_STREAM_MAX_BUFFER) return 'dropped';
  target.send(Buffer.concat([Buffer.from(deviceId.replace(/-/g, ''), 'hex'), jpeg]));
  return 'sent';
}

// ownerUserId yo'q: xona oqimi darsga bog'liq emas, amalda faqat school_admin.
const canViewRoom = (actor: Actor, room: RoomRow) =>
  authorize(actor, 'remote.view', { organizationId: room.organizationId, siteId: room.siteId, roomId: room.id })
    .allowed;

const canView = (actor: Actor, lesson: LessonRow) =>
  authorize(actor, 'remote.view', {
    organizationId: lesson.organizationId,
    siteId: lesson.siteId,
    roomId: lesson.roomId,
    ownerUserId: lesson.teacherUserId,
  }).allowed;

// O'qituvchi setkasi uchun jonli miniaturalar (ADR 0009: WS fan-out). Cookie sessiya, Origin = PUBLIC_ORIGIN,
// remote.view (dars egasi yoki admin). Har qurilmadan ≤1 kadr / THUMBNAIL_INTERVAL_MS.
@Injectable()
export class ThumbnailStream implements OnApplicationBootstrap, OnModuleDestroy {
  readonly #log = new Logger('ThumbnailStream');
  readonly #wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  readonly #viewers = new Set<Viewer>();
  #unroute: (() => void) | undefined;
  #offFrame: (() => void) | undefined;
  #recheckTimer: NodeJS.Timeout | undefined;
  #pingTimer: NodeJS.Timeout | undefined;

  constructor(
    @Inject(UpgradeRouter) private readonly router: UpgradeRouter,
    @Inject(ThumbnailStore) private readonly store: ThumbnailStore,
    @Inject(ThumbnailWatch) private readonly watch: ThumbnailWatch,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(Access) private readonly access: Access,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly now: Clock,
  ) {}

  onApplicationBootstrap(): void {
    const guarded =
      (upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void>) =>
      (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        void upgrade(req, socket, head).catch((err: unknown) => {
          this.#log.error(`thumbnail stream upgrade failed: ${err instanceof Error ? err.message : 'unknown'}`);
          if (!socket.destroyed) refuse(socket, 500, 'Internal Server Error');
        });
      };
    const offLesson = this.router.route(
      STREAM_PATH,
      guarded((req, socket, head) => this.#upgrade(req, socket, head)),
    );
    const offRoom = this.router.route(
      ROOM_STREAM_PATH,
      guarded((req, socket, head) => this.#upgradeRoom(req, socket, head)),
    );
    this.#unroute = () => {
      offLesson();
      offRoom();
    };
    this.#offFrame = this.store.onFrame((deviceId, lessonId) => this.#onFrame(deviceId, lessonId));
    this.#recheckTimer = setInterval(() => void this.recheck(), THUMBNAIL_STREAM_RECHECK_MS);
    this.#recheckTimer.unref();
    this.#pingTimer = setInterval(() => this.#ping(), PING_INTERVAL_MS);
    this.#pingTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.#unroute?.();
    this.#offFrame?.();
    clearInterval(this.#recheckTimer);
    clearInterval(this.#pingTimer);
    for (const v of this.#viewers) this.#drop(v);
    await new Promise<void>((resolve) => this.#wss.close(() => resolve()));
  }

  // Ikkala oqim uchun umumiy: usul, Origin, sessiya. Rad etilsa soket yopiladi va null qaytadi.
  async #authenticate(
    req: IncomingMessage,
    socket: Duplex,
  ): Promise<{ ctx: RequestContext; token: string; actor: Actor } | null> {
    const reject = (status: number, text: string): null => {
      refuse(socket, status, text);
      return null;
    };
    if (req.method !== 'GET') return reject(400, 'Bad Request');
    // Brauzer WS'da CORS yo'q: Origin aynan panel origin'i bo'lishi shart (CSWSH).
    if (req.headers.origin !== this.config.publicOrigin) return reject(403, 'Forbidden');
    const token = readSessionCookie(req.headers.cookie);
    const session = await this.sessions.resolve(token);
    const loaded = session ? await loadActor(this.db, session.userId) : null;
    if (!session || !token || !loaded || loaded.user.disabledAt) return reject(401, 'Unauthorized');
    if (loaded.user.mustChangePassword) return reject(403, 'Forbidden');
    const ctx: RequestContext = {
      correlationId: randomUUID(),
      clientIp: clientIpOf(
        req.socket.remoteAddress,
        req.headers['x-forwarded-for'],
        new Set(this.config.trustedProxies),
      ),
      actor: loaded.actor,
      sessionId: session.sessionId,
    };
    return { ctx, token, actor: loaded.actor };
  }

  // Topilmagan (target yo'q) yoki ruxsatsiz obyekt: audit qilingan 403, mavjudlik oshkor bo'lmaydi. true — ruxsat bor.
  async #allow(ctx: RequestContext, socket: Duplex, on: AuditTarget, target: Target | undefined): Promise<boolean> {
    try {
      if (!target) await this.access.deny(ctx, 'remote.view', on);
      else await this.access.require(ctx, 'remote.view', target, on);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'scope_denied') {
        refuse(socket, 403, 'Forbidden');
        return false;
      }
      throw err;
    }
  }

  async #upgradeRoom(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const auth = await this.#authenticate(req, socket);
    if (!auth) return;
    const { ctx, token, actor } = auth;
    const roomId = ROOM_STREAM_PATH.exec(new URL(req.url ?? '', 'https://localhost').pathname)?.[1] ?? '';
    const [room] = isUuid(roomId)
      ? await this.db
          .select()
          .from(rooms)
          .where(and(eq(rooms.id, roomId), eq(rooms.organizationId, actor.organizationId)))
      : [];
    const allowed = await this.#allow(
      ctx,
      socket,
      { targetType: 'room', targetId: room?.id ?? roomId },
      room && { organizationId: room.organizationId, siteId: room.siteId, roomId: room.id },
    );
    if (!allowed || !room) return;
    const members = await this.#roomMembers(room.id);
    if (socket.destroyed) return;
    this.#wss.handleUpgrade(req, socket, head, (ws) => this.#accept(ws, { roomId: room.id }, token, members));
  }

  async #upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const auth = await this.#authenticate(req, socket);
    if (!auth) return;
    const { ctx, token, actor } = auth;
    const lessonId = STREAM_PATH.exec(new URL(req.url ?? '', 'https://localhost').pathname)?.[1] ?? '';
    const [lesson] = isUuid(lessonId)
      ? await this.db
          .select()
          .from(lessons)
          .where(and(eq(lessons.id, lessonId), eq(lessons.organizationId, actor.organizationId)))
      : [];
    const allowed = await this.#allow(
      ctx,
      socket,
      { targetType: 'lesson', targetId: lesson?.id ?? lessonId },
      lesson && {
        organizationId: lesson.organizationId,
        siteId: lesson.siteId,
        roomId: lesson.roomId,
        ownerUserId: lesson.teacherUserId,
      },
    );
    if (!allowed) return;
    if (lesson?.status !== 'active') return refuse(socket, 409, 'Conflict');
    const members = await this.#members(lesson.id);
    if (socket.destroyed) return;
    this.#wss.handleUpgrade(req, socket, head, (ws) => this.#accept(ws, { lessonId: lesson.id }, token, members));
  }

  async #members(lessonId: string): Promise<Set<string>> {
    const rows = await this.db
      .select({ deviceId: lessonDevices.deviceId })
      .from(lessonDevices)
      .where(and(eq(lessonDevices.lessonId, lessonId), isNull(lessonDevices.releasedAt)));
    return new Set(rows.map((r) => r.deviceId));
  }

  // Xonadagi (retire qilinmagan) qurilmalar; xona oqimi shularni kuzatadi.
  async #roomMembers(roomId: string): Promise<Set<string>> {
    const rows = await this.db
      .select({ id: devices.id })
      .from(devices)
      .where(and(eq(devices.roomId, roomId), isNull(devices.retiredAt)));
    return new Set(rows.map((r) => r.id));
  }

  #accept(ws: WebSocket, scope: Viewer['scope'], token: string, members: Set<string>): void {
    const viewer: Viewer = {
      ws,
      scope,
      token,
      members,
      release: null,
      lastSent: new Map(),
      pending: new Map(),
      alive: true,
    };
    this.#viewers.add(viewer);
    ws.on('pong', () => {
      viewer.alive = true;
    });
    ws.on('error', () => {});
    ws.on('message', () => ws.close(1003, 'server push only'));
    // Yopilish tinglovchisi kuzatuvni olishdan oldin turadi: olingan kuzatuvni albatta bo'shatadi.
    ws.on('close', () => this.#drop(viewer));
    if ('roomId' in scope && ws.readyState === ws.OPEN) viewer.release = this.watch.watch(members);
    // Ulanganda mavjud oxirgi kadrlar darhol.
    for (const deviceId of members) this.#deliver(viewer, deviceId);
  }

  #onFrame(deviceId: string, lessonId: string | null): void {
    for (const v of this.#viewers) {
      if (!v.members.has(deviceId)) continue;
      if ('roomId' in v.scope || v.scope.lessonId === lessonId) this.#deliver(v, deviceId);
    }
  }

  // Interval ichida kelgan kadr tashlanmaydi: interval tugaganda o'sha paytdagi eng oxirgi kadr yuboriladi.
  #deliver(v: Viewer, deviceId: string): void {
    if (v.ws.readyState !== v.ws.OPEN || v.pending.has(deviceId)) return;
    const wait = (v.lastSent.get(deviceId) ?? Number.NEGATIVE_INFINITY) + THUMBNAIL_INTERVAL_MS - this.now();
    if (wait > 0) {
      const timer = setTimeout(() => {
        v.pending.delete(deviceId);
        this.#deliver(v, deviceId);
      }, wait);
      timer.unref();
      v.pending.set(deviceId, timer);
      return;
    }
    const frame = this.store.latest(deviceId, 'roomId' in v.scope ? 'any' : v.scope);
    if (!frame) return;
    if (pushFrame(v.ws, deviceId, frame.jpeg) === 'sent') v.lastSent.set(deviceId, this.now());
  }

  // Sessiya, ruxsat va dars holati qayta tekshiriladi; a'zolar yangilanadi.
  async recheck(): Promise<void> {
    for (const v of [...this.#viewers]) {
      if (v.ws.readyState !== v.ws.OPEN) continue;
      try {
        const session = await this.sessions.resolve(v.token);
        const loaded = session ? await loadActor(this.db, session.userId) : null;
        if ('roomId' in v.scope) {
          const [room] = await this.db.select().from(rooms).where(eq(rooms.id, v.scope.roomId));
          if (!loaded || loaded.user.disabledAt || !room || !canViewRoom(loaded.actor, room)) {
            this.#close(v, 4401, 'unauthorized');
            continue;
          }
          // Yangi a'zolar kuzatuvga avval olinadi, eskisi keyin qo'yiladi: hisoblagich orada nolga tushmaydi.
          const members = await this.#roomMembers(room.id);
          // Await'lar paytida viewer yopilgan bo'lishi mumkin: #drop allaqachon bo'shatgan, yangi kuzatuv hech kimga tegishli bo'lmay qoladi.
          if (!this.#viewers.has(v) || v.ws.readyState !== v.ws.OPEN) continue;
          const release = this.watch.watch(members);
          v.release?.();
          v.release = release;
          v.members = members;
          continue;
        }
        const [lesson] = await this.db.select().from(lessons).where(eq(lessons.id, v.scope.lessonId));
        if (!loaded || loaded.user.disabledAt || !lesson || !canView(loaded.actor, lesson)) {
          v.ws.close(4401, 'unauthorized');
        } else if (lesson.status !== 'active') {
          v.ws.close(4410, 'lesson_ended');
        } else {
          v.members = await this.#members(v.scope.lessonId);
        }
      } catch (err) {
        this.#log.error(`thumbnail stream recheck failed: ${err instanceof Error ? err.message : 'unknown'}`);
      }
    }
  }

  // Kuzatuv darhol bo'shatiladi: yopilish tasdig'ini kutib qurilmalar ortiqcha rasm yubormasin.
  #close(v: Viewer, code: number, reason: string): void {
    v.release?.();
    v.release = null;
    v.ws.close(code, reason);
  }

  #drop(v: Viewer): void {
    v.release?.();
    for (const timer of v.pending.values()) clearTimeout(timer);
    v.pending.clear();
    this.#viewers.delete(v);
    if (v.ws.readyState === v.ws.OPEN) v.ws.terminate();
  }

  #ping(): void {
    for (const v of this.#viewers) {
      if (!v.alive) {
        v.ws.terminate();
        continue;
      }
      v.alive = false;
      v.ws.ping();
    }
  }
}
