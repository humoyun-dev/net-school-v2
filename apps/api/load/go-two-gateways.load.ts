// Faqat mahalliy sinov: B01_TWO_GATEWAYS_SIZE=60|300|3000, MIGRATION_GO_HUB va TEST_DATABASE_URL.
// pnpm vitest run --project load apps/api/load/go-two-gateways.load.ts
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { type Command, commandSchema } from '@netschool/contracts';
import { HEARTBEAT_INTERVAL_MS } from '@netschool/domain';
import { eq, sql } from 'drizzle-orm';
import { expect } from 'vitest';
import { WebSocket } from 'ws';
import { commandReceipts, commandTargets, rooms } from '../src/db/schema.ts';
import { binary, classroom, migration, receiptPath } from '../test/migration/go-message-fixture.ts';
import { type MessageSocket, type SignedDevice, sockets } from '../test/migration/go-message-sockets.ts';
import type { TestApp } from '../test/support/app.ts';
import { deviceRequest, makeDeviceKey, seedDevice } from '../test/support/device.ts';
import { issueCommand, startLesson } from '../test/support/lesson.ts';

const requested = process.env.B01_TWO_GATEWAYS_SIZE;
const roomSize = 30;
const width = 24;
const roundsByPhase = { 'ikki gateway': 20, 'qayta ulanish paytida': 1, 'bitta gateway': 20 } as const;
type PhaseName = keyof typeof roundsByPhase;
if (requested !== undefined) {
  // Vitest hub fixture'ni ochishidan oldin tekshiramiz. URI orqali hostni qayta berishga ham yo‘l yo‘q.
  if (!['60', '300', '3000'].includes(requested) || !binary)
    throw new Error('60, 300 yoki 3000 va Go sinov binari kerak');
  const db = URL.parse(process.env.TEST_DATABASE_URL ?? '');
  if (
    !db ||
    !['postgres:', 'postgresql:'].includes(db.protocol) ||
    !['127.0.0.1', '[::1]', 'localhost'].includes(db.hostname) ||
    [...db.searchParams].some(([k, v]) => k !== 'sslmode' || !['disable', 'require', 'verify-full'].includes(v))
  ) {
    throw new Error('TEST_DATABASE_URL mahalliy sinov PostgreSQL manzili bo‘lishi kerak');
  }
}

type Peer = { device: SignedDevice; target: boolean; first: boolean; links: MessageSocket[]; onFrame?: () => void };
type Round = {
  phase: PhaseName;
  command: Command;
  text: string;
  start: number;
  wallStart: number;
  acks: number[];
  dbAcks: number[];
  terminal: number;
};
type Frame = MessageSocket['frames'][number];

async function together<T>(tasks: Promise<T>[]) {
  const settled = await Promise.allSettled(tasks);
  for (const result of settled) if (result.status === 'rejected') throw result.reason;
}

async function batches<T>(items: T[], run: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += width) await together(items.slice(i, i + width).map(run));
}

function timing(samples: number[], maximumLabel: 'maxMs' | 'lastMs' = 'maxMs') {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (p: number) => {
    const value = sorted[Math.ceil(p * sorted.length) - 1];
    return value === undefined ? null : Math.round(value);
  };
  return { count: sorted.length, p95Ms: percentile(0.95), p99Ms: percentile(0.99), [maximumLabel]: percentile(1) };
}

function summarizePhases(rounds: Round[]) {
  return Object.entries(roundsByPhase).map(([phase, expectedRounds]) => {
    const group = rounds.filter((r) => r.phase === phase);
    return {
      phase,
      expectedRounds,
      rounds: group.length,
      targets: group.reduce((n, r) => n + r.command.targets.length, 0),
      sendToDbAcknowledgedAt: timing(group.flatMap((r) => r.dbAcks)),
      sendToAck204: timing(group.flatMap((r) => r.acks)),
      terminal204: group.reduce((n, r) => n + r.terminal, 0),
    };
  });
}

function bounded<T extends Pick<TestApp, 'request'>>(app: T): T {
  const request: TestApp['request'] = (method, path, init) =>
    app.request(method, path, { ...init, signal: init?.signal ?? AbortSignal.timeout(15_000) });
  return { ...app, request };
}

function matches(frame: Frame, round: Round, id: string) {
  if (frame.binary) return false;
  const c = round.command;
  try {
    return isDeepStrictEqual(JSON.parse(frame.text), {
      commandId: c.id,
      sequence: c.sequence,
      lessonId: c.lessonId,
      issuedAt: c.issuedAt,
      expiresAt: c.expiresAt,
      targetDeviceId: id,
      type: 'message.show',
      payload: { text: round.text },
    });
  } catch {
    return false;
  }
}

