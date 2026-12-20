import { randomUUID } from 'node:crypto';
import { commandSchema, eventsResponseSchema } from '@netschool/contracts';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { startTestApp, type TestApp } from '../support/app.ts';
import { setCapabilities, setHeartbeat } from '../support/caps.ts';
import { deviceRequest, makeDeviceKey, seedDevice } from '../support/device.ts';
import { endLesson, startLesson } from '../support/lesson.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { probe } from './probe.ts';

const startedAt = Date.parse('2026-12-01T10:00:00.123Z');
let now = startedAt;
let app: TestApp;

beforeAll(async () => {
  app = await startTestApp({ now: () => now });
});
afterAll(async () => {
  await app?.close();
});

test('a native teacher sends one message and resumes the room journal after receipt replay', async () => {
  const db = app.db.db;
  const { orgId, siteId } = await seedOrg(db);
  const roomId = await seedRoom(db, orgId, siteId, '101');
  const otherRoom = await seedRoom(db, orgId, siteId, '102');
  await seedUser(db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
  await seedUser(db, orgId, 'teacher2', [{ role: 'teacher', siteId }], { roomIds: [otherRoom] });
  const cookie = await loginAs(app, 'teacher1');
  const otherCookie = await loginAs(app, 'teacher2');

  const enroll = async (hostname: string) => {
    const key = makeDeviceKey();
    const id = await seedDevice(db, orgId, siteId, key.publicKey, { roomId, hostname });
    await setCapabilities(db, orgId, id, { 'classroom.message': { state: 'available' } });
    await setHeartbeat(db, id, now);
    return { id, key };
  };
  const first = await enroll('pc-a');
  const second = await enroll('pc-b');
  const started = await startLesson(app, cookie, roomId);
  expect(started.status).toBe(201);
  const lessonId: string = started.json.id;
  const eventPath = `/api/v1/events?roomId=${roomId}`;
  const before = await app.request('GET', eventPath, { cookie });
  expect(before.status).toBe(200);
  const snapshot = eventsResponseSchema.parse(before.json);
  expect(snapshot.snapshot?.lesson?.id).toBe(lessonId);
  const text = 'Dars boshlandi.';
  const send = { path: `/api/v1/lessons/${lessonId}/commands`, cookie, message: { text, requestId: randomUUID() } };
  const accepted = await probe(app, 'dotnet', 'migration-send', [
    send,
    send,
    { ...send, message: { ...send.message, text: 'Boshqa matn' } },
    { ...send, cookie: otherCookie },
  ]);
  expect(accepted.map((row) => row.http)).toEqual([202, 202, 409, 403]);
  expect(accepted[1]).toEqual(accepted[0]);
  expect(accepted[2]?.body.error.code).toBe('conflict');
  expect(accepted[3]?.body.error.code).toBe('scope_denied');
  const command = commandSchema.parse(accepted[0]?.body);
  expect(command.lessonId).toBe(lessonId);
  expect(command.type).toBe('message.show');
  expect(command.summary.pending).toBe(2);
  expect(command.targets.map((t) => [t.deviceId, t.status])).toEqual(
    [first.id, second.id].sort().map((id) => [id, 'pending']),
  );
  expect(Date.parse(command.issuedAt)).toBe(startedAt);
  expect(Date.parse(command.expiresAt)).toBe(startedAt + 60_000);

  // Orada boshqa xonaning hodisalari ham yoziladi: xona kursori ketma-ket global raqamlarni talab qilmaydi.
  const otherLesson = await startLesson(app, otherCookie, otherRoom);
  expect(otherLesson.status).toBe(201);
  expect((await endLesson(app, otherCookie, otherLesson.json.id)).status).toBe(200);

  const signed = (device: typeof first, method: string, path: string, body?: unknown) =>
    deviceRequest(app, device.key, device.id, method, path, body, ++now);
  const receipt = (device: typeof first, body: unknown) =>
    signed(device, 'POST', `/api/v1/device/commands/${command.id}/receipt`, body);
  for (const device of [first, second]) {
    const delivery = await signed(device, 'GET', '/api/v1/device/commands?wait=0');
    expect(delivery.status).toBe(200);
    expect(delivery.json.commands).toEqual([
      {
        commandId: command.id,
        sequence: command.sequence,
        lessonId,
        targetDeviceId: device.id,
        type: 'message.show',
        payload: { text },
        issuedAt: new Date(startedAt).toISOString(),
        expiresAt: new Date(startedAt + 60_000).toISOString(),
      },
    ]);
    expect((await receipt(device, { status: 'acknowledged' })).status).toBe(204);
    const terminal = device === first ? { status: 'succeeded' } : { status: 'failed', reason: 'error' };
    expect((await receipt(device, terminal)).status).toBe(204);
    expect((await receipt(device, terminal)).status).toBe(204);
    expect((await signed(device, 'GET', '/api/v1/device/commands?wait=0')).json.commands).toEqual([]);
  }

  const deltaPath = `${eventPath}&after=${snapshot.cursor}`;
  const delta = eventsResponseSchema.parse((await app.request('GET', deltaPath, { cookie })).json);
  const expectedChanges = [
    [first.id, 'sent'],
    [first.id, 'acknowledged'],
    [first.id, 'succeeded'],
    [second.id, 'sent'],
    [second.id, 'acknowledged'],
    [second.id, 'failed'],
  ];
  const requests = [
    { path: `/api/v1/commands/${command.id}`, cookie },
    { path: deltaPath, cookie },
    { path: `${eventPath}&after=${delta.cursor}`, cookie },
    { path: eventPath, cookie },
    { path: deltaPath, cookie: otherCookie },
  ];
  for (const program of ['go', 'dotnet'] as const) {
    const rows = await probe(app, program, `migration-receipts-${program}`, requests);
    expect(rows.map((row) => row.http)).toEqual([200, 200, 200, 200, 403]);
    const final = commandSchema.parse(rows[0]?.body);
    expect(final.id).toBe(command.id);
    expect(final.sequence).toBe(command.sequence);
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
        [first.id, 'succeeded', null],
        [second.id, 'failed', 'error'],
      ]),
    );
    const page = eventsResponseSchema.parse(rows[1]?.body);
    expect(page.resync).toBe(false);
    expect(page.events.map((e) => [e.type, e.lessonId, e.data])).toEqual([
      ['command.created', lessonId, { commandId: command.id, type: 'message.show', targets: 2, pending: 2 }],
      ...expectedChanges.map(([deviceId, status]) => [
        'command.target_updated',
        lessonId,
        { commandId: command.id, deviceId, status },
      ]),
    ]);
    let cursor = snapshot.cursor;
    for (const event of page.events) {
      expect(BigInt(event.seq)).toBeGreaterThan(BigInt(cursor));
      cursor = event.seq;
    }
    expect(page.cursor).toBe(cursor);
    expect(rows[2]?.body).toEqual({ cursor, resync: false, events: [] });
    const resync = eventsResponseSchema.parse(rows[3]?.body);
    expect(resync.resync).toBe(true);
    expect(resync.snapshot?.lesson?.roomId).toBe(roomId);
    expect(resync.snapshot?.commands).toEqual([final]);
    expect(rows[4]?.body.error.code).toBe('scope_denied');
  }
});
