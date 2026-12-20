import { type IncomingMessage, request } from 'node:http';
import type { Duplex } from 'node:stream';
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { refuse, UpgradeRouter } from '../../common/upgrade-router.ts';
import { API_CONFIG, type ApiConfig } from '../../config/config.ts';

// Media serverdan 101 shu vaqtda kelmasa uziladi.
const HANDSHAKE_TIMEOUT_MS = 10_000;

// Brauzer tokenni query, Go SDK esa Authorization sarlavhasi orqali yuboradi.
// Imzoni va xona ruxsatini LiveKit tekshiradi. Ikki manba turli token bersa, so‘rov rad qilinadi.
function hasMediaToken(req: IncomingMessage, url: URL): boolean {
  const query = url.searchParams.getAll('access_token');
  const headers = req.headersDistinct.authorization;
  if (!headers) return query.length === 1 && Boolean(query[0]);
  if (headers.length !== 1) return false;
  const bearer = /^Bearer ([a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)$/i.exec(headers[0] ?? '');
  return Boolean(bearer && (query.length === 0 || (query.length === 1 && query[0] === bearer[1])));
}

// LiveKit signalizatsiyasi (WebSocket /rtc) hub'ning TLS'i orqali: bitta origin va sertifikat. Faqat tokenli
// WebSocket upgrade uzatiladi — media serverning boshqa HTTP yo'llariga (Twirp API) tunnel emas. Tokenni LiveKit
// tekshiradi. Media (DTLS-SRTP) bu yo'ldan o'tmaydi.
@Injectable()
export class SignalProxy implements OnModuleInit, OnModuleDestroy {
  readonly #sockets = new Set<Duplex>();
  #unroute: (() => void) | undefined;

  constructor(
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(UpgradeRouter) private readonly router: UpgradeRouter,
  ) {}

  onModuleInit(): void {
    if (!this.config.media) return;
    const target = new URL(this.config.media.url);
    this.#unroute = this.router.route(/^\/rtc(\/|$)/, (req, socket, head) => this.#forward(target, req, socket, head));
  }

  onModuleDestroy(): void {
    this.#unroute?.();
    for (const socket of this.#sockets) socket.destroy();
  }

  #forward(target: URL, req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/', 'https://hub');
    if (
      req.method !== 'GET' ||
      req.headers.upgrade?.toLowerCase() !== 'websocket' ||
      !hasMediaToken(req, url) ||
      url.pathname.includes('..')
    ) {
      refuse(socket, 400, 'Bad Request');
      return;
    }
    // Panel cookie'si media serverga bormaydi.
    const { cookie: _cookie, ...headers } = req.headers;
    const upstream = request({
      host: target.hostname,
      port: target.port || 80,
      path: `${url.pathname}${url.search}`,
      headers,
      timeout: HANDSHAKE_TIMEOUT_MS,
    });
    this.#track(socket);
    socket.on('close', () => upstream.destroy());
    upstream.on('timeout', () => upstream.destroy(new Error('handshake timeout')));
    upstream.on('upgrade', (res, tunnel, upstreamHead) => {
      tunnel.setTimeout(0);
      const lines = [`HTTP/1.1 101 Switching Protocols`];
      for (let i = 0; i < res.rawHeaders.length; i += 2) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) tunnel.write(head);
      this.#track(tunnel);
      tunnel.on('error', () => socket.destroy());
      tunnel.on('close', () => socket.destroy());
      socket.on('close', () => tunnel.destroy());
      socket.pipe(tunnel).pipe(socket);
    });
    // 101 o'rniga oddiy javob (yaroqsiz token): holat uzatiladi va ulanish yopiladi.
    upstream.on('response', (res) => {
      res.resume();
      refuse(socket, res.statusCode ?? 502, 'Refused');
    });
    upstream.on('error', () => {
      if (!socket.destroyed) refuse(socket, 502, 'Bad Gateway');
    });
    upstream.end();
  }

  #track(socket: Duplex): void {
    this.#sockets.add(socket);
    socket.on('close', () => this.#sockets.delete(socket));
  }
}
