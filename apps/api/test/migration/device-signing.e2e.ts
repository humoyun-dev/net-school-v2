import { commandSchema, heartbeatResponseSchema } from '@netschool/contracts';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { devices } from '../../src/db/schema.ts';
import { startTestApp, type TestApp } from '../support/app.ts';
import { deviceRequest, seedDevice } from '../support/device.ts';
import { issueCommand, startLesson } from '../support/lesson.ts';
import { deviceHost, type HostKey, hostRequest, makeHostKey, writeProfile } from './device-host.ts';
import { binary, classroom, migration, receiptPath } from './go-message-fixture.ts';

const heartbeat = '/api/v1/device/heartbeat';

async function lastSigned(app: Pick<TestApp, 'db'>, id: string): Promise<number> {
  const [row] = await app.db.db.select({ ts: devices.lastSignedTs }).from(devices).where(eq(devices.id, id));
  if (row?.ts == null) throw new Error('last_signed_ts yozilmagan');
  return row.ts;
}

test.skipIf(!deviceHost)('.NET signs a heartbeat the Nest hub accepts and refuses a replayed timestamp', async () => {
  const app = await startTestApp();
  try {
    const { orgId, siteId, room } = await classroom(app);
    const key = makeHostKey();
    const id = await seedDevice(app.db.db, orgId, siteId, key.publicKey, { roomId: room });
    const profile = await writeProfile(app, { id, siteId, key });

    const before = Date.now();
    const reply = await hostRequest(profile, 'POST', heartbeat, {});
    expect(reply.http).toBe(200);
    expect(heartbeatResponseSchema.parse(reply.body).heartbeatIntervalSeconds).toBe(10);

    // Hub .NET timestamp'ini yozib oldi: o'sha timestamp bilan qayta yuborilgan so'rov rad etiladi.
    const used = await lastSigned(app, id);
    expect(used).toBeGreaterThanOrEqual(before - 1000);
    expect(used).toBeLessThanOrEqual(Date.now() + 1000);
    expect((await deviceRequest(app, key, id, 'POST', heartbeat, {}, used)).status).toBe(401);
    expect((await deviceRequest(app, key, id, 'POST', heartbeat, {}, used + 1)).status).toBe(200);

    // Boshqa qurilma kaliti bilan yozilgan profil rad etiladi (imzo ma'lumotlar bazasidagi kalitga mos kelmaydi).
    const stranger: HostKey = makeHostKey();
    const rejected = await hostRequest(await writeProfile(app, { id, siteId, key: stranger }), 'POST', heartbeat, {});
    expect(rejected.http).toBe(401);
    expect(rejected.body.error.code).toBe('unauthenticated');
  } finally {
    await app.close();
  }
});

migration.skipIf(!binary || !deviceHost)(
  'Go hub accepts a .NET receipt signature and refuses a replayed timestamp',
  async ({ hub: { nest, go } }) => {
    const { orgId, siteId, room, teacher } = await classroom(nest);
    const key = makeHostKey();
    const id = await seedDevice(nest.db.db, orgId, siteId, key.publicKey, { roomId: room });
    const nestProfile = await writeProfile(nest, { id, siteId, key });
    const goProfile = await writeProfile(go, { id, siteId, key });
    expect((await hostRequest(nestProfile, 'POST', heartbeat, {})).http).toBe(200);
    // Xabar buyrug'i qabul qilinishi uchun qurilma imkoniyatni .NET imzosi bilan (PUT, tanali) e'lon qiladi.
    const report = {
      protocolVersion: 1,
      os: 'windows',
      architecture: 'x64',
      desktopSession: 'windows',
      capabilities: { 'classroom.message': { state: 'available' } },
    };
    expect((await hostRequest(nestProfile, 'PUT', '/api/v1/device/capabilities', report)).http).toBe(204);

    const lesson = await startLesson(nest, teacher, room);
    expect(lesson.status).toBe(201);
    const issued = await issueCommand(nest, teacher, lesson.json.id, {
      type: 'message.show',
      payload: { text: 'Dars boshlandi.' },
      targetDeviceIds: [id],
    });
    expect(issued.status).toBe(202);
    const { id: commandId } = commandSchema.parse(issued.json);

    // Buyruq Nest'dan .NET orqali olinadi, kvitansiya Go'ga .NET imzosi bilan boradi.
    const pull = await hostRequest(nestProfile, 'GET', '/api/v1/device/commands?wait=0');
    expect(pull.http).toBe(200);
    expect(pull.body.commands.map((c: { commandId: string }) => c.commandId)).toContain(commandId);

    const ack = { status: 'acknowledged' };
    const receipt = await hostRequest(goProfile, 'POST', receiptPath(commandId), ack);
    expect(receipt.http).toBe(204);

    const used = await lastSigned(nest, id);
    expect((await deviceRequest(go, key, id, 'POST', receiptPath(commandId), ack, used)).status).toBe(401);
    expect((await deviceRequest(go, key, id, 'POST', receiptPath(commandId), ack, used + 1)).status).toBe(204);
  },
);
