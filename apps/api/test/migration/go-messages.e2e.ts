import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { commandSchema, deviceCommandSchema, eventsResponseSchema } from '@netschool/contracts';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { expect } from 'vitest';
import { devices } from '../../src/db/schema.ts';
import type { TestApp } from '../support/app.ts';
import { deviceRequest, makeDeviceKey } from '../support/device.ts';
import { idem, issueCommand, startLesson } from '../support/lesson.ts';
import { binary, classroom, migration, receiptPath } from './go-message-fixture.ts';
import { dropSocket, type MessageSocket, type SignedDevice, sockets } from './go-message-sockets.ts';

async function sendText(nest: TestApp, teacher: string, lessonId: string, ids: string[], text: string) {
  const issued = await issueCommand(nest, teacher, lessonId, {
    type: 'message.show',
    payload: { text },
    targetDeviceIds: ids,
  });
  expect(issued.status).toBe(202);
  return commandSchema.parse(issued.json);
}

async function frame(
  socket: MessageSocket,
  index: number,
  command: Awaited<ReturnType<typeof sendText>>,
  device: SignedDevice,
  text: string | null,
) {
  await expect.poll(() => socket.frames.length, { timeout: 4000, interval: 15 }).toBeGreaterThan(index);
  const item = socket.frames[index];
  if (!item) throw socket.error ?? new Error('Xabar kelmadi');
  expect(item.binary).toBe(false);
  const body: unknown = JSON.parse(item.text);
  expect(deviceCommandSchema.parse(body)).toEqual(body);
  // text null: matnsiz buyruq (WSS long-poll kabi har turni tashiydi).
  expect(body).toEqual({
    commandId: command.id,
    sequence: command.sequence,
    lessonId: command.lessonId,
    issuedAt: command.issuedAt,
    expiresAt: command.expiresAt,
    targetDeviceId: device.id,
    type: command.type,
    payload: text === null ? {} : { text },
  });
}

migration.skipIf(!binary)(
  'an ACK releases the next classroom message without a second wake on completion',
  async ({ hub: { nest, go } }) => {
    const { room, teacher, enroll, stamp } = await classroom(nest);
    const peer = await enroll('ws-queue');
    const lesson = await startLesson(nest, teacher, room);
    expect(lesson.status).toBe(201);
    const clients = sockets(go, stamp);
    const observer = new pg.Client({ connectionString: nest.db.databaseUrl });
    await observer.connect();
    try {
      const link = await clients.connect(peer);
      const wakes: string[] = [];
      let observed = false;
      observer.on('notification', ({ channel, payload }) => {
        if (channel === 'ns_message_target') wakes.push(payload ?? '');
        if (channel === 'ns_queue_test_end') observed = true;
      });
      await observer.query('LISTEN ns_message_target; LISTEN ns_queue_test_end');
      const first = await sendText(nest, teacher, lesson.json.id, [peer.id], 'Birinchi');
      await frame(link, 0, first, peer, 'Birinchi');
      const next = await sendText(nest, teacher, lesson.json.id, [peer.id], 'Keyingi');
      const receipt = (id: string, status: string) =>
        deviceRequest(go, peer.key, peer.id, 'POST', receiptPath(id), { status }, stamp());
      expect((await receipt(first.id, 'acknowledged')).status).toBe(204);
      await frame(link, 1, next, peer, 'Keyingi');
      expect((await receipt(first.id, 'succeeded')).status).toBe(204);
      expect((await receipt(next.id, 'succeeded')).status).toBe(204);
      // Alohida kanaldagi belgi oldingi commitlardan kelgan barcha ishoralar yetganini bildiradi.
      await nest.db.db.execute(sql`SELECT pg_notify('ns_queue_test_end', '')`);
      await expect.poll(() => observed).toBe(true);
      // Ikkita yangi nishon va navbatdan chiqqan ikkita nishon.
      expect(wakes).toEqual([peer.id, peer.id, peer.id, peer.id]);
      expect(link.frames).toHaveLength(2);
    } finally {
      clients.close();
      await observer.end();
    }
  },
);

