import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { commandSchema, type DeviceCommand, eventsResponseSchema } from '@netschool/contracts';
import { eq, sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { commandReceipts, devices } from '../../src/db/schema.ts';
import type { TestApp } from '../support/app.ts';
import { deviceRequest, makeDeviceKey } from '../support/device.ts';
import { issueCommand, startLesson } from '../support/lesson.ts';
import { binary, classroom, migration, receiptPath } from './go-message-fixture.ts';
import { dropSocket, type MessageSocket, sockets } from './go-message-sockets.ts';

async function issueText(nest: TestApp, teacher: string, lessonId: string, deviceId: string, text: string) {
  const payload = { text };
  const response = await issueCommand(nest, teacher, lessonId, {
    type: 'message.show',
    payload,
    targetDeviceIds: [deviceId],
  });
  expect(response.status).toBe(202);
  const { id, issuedAt, expiresAt, sequence } = commandSchema.parse(response.json);
  return {
    commandId: id,
    sequence,
    issuedAt,
    expiresAt,
    lessonId,
    targetDeviceId: deviceId,
    type: 'message.show',
    payload,
  } as const;
}

async function frames(socket: MessageSocket, ...expected: DeviceCommand[]) {
  await expect
    .poll(() => socket.frames.length, { timeout: 8000, interval: 20 })
    .toBeGreaterThanOrEqual(expected.length);
  expect(socket.frames.map(({ text, binary }) => ({ body: JSON.parse(text), binary }))).toEqual(
    expected.map((body) => ({ body, binary: false })),
  );
}

async function expectRefusal(connection: Promise<MessageSocket>, status: 401 | 409) {
  // Sinov yiqilsa ham WSS obyektidagi imzoli sarlavhalar hisobotga chiqmasin.
  await expect(connection.then(() => 'WSS ochildi')).rejects.toThrow(`Unexpected server response: ${status}`);
}

migration.skipIf(!binary)(
  'two gateways exclude a duplicate socket and replay only unacknowledged text after disconnect and process loss',
  async ({ hub }) => {
    const { nest, go } = hub;
    const peer = await hub.startGateway();
    expect(peer.origin).not.toBe(go.origin);
    const { room, teacher, enroll, stamp } = await classroom(nest);
    const device = await enroll('gateway-recovery');
    const lesson = await startLesson(nest, teacher, room);
    expect(lesson.status).toBe(201);
    const first = sockets(go, stamp);
    const second = sockets(peer, stamp);
    const send = (text: string) => issueText(nest, teacher, lesson.json.id, device.id, text);
    const receipt = async (gateway: typeof go, message: DeviceCommand, status: 'acknowledged' | 'succeeded') => {
      const response = await deviceRequest(
        gateway,
        device.key,
        device.id,
        'POST',
        receiptPath(message.commandId),
        { status },
        stamp(),
      );
      expect(response.status).toBe(204);
    };
    const journal = `/api/v1/events?roomId=${room}`;
    const before = eventsResponseSchema.parse((await nest.request('GET', journal, { cookie: teacher })).json);
    try {
      const original = await first.connect(device);
      await expectRefusal(second.connect(device), 409);
      const one = await send('Ulanish uzilishidan oldin');
      await frames(original, one);
      await dropSocket(original.ws);

      const moved = await second.reconnect(device);
      await frames(moved, one);
      await expectRefusal(first.connect(device), 409);
      await receipt(go, one, 'acknowledged');
      await receipt(peer, one, 'acknowledged');
      const two = await send('Shlyuz to‘xtashidan oldin');
      await frames(moved, one, two);

      // Ikkinchi jarayon ikki xabardan faqat birinchisining tasdig‘i saqlangach halok bo‘ladi.
      await peer.kill();
      const recovered = await first.reconnect(device);
      await frames(recovered, two);
      await receipt(go, one, 'succeeded');
      await receipt(go, one, 'succeeded');
      await receipt(go, two, 'acknowledged');
      await receipt(go, two, 'succeeded');
      await receipt(go, two, 'succeeded');

      const history = eventsResponseSchema.parse(
        (await nest.request('GET', `${journal}&after=${before.cursor}`, { cookie: teacher })).json,
      );
      expect(history.resync).toBe(false);
      const changes = history.events.filter((e) => e.type === 'command.target_updated');
      for (const { commandId } of [one, two]) {
        expect(changes.filter((e) => e.data.commandId === commandId).map((e) => e.data)).toEqual(
          ['sent', 'acknowledged', 'succeeded'].map((status) => ({ commandId, deviceId: device.id, status })),
        );
        const rows = await nest.db.db
          .select({ status: commandReceipts.status, device: commandReceipts.deviceId })
          .from(commandReceipts)
          .where(eq(commandReceipts.commandId, commandId))
          .orderBy(commandReceipts.status);
        expect(rows).toEqual(['acknowledged', 'succeeded'].map((status) => ({ status, device: device.id })));
        const read = await nest.request('GET', `/api/v1/commands/${commandId}`, { cookie: teacher });
        expect(read.status).toBe(200);
        expect(commandSchema.parse(read.json).targets).toEqual([
          expect.objectContaining({ deviceId: device.id, status: 'succeeded', reason: null }),
        ]);
      }
      await frames(recovered, two);
    } finally {
      first.close();
      second.close();
    }
  },
);

migration.skipIf(!binary)(
  'a rotated device key takes over on the other gateway without leaking text to the stale socket or another room',
  async ({ hub }) => {
    const { nest, go } = hub;
    const peer = await hub.startGateway();
    expect(peer.origin).not.toBe(go.origin);
    const { room, otherRoom, teacher, otherTeacher, enroll, stamp } = await classroom(nest);
    const device = await enroll('gateway-rotate');
    const other = await enroll('gateway-other', otherRoom);
    const lesson = await startLesson(nest, teacher, room);
    const otherLesson = await startLesson(nest, otherTeacher, otherRoom);
    expect([lesson.status, otherLesson.status]).toEqual([201, 201]);
    const first = sockets(go, stamp);
    const second = sockets(peer, stamp);
    try {
      const stale = await first.connect(device);
      const neighbour = await first.connect(other);
      const key = makeDeviceKey();
      const der = Buffer.from(key.publicKey, 'base64url');
      await nest.db.db
        .update(devices)
        .set({
          publicKey: der,
          keyFingerprint: createHash('sha256').update(der).digest('hex'),
          lastSignedTs: null,
        })
        .where(eq(devices.id, device.id));

      const privateText = await issueText(nest, teacher, lesson.json.id, device.id, 'Faqat yangi kalitga');
      const otherText = await issueText(nest, otherTeacher, otherLesson.json.id, other.id, 'Faqat 102-xonaga');
      await frames(neighbour, otherText);
      const pending = await nest.request('GET', `/api/v1/commands/${privateText.commandId}`, { cookie: teacher });
      expect(pending.status).toBe(200);
      expect(commandSchema.parse(pending.json).summary.pending).toBe(1);
      // Eski socketni sinov yopmaydi. Yangi kalit boshqa shlyuz orqali o‘sha ID bilan ulana olishi kerak.
      const fresh = await second.reconnect({ id: device.id, key });
      await frames(fresh, privateText);
      await expectRefusal(first.connect(device), 401);
      await expectRefusal(second.connect(device), 401);
      await expectRefusal(first.connect({ id: device.id, key }), 409);
      const ack = receiptPath(privateText.commandId);
      expect(
        (await deviceRequest(go, device.key, device.id, 'POST', ack, { status: 'acknowledged' }, stamp())).status,
      ).toBe(401);
      expect((await deviceRequest(go, key, device.id, 'POST', ack, { status: 'acknowledged' }, stamp())).status).toBe(
        204,
      );
      const next = await issueText(nest, teacher, lesson.json.id, device.id, 'Almashgandan keyin');
      await frames(fresh, privateText, next);
      // Eski ulanish hali ochiq bo‘lsa, xabarlarning davriy qayta tekshirilishini ham kutamiz.
      if (stale.ws.readyState !== stale.ws.CLOSED) await delay(5500);
      await frames(neighbour, otherText);
      expect(stale.frames).toEqual([]);
    } finally {
      first.close();
      second.close();
    }
  },
);

migration.skipIf(!binary)(
  'losing only the PG control session fences the old socket and the running gateway recovers',
  async ({ hub }) => {
    const { nest, go } = hub;
    const peer = await hub.startGateway();
    const { room, teacher, enroll, stamp } = await classroom(nest);
    const device = await enroll('gateway-control-loss');
    const lesson = await startLesson(nest, teacher, room);
    expect(lesson.status).toBe(201);
    const first = sockets(go, stamp);
    const second = sockets(peer, stamp);
    const send = (text: string) => issueText(nest, teacher, lesson.json.id, device.id, text);
    const db = nest.db.db;
    try {
      const stale = await first.connect(device);
      const initial = await send('Nazorat ulanishi bor');
      await frames(stale, initial);
      expect(
        (
          await deviceRequest(
            peer,
            device.key,
            device.id,
            'POST',
            receiptPath(initial.commandId),
            { status: 'acknowledged' },
            stamp(),
          )
        ).status,
      ).toBe(204);

      // Faqat shu sinov bazasidagi ayni qurilma egasining nazorat ulanishi. Skalyar so‘rov
      // bir nechta PID topsa xato beradi. Boshqa shlyuz va Go jarayonlarining o‘zi ishlashda davom etadi.
      const controls = sql`a.datname=current_database() AND a.usename=current_user
        AND a.backend_type='client backend' AND a.pid<>pg_backend_pid()`;
      const sessions = sql`ns_message_sessions s`;
      const deviceRow = sql`s.device_id=${device.id}`;
      const stopped = await db
        .select({
          gateway: sql<number>`s.gateway_id`,
          terminated: sql<boolean>`pg_terminate_backend((
          SELECT a.pid FROM pg_stat_activity a WHERE ${controls}
            AND a.application_name='netschool-b01-control:' || s.gateway_id::text
        ), 2000)`,
        })
        .from(sessions)
        .where(deviceRow);
      expect(stopped).toEqual([{ gateway: expect.any(Number), terminated: true }]);
      const oldName = `netschool-b01-control:${stopped[0]?.gateway}`;
      const pending = await send('Nazorat ulanishi uzildi');
      const survivor = await second.reconnect(device);
      await frames(survivor, pending);
      await expect.poll(() => stale.ws.readyState, { timeout: 6000, interval: 25 }).toBe(stale.ws.CLOSED);
      await frames(stale, initial);

      // Avvalgi jarayon yangi raqam bilan PG ga qaytadi. Ayni sinov bazasida ikki faol nazorat ulanishi bor.
      await expect
        .poll(
          () =>
            db.$count(
              sql`pg_stat_activity a`,
              sql`${controls}
        AND a.application_name ~ '^netschool-b01-control:[0-9]+$' AND a.application_name <> ${oldName}`,
            ),
          { timeout: 6000, interval: 25 },
        )
        .toBe(2);
      expect((await go.request('GET', '/api/v1/healthz', { signal: AbortSignal.timeout(2000) })).status).toBe(200);
      await expectRefusal(first.connect(device), 409);
      await dropSocket(survivor.ws);
      const restored = await first.reconnect(device);
      await frames(restored, pending);
      const owner = await db
        .select({ name: sql<string>`'netschool-b01-control:' || s.gateway_id::text` })
        .from(sessions)
        .where(deviceRow);
      expect(owner).toHaveLength(1);
      expect(owner[0]?.name).not.toBe(oldName);
      await expectRefusal(second.connect(device), 409);
    } finally {
      first.close();
      second.close();
    }
  },
);