function attach(peer: Peer, link: MessageSocket) {
  peer.links.push(link);
  if (peer.target && link.ws.readyState === WebSocket.OPEN) {
    // sockets.connect yozuvchini open hodisasidan oldin ulagan. Bu tinglovchi faqat kutayotgan ACK ni uyg‘otadi.
    const notify = () => peer.onFrame?.();
    link.ws.on('message', notify);
    link.ws.once('close', () => link.ws.off('message', notify));
  }
  peer.onFrame?.();
}

function nextFrame(peer: Peer, position: number, round: Round) {
  // HTTP javobidan oldin kelgan kadr ham, qayta ulangan socketning birinchi kadri ham hisoblanadi.
  const read = () => peer.links.flatMap((l) => l.frames)[position];
  const buffered = read();
  if (buffered) return Promise.resolve(buffered);
  return new Promise<Frame>((resolve, reject) => {
    const timer = setTimeout(
      () => {
        delete peer.onFrame;
        reject(new Error(`${round.text}: xona kadri kelmadi`));
      },
      Math.max(1, round.start + 90_000 - performance.now()),
    );
    peer.onFrame = () => {
      const frame = read();
      if (!frame) return;
      clearTimeout(timer);
      delete peer.onFrame;
      resolve(frame);
    };
  });
}

function audit(peers: Peer[], rounds: Round[]) {
  let lost = 0,
    foreign = 0,
    duplicates = 0,
    frames = 0,
    socketErrors = 0;
  for (const peer of peers) {
    const seen = new Set<Round>();
    for (const link of peer.links) {
      if (link.error) socketErrors++;
      for (const frame of link.frames) {
        frames++;
        const round = peer.target && rounds.find((p) => matches(frame, p, peer.device.id));
        if (!round) foreign++;
        else if (seen.has(round)) duplicates++;
        else seen.add(round);
      }
    }
    if (peer.target) lost += rounds.length - seen.size;
  }
  return { frames, lost, foreign, duplicates, socketErrors };
}

