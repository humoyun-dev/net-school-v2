import { type Event, eventsResponseSchema, type HelpRequest, helpRequestSchema } from '@netschool/contracts';
import { and, asc, eq } from 'drizzle-orm';
import { afterAll, assert, beforeAll, expect, test } from 'vitest';
import { events, helpRequests } from '../../src/db/schema.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { type DeviceKey, deviceRequest, makeDeviceKey, seedDevice } from '../support/device.ts';
import { startLesson } from '../support/lesson.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { type ProbeRequest, probe } from './probe.ts';

const readers = ['raw', 'go', 'dotnet'] as const;
type Reader = (typeof readers)[number];
type Reply = Awaited<ReturnType<typeof probe>>[number];
let now = Date.parse('2026-12-01T09:00:00.123Z');
let app: TestApp;
beforeAll(async () => {
  app = await startTestApp({ now: () => now });
});
afterAll(async () => {
  await app?.close();
});

function at<T>(items: T[], index: number): T {
  const item = items[index];
  assert.isDefined(item);
  return item;
}

async function exchange(reader: Reader, requests: ProbeRequest[]) {
  const id = `migration-help-${reader}`;
  if (reader !== 'raw') return probe(app, reader, id, requests);
  const rows: Reply[] = [];
  for (const { path, cookie, help } of requests) {
    const res = await app.request(help === 'clear' ? 'DELETE' : 'GET', path, {
      cookie,
      headers: { 'x-correlation-id': id },
    });
    expect(res.headers.get('x-correlation-id')).toBe(id);
    if (res.status === 204) expect(res.bytes.byteLength).toBe(0);
    rows.push({ http: res.status, body: res.json ?? null });
  }
  return rows;
}

function snapshot(reply: Reply | undefined, cursor: string, lessonId: string, open: HelpRequest[]) {
  expect(reply?.http).toBe(200);
  const page = eventsResponseSchema.parse(reply?.body);
  expect(page).toMatchObject({
    cursor,
    resync: true,
    events: [],
    snapshot: { lesson: { id: lessonId }, commands: [], remoteSessions: [] },
  });
  // .NET vaqt zonasini +00:00 bilan yozishi mumkin; v1 dagi vaqt nuqtasi ayni bo'lishi shart.
  expect(page.snapshot?.helpRequests.map((h) => ({ ...h, raisedAt: new Date(h.raisedAt).toISOString() }))).toEqual(
    open,
  );
}

function delta(reply: Reply | undefined, cursor: string, changes: Event[]) {
  expect(reply?.http).toBe(200);
  const page = eventsResponseSchema.parse(reply?.body);
  expect({ ...page, events: page.events.map((e) => ({ ...e, at: new Date(e.at).toISOString() })) }).toEqual({
    cursor,
    resync: false,
    events: changes,
  });
}

