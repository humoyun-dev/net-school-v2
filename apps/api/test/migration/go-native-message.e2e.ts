import { randomUUID } from 'node:crypto';
import { commandSchema, deviceCommandSchema } from '@netschool/contracts';
import { expect } from 'vitest';
import { deviceRequest } from '../support/device.ts';
import { startLesson } from '../support/lesson.ts';
import { binary, classroom, migration, receiptPath } from './go-message-fixture.ts';
import { sockets } from './go-message-sockets.ts';
import { probe } from './probe.ts';

migration.skipIf(!binary)(
  '.NET teacher reads the result of the same message delivered through Go WSS',
  async ({ hub: { nest, go } }) => {
    const { room, teacher, enroll, stamp } = await classroom(nest);
    const pc = await enroll('native-classroom');
    const lesson = await startLesson(nest, teacher, room);
    expect(lesson.status).toBe(201);
    const clients = sockets(go, stamp);
    try {
      const socket = await clients.connect(pc);
      const text = 'Bugungi mavzu — tarmoq.';
      const send = {
        cookie: teacher,
        path: `/api/v1/lessons/${lesson.json.id}/commands`,
        message: { requestId: randomUUID(), text },
      };
      const [first, retry] = await probe(nest, 'dotnet', 'native-go-send', [send, send]);
      expect(first?.http).toBe(202);
      expect(retry).toEqual(first);
      const cmd = commandSchema.parse(first?.body);
      await expect.poll(() => socket.frames.length, { timeout: 5000 }).toBe(1);
      const msg = deviceCommandSchema.parse(JSON.parse(socket.frames[0]?.text ?? ''));
      expect([msg.commandId, msg.type, msg.targetDeviceId, msg.sequence, msg.payload]).toEqual([
        cmd.id,
        'message.show',
        pc.id,
        cmd.sequence,
        { text },
      ]);
      for (const status of ['acknowledged', 'succeeded']) {
        const res = await deviceRequest(go, pc.key, pc.id, 'POST', receiptPath(msg.commandId), { status }, stamp());
        expect(res.status).toBe(204);
      }
      const [read] = await probe(nest, 'dotnet', 'native-go-result', [
        { cookie: teacher, path: `/api/v1/commands/${cmd.id}` },
      ]);
      expect(read?.http).toBe(200);
      const result = commandSchema.parse(read?.body);
      expect(result.id).toBe(cmd.id);
      expect(result.targets.map((t) => [t.deviceId, t.status])).toEqual([[pc.id, 'succeeded']]);
      expect(result.summary.succeeded).toBe(1);
      expect(socket.frames).toHaveLength(1);
    } finally {
      clients.close();
    }
  },
);
