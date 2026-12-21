import { commandSchema, eventsResponseSchema } from '@netschool/contracts';
import { count, eq, gt, sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { commandReceipts, commandTargets, events, outbox } from '../../src/db/schema.ts';
import { deviceRequest } from '../support/device.ts';
import { issueCommand, startLesson } from '../support/lesson.ts';
import { binary, classroom, migration, receiptPath } from './go-message-fixture.ts';

migration.skipIf(!binary)(
  'Nest issues and pulls one message, Go records both devices, Nest reads the journal',
  async ({ hub: { nest, go } }) => {
    const db = nest.db.db;
    const { room, teacher, otherTeacher, enroll, stamp, orgId } = await classroom(nest);
    const a = await enroll('pc-a');
    const b = await enroll('pc-b');
    const lesson = await startLesson(nest, teacher, room);
    expect(lesson.status).toBe(201);
    const lessonId: string = lesson.json.id;
    const journal = `/api/v1/events?roomId=${room}`;
    const issue = async (body: unknown) => {
      const response = await issueCommand(nest, teacher, lessonId, body);
      expect(response.status).toBe(202);
      return commandSchema.parse(response.json);
    };
    const submit = (device: typeof a, id: string, body: unknown, ts = stamp()) =>
      deviceRequest(go, device.key, device.id, 'POST', receiptPath(id), body, ts);
    const ack = { status: 'acknowledged' };
    const ok = { status: 'succeeded' };
    const failed = { status: 'failed', reason: 'error' };
    const message = { type: 'message.show', payload: { text: 'Dars boshlandi.' } };

    const single = await issue({ ...message, targetDeviceIds: [a.id] });
    const unrelated = await issue({ type: 'overlay.unlock', payload: {}, targetDeviceIds: [a.id] });
    const messageCommand = await issue({ ...message, targetDeviceIds: [a.id, b.id] });
    const { id } = messageCommand;
    const statusPath = `/api/v1/commands/${id}`;
    for (const path of [statusPath, journal]) {
      const denied = await nest.request('GET', path, { cookie: otherTeacher });
      expect(denied.status).toBe(403);
      expect(denied.json.error.code).toBe('scope_denied');
    }
    expect((await issueCommand(nest, otherTeacher, lessonId, message)).status).toBe(403);

    const pullPath = '/api/v1/device/commands?wait=0';
    let pulledAt = 0;
    for (const device of [a, b]) {
      pulledAt = stamp();
      const pull = await deviceRequest(nest, device.key, device.id, 'GET', pullPath, undefined, pulledAt);
      expect(pull.status).toBe(200);
      expect(pull.json.commands).toContainEqual({
        commandId: id,
        lessonId,
        sequence: messageCommand.sequence,
        type: message.type,
        payload: message.payload,
        targetDeviceId: device.id,
        issuedAt: messageCommand.issuedAt,
        expiresAt: messageCommand.expiresAt,
      });
    }
    const before = eventsResponseSchema.parse((await nest.request('GET', journal, { cookie: teacher })).json);
    const roomEvents = () => db.select({ count: count() }).from(events);
    const beforeEvents = await roomEvents();
    const [watermark] = await db.select({ id: sql<number>`coalesce(max(${outbox.id}), 0)::int` }).from(outbox);
    if (!watermark) throw new Error('Outbox kursori topilmadi');
    const newNotices = () =>
      db
        .select({ topic: outbox.topic, payload: outbox.payload, org: outbox.organizationId })
        .from(outbox)
        .where(gt(outbox.id, watermark.id));
    const receipts = () =>
      db
        .select({
          command: commandReceipts.commandId,
          device: commandReceipts.deviceId,
          status: commandReceipts.status,
          reason: commandReceipts.reason,
        })
        .from(commandReceipts);

    expect((await submit(b, id, ack, pulledAt)).status).toBe(401);
    expect((await go.request('POST', receiptPath(id), { body: ack, cookie: teacher })).status).toBe(401);
    expect((await deviceRequest(go, b.key, a.id, 'POST', receiptPath(id), ack, stamp())).status).toBe(401);
    expect((await deviceRequest(go, a.helper, a.id, 'POST', receiptPath(id), ack, stamp(), 'helper')).status).toBe(401);
    expect((await submit(b, single.id, ok)).status).toBe(409);

    // Oxirgi outbox yozuvi xato bersa target, receipt va xona hodisasi ham orqaga qaytishi kerak.
    await db.execute(
      sql`alter table outbox add constraint fixture_block_notice check (topic <> 'notify.rooms') not valid`,
    );
    try {
      expect((await submit(a, id, ack)).status).toBeGreaterThanOrEqual(500);
    } finally {
      await db.execute(sql`alter table outbox drop constraint fixture_block_notice`);
    }
    expect(await receipts()).toEqual([]);
    expect(await newNotices()).toEqual([]);
    expect(await roomEvents()).toEqual(beforeEvents);
    const targets = await db.select({ status: commandTargets.status }).from(commandTargets);
    expect(targets.map((t) => t.status)).toEqual(['sent', 'sent', 'sent', 'sent']);

    const ackAt = stamp();
    expect((await submit(a, id, ack, ackAt)).status).toBe(204);
    expect((await submit(a, id, ack, ackAt)).status).toBe(401);
    expect((await deviceRequest(nest, a.key, a.id, 'GET', pullPath, undefined, ackAt)).status).toBe(401);
    expect((await submit(a, id, ack)).status).toBe(204);
    expect((await submit(a, id, ok)).status).toBe(204);
    expect((await submit(a, id, ok)).status).toBe(204);
    expect((await submit(a, id, failed)).status).toBe(409);
    expect((await submit(b, id, ack)).status).toBe(204);
    expect((await submit(b, id, failed)).status).toBe(204);
    expect((await submit(b, id, failed)).status).toBe(204);

    const read = await nest.request('GET', statusPath, { cookie: teacher });
    expect(read.status).toBe(200);
    const final = commandSchema.parse(read.json);
    expect(final.id).toBe(id);
    expect(final.summary).toEqual({
      pending: 0,
      sent: 0,
      acknowledged: 0,
      succeeded: 1,
      failed: 1,
      expired: 0,
      cancelled: 0,
    });
    expect(final.targets.map((t) => [t.deviceId, t.status, t.reason])).toEqual(
      expect.arrayContaining([
        [a.id, 'succeeded', null],
        [b.id, 'failed', 'error'],
      ]),
    );
    const changes = [
      [a.id, 'acknowledged'],
      [a.id, 'succeeded'],
      [b.id, 'acknowledged'],
      [b.id, 'failed'],
    ] as const;
    const delta = eventsResponseSchema.parse(
      (await nest.request('GET', `${journal}&after=${before.cursor}`, { cookie: teacher })).json,
    );
    expect(delta.resync).toBe(false);
    expect(delta.events.map((e) => [e.type, e.lessonId, e.data])).toEqual(
      changes.map(([deviceId, status]) => ['command.target_updated', lessonId, { commandId: id, deviceId, status }]),
    );
    expect((await nest.request('GET', `${journal}&after=${delta.cursor}`, { cookie: teacher })).json.events).toEqual(
      [],
    );
    const recorded = await receipts();
    expect(recorded).toHaveLength(4);
    expect(recorded).toEqual(
      expect.arrayContaining(
        changes.map(([device, status]) => ({
          command: id,
          device,
          status,
          reason: status === 'failed' ? 'error' : null,
        })),
      ),
    );
    expect(await newNotices()).toEqual(
      changes.map(() => ({ org: orgId, topic: 'notify.rooms', payload: { roomIds: [room] } })),
    );
    // Go NestJS kabi har buyruq turining tasdig‘ini qabul qiladi (B01 prototipi overlay.unlock uchun 409 berardi).
    expect((await submit(a, unrelated.id, ok)).status).toBe(204);
    expect((await db.select().from(commandTargets).where(eq(commandTargets.commandId, unrelated.id)))[0]?.status).toBe(
      'succeeded',
    );
  },
);
