// F01/F02 mashqlari uchun umumiy: Go hub, soxta LiveKit va imzolangan WSS agentlari (haqiqiy DeviceHost D shoxida).
// Agent: heartbeat, `/device/messages/ws` ulanishi va kelgan har buyruqqa acknowledged + succeeded kvitansiya.
import { createServer } from 'node:http';
import { type DeviceKey, deviceRequest } from '../support/device.ts';
import { migration, receiptPath } from './go-message-fixture.ts';
import { sockets } from './go-message-sockets.ts';

export type Agent = { id: string; key: DeviceKey };
type Gateway = Parameters<typeof deviceRequest>[0];

// RoomService uchun soxta LiveKit: bu mashqlar video yubormaydi.
export const lab = migration.extend({
  fallback: true,
  // biome-ignore lint/correctness/noEmptyPattern: vitest fixture imzosi destructuring talab qiladi
  media: async ({}, use) => {
    const server = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as { port: number };
    await use({ url: `http://127.0.0.1:${port}`, apiKey: 'test', apiSecret: 's'.repeat(40) });
    await new Promise<void>((done) => server.close(() => done()));
  },
});

export function startAgents(go: Gateway & Parameters<typeof sockets>[0], agents: Agent[], heartbeatMs: number) {
  // Har qurilma so'rovlari ketma-ket (imzo vaqti qurilma bo'yicha o'sib borishi kerak).
  const queues = new Map(agents.map((a) => [a.id, Promise.resolve()]));
  const stamps = new Map(agents.map((a) => [a.id, 0]));
  const asDevice = (agent: Agent, method: string, path: string, body?: unknown) => {
    const next = (queues.get(agent.id) ?? Promise.resolve()).then(() => {
      const at = Math.max(Date.now(), (stamps.get(agent.id) ?? 0) + 1);
      stamps.set(agent.id, at);
      return deviceRequest(go, agent.key, agent.id, method, path, body, at);
    });
    queues.set(
      agent.id,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  };
  const beat = () => Promise.all(agents.map((a) => asDevice(a, 'POST', '/api/v1/device/heartbeat', {})));
  const answered = new Set<string>();
  const link = sockets(go, () => Date.now());
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    asDevice,
    answered,
    async start() {
      await beat();
      timer = setInterval(() => void beat().catch(() => undefined), heartbeatMs);
    },
    async connect() {
      for (const agent of agents) {
        const socket = await link.connect(agent);
        socket.ws.on('message', (bytes) => {
          const { commandId } = JSON.parse(bytes.toString()) as { commandId: string };
          void (async () => {
            for (const status of ['acknowledged', 'succeeded']) {
              const res = await asDevice(agent, 'POST', receiptPath(commandId), { status });
              if (res.status !== 204) return;
            }
            answered.add(`${commandId}:${agent.id}`);
          })();
        });
      }
    },
    stop() {
      clearInterval(timer);
      link.close();
    },
  };
}
