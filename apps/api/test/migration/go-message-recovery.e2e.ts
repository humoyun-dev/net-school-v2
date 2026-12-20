import { commandSchema, deviceCommandSchema } from '@netschool/contracts';
import { and, count, eq, sql } from 'drizzle-orm';
import { expect } from 'vitest';
import type { Db } from '../../src/db/client.ts';
import { commands, commandTargets, events, outbox } from '../../src/db/schema.ts';
import { issueCommand, startLesson } from '../support/lesson.ts';
import { binary, classroom, migration } from './go-message-fixture.ts';
import { sockets } from './go-message-sockets.ts';

migration.skipIf(!binary)(
  'WSS ignores an uncommitted Nest issue and recovers a committed message without NOTIFY',
  async ({ hub: { nest, go } }) => {
    const { room, teacher, enroll, stamp } = await classroom(nest);
    const device = await enroll('ws-recovery');
    const lesson = await startLesson(nest, teacher, room);
    expect(lesson.status).toBe(201);
    const clients = sockets(go, stamp);
    const db = nest.db.db;
    const issue = (text: string) =>
      issueCommand(nest, teacher, lesson.json.id, {
        type: 'message.show',
        payload: { text },
        targetDeviceIds: [device.id],
      });
    const effects = () =>
      db
        .select({
          commands: count(),
          targets: db.$count(commandTargets),
          events: db.$count(events),
          outbox: db.$count(outbox),
        })
        .from(commands);

    // Dastlabki TakeMessage a’zoni FOR SHARE bilan o‘qiydi. Davriy SELECT sessiyalar jadvalida AccessShareLock oladi.
    const observeScan = async <T>(kind: 'initial' | 'periodic', whileLocked: () => Promise<T>) => {
      const initial = kind === 'initial';
      const relation = initial ? 'lesson_devices' : 'ns_message_sessions';
      const mode = initial ? 'RowShareLock' : 'AccessShareLock';
      const lockTable = async (tx: Db) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
        await tx.execute(
          initial
            ? sql`LOCK TABLE lesson_devices IN EXCLUSIVE MODE`
            : sql`LOCK TABLE ns_message_sessions IN ACCESS EXCLUSIVE MODE`,
        );
      };
      const result = await db.transaction(async (gate) => {
        await lockTable(gate);
        const result = await whileLocked();
        await expect
          .poll(
            () =>
              gate.$count(
                sql`pg_locks`,
                sql`locktype='relation' AND relation=${relation}::regclass
              AND mode=${mode} AND NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`,
              ),
            { timeout: initial ? 2000 : 8000, interval: 25 },
          )
          .toBe(1);
        return result;
      });
      // Navbatdagi Go so‘rovi tugagach, jadval qulfini yana olish mumkin.
      await db.transaction(lockTable);
      return result;
    };

    try {
      const live = await observeScan('initial', () => clients.connect(device));
      expect(live.frames).toHaveLength(0);

      // Faqat fixture bazasida: haqiqiy Nest issue commit bosqichigacha yetadi va keyin rollback bo‘ladi.
      await db.execute(sql`CREATE FUNCTION recovery_reject_issue() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(7431901, 1); RAISE EXCEPTION 'sinov rollback'; END $$`);
      await db.execute(sql`CREATE CONSTRAINT TRIGGER recovery_reject_issue AFTER INSERT ON command_targets
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION recovery_reject_issue()`);
      const baseline = await effects();
      const { request } = await db.transaction(async (gate) => {
        await gate.execute(sql`SELECT pg_advisory_xact_lock(7431901, 1)`);
        const request = issue('Rollback sinovi');
        await expect
          .poll(
            () =>
              gate.$count(
                sql`pg_locks`,
                sql`locktype='advisory' AND classid=7431901 AND objid=1 AND objsubid=2
              AND NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`,
              ),
            { timeout: 3000, interval: 15 },
          )
          .toBe(1);
        // Nest commitni kutayotganda Go navbatni yana o‘qib bo‘lsin. Sinov qo‘shimcha NOTIFY yubormaydi.
        expect(await observeScan('periodic', async () => effects())).toEqual(baseline);
        expect(live.frames).toHaveLength(0);
        return { request };
      });
      expect((await request).status).toBe(500);
      expect(await effects()).toEqual(baseline);
      expect(live.frames).toHaveLength(0);
      await db.execute(sql`DROP TRIGGER recovery_reject_issue ON command_targets`);

      // Fixture bu bazani o‘chiradi. Trigger o‘chiq: ayni ulanish commit qilingan xabarni davriy o‘qishda topadi.
      await db.execute(sql`ALTER TABLE command_targets DISABLE TRIGGER ns_message_target_changed`);
      const text = 'Signalisiz yetkazish';
      const issued = await issue(text);
      expect(issued.status).toBe(202);
      const cmd = commandSchema.parse(issued.json);
      await expect.poll(() => live.frames.length, { timeout: 8000, interval: 25 }).toBe(1);
      const [frame] = live.frames;
      if (!frame) throw live.error ?? new Error('WSS xabari kelmadi');
      expect(frame.binary).toBe(false);
      expect(deviceCommandSchema.parse(JSON.parse(frame.text))).toMatchObject({
        commandId: cmd.id,
        targetDeviceId: device.id,
        type: 'message.show',
        payload: { text },
      });
      expect(
        await db
          .select({ status: commandTargets.status })
          .from(commandTargets)
          .where(and(eq(commandTargets.commandId, cmd.id), eq(commandTargets.deviceId, device.id))),
      ).toEqual([{ status: 'sent' }]);
    } finally {
      clients.close();
    }
  },
);