migration.skipIf(!binary)(
  'WSS pushes text after issue, resumes the same ID, and respects room and lesson release',
  async ({ hub: { nest, go } }) => {
    const { room, otherRoom, teacher, otherTeacher, enroll, stamp } = await classroom(nest);
    const a = await enroll('ws-a');
    const b = await enroll('ws-b', otherRoom);
    const lesson = await startLesson(nest, teacher, room);
    const otherLesson = await startLesson(nest, otherTeacher, otherRoom);
    expect([lesson.status, otherLesson.status]).toEqual([201, 201]);
    const lessonId: string = lesson.json.id;
    const journal = `/api/v1/events?roomId=${room}`;
    const before = eventsResponseSchema.parse((await nest.request('GET', journal, { cookie: teacher })).json);
    const clients = sockets(go, stamp);
    try {
      await expect(clients.connect({ id: a.id, key: b.key })).rejects.toThrow('401');
      const live = await clients.connect(a);
      const other = await clients.connect(b);
      // Matnsiz buyruq ham WSS orqali keladi va ack kelguncha navbat boshida turadi.
      const unlocked = await issueCommand(nest, teacher, lessonId, {
        type: 'overlay.unlock',
        payload: {},
        targetDeviceIds: [a.id],
      });
      expect(unlocked.status).toBe(202);
      const unlock = commandSchema.parse(unlocked.json);
      const first = await sendText(nest, teacher, lessonId, [a.id], 'Birinchi xabar');
      await frame(live, 0, unlock, a, null);
      const receipt = async (id: string, status: string) =>
        expect((await deviceRequest(go, a.key, a.id, 'POST', receiptPath(id), { status }, stamp())).status).toBe(204);
      // ACK navbat boshini bo‘shatadi: keyingi xabar yakuniy tasdiqdan oldin keladi.
      await receipt(unlock.id, 'acknowledged');
      await frame(live, 1, first, a, 'Birinchi xabar');
      await receipt(unlock.id, 'succeeded');
      await dropSocket(live.ws);
      const resumed = await clients.reconnect(a);
      await frame(resumed, 0, first, a, 'Birinchi xabar');
      await receipt(first.id, 'acknowledged');
      await receipt(first.id, 'succeeded');
      const second = await sendText(nest, teacher, lessonId, [a.id], 'Ikkinchi xabar');
      await frame(resumed, 1, second, a, 'Ikkinchi xabar');
      const history = eventsResponseSchema.parse(
        (await nest.request('GET', `${journal}&after=${before.cursor}`, { cookie: teacher })).json,
      );
      expect(history.events.filter((e) => e.type === 'command.target_updated').map((e) => e.data)).toEqual(
        [
          [unlock.id, 'sent'],
          [unlock.id, 'acknowledged'],
          [first.id, 'sent'],
          [unlock.id, 'succeeded'],
          [first.id, 'acknowledged'],
          [first.id, 'succeeded'],
          [second.id, 'sent'],
        ].map(([commandId, status]) => ({ commandId, deviceId: a.id, status })),
      );

      // Ikkinchi xabar hali tasdiqlanmagan. Orqadagi xabar dars yopilgach hech qaysi ulanishga chiqmasin.
      const queued = await sendText(nest, teacher, lessonId, [a.id], 'Navbatda');
      const ended = await nest.request('POST', `/api/v1/lessons/${lessonId}/end`, {
        cookie: teacher,
        body: { restart: false },
        headers: idem(),
      });
      expect(ended.status).toBe(200);
      for (const id of [second.id, queued.id]) {
        const status = await nest.request('GET', `/api/v1/commands/${id}`, { cookie: teacher });
        expect(commandSchema.parse(status.json).summary.cancelled).toBe(1);
      }
      await dropSocket(resumed.ws);
      const released = await clients.reconnect(a);
      const local = await sendText(nest, otherTeacher, otherLesson.json.id, [b.id], 'Faqat 102');
      await frame(other, 0, local, b, 'Faqat 102');
      await delay(5500);
      expect([live.frames.length, resumed.frames.length, other.frames.length, released.frames.length]).toEqual([
        2, 2, 1, 0,
      ]);
    } finally {
      clients.close();
    }
  },
);

migration.skipIf(!binary)(
  'an already connected socket loses delivery when its enrolled key changes',
  async ({ hub: { nest, go } }) => {
    const { room, teacher, enroll, stamp } = await classroom(nest);
    const a = await enroll('key-a');
    const control = await enroll('key-b');
    const lesson = await startLesson(nest, teacher, room);
    expect(lesson.status).toBe(201);
    const clients = sockets(go, stamp);
    try {
      const stale = await clients.connect(a);
      const live = await clients.connect(control);
      // Faqat fixture bazasida kalit almashgan holat: ID, faol dars, a’zolik va xonani saqlaymiz.
      const key = makeDeviceKey();
      const der = Buffer.from(key.publicKey, 'base64url');
      await nest.db.db
        .update(devices)
        .set({ publicKey: der, keyFingerprint: createHash('sha256').update(der).digest('hex'), lastSignedTs: null })
        .where(eq(devices.id, a.id));
      const cmd = await sendText(nest, teacher, lesson.json.id, [a.id, control.id], 'Yangi kalit');
      await frame(live, 0, cmd, control, 'Yangi kalit');
      await delay(5500);
      const read = await nest.request('GET', `/api/v1/commands/${cmd.id}`, { cookie: teacher });
      expect(commandSchema.parse(read.json).targets.find((t) => t.deviceId === a.id)?.status).toBe('pending');
      expect(stale.frames).toHaveLength(0);
      await dropSocket(stale.ws);
      await expect(clients.connect(a)).rejects.toThrow('401');
      const replacement = await clients.reconnect({ id: a.id, key });
      await frame(replacement, 0, cmd, a, 'Yangi kalit');
    } finally {
      clients.close();
    }
  },
);
