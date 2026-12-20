// P2f sintetik yuk sinovi: N ta HAQIQIY Companion yadrosi (heartbeat, long-poll, buyruqlar, miniatura WS) va hub
// bitta mashinada, haqiqiy PostgreSQL bilan. Bu sinf tarmog'i, Windows kompyuteri va ekran olishni o'rnini
// bosmaydi — faqat hub va protokol yukini o'lchaydi (spec §11 maqsadlari bilan solishtirish uchun).
//
//   TEST_DATABASE_URL=postgres://... pnpm test:load
import { createPrivateKey } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { CompanionAgent } from '../../companion/src/core/agent.ts';
import { StateCache } from '../../companion/src/core/cache.ts';
import { systemClock } from '../../companion/src/core/clock.ts';
import { CommandProcessor } from '../../companion/src/core/commands.ts';
import { HubClient } from '../../companion/src/core/hub-client.ts';
import { generateDeviceKey, RequestSigner } from '../../companion/src/core/identity.ts';
import { OverlayController } from '../../companion/src/core/overlay.ts';
import { ThumbnailUploader } from '../../companion/src/core/thumbnails.ts';
import { commands as commandsTable, commandTargets } from '../src/db/schema.ts';
import { startTestApp, type TestApp } from '../test/support/app.ts';
import { seedDevice } from '../test/support/device.ts';
import { issueCommand, startLesson } from '../test/support/lesson.ts';
import { loginAs } from '../test/support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../test/support/seed.ts';

const RUN_MS = 20_000;
const FRAME_BYTES = 20_000;
const percentile = (values: number[], fraction: number) =>
  [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1] ?? Number.NaN;

