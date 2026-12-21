import { rm } from 'node:fs/promises';
import { eventsResponseSchema } from '@netschool/contracts';
import type { ElectronApplication } from 'playwright';
import { expect, test } from 'vitest';
import { probe } from '../../api/test/migration/probe.ts';
import { loginAs } from '../../api/test/support/login.ts';
import { createWorld, launch, requireIsolatedXvfb, T, windowOf } from './harness.ts';

test.skipIf(process.env.NETSCHOOL_A04_NATIVE_HELP !== '1')(
  'the native teacher resolves the exact request raised in the student window',
  async () => {
    requireIsolatedXvfb();
    const world = await createWorld({ teacherOwned: true });
    let student: ElectronApplication | undefined;
    try {
      const cookie = await loginAs(world.app, 'teacher1');
      const room = { cookie, path: `/api/v1/events?roomId=${world.roomId}` };
      const openRequest = async () => {
        const [response] = await probe(world.app, 'dotnet', 'teacher-help-list', [room]);
        expect(response?.http).toBe(200);
        const snapshot = eventsResponseSchema.parse(response?.body).snapshot;
        expect(snapshot?.lesson?.id).toBe(world.lessonId);
        expect(snapshot?.helpRequests).toHaveLength(1);
        const help = snapshot?.helpRequests[0];
        if (!help) throw new Error('Xona holatida ochiq yordam so‘rovi topilmadi.');
        expect(help).toMatchObject({
          lessonId: world.lessonId,
          deviceId: world.deviceId,
          clearedAt: null,
          clearReason: null,
        });
        return help.id;
      };
      student = await launch(world, [], { isolatedXvfb: true });
      const status = await windowOf(student, 'status.html');
      const raise = status.getByRole('button', { name: T.helpRaise, exact: true });
      const withdraw = status.getByRole('button', { name: T.helpWithdraw, exact: true });
      await raise.click();
      await withdraw.waitFor();
      const first = await openRequest();
      await withdraw.click();
      await raise.click();
      await withdraw.waitFor();
      const next = await openRequest();
      expect(next).not.toBe(first);

      const clear = (id: string) => ({ cookie, path: `/api/v1/help-requests/${id}`, help: 'clear' as const });
      const rows = await probe(world.app, 'dotnet', 'teacher-help-clear', [
        clear(first),
        room,
        clear(next),
        clear(next),
        room,
      ]);
      const noContent = { http: 204, body: null };
      expect([rows[0], rows[2], rows[3]]).toEqual([noContent, noContent, noContent]);
      expect(eventsResponseSchema.parse(rows[1]?.body).snapshot?.helpRequests.map((h) => h.id)).toEqual([next]);
      expect(eventsResponseSchema.parse(rows[4]?.body).snapshot?.helpRequests).toEqual([]);
      // Talaba oynasi o‘qituvchi yopgan so‘rovni keyingi heartbeat orqali biladi.
      await raise.waitFor({ timeout: 25_000 });
      expect(await withdraw.count()).toBe(0);
    } finally {
      try {
        await student?.close();
      } finally {
        await world.app.close();
        await rm(world.root, { recursive: true, force: true });
      }
    }
  },
);
