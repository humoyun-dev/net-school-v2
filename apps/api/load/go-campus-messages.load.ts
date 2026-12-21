// Mahalliy opt-in: B01_CAMPUS_ROOMS=2|10|100, MIGRATION_GO_HUB va TEST_DATABASE_URL.
// pnpm vitest run --project load apps/api/load/go-campus-messages.load.ts
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { type Command, commandSchema, deviceCommandSchema } from '@netschool/contracts';
import { WebSocket } from 'ws';
import { commandReceipts, commands, commandTargets } from '../src/db/schema.ts';
import { type CampusRoom, seedCampusRooms } from '../test/migration/go-campus-fixture.ts';
import { migration, receiptPath, requireLocalGoLoad } from '../test/migration/go-message-fixture.ts';
import { type MessageSocket, type SignedDevice, sockets } from '../test/migration/go-message-sockets.ts';
import type { TestApp } from '../test/support/app.ts';
import { deviceRequest } from '../test/support/device.ts';
import { issueCommand } from '../test/support/lesson.ts';

const requested = process.env.B01_CAMPUS_ROOMS;
if (requested !== undefined) {
  if (!['2', '10', '100'].includes(requested)) throw new Error('B01_CAMPUS_ROOMS 2, 10 yoki 100 bo‘lishi kerak');
  requireLocalGoLoad();
}
const roomSize = 30;
const deadlineMs = 90_000;
const observationMs = 5500; // Go navbatni har 5 s da qayta tekshiradi.

type Gateway = Pick<TestApp, 'origin' | 'ca' | 'request'>;
type Peer = {
  device: SignedDevice;
  gateway: Gateway;
  stamp: () => number;
  client: ReturnType<typeof sockets>;
  link?: MessageSocket;
};
type ErrorSink = (stage: string, error: unknown, deviceId?: string) => void;
type Frame = MessageSocket['frames'][number];
type Identity = Pick<Command, 'id' | 'sequence' | 'lessonId' | 'issuedAt' | 'expiresAt'>;

function metrics() {
  return {
    http202: [] as number[],
    frame: [] as number[],
    pgIssued: [] as number[],
    pgIssuedToAck: [] as number[],
    pgAck: [] as number[],
    ack204: [] as number[],
    terminal204: [] as number[],
    frames: 0,
    foreign: 0,
    duplicates: 0,
    late: 0,
    pgTargets: 0,
    pgAckRows: 0,
    pgSucceededRows: 0,
  };
}
function roomRun(index: number, waveId: string) {
  return {
    index,
    roomId: '',
    lessonId: '',
    teacherId: '',
    teacher: '',
    text: `B01 kampus xona xabari ${index + 1} ${waveId}`,
    peers: new Map<string, Peer>(),
    command: undefined as Identity | undefined,
    start: 0,
    wallStart: 0,
    metrics: metrics(),
  };
}
type RoomRun = ReturnType<typeof roomRun>;

function timing(samples: number[]) {
  const sorted = samples.sort((a, b) => a - b);
  const at = (q: number) => {
    const ms = sorted[Math.ceil(q * sorted.length) - 1];
    return ms === undefined ? null : Math.round(ms * 10) / 10;
  };
  return { count: sorted.length, p95Ms: at(0.95), p99Ms: at(0.99), maxMs: at(1) };
}

function summarize(group: RoomRun[]) {
  const expected = group.length * roomSize;
  const samples = (key: 'frame' | 'pgIssued' | 'pgIssuedToAck' | 'pgAck' | 'ack204' | 'terminal204' | 'http202') =>
    timing(group.flatMap((r) => r.metrics[key]));
  const count = (key: 'frames' | 'foreign' | 'duplicates' | 'late' | 'pgTargets' | 'pgAckRows' | 'pgSucceededRows') =>
    group.reduce((n, r) => n + r.metrics[key], 0);
  const sendToFrame = samples('frame');
  const sendToDbAcknowledgedAt = samples('pgAck');
  const sendToAck204 = samples('ack204');
  const sendToTerminal204 = samples('terminal204');
  return {
    expected,
    sendToHttp202: samples('http202'),
    sendToDbIssuedAt: samples('pgIssued'),
    dbIssuedAtToDbAcknowledgedAt: samples('pgIssuedToAck'),
    sendToFrame,
    sendToDbAcknowledgedAt,
    sendToAck204,
    sendToTerminal204,
    frames: count('frames'),
    lost: expected - sendToFrame.count,
    foreign: count('foreign'),
    duplicates: count('duplicates'),
    late: count('late'),
    absentPgAck: expected - sendToDbAcknowledgedAt.count,
    absentAck204: expected - sendToAck204.count,
    absentTerminal204: expected - sendToTerminal204.count,
    pgTargets: count('pgTargets'),
    pgAckRows: count('pgAckRows'),
    pgSucceededRows: count('pgSucceededRows'),
  };
}