// JPEG boshi + olingan vaqt: kechikish o'qituvchi oqimida shu vaqtdan hisoblanadi.
function frame(): Buffer {
  const out = Buffer.alloc(FRAME_BYTES, 1);
  out.set([0xff, 0xd8, 0xff, 0xe0]);
  out.writeBigUInt64BE(BigInt(Date.now()), 4);
  return out;
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('classroom load (synthetic)', () => {
  let app: TestApp;
  const root = mkdtempSync(join(tmpdir(), 'ns-load-'));

  beforeAll(async () => {
    app = await startTestApp({ workers: true });
  });
  afterAll(async () => {
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  });

  test.each([30, 60])(
    '%i computers in one lesson',
    async (size) => {
      await app.db.reset();
      const { orgId, siteId } = await seedOrg(app.db.db);
      const roomId = await seedRoom(app.db.db, orgId, siteId, '101');
      await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
      const teacher = await loginAs(app, 'teacher1');

      const pcs = [];
      for (let i = 0; i < size; i++) {
        const key = generateDeviceKey();
        const deviceId = await seedDevice(app.db.db, orgId, siteId, key.publicKey, { roomId, hostname: `pc-${i}` });
        const signer = new RequestSigner({
          deviceId,
          publicKey: key.publicKey,
          privateKey: createPrivateKey(key.privateKeyPem),
        });
        const hub = new HubClient({ origin: app.origin, ca: app.ca, signer });
        const cache = StateCache.open(join(root, `${size}-${i}.sqlite`));
        const overlay = new OverlayController(systemClock, cache, () => {});
        const displayed: string[] = [];
        const agent = new CompanionAgent({
          hub,
          cache,
          overlay,
          commands: new CommandProcessor({ hub, cache, overlay, ui: { showMessage: (text) => displayed.push(text) } }),
          thumbnails: new ThumbnailUploader({ hub, signer, source: { capture: async () => frame() } }),
          recording: null,
          facts: async () => ({ platform: 'win32', arch: 'x64', sessionType: null, screenAccess: 'granted' }),
          onStatus: () => {},
        });
        pcs.push({ agent, hub, cache, displayed });
      }
      try {
        await Promise.all(pcs.map((p) => p.agent.start()));
        // Capability hisoboti va birinchi heartbeat yetib borsin.
        await new Promise((r) => setTimeout(r, 3_000));
        const started = await startLesson(app, teacher, roomId);
        expect(started.status).toBe(201);
        const lessonId = started.json.id as string;

        const latencies: number[] = [];
        const seen = new Set<string>();
        const stream = new WebSocket(
          `${app.origin.replace('https:', 'wss:')}/api/v1/lessons/${lessonId}/thumbnails/stream`,
          { ca: app.ca, headers: { cookie: teacher, origin: app.origin } },
        );
        stream.on('message', (data: Buffer, isBinary) => {
          if (!isBinary) return;
          seen.add(data.subarray(0, 16).toString('hex'));
          latencies.push(Date.now() - Number(data.readBigUInt64BE(16 + 4)));
        });
        // Heartbeat (10 s) miniatura yo'riqnomasini yetkazadi.
        await new Promise((r) => setTimeout(r, 12_000));
        latencies.length = 0;
        const until = Date.now() + RUN_MS;
        const sentAt = new Map<string, number>();
        const messages: string[] = [];
        while (Date.now() < until) {
          const text = `yuk-${messages.length + 1}`;
          const t0 = Date.now();
          const res = await issueCommand(app, teacher, lessonId, { type: 'message.show', payload: { text } });
          expect(res.status).toBe(202);
          sentAt.set(res.json.id, t0);
          messages.push(text);
          await new Promise((r) => setTimeout(r, 1_000));
        }
        await new Promise((r) => setTimeout(r, 3_000));
        stream.close();

        const rows = await app.db.db
          .select({ target: commandTargets, issuedAt: commandsTable.issuedAt })
          .from(commandTargets)
          .innerJoin(commandsTable, eq(commandsTable.id, commandTargets.commandId));
        const acks = rows.flatMap((r) =>
          r.target.acknowledgedAt ? [r.target.acknowledgedAt.getTime() - r.issuedAt.getTime()] : [],
        );
        const fromSend: number[] = [];
        for (const { target } of rows) {
          const t0 = sentAt.get(target.commandId);
          if (t0 === undefined) throw new Error('Sinovga tegishli bo‘lmagan buyruq');
          if (target.acknowledgedAt) fromSend.push(target.acknowledgedAt.getTime() - t0);
        }
        const expected = messages.length * size;
        const result = {
          computers: size,
          commandsIssued: messages.length,
          acked: `${acks.length}/${rows.length}`,
          ackP95ms: percentile(acks, 0.95),
          sendToAckP95ms: percentile(fromSend, 0.95),
          sendToAckP99ms: percentile(fromSend, 0.99),
          sendToLastAckMs: Math.max(...fromSend),
          missingAcks: expected - fromSend.length,
          duplicateDisplays: pcs.reduce((n, pc) => n + pc.displayed.length - new Set(pc.displayed).size, 0),
          framesPerSecond: Math.round(latencies.length / ((RUN_MS + 3_000) / 1000)),
          computersSeen: seen.size,
          frameP95ms: percentile(latencies, 0.95),
        };
        process.stdout.write(`LOAD ${JSON.stringify(result)}\n`);
        // Spec §11: buyruq tasdig'i p95 ≤1 s, miniatura p95 ≤2 s.
        expect(messages.length).toBeGreaterThan(0);
        expect(rows.length).toBe(expected);
        expect(result.missingAcks).toBe(0);
        expect(result.duplicateDisplays).toBe(0);
        for (const pc of pcs) expect(pc.displayed.toSorted()).toEqual(messages.toSorted());
        expect(acks.length).toBe(rows.length);
        expect(result.ackP95ms).toBeLessThan(1_000);
        expect(result.computersSeen).toBe(size);
        expect(result.frameP95ms).toBeLessThan(2_000);
      } finally {
        await Promise.all(
          pcs.map(async (p) => {
            await p.agent.stop();
            p.hub.close();
            p.cache.close();
          }),
        );
      }
    },
    180_000,
  );
});