migration.skipIf(requested === undefined)(
  'B01: ikki Go gateway, xona xabari va SIGKILL dan so‘ng qayta ulanish',
  async ({ hub }) => {
    const size = Number(requested);
    const nest = bounded(hub.nest);
    const gateways = [bounded(hub.go), bounded(await hub.startGateway())] as const;
    expect(gateways[0].origin).not.toBe(gateways[1].origin);
    const { orgId, teacher, room, otherRoom, enroll, stamp } = await classroom(nest);
    const clients = [sockets(gateways[0], stamp), sockets(gateways[1], stamp)] as const;
    const peers: Peer[] = [],
      targets: Peer[] = [],
      rounds: Round[] = [];
    const initial = [0, 0] as [number, number];
    const reconnectMs: number[] = [];
    const lastHeartbeat = new Map<string, number>();
    const stats = {
      enrolled: 0,
      seeded: 0,
      initialAttempts: 0,
      reconnectAttempts: 0,
      connectErrors: 0,
      receiptErrors: 0,
      heartbeatRefreshes: 0,
      heartbeatErrors: 0,
      readyBefore: 0,
      readyAfter: 0,
      firstDisconnected: 0,
      survivorStayedOpen: 0,
    };
    let readyMs: number | null = null;
    let pgSessions: number | null = null;
    let success = false;
    const open = (p: Peer) => p.links.at(-1)?.ws.readyState === WebSocket.OPEN;
    try {
      const [other] = await nest.db.db.select({ siteId: rooms.siteId }).from(rooms).where(eq(rooms.id, otherRoom));
      if (!other) throw new Error('Ikkinchi xona topilmadi');
      const enrollments: SignedDevice[] = [];
      for (let i = 0; i < roomSize; i++) {
        const { id, key } = await enroll(`load-class-${i}`);
        lastHeartbeat.set(id, performance.now());
        enrollments.push({ id, key });
        stats.enrolled++;
      }
      // Xonaning 15 juftini oqim bo‘ylab tarqatamiz. Har juftning birinchisi qulaydigan gateway’da.
      await batches(
        Array.from({ length: size }, (_, i) => i),
        async (i) => {
          const stride = size / (roomSize / 2);
          const target = i % stride < 2;
          let device: SignedDevice;
          if (target) {
            const enrolled = enrollments[2 * Math.floor(i / stride) + (i % 2)];
            if (!enrolled) throw new Error('Xona enrollmenti topilmadi');
            device = enrolled;
          } else {
            const key = makeDeviceKey();
            const id = await seedDevice(nest.db.db, orgId, other.siteId, key.publicKey, {
              hostname: `load-idle-${i}`,
              roomId: otherRoom,
            });
            device = { key, id };
            stats.seeded++;
          }
          peers[i] = { device, target, first: i % 2 === 0, links: [] };
        },
      );
      targets.push(...peers.filter((p) => p.target));
      expect([targets.length, targets.filter((p) => p.first).length]).toEqual([30, 15]);
      expect(new Set(peers.map((p) => p.device.id)).size).toBe(size);
      expect(new Set(peers.map((p) => p.device.key.publicKey)).size).toBe(size);
      const lesson = await startLesson(nest, teacher, room);
      expect(lesson.status).toBe(201);
      const lessonId: string = lesson.json.id;
      const connectAt = performance.now();
      await batches(peers, async (peer) => {
        const index = peer.first ? 0 : 1;
        stats.initialAttempts++;
        try {
          attach(peer, await clients[index].connect(peer.device));
        } catch (error) {
          stats.connectErrors++;
          throw error;
        }
        initial[index]++;
      });
      stats.readyBefore = peers.filter(open).length;
      expect(initial).toEqual([size / 2, size / 2]);
      expect(stats.readyBefore).toBe(size);
      readyMs = Math.round(performance.now() - connectAt);

      async function send(phase: PhaseName, number: number) {
        // Oldingi receipt’lar tugagan. Faqat ulangan xona a’zolari heartbeat yuboradi, keyin o‘lchov boshlanadi.
        const now = performance.now();
        const due = targets.filter(
          (p) => open(p) && now - (lastHeartbeat.get(p.device.id) ?? -Infinity) >= HEARTBEAT_INTERVAL_MS,
        );
        await together(
          due.map(async ({ device }) => {
            try {
              const heartbeat = await deviceRequest(
                nest,
                device.key,
                device.id,
                'POST',
                '/api/v1/device/heartbeat',
                {},
                stamp(),
              );
              if (heartbeat.status !== 200) throw new Error(`Heartbeat HTTP ${heartbeat.status}`);
              lastHeartbeat.set(device.id, performance.now());
              stats.heartbeatRefreshes++;
            } catch (error) {
              stats.heartbeatErrors++;
              throw error;
            }
          }),
        );
        const text = `B01 xona xabari: ${phase} ${number}/${roundsByPhase[phase]}`;
        const start = performance.now();
        const wallStart = Date.now();
        const result = await issueCommand(nest, teacher, lessonId, {
          type: 'message.show',
          payload: { text },
          ttlSeconds: 120,
        });
        expect(result.status).toBe(202);
        const command = commandSchema.parse(result.json);
        expect([command.type, command.lessonId]).toEqual(['message.show', lessonId]);
        const previous = rounds.at(-1);
        if (previous) expect(BigInt(command.sequence)).toBeGreaterThan(BigInt(previous.command.sequence));
        expect(command.targets.map((t) => t.deviceId).sort()).toEqual(targets.map((p) => p.device.id).sort());
        const round: Round = { phase, text, command, start, wallStart, acks: [], dbAcks: [], terminal: 0 };
        rounds.push(round);
        return round;
      }

      async function receive(round: Round) {
        await together(
          targets.map(async (peer) => {
            // O‘qilgan kadrlar eski socket yopilganda ham tekshiruvda qoladi.
            const position = rounds.indexOf(round);
            const frame = await nextFrame(peer, position, round);
            if (!matches(frame, round, peer.device.id)) throw new Error(`${round.text}: xona kadri mos emas`);
            const gateway = peer.first && peer.links.length === 1 ? gateways[0] : gateways[1];
            for (const status of ['acknowledged', 'succeeded'] as const) {
              try {
                const receipt = await deviceRequest(
                  gateway,
                  peer.device.key,
                  peer.device.id,
                  'POST',
                  receiptPath(round.command.id),
                  { status },
                  stamp(),
                );
                if (receipt.status !== 204) throw new Error(`${round.text}: receipt HTTP ${receipt.status}`);
              } catch (error) {
                stats.receiptErrors++;
                throw error;
              }
              if (status === 'acknowledged') round.acks.push(performance.now() - round.start);
              else round.terminal++;
            }
          }),
        );
        const stored = await nest.db.db
          .select()
          .from(commandTargets)
          .where(eq(commandTargets.commandId, round.command.id));
        expect(stored.map((t) => t.deviceId).sort()).toEqual(targets.map((p) => p.device.id).sort());
        for (const target of stored) {
          if (target.status !== 'succeeded' || !target.acknowledgedAt || !target.finishedAt) {
            throw new Error(`${round.text}: PG tasdig‘i yoki yakuniy natija topilmadi`);
          }
          const ms = target.acknowledgedAt.getTime() - round.wallStart;
          expect(ms).toBeGreaterThanOrEqual(0);
          round.dbAcks.push(ms);
        }
        const receipts = await nest.db.db
          .select()
          .from(commandReceipts)
          .where(eq(commandReceipts.commandId, round.command.id));
        for (const status of ['acknowledged', 'succeeded']) {
          expect(
            receipts
              .filter((r) => r.status === status)
              .map((r) => r.deviceId)
              .sort(),
          ).toEqual(targets.map((p) => p.device.id).sort());
        }
        expect(receipts.length).toBe(2 * roomSize);
      }

      async function steady(phase: 'ikki gateway' | 'bitta gateway') {
        for (let n = 1; n <= roundsByPhase[phase]; n++) await receive(await send(phase, n));
      }

      await steady('ikki gateway');
      const affected = peers.filter((p) => p.first);
      const killAt = performance.now();
      await hub.go.kill();
      while (affected.some((p) => p.links[0]?.ws.readyState !== WebSocket.CLOSED)) {
        if (performance.now() - killAt > 10_000) throw new Error('Birinchi gateway socketlari yopilmadi');
        await delay(10);
      }
      stats.firstDisconnected = affected.length;
      stats.survivorStayedOpen = peers.filter((p) => !p.first && open(p)).length;
      expect(stats.survivorStayedOpen).toBe(size / 2);
      // 15 nishon hali aloqasiz. Nest avval commit qiladi, so‘ng mijozlar tirik gateway’ga qaytadi.
      const offline = await send('qayta ulanish paytida', 1);
      await together([
        receive(offline),
        batches(affected, async (peer) => {
          stats.reconnectAttempts++;
          try {
            attach(peer, await clients[1].connect(peer.device));
          } catch (error) {
            stats.connectErrors++;
            throw error;
          }
          reconnectMs.push(performance.now() - killAt);
        }),
      ]);
      stats.readyAfter = peers.filter(open).length;
      expect(stats.readyAfter).toBe(size);
      await steady('bitta gateway');
      // Go har 5 s da saqlangan navbatni ham o‘qiydi. Kech yoki takroriy kadr uchun shu oynani kuzatamiz.
      await delay(5500);
      expect(peers.filter(open).length).toBe(size);
      expect(new Set(rounds.map((r) => r.command.id)).size).toBe(rounds.length);
      for (const p of summarizePhases(rounds)) {
        const total = p.expectedRounds * roomSize;
        expect([p.rounds, p.targets, p.sendToDbAcknowledgedAt.count, p.sendToAck204.count, p.terminal204]).toEqual([
          p.expectedRounds,
          total,
          total,
          total,
          total,
        ]);
      }
      expect(audit(peers, rounds)).toEqual({
        frames: roomSize * rounds.length,
        lost: 0,
        foreign: 0,
        duplicates: 0,
        socketErrors: 0,
      });
      const [activity] = await nest.db.db
        .select({ sessions: sql`sessions`.mapWith(Number) })
        .from(sql`pg_stat_database`)
        .where(sql`datname = current_database()`);
      if (!activity || !Number.isSafeInteger(activity.sessions)) throw new Error('PG sessiyalar soni olinmadi');
      pgSessions = activity.sessions;
      success = true;
    } finally {
      const result = {
        success,
        requested: size,
        ...stats,
        initial,
        cohortReadyMs: readyMs,
        pgSessions,
        reconnectFromKill: timing(reconnectMs, 'lastMs'),
        phases: summarizePhases(rounds),
        ...audit(peers.filter(Boolean), rounds),
      };
      for (const client of clients) client.close();
      const links = peers.flatMap((p) => p.links);
      const closeDeadline = performance.now() + 5000;
      const unclosed = () => links.filter((link) => link.ws.readyState !== WebSocket.CLOSED).length;
      while (unclosed() && performance.now() < closeDeadline) await delay(20);
      const unclosedSockets = unclosed();
      process.stdout.write(
        `B01_TWO_GATEWAYS ${JSON.stringify({ ...result, success: success && !unclosedSockets, unclosedSockets })}\n`,
      );
      expect(unclosedSockets).toBe(0);
    }
  },
);
