import { randomUUID } from 'node:crypto';
import { commandSchema, deviceCommandSchema, lessonSchema } from '@netschool/contracts';
import { expect } from 'vitest';
import { deviceRequest } from '../support/device.ts';
import { binary, classroom, migration, receiptPath } from './go-message-fixture.ts';
import { sockets } from './go-message-sockets.ts';
import { probe } from './probe.ts';

migration.skipIf(!binary)(
  '.NET teacher starts a lesson, reads the Go WSS delivery result and ends the lesson',
  async ({ hub: { nest, go } }) => {
    const { room, teacher, enroll, stamp } = await classroom(nest);
    const pc = await enroll('native-classroom');
    const [started] = await probe(nest, 'dotnet', 'native-go-start', [
      {
        cookie: teacher,
        path: `/api/v1/rooms/${room}/lessons`,
        lifecycle: { action: 'start', requestId: randomUUID(), durationMinutes: 45 },
      },
    ]);
    expect(started?.http).toBe(201);
    const lesson = lessonSchema.parse(started?.body);
    expect(lesson).toMatchObject({ roomId: room, status: 'active', deviceIds: [pc.id] });
    const clients = sockets(go, stamp);
    try {
      const socket = await clients.connect(pc);
      const text = 'Bugungi mavzu — tarmoq.';
      const send = {
        cookie: teacher,
        path: `/api/v1/lessons/${lesson.id}/commands`,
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
      const [ended, active, late] = await probe(nest, 'dotnet', 'native-go-end', [
        {
          cookie: teacher,
          path: `/api/v1/lessons/${lesson.id}/end`,
          lifecycle: { action: 'end', requestId: randomUUID() },
        },
        { cookie: teacher, path: `/api/v1/rooms/${room}/lessons/active` },
        { ...send, message: { requestId: randomUUID(), text: 'Dars tugagan.' } },
      ]);
      expect(ended?.http).toBe(200);
      expect(lessonSchema.parse(ended?.body)).toMatchObject({ id: lesson.id, status: 'ended', endReason: 'teacher' });
      expect(active).toEqual({ http: 200, body: { lesson: null } });
      expect(late).toMatchObject({ http: 409, body: { error: { code: 'conflict' } } });
      expect(socket.frames).toHaveLength(1);
    } finally {
      clients.close();
    }
  },
);