function observeEventLoop() {
  const resolutionMs = 10;
  const histogram = monitorEventLoopDelay({ resolution: resolutionMs });
  histogram.enable();
  const start = performance.eventLoopUtilization();
  return () => {
    const { utilization } = performance.eventLoopUtilization(start);
    histogram.disable();
    const samples = histogram.count;
    const ms = (ns: number) => Math.round(ns / 100_000) / 10;
    return {
      utilization,
      resolutionMs,
      samples,
      p95Ms: samples ? ms(histogram.percentile(95)) : null,
      maxMs: samples ? ms(histogram.max) : null,
    };
  };
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
function bounded<T extends Pick<TestApp, 'request'>>(endpoint: T, timeout: number): T {
  const request: TestApp['request'] = (method, path, init) =>
    endpoint.request(method, path, { ...init, signal: AbortSignal.timeout(timeout) });
  return { ...endpoint, request };
}
function peerFor(device: SignedDevice, gateway: Gateway): Peer {
  let last = 0;
  const stamp = () => (last = Math.max(Date.now(), last + 1));
  return { device, gateway, stamp, client: sockets(gateway, stamp) };
}
function matches(frame: Frame, room: RoomRun, deviceId: string) {
  const c = room.command;
  if (!c || frame.binary || frame.receivedAtMs < room.start) return false;
  try {
    return isDeepStrictEqual(JSON.parse(frame.text), {
      commandId: c.id,
      sequence: c.sequence,
      lessonId: c.lessonId,
      issuedAt: c.issuedAt,
      expiresAt: c.expiresAt,
      targetDeviceId: deviceId,
      type: 'message.show',
      payload: { text: room.text },
    });
  } catch {
    return false;
  }
}

const envelope = deviceCommandSchema.strict();

async function receive(room: RoomRun, peer: Peer) {
  const link = peer.link;
  check(link && link.ws.readyState === WebSocket.OPEN, 'WSS uzilgan');
  // Tinglovchi to‘lqindan oldin tayyor. Imzolash uchun o‘qituvchining HTTP javobini kutmaydi.
  if (!link.frames.length) await once(link.ws, 'message', { signal: AbortSignal.timeout(deadlineMs) });
  const frame = link.frames[0];
  check(frame && !frame.binary && room.start && frame.receivedAtMs >= room.start, 'Kutilmagan WSS kadri');
  const parsed = envelope.safeParse(JSON.parse(frame.text));
  check(parsed.success, 'WSS kadr v1 shakliga mos emas');
  const command = parsed.data;
  const now = Date.now();
  check(
    command.targetDeviceId === peer.device.id &&
      command.lessonId === room.lessonId &&
      command.type === 'message.show' &&
      isDeepStrictEqual(command.payload, { text: room.text }) &&
      /^[1-9]\d*$/.test(command.sequence) &&
      Date.parse(command.issuedAt) >= room.wallStart &&
      Date.parse(command.issuedAt) <= now &&
      Date.parse(command.expiresAt) > now,
    'Kadr xona, qurilma, matn yoki vaqtga mos emas',
  );
  const remaining = () => Math.ceil(room.start + deadlineMs - performance.now());
  for (const status of ['acknowledged', 'succeeded'] as const) {
    check(remaining() > 0 && Date.now() < Date.parse(command.expiresAt), 'Receipt muddati tugadi');
    const res = await deviceRequest(
      bounded(peer.gateway, Math.max(1, remaining())),
      peer.device.key,
      peer.device.id,
      'POST',
      receiptPath(command.commandId),
      { status },
      peer.stamp(),
    );
    check(res.status === 204, `${status} HTTP ${res.status}`);
    room.metrics[status === 'acknowledged' ? 'ack204' : 'terminal204'].push(performance.now() - room.start);
  }
}

async function sendRoom(nest: TestApp, room: RoomRun, fail: ErrorSink) {
  try {
    room.start = performance.now();
    room.wallStart = Date.now();
    const res = await issueCommand(nest, room.teacher, room.lessonId, {
      type: 'message.show',
      payload: { text: room.text },
      ttlSeconds: 120,
    });
    check(res.status === 202, `Buyruq HTTP ${res.status}`);
    room.metrics.http202.push(performance.now() - room.start);
    const cmd = commandSchema.parse(res.json);
    check(cmd.lessonId === room.lessonId && cmd.type === 'message.show', '202 boshqa dars yoki tur uchun');
    const ids = cmd.targets.map((t) => t.deviceId).sort();
    check(isDeepStrictEqual(ids, [...room.peers.keys()].sort()), '202 nishonlari xona tarkibiga mos emas');
    const { id, sequence, lessonId, issuedAt, expiresAt } = cmd;
    room.command = { id, sequence, lessonId, issuedAt, expiresAt };
  } catch (e) {
    fail('issue', e);
  }
}

function auditFrames(room: RoomRun, fail: ErrorSink) {
  for (const { link, device } of room.peers.values()) {
    if (!link) continue;
    if (link.error || link.ws.readyState !== WebSocket.OPEN)
      fail('socket', link.error ?? new Error('WSS uzilgan'), device.id);
    let seen = false;
    for (const frame of link.frames) {
      room.metrics.frames++;
      if (!matches(frame, room, device.id)) {
        room.metrics.foreign++;
        continue;
      }
      if (frame.receivedAtMs > room.start + deadlineMs) room.metrics.late++;
      if (seen) room.metrics.duplicates++;
      else room.metrics.frame.push(frame.receivedAtMs - room.start);
      seen = true;
    }
  }
}

async function auditDb(nest: TestApp, runs: RoomRun[], fail: (stage: string, error: unknown, room?: RoomRun) => void) {
  // Yangi sinov bazasidagi hamma qator o‘qiladi: hatto 202 javobi yo‘qolgan xona ham hisobga kiradi.
  const db = nest.db.db;
  const [issued, targets, receipts] = await Promise.all([
    db.select().from(commands),
    db.select().from(commandTargets),
    db.select().from(commandReceipts),
  ]);
  const byLesson = new Map(runs.map((r) => [r.lessonId, r]));
  const auditedAt = Date.now();
  const byCommand = new Map<string, { room: RoomRun; issuedAt: number }>();
  const issuedRooms = new Set<RoomRun>();
  for (const c of issued) {
    const room = byLesson.get(c.lessonId);
    if (!room || issuedRooms.has(room)) {
      fail('pg-command', 'Ortiqcha yoki begona buyruq', room);
      continue;
    }
    issuedRooms.add(room);
    const issuedAt = c.issuedAt.getTime();
    byCommand.set(c.id, { room, issuedAt });
    // Nest, Go va sinov mijozi bitta mahalliy devor soatidan foydalanadi.
    if (room.wallStart && issuedAt >= room.wallStart && issuedAt <= auditedAt)
      room.metrics.pgIssued.push(issuedAt - room.wallStart);
    else fail('pg-clock', 'PG buyruq vaqti kuzatuv oralig‘iga mos emas', room);
    const stored = {
      id: c.id,
      sequence: String(c.seq),
      lessonId: c.lessonId,
      issuedAt: c.issuedAt.toISOString(),
      expiresAt: c.expiresAt.toISOString(),
    };
    if (!isDeepStrictEqual(room.command, stored)) fail('pg-command', '202 va PG buyruq yozuvi mos emas', room);
    if (
      c.issuedBy !== room.teacherId ||
      c.type !== 'message.show' ||
      !isDeepStrictEqual(c.payload, { text: room.text })
    ) {
      fail('pg-command', 'Buyruq egasi, turi yoki matni mos emas', room);
    } else {
      // 202 yetib kelmagan bo‘lsa ham haqiqiy PG buyruq bilan solishtirib, kadr yo‘qotilishini alohida o‘lchaymiz.
      room.command = stored;
    }
  }
  for (const t of targets) {
    const stored = byCommand.get(t.commandId);
    if (!stored?.room.peers.has(t.deviceId)) {
      fail('pg-target', 'Begona nishon', stored?.room);
      continue;
    }
    const r = stored.room;
    r.metrics.pgTargets++;
    if (t.acknowledgedAt && r.wallStart) {
      const acknowledgedAt = t.acknowledgedAt.getTime();
      const ms = acknowledgedAt - r.wallStart;
      r.metrics.pgAck.push(ms);
      if (ms < 0) fail('pg-clock', 'PG ACK yuborishdan oldin', r);
      const fromIssue = acknowledgedAt - stored.issuedAt;
      if (fromIssue >= 0 && stored.issuedAt >= r.wallStart && acknowledgedAt <= auditedAt)
        r.metrics.pgIssuedToAck.push(fromIssue);
      else fail('pg-clock', 'PG yuborish, buyruq va ACK vaqtlarining tartibi noto‘g‘ri', r);
    }
    if (t.status !== 'succeeded' || !t.sentAt || !t.acknowledgedAt || !t.finishedAt)
      fail('pg-target', 'Nishon holati yoki vaqti to‘liq emas', r);
  }
  const seen = new Set<string>();
  for (const row of receipts) {
    const r = byCommand.get(row.commandId)?.room;
    const key = `${row.commandId}/${row.deviceId}/${row.status}`;
    if (!r?.peers.has(row.deviceId) || seen.has(key) || (row.status !== 'succeeded' && row.status !== 'acknowledged')) {
      fail('pg-receipt', 'Begona yoki takroriy receipt', r);
      continue;
    }
    seen.add(key);
    r.metrics[row.status === 'acknowledged' ? 'pgAckRows' : 'pgSucceededRows']++;
  }
}

migration.skipIf(requested === undefined)('B01: kampus xonalari bir vaqtda xabar yuboradi', async ({ hub }) => {
  const waveId = randomUUID();
  const runs = Array.from({ length: Number(requested) }, (_, i) => roomRun(i, waveId));
  let errors = 0;
  const errorsByStage: Record<string, number> = {};
  let firstError: { stage: string; message: string; room?: number; deviceId?: string } | null = null;
  function fail(stage: string, error: unknown, room?: RoomRun, deviceId?: string) {
    errors++;
    errorsByStage[stage] = (errorsByStage[stage] ?? 0) + 1;
    firstError ??= {
      stage,
      message:
        String(error instanceof Error ? error.message : error)
          .split('\n')[0]
          ?.slice(0, 240) ?? stage,
      room: room?.index,
      deviceId,
    };
  }
  const peers: Peer[] = [];
  const connected: [number, number] = [0, 0];
  let waveStarted = false;
  let nodeEventLoop: ReturnType<ReturnType<typeof observeEventLoop>> | null = null;
  try {
    const gateways = [hub.go, await hub.startGateway()] as const;
    check(gateways[0].origin !== gateways[1].origin, 'Ikkita alohida Go gateway kerak');
    const { rooms, refreshHeartbeats } = await seedCampusRooms(hub.nest, runs.length);
    check(rooms.length === runs.length, 'Xonalar soni noto‘g‘ri');
    const unique = (key: 'roomId' | 'teacherId' | 'lessonId' | 'teacher') =>
      new Set(rooms.map((r: CampusRoom) => r[key])).size === runs.length;
    check(
      unique('roomId') && unique('teacherId') && unique('lessonId') && unique('teacher'),
      'Xona, dars yoki o‘qituvchi takrorlangan',
    );
    for (const [i, r] of runs.entries()) {
      const source = rooms[i];
      check(source && source.devices.length === roomSize, 'Xonada 30 qurilma kerak');
      Object.assign(r, {
        roomId: source.roomId,
        teacherId: source.teacherId,
        teacher: source.teacher,
        lessonId: source.lessonId,
      });
      for (const [j, device] of source.devices.entries()) {
        const peer = peerFor(device, gateways[j % 2 === 0 ? 0 : 1]);
        r.peers.set(device.id, peer);
        peers.push(peer);
      }
    }
    check(
      new Set(peers.map((p) => p.device.id)).size === peers.length &&
        new Set(peers.map((p) => p.device.key.publicKey)).size === peers.length,
      'Qurilma yoki kalit takrorlangan',
    );
    // Faqat WSS o‘rnatish bo‘laklanadi. O‘qituvchilar va receipt’lar parallel ishlaydi.
    for (let i = 0; i < peers.length; i += 24) {
      await Promise.all(
        peers.slice(i, i + 24).map(async (p) => {
          try {
            p.link = await p.client.connect(p.device);
            connected[p.gateway === gateways[0] ? 0 : 1]++;
          } catch (e) {
            fail('connect', e, undefined, p.device.id);
          }
        }),
      );
      check(!errors, 'WSS ulanishi muvaffaqiyatsiz');
    }
    await refreshHeartbeats();
    check(
      peers.every((p) => p.link?.ws.readyState === WebSocket.OPEN && !p.link.frames.length),
      'To‘lqin boshida WSS tayyor emas',
    );
    const nest = bounded(hub.nest, deadlineMs);
    const responders = runs.flatMap((room) =>
      [...room.peers.values()].map((peer) =>
        receive(room, peer).catch((e) => fail('receive', e, room, peer.device.id)),
      ),
    );
    waveStarted = true;
    const finishObservation = observeEventLoop();
    try {
      process.stdout.write('B01_CAMPUS_STAGE send\n');
      const sends = runs.map((room) => sendRoom(nest, room, (stage, e) => fail(stage, e, room)));
      await Promise.all([...sends, ...responders]);
      process.stdout.write('B01_CAMPUS_STAGE settled\n');
    } finally {
      nodeEventLoop = finishObservation();
    }
    await delay(observationMs);
  } catch (e) {
    fail('setup-or-wave', e);
  } finally {
    if (waveStarted) await auditDb(hub.nest, runs, fail).catch((e) => fail('pg-audit', e));
    for (const room of runs) auditFrames(room, (stage, e, id) => fail(stage, e, room, id));
    for (const p of peers) p.client.close();
    const closeBy = performance.now() + 5000;
    const unclosed = () => peers.filter((p) => p.link && p.link.ws.readyState !== WebSocket.CLOSED).length;
    while (unclosed() && performance.now() < closeBy) await delay(20);
    const unclosedSockets = unclosed();
    if (unclosedSockets) fail('cleanup', 'WSS yopilmadi');
    const perRoom = runs.map((r) => ({
      room: r.index,
      roomId: r.roomId || null,
      commandId: r.command?.id ?? null,
      ...summarize([r]),
    }));
    for (const r of perRoom) {
      if (
        r.lost ||
        r.foreign ||
        r.duplicates ||
        r.late ||
        r.absentPgAck ||
        r.absentAck204 ||
        r.absentTerminal204 ||
        r.sendToHttp202.count !== 1 ||
        r.sendToDbIssuedAt.count !== 1 ||
        r.dbIssuedAtToDbAcknowledgedAt.count !== roomSize ||
        r.pgTargets !== roomSize ||
        r.pgAckRows !== roomSize ||
        r.pgSucceededRows !== roomSize
      )
        fail('incomplete', 'Xonaning natijalari to‘liq yoki aniq emas', runs[r.room]);
    }
    const launches = runs.map((r) => r.start).filter(Boolean);
    const fleet = summarize(runs);
    const { count, p95Ms } = fleet.sendToDbAcknowledgedAt;
    const targetP95Ms = 250;
    // success yetkazish to‘liqligini bildiradi. 100 xona uchun ACK kechikishi alohida baholanadi.
    const report = {
      success: !errors,
      campusAckTarget:
        requested === '100'
          ? {
              metric: 'sendToDbAcknowledgedAt',
              targetP95Ms,
              measuredP95Ms: p95Ms,
              met: !errors && count === fleet.expected && p95Ms !== null && p95Ms <= targetP95Ms,
            }
          : null,
      rooms: runs.length,
      roomSize,
      connected,
      deadlineMs,
      observationMs,
      nodeEventLoop,
      launchSpreadMs: launches.length ? Math.max(...launches) - Math.min(...launches) : null,
      launched: launches.length,
      errors,
      errorsByStage,
      firstError,
      unclosedSockets,
      fleet,
      perRoom,
    };
    process.stdout.write(`B01_CAMPUS ${JSON.stringify(report)}\n`);
  }
  check(!errors, `B01_CAMPUS xato: ${JSON.stringify(firstError)}`);
});
