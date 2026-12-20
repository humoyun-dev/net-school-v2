import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { commandSchema, deviceSchema } from '@netschool/contracts';
import type { BrowserWindow } from 'electron';
import type { ElectronApplication } from 'playwright';
import { expect, test } from 'vitest';
import { probe } from '../../api/test/migration/probe.ts';
import { loginAs } from '../../api/test/support/login.ts';
import { createWorld, eventually, launch, requireIsolatedXvfb, T, windowOf, windowsOf } from './harness.ts';

test.skipIf(process.env.NETSCHOOL_A03_NATIVE_TEACHER !== '1')(
  'the .NET teacher receives the result of a message displayed by the Electron student',
  async () => {
    requireIsolatedXvfb();
    const world = await createWorld({ teacherOwned: true });
    let student: ElectronApplication | undefined;
    try {
      const cookie = await loginAs(world.app, 'teacher1');
      const visible = process.env.NETSCHOOL_A03_VISIBLE === '1';
      student = await launch(world, [], { isolatedXvfb: true, visibleInXvfb: visible });
      const status = await windowOf(student, 'status.html');
      await eventually(async () => (await status.textContent('#root'))?.includes(T.hubOnline));
      await eventually(async () => {
        const res = await world.app.request('GET', `/api/v1/rooms/${world.roomId}/devices`, { cookie });
        expect(res.status).toBe(200);
        const pc = deviceSchema
          .array()
          .parse(res.json.devices)
          .find((d) => d.id === world.deviceId);
        return pc?.capabilities?.capabilities['classroom.message']?.state === 'available';
      });

      const text = 'A B — bugungi misol: 2 < 5. Natijani daftarga yozing.';
      const send = {
        cookie,
        path: `/api/v1/lessons/${world.lessonId}/commands`,
        message: { text, requestId: randomUUID() },
      };
      const [first, replay] = await probe(world.app, 'dotnet', 'mixed-teacher-send', [send, send]);
      expect(first?.http).toBe(202);
      expect(replay).toEqual(first);
      const command = commandSchema.parse(first?.body);
      const page = await windowOf(student, 'message.html');
      const paragraph = page.locator('#root p.text');
      await eventually(async () => (await paragraph.textContent()) === text);
      if (visible) {
        // Xvfb dagi sinov matnining "A", bo‘shliq va "B" qismlarini kompozitordan o‘qiymiz.
        const regions = await paragraph.evaluate((p) => {
          const textNode = p.firstChild;
          if (!(textNode instanceof Text)) throw new Error('Xabar matni topilmadi.');
          const range = document.createRange();
          return [0, 1, 2].map((index) => {
            range.setStart(textNode, index);
            range.setEnd(textNode, index + 1);
            const rect = range.getBoundingClientRect();
            const x = Math.ceil(rect.left);
            return { x, y: Math.floor(rect.top), width: Math.floor(rect.right) - x, height: Math.ceil(rect.height) };
          });
        });
        const win = await student.browserWindow(page);
        const strokes = await win.evaluate(async (window: BrowserWindow, boxes) => {
          if (!window.isVisible()) throw new Error('Xabar oynasi ko‘rinmayapti.');
          const result = [];
          for (const box of boxes) {
            const image = await window.webContents.capturePage(box);
            if (image.isEmpty()) throw new Error('Xabar tasviri olinmadi.');
            const pixels = image.toBitmap();
            result.push(pixels.some((v, i) => i % 4 !== 3 && Math.abs(v - pixels.readUInt8(i % 4)) > 40));
          }
          return result;
        }, regions);
        expect(strokes).toEqual([true, false, true]);
      }
      const path = `/api/v1/commands/${command.id}`;
      await eventually(async () => (await world.app.request('GET', path, { cookie })).json.summary?.succeeded === 1);
      const [final] = await probe(world.app, 'dotnet', 'mixed-teacher-result', [{ cookie, path }]);
      expect(final?.http).toBe(200);
      const result = commandSchema.parse(final?.body);
      expect(result).toMatchObject({
        id: command.id,
        lessonId: world.lessonId,
        targets: [{ deviceId: world.deviceId, status: 'succeeded' }],
      });
      expect(windowsOf(student, 'message.html')).toHaveLength(1);
    } finally {
      try {
        await student?.close();
      } finally {
        try {
          await world.app.close();
        } finally {
          await rm(world.root, { recursive: true, force: true });
        }
      }
    }
  },
);
