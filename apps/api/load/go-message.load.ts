// B01 laboratoriyasi: o‘qituvchi HTTP so‘rovi → Go WSS → qurilmadan imzolangan HTTPS tasdig‘i.
import { once } from 'node:events';
import { commandSchema, deviceCommandSchema } from '@netschool/contracts';
import { expect } from 'vitest';
import { commandTargets } from '../src/db/schema.ts';
import { binary, classroom, migration, receiptPath } from '../test/migration/go-message-fixture.ts';
import { sockets } from '../test/migration/go-message-sockets.ts';
import { deviceRequest } from '../test/support/device.ts';
import { issueCommand, startLesson } from '../test/support/lesson.ts';

const size = 30;
const rounds = 20;

migration.skipIf(!binary)('B01: 30 WSS clients acknowledge 20 classroom messages', async ({ hub: { nest, go } }) => {
  const { room, teacher, enroll, stamp } = await classroom(nest);
  const clients = sockets(go, stamp);
  try {
    const devices = [];
    for (let index = 0; index < size; index++) {
      const device = await enroll(`ws-${index + 1}`);
      const socket = await clients.connect(device);
      devices.push({ device, socket });
    }
    const lesson = await startLesson(nest, teacher, room);
    expect(lesson.status).toBe(201);
    const ids = new Map<string, number>();
    for (let round = 0; round < rounds; round++) {
      const text = `Sinf xabari ${round + 1}`;
      const completed = devices.map(async ({ device, socket }) => {
        const [bytes, binaryFrame] = await once(socket.ws, 'message', { signal: AbortSignal.timeout(12_000) });
        expect(binaryFrame).toBe(false);
        const msg = deviceCommandSchema.parse(JSON.parse(bytes.toString()));
        expect([msg.type, msg.targetDeviceId, msg.lessonId, msg.payload]).toEqual([
          'message.show',
          device.id,
          lesson.json.id,
          { text },
        ]);
        for (const status of ['acknowledged', 'succeeded']) {
          const res = await deviceRequest(
            go,
            device.key,
            device.id,
            'POST',
            receiptPath(msg.commandId),
            { status },
            stamp(),
          );
          expect(res.status).toBe(204);
        }
        return msg.commandId;
      });
      const sentAt = Date.now();
      const [sent, received] = await Promise.all([
        issueCommand(nest, teacher, lesson.json.id, { type: 'message.show', payload: { text } }),
        Promise.all(completed),
      ]);
      expect(sent.status).toBe(202);
      const { id } = commandSchema.parse(sent.json);
      expect(new Set(received)).toEqual(new Set([id]));
      ids.set(id, sentAt);
    }

    const targets = await nest.db.db.select().from(commandTargets);
    expect(ids.size).toBe(rounds);
    expect(targets).toHaveLength(size * rounds);
    const latencies = targets
      .map((target) => {
        const t0 = ids.get(target.commandId);
        if (t0 === undefined || target.status !== 'succeeded' || !target.acknowledgedAt || !target.finishedAt) {
          throw new Error('Kutilgan buyruq, tasdiq yoki yakuniy natija topilmadi');
        }
        return target.acknowledgedAt.getTime() - t0;
      })
      .sort((a, b) => a - b);
    for (const { socket } of devices) expect(socket.frames).toHaveLength(rounds);
    expect(latencies[0]).toBeGreaterThanOrEqual(0);
    const percentile = (fraction: number) => latencies[Math.ceil(latencies.length * fraction) - 1];
    process.stdout.write(
      `B01_WSS ${JSON.stringify({
        devices: size,
        rounds,
        acknowledgements: latencies.length,
        sendToAckP95ms: percentile(0.95),
        sendToAckP99ms: percentile(0.99),
        sendToLastAckMs: latencies.at(-1),
      })}\n`,
    );
  } finally {
    clients.close();
  }
});
