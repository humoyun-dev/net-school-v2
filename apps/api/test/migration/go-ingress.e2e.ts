import { commandSchema, deviceCommandSchema } from '@netschool/contracts';
import { expect } from 'vitest';
import { deviceRequest } from '../support/device.ts';
import { issueCommand, startLesson } from '../support/lesson.ts';
import { binary, classroom, migration, receiptPath } from './go-message-fixture.ts';
import { sockets } from './go-message-sockets.ts';

const haproxy = process.env.MIGRATION_HAPROXY;
migration.skipIf(!binary || !haproxy)(
  'one TLS origin replays unacknowledged text after the primary exits',
  async ({ hub }) => {
    if (!haproxy) throw new Error('MIGRATION_HAPROXY kerak');
    const backup = await hub.startGateway();
    const ingress = await hub.startIngress(backup, haproxy);
    const { room, teacher, enroll, stamp } = await classroom(hub.nest);
    const device = await enroll('ingress-recovery');
    const lesson = await startLesson(hub.nest, teacher, room);
    expect(lesson.status).toBe(201);
    const clients = sockets(ingress, stamp);
    try {
      const first = await clients.connect(device);
      const issued = await issueCommand(hub.nest, teacher, lesson.json.id, {
        type: 'message.show',
        payload: { text: 'Shlyuz almashishi' },
        targetDeviceIds: [device.id],
      });
      expect(issued.status).toBe(202);
      const { id, sequence } = commandSchema.parse(issued.json);
      await expect.poll(() => first.frames.length).toBe(1);
      expect(deviceCommandSchema.parse(JSON.parse(first.frames[0]?.text ?? ''))).toMatchObject({
        commandId: id,
        sequence,
        targetDeviceId: device.id,
        payload: { text: 'Shlyuz almashishi' },
      });

      await hub.go.kill();
      await expect.poll(() => first.ws.readyState).toBe(first.ws.CLOSED);
      await expect
        .poll(
          async () => {
            const health = await ingress
              .request('GET', '/api/v1/healthz', { signal: AbortSignal.timeout(1000) })
              .catch(() => undefined);
            return health?.status;
          },
          { timeout: 6000, interval: 50 },
        )
        .toBe(200);
      const recovered = await clients.reconnect(device);
      await expect.poll(() => recovered.frames.length).toBe(1);
      expect(recovered.frames[0]?.text).toBe(first.frames[0]?.text);
      for (const status of ['acknowledged', 'succeeded']) {
        expect(
          (await deviceRequest(ingress, device.key, device.id, 'POST', receiptPath(id), { status }, stamp())).status,
        ).toBe(204);
      }
      const result = await hub.nest.request('GET', `/api/v1/commands/${id}`, { cookie: teacher });
      expect(result.status).toBe(200);
      expect(commandSchema.parse(result.json).summary.succeeded).toBe(1);
    } finally {
      clients.close();
    }
  },
);