test('signed hands, room snapshots, cursors and owner clear agree over HTTPS', async () => {
  const db = app.db.db;
  const { orgId, siteId } = await seedOrg(db);
  const room = await seedRoom(db, orgId, siteId, '101');
  const other = await seedRoom(db, orgId, siteId, '102');
  const outside = await seedOrg(db, 'Ikkinchi maktab');
  const foreignRoom = await seedRoom(db, outside.orgId, outside.siteId, '101');
  const role = [{ role: 'teacher' as const, siteId }];
  const ownerId = await seedUser(db, orgId, 'owner', role, { roomIds: [room] });
  await seedUser(db, orgId, 'colleague', role, { roomIds: [room, other] });
  await seedUser(db, orgId, 'other', role, { roomIds: [other] });
  await seedUser(db, outside.orgId, 'foreign', [{ role: 'teacher', siteId: outside.siteId }], {
    roomIds: [foreignRoom],
  });
  const owner = await loginAs(app, 'owner');
  const colleague = await loginAs(app, 'colleague');
  const unassigned = await loginAs(app, 'other');
  const foreign = await loginAs(app, 'foreign');
  const revoked = await loginAs(app, 'owner');
  expect((await app.request('POST', '/api/v1/auth/logout', { cookie: revoked })).status).toBe(204);

  const devices: { id: string; key: DeviceKey }[] = [];
  for (const reader of readers) {
    const key = makeDeviceKey();
    const id = await seedDevice(db, orgId, siteId, key.publicKey, { roomId: room, hostname: `pc-${reader}` });
    devices.push({ id, key });
  }
  const started = await startLesson(app, owner, room);
  expect(started.status).toBe(201);
  const lessonId: string = started.json.id;
  const path = `/api/v1/events?roomId=${room}`;
  const get = (cookie: string, after?: string) => ({
    cookie,
    path: after === undefined ? path : `${path}&after=${after}`,
  });
  const clear = (cookie: string, id: string): ProbeRequest => ({
    cookie,
    path: `/api/v1/help-requests/${id}`,
    help: 'clear',
  });
  const log = () => db.select().from(events).where(eq(events.roomId, room)).orderBy(asc(events.seq));
  const [start] = await log();
  expect(start?.type).toBe('lesson.started');
  const before = String(start?.seq);
  const raise = async (device: (typeof devices)[number]) => {
    const res = await deviceRequest(app, device.key, device.id, 'POST', '/api/v1/device/help-request', {}, ++now);
    expect(res.status).toBe(200);
    return helpRequestSchema.parse(res.json);
  };
  const hands: HelpRequest[] = [];
  for (const device of devices) {
    const hand = await raise(device);
    expect(hand).toEqual({
      id: expect.any(String),
      lessonId,
      deviceId: device.id,
      raisedAt: new Date(now).toISOString(),
      clearedAt: null,
      clearReason: null,
    });
    expect(await raise(device)).toEqual(hand);
    hands.push(hand);
  }
  // Jurnal boshida bo'shliq hosil qilamiz. after=0 faqat eskirgan kursor bo'lsa snapshot qaytaradi.
  await db.delete(events).where(and(eq(events.roomId, room), eq(events.type, 'lesson.started')));
  const raisedRows = await log();
  expect(raisedRows).toHaveLength(3);
  const event = (hand: HelpRequest, seq: string, reason?: 'teacher', at = hand.raisedAt): Event => ({
    seq,
    lessonId,
    at,
    type: reason ? 'help_request.cleared' : 'help_request.raised',
    data: { helpRequestId: hand.id, deviceId: hand.deviceId, ...(reason && { reason }) },
  });
  const raised = hands.map((hand, i) => event(hand, String(at(raisedRows, i).seq)));
  const lastRaised = at(raised, 2).seq;
  const oldId = at(hands, 0).id;
  for (const reader of readers) {
    const rows = await exchange(reader, [
      get(owner),
      get(owner, '0'),
      get(owner, before),
      get(colleague),
      get(unassigned),
      get(foreign),
      get(revoked),
      clear(colleague, oldId),
      clear(unassigned, oldId),
      clear(foreign, oldId),
      clear(revoked, oldId),
    ]);
    snapshot(rows[0], lastRaised, lessonId, hands);
    snapshot(rows[1], lastRaised, lessonId, hands);
    delta(rows[2], lastRaised, raised);
    snapshot(rows[3], lastRaised, lessonId, hands);
    for (const [index, status] of [403, 403, 401, 403, 403, 403, 401].entries()) {
      expect(rows[4 + index]).toEqual({
        http: status,
        body: {
          error: {
            code: status === 401 ? 'unauthenticated' : 'scope_denied',
            message: status === 401 ? 'Authentication required' : 'Not allowed',
            correlationId: `migration-help-${reader}`,
          },
        },
      });
    }
  }

  const cleared: string[] = [];
  const empty204 = { http: 204, body: null };
  for (const [index, reader] of readers.entries()) {
    cleared.push(new Date(++now).toISOString());
    const request = clear(owner, at(hands, index).id);
    expect(await exchange(reader, [request, request])).toEqual([empty204, empty204]);
  }
  const fresh = await raise(at(devices, 0));
  expect(fresh.id).not.toBe(oldId);
  expect(fresh).toEqual({ ...hands[0], id: fresh.id, raisedAt: new Date(now).toISOString() });
  const journal = await log();
  expect(journal).toHaveLength(7);
  const changes = hands.map((hand, i) => event(hand, String(at(journal, 3 + i).seq), 'teacher', cleared[i]));
  const cursor = String(at(journal, 6).seq);
  changes.push(event(fresh, cursor));
  for (const reader of readers) {
    const rows = await exchange(reader, [
      clear(owner, oldId),
      get(owner, '0'),
      get(owner, lastRaised),
      get(owner, cursor),
    ]);
    expect(rows[0]).toEqual(empty204);
    snapshot(rows[1], cursor, lessonId, [fresh]);
    delta(rows[2], cursor, changes);
    delta(rows[3], cursor, []);
  }
  expect(await log()).toHaveLength(7);
  const saved = await db
    .select()
    .from(helpRequests)
    .where(eq(helpRequests.lessonId, lessonId))
    .orderBy(asc(helpRequests.raisedAt));
  expect(saved.map((h) => [h.id, h.clearedBy, h.clearReason, h.clearedAt?.toISOString() ?? null])).toEqual([
    ...hands.map((h, i) => [h.id, ownerId, 'teacher', cleared[i]]),
    [fresh.id, null, null, null],
  ]);
});
