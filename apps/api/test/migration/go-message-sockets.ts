import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import type { TestApp } from '../support/app.ts';
import { type DeviceKey, signingInput } from '../support/device.ts';

export type SignedDevice = { id: string; key: DeviceKey };

export interface MessageSocket {
  ws: WebSocket;
  frames: { text: string; binary: boolean; receivedAtMs: number }[];
  error?: Error;
}

export function sockets(go: Pick<TestApp, 'origin' | 'ca'>, stamp: () => number) {
  const url = new URL('/api/v1/device/messages/ws', go.origin);
  if (url.protocol !== 'https:') throw new Error('Sinov hubi HTTPS orqali ulanishi kerak');
  url.protocol = 'wss:';
  const active = new Set<WebSocket>();
  const connect = async (device: SignedDevice) => {
    const at = stamp();
    const ws = new WebSocket(url, {
      family: 4,
      ca: go.ca,
      handshakeTimeout: 3000,
      maxPayload: 16_384,
      perMessageDeflate: false,
      headers: {
        'x-ns-device-id': device.id,
        'x-ns-timestamp': String(at),
        'x-ns-signature': device.key.sign(signingInput('GET', url.pathname, at, '')),
      },
    });
    active.add(ws);
    ws.once('close', () => active.delete(ws));
    const socket: MessageSocket = { ws, frames: [] };
    ws.on('error', (e) => {
      socket.error = e;
    });
    ws.on('message', (bytes, binary) => {
      socket.frames.push({ receivedAtMs: performance.now(), text: bytes.toString(), binary });
    });
    await once(ws, 'open', { signal: AbortSignal.timeout(4000) });
    return socket;
  };
  return {
    connect,
    async reconnect(device: SignedDevice) {
      // Uzilgan socketning Go handleri hali yopilayotgan bo‘lsa, faqat band ulanishni qayta kutamiz.
      const deadline = Date.now() + 3000;
      for (;;) {
        try {
          return await connect(device);
        } catch (e) {
          if (!(e instanceof Error) || !e.message.includes('Unexpected server response: 409') || Date.now() >= deadline)
            throw e;
          await delay(30);
        }
      }
    },
    close() {
      for (const ws of active) ws.terminate();
    },
  };
}

export async function dropSocket(ws: WebSocket) {
  if (ws.readyState === WebSocket.CLOSED) return;
  const closed = once(ws, 'close', { signal: AbortSignal.timeout(2000) });
  ws.terminate();
  await closed;
}
