import { isIP } from 'node:net';
import type { Actor } from '@netschool/domain';
import type { Request, RequestHandler } from 'express';
import { correlationIdOf } from './correlation.ts';
import { normalizeIp } from './ip.ts';

export interface RequestContext {
  correlationId: string;
  clientIp: string;
  actor: Actor | null;
  sessionId: string | null;
  // P3c: faqat kampus executor'i qo'yadi — markaz amali, auditga markaz aktori yoziladi.
  centralActor?: { id: string; name: string };
}

const auth = new WeakMap<Request, { actor: Actor; sessionId: string }>();
const forwarded = new WeakMap<Request, string>();

// Mijoz IP'si: soket manzili ishonchli proksi bo'lsa, X-Forwarded-For ning eng o'ng yozuvi (proksi o'zi qo'shgan),
// aks holda soket manzili. Sarlavha ishonchsiz manbadan kelsa soxta bo'lishi mumkin, shuning uchun e'tibor berilmaydi.
export function clientIpOf(
  peer: string | undefined,
  forwardedFor: string | string[] | undefined,
  trusted: ReadonlySet<string>,
): string {
  const socketIp = peer ?? '';
  if (!peer || !trusted.has(normalizeIp(peer))) return socketIp;
  const last = [forwardedFor ?? ''].flat().join(',').split(',').pop()?.trim() ?? '';
  return isIP(last) === 0 ? socketIp : normalizeIp(last);
}

// `app.use` bilan ulanadi (faqat trustedProxies bo'sh bo'lmasa): requestContext shu qiymatni oladi.
export function trustProxies(trusted: ReadonlySet<string>): RequestHandler {
  return (req, _res, next) => {
    forwarded.set(req, clientIpOf(req.socket.remoteAddress, req.headers['x-forwarded-for'], trusted));
    next();
  };
}

// Auth guard sessiyani tekshirgach shu yerga yozadi.
export function setAuthenticated(req: Request, actor: Actor, sessionId: string): void {
  auth.set(req, { actor, sessionId });
}

export function requestContext(req: Request): RequestContext {
  const found = auth.get(req);
  return {
    correlationId: correlationIdOf(req),
    clientIp: forwarded.get(req) ?? req.socket.remoteAddress ?? '',
    actor: found?.actor ?? null,
    sessionId: found?.sessionId ?? null,
  };
}
