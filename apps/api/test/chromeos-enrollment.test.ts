import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { auditEvents, chromeosEnrollmentTokens, devices } from '../src/db/schema.ts';
import { AuditWriter } from '../src/modules/audit/audit.writer.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { type DeviceKey, deviceRequest, makeDeviceKey } from './support/device.ts';
import { loginAs } from './support/login.ts';
import { seedOrg, seedRoom, seedUser } from './support/seed.ts';

let now = 1_800_000_000_000;
let app: TestApp;
let orgId: string;
let siteId: string;
let otherSiteId: string;
let roomId: string;
let admin: string;

const report = {
  protocolVersion: 1,
  os: 'chromeos',
  architecture: 'x64',
  desktopSession: 'none',
  capabilities: { 'screen.view': { state: 'unsupported', reason: 'chromeos' } },
};

beforeAll(async () => {
  app = await startTestApp({ now: () => now });
});
beforeEach(async () => {
  now += 61_000; // claim IP oynasi har testda yangidan
  await app.db.reset();
  ({ orgId, siteId, otherSiteId } = await seedOrg(app.db.db));
  roomId = await seedRoom(app.db.db, orgId, siteId, '101');
  await seedUser(app.db.db, orgId, 'admin1', [{ role: 'school_admin', siteId: null }]);
  admin = await loginAs(app, 'admin1');
});
afterAll(async () => {
  await app?.close();
});

async function createToken(body: Record<string, unknown> = { siteId, roomId, expiresInDays: 30 }, cookie = admin) {
  const res = await app.request('POST', '/api/v1/enrollments/chromeos', { body, cookie });
  expect(res.status).toBe(201);
  return res.json as { id: string; token: string; expiresAt: string };
}

function claim(token: string, key: DeviceKey = makeDeviceKey(), extra: Record<string, unknown> = {}) {
  return app.request('POST', '/api/v1/enrollments/claim', {
    origin: null,
    body: {
      token,
      publicKey: key.publicKey,
      proof: key.sign(`NSCLAIM1\n${token}\n${key.publicKey}`),
      hostname: 'chromebook-1',
      capabilities: report,
      platform: 'chromeos',
      machineId: 'dir-device-1',
      ...extra,
    },
  });
}

const heartbeat = (key: DeviceKey, deviceId: string) => {
  now += 1000;
  return deviceRequest(app, key, deviceId, 'POST', '/api/v1/device/heartbeat', {}, now);
};

describe('ChromeOS enrollment tokens', () => {
  test('IT admin creates a multi-use ChromeOS token shown once', async () => {
    await seedUser(app.db.db, orgId, 'it1', [{ role: 'it_support', siteId }]);
    const it = await loginAs(app, 'it1');
    const created = await createToken({ siteId, expiresInDays: 365 }, it);
    expect(created.token).toMatch(/^nsk_[A-Za-z0-9_-]{43}$/);
    expect(new Date(created.expiresAt).getTime()).toBe(now + 365 * 86_400_000);
    const list = await app.request('GET', `/api/v1/sites/${siteId}/enrollments/chromeos`, { cookie: it });
    expect(list.status).toBe(200);
    expect(list.json.tokens).toHaveLength(1);
    expect(list.json.tokens[0]).toMatchObject({ id: created.id, status: 'active', roomId: null, maxDevices: null });
    expect(JSON.stringify(list.json)).not.toContain(created.token);
    const [row] = await app.db.db.select().from(chromeosEnrollmentTokens);
    expect(Buffer.from(row?.tokenHash ?? []).equals(createHash('sha256').update(created.token).digest())).toBe(true);
    const audits = await app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'chromeos_token.create'));
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain(created.token);
    // Muddat 1..365 kun, qurilma chegarasi 1..5000.
    for (const extra of [{ expiresInDays: 0 }, { expiresInDays: 366 }, { maxDevices: 0 }, { maxDevices: 5001 }]) {
      const bad = await app.request('POST', '/api/v1/enrollments/chromeos', {
        body: { siteId, expiresInDays: 30, ...extra },
        cookie: admin,
      });
      expect(bad.status).toBe(400);
    }
  });

  test('the same token enrolls two different Chromebooks', async () => {
    const { token } = await createToken();
    const a = await claim(token, makeDeviceKey(), { machineId: 'dir-a' });
    const b = await claim(token, makeDeviceKey(), { machineId: 'dir-b', hostname: 'chromebook-2' });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(a.json).toMatchObject({ siteId, heartbeatIntervalSeconds: 10 });
    expect(a.json.deviceId).not.toBe(b.json.deviceId);
    const rows = await app.db.db.select().from(devices);
    expect(rows).toHaveLength(2);
    expect(rows.every((d) => d.roomId === roomId && d.siteId === siteId)).toBe(true);
    const list = await app.request('GET', `/api/v1/sites/${siteId}/enrollments/chromeos`, { cookie: admin });
    expect(list.json.tokens[0].status).toBe('active');
  });

  test('a second claim for the same machineId re-keys the device once it is no longer online', async () => {
    const { token } = await createToken();
    const oldKey = makeDeviceKey();
    const first = await claim(token, oldKey);
    expect((await heartbeat(oldKey, first.json.deviceId)).status).toBe(200);
    const newKey = makeDeviceKey();
    // Qurilma onlayn (30 s oynasi): token va machineId'ni bilgan boshqa birov kalitni tortib ololmaydi.
    now += 29_000;
    const busy = await claim(token, newKey, { hostname: 'chromebook-1b' });
    expect(busy.status).toBe(409);
    expect(busy.json.error).toMatchObject({ code: 'conflict', reason: 'device_active' });
    // O'sha kalitning qayta claim'i (javobi yo'qolgan) tortib olish emas.
    expect((await claim(token, oldKey)).json.deviceId).toBe(first.json.deviceId);
    now += 1_000;
    const second = await claim(token, newKey, { hostname: 'chromebook-1b' });
    expect(second.status).toBe(201);
    expect(second.json.deviceId).toBe(first.json.deviceId);
    expect(await app.db.db.select().from(devices)).toHaveLength(1);
    // Eski kalit imzosi 401; yangi kalit monoton hisoblagich qayta boshlangani uchun o'tadi.
    expect((await heartbeat(oldKey, first.json.deviceId)).status).toBe(401);
    expect((await heartbeat(newKey, first.json.deviceId)).status).toBe(200);
    const [rekeyed] = await app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'device.rekeyed'));
    expect(rekeyed).toMatchObject({ targetId: first.json.deviceId, siteId, result: 'succeeded' });
    expect(JSON.stringify(rekeyed)).not.toContain(newKey.publicKey);
  });

  test('a retired device stays retired for its key; a new profile enrolls a new device', async () => {
    const { token } = await createToken();
    const oldKey = makeDeviceKey();
    const first = await claim(token, oldKey);
    await app.db.db.update(devices).set({ retiredAt: new Date(now) });
    // O'sha profil (o'sha kalit) heartbeat'da 401 olib qayta claim qiladi: aniq, takrorlanmaydigan rad.
    expect((await heartbeat(oldKey, first.json.deviceId)).status).toBe(401);
    const again = await claim(token, oldKey);
    expect(again.status).toBe(409);
    expect(again.json.error).toMatchObject({ code: 'conflict', reason: 'device_retired' });
    expect(await app.db.db.select().from(devices)).toHaveLength(1);
    const second = await claim(token);
    expect(second.status).toBe(201);
    expect(second.json.deviceId).not.toBe(first.json.deviceId);
  });

  test('maxDevices caps new devices of the token, re-keys and retired devices do not count', async () => {
    const created = await createToken({ siteId, expiresInDays: 30, maxDevices: 2 });
    expect(created).toMatchObject({ maxDevices: 2 });
    const a = await claim(created.token, makeDeviceKey(), { machineId: 'dir-a' });
    expect((await claim(created.token, makeDeviceKey(), { machineId: 'dir-b' })).status).toBe(201);
    const full = await claim(created.token, makeDeviceKey(), { machineId: 'dir-c' });
    expect(full.status).toBe(409);
    expect(full.json.error).toMatchObject({ code: 'conflict', reason: 'token_device_limit' });
    // Re-key yangi qurilma emas: chegarada ham o'tadi.
    const rekeyed = await claim(created.token, makeDeviceKey(), { machineId: 'dir-a' });
    expect(rekeyed.status).toBe(201);
    expect(rekeyed.json.deviceId).toBe(a.json.deviceId);
    // Hisobdan chiqarilgan qurilma joyni bo'shatadi.
    await app.db.db
      .update(devices)
      .set({ retiredAt: new Date(now) })
      .where(eq(devices.id, a.json.deviceId));
    expect((await claim(created.token, makeDeviceKey(), { machineId: 'dir-c' })).status).toBe(201);
    // Chegara faqat shu tokenga: boshqa (cheklanmagan) token yangi qurilma qo'sha oladi.
    const other = await createToken();
    expect((await claim(other.token, makeDeviceKey(), { machineId: 'dir-d' })).status).toBe(201);
  });

  test('a ChromeOS claim must report os chromeos', async () => {
    const { token } = await createToken();
    const res = await claim(token, makeDeviceKey(), { capabilities: { ...report, os: 'windows' } });
    expect(res.status).toBe(400);
    expect(await app.db.db.select().from(devices)).toHaveLength(0);
  });

  test('claim without machineId, with a revoked or expired token is rejected', async () => {
    const { token, id } = await createToken();
    const noMachine = await claim(token, makeDeviceKey(), { machineId: undefined });
    expect(noMachine.status).toBe(400);
    const emptyMachine = await claim(token, makeDeviceKey(), { machineId: '' });
    expect(emptyMachine.status).toBe(400);
    expect(await app.db.db.select().from(devices)).toHaveLength(0);

    const revoke = await app.request('POST', `/api/v1/enrollments/chromeos/${id}/revoke`, { cookie: admin });
    expect(revoke.status).toBe(204);
    expect((await claim(token)).status).toBe(401);
    const list = await app.request('GET', `/api/v1/sites/${siteId}/enrollments/chromeos`, { cookie: admin });
    expect(list.json.tokens[0].status).toBe('revoked');

    const fresh = await createToken({ siteId, expiresInDays: 1 });
    now += 86_400_000 + 1;
    expect((await claim(fresh.token)).status).toBe(401);
    expect(await app.db.db.select().from(devices)).toHaveLength(0);
  });

  test('a ChromeOS token cannot enroll a Windows companion and vice versa', async () => {
    const chromeos = await createToken();
    // platform'siz (Windows) claim ChromeOS tokenini qabul qilmaydi.
    const win = await claim(chromeos.token, makeDeviceKey(), { platform: undefined, machineId: undefined });
    expect(win.status).toBe(401);
    // machineId platform'siz yuborilmaydi.
    expect((await claim(chromeos.token, makeDeviceKey(), { platform: undefined })).status).toBe(400);
    const oneTime = await app.request('POST', '/api/v1/enrollments', { body: { siteId }, cookie: admin });
    expect(oneTime.status).toBe(201);
    const crossed = await claim(oneTime.json.token as string);
    expect(crossed.status).toBe(401);
    expect(await app.db.db.select().from(devices)).toHaveLength(0);
    // Bir martalik token hanuz yaroqli: Windows claim o'tadi.
    const ok = await claim(oneTime.json.token as string, makeDeviceKey(), {
      platform: undefined,
      machineId: undefined,
    });
    expect(ok.status).toBe(201);
  });

  test('a token from another site never reaches this site', async () => {
    const other = await createToken({ siteId: otherSiteId, expiresInDays: 30 });
    const res = await claim(other.token);
    expect(res.json.siteId).toBe(otherSiteId);
    // Shu machineId boshqa site'da — alohida qurilma.
    const mine = await createToken();
    const again = await claim(mine.token);
    expect(again.json.deviceId).not.toBe(res.json.deviceId);
    expect(await app.db.db.select().from(devices)).toHaveLength(2);
  });

  test('teacher cannot create ChromeOS tokens', async () => {
    await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }]);
    const teacher = await loginAs(app, 'teacher1');
    const res = await app.request('POST', '/api/v1/enrollments/chromeos', {
      body: { siteId, expiresInDays: 7 },
      cookie: teacher,
    });
    expect(res.status).toBe(403);
    expect(res.json.error.code).toBe('scope_denied');
    const list = await app.request('GET', `/api/v1/sites/${siteId}/enrollments/chromeos`, { cookie: teacher });
    expect(list.status).toBe(403);
  });
});

// Windows xona tokeni: shu `nsk_` mexanizmi, lekin `platform: windows` — mavjud qurilmani HECH QACHON qayta kalitlamaydi.
describe('Windows room tokens', () => {
  const winReport = { ...report, os: 'windows', desktopSession: 'windows' };

  async function createWinToken(extra: Record<string, unknown> = {}) {
    const res = await app.request('POST', '/api/v1/enrollments/chromeos', {
      body: { siteId, roomId, expiresInDays: 30, platform: 'windows', ...extra },
      cookie: admin,
    });
    expect(res.status).toBe(201);
    return res.json as { id: string; token: string; platform: string };
  }

  function winClaim(token: string, key: DeviceKey = makeDeviceKey(), extra: Record<string, unknown> = {}) {
    const helper = makeDeviceKey();
    return app.request('POST', '/api/v1/enrollments/claim', {
      origin: null,
      body: {
        token,
        publicKey: key.publicKey,
        proof: key.sign(`NSCLAIM1\n${token}\n${key.publicKey}`),
        hostname: 'pc-01.school.lan',
        capabilities: winReport,
        platform: 'windows',
        machineId: 'guid-1',
        helperPublicKey: helper.publicKey,
        helperProof: helper.sign(`NSCLAIM1\n${token}\n${helper.publicKey}`),
        ...extra,
      },
    });
  }

  test('a windows token enrolls PCs into its room, with machineId and helper key, and is not consumed', async () => {
    const created = await createWinToken();
    expect(created.platform).toBe('windows');
    const a = await winClaim(created.token, makeDeviceKey(), { machineId: 'guid-a' });
    const b = await winClaim(created.token, makeDeviceKey(), { machineId: 'guid-b', hostname: 'pc-02.school.lan' });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(a.json.deviceId).not.toBe(b.json.deviceId);
    const rows = await app.db.db.select().from(devices);
    expect(rows).toHaveLength(2);
    for (const d of rows) {
      expect(d).toMatchObject({ roomId, siteId, chromeosTokenId: created.id });
      expect(d.helperPublicKey).toEqual(expect.any(String));
    }
    expect(rows.map((d) => d.machineId).sort()).toEqual(['guid-a', 'guid-b']);
    const list = await app.request('GET', `/api/v1/sites/${siteId}/enrollments/chromeos`, { cookie: admin });
    expect(list.json.tokens[0]).toMatchObject({ platform: 'windows', status: 'active' });
    const audits = await app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'device.claim'));
    expect(audits).toHaveLength(2);
    // Token id'si `enrollmentRef`da (AuditWriter `token` so'zli kalitlarni tashlaydi).
    expect(audits[0]?.details).toMatchObject({ via: 'room_token', enrollmentRef: created.id });
  });

  test('an active device with the same machineId is never re-keyed', async () => {
    const created = await createWinToken();
    const oldKey = makeDeviceKey();
    const first = await winClaim(created.token, oldKey);
    expect(first.status).toBe(201);
    const [before] = await app.db.db.select().from(devices);
    const again = await winClaim(created.token, makeDeviceKey());
    expect(again.status).toBe(409);
    expect(again.json.error).toMatchObject({ code: 'conflict', reason: 'already_enrolled' });
    const rows = await app.db.db.select().from(devices);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.keyFingerprint).toBe(before?.keyFingerprint);
    expect(Buffer.from(rows[0]?.publicKey ?? []).equals(Buffer.from(before?.publicKey ?? []))).toBe(true);
    expect(rows[0]?.helperPublicKey).toBe(before?.helperPublicKey);
  });

  // Hub claim'ni yozib bo'ldi, javob esa yo'lda yo'qoldi: PC o'sha token va kalitlar bilan qayta uradi.
  test('an exact replay returns the same device and counts once, even on a full token', async () => {
    const { token } = await createWinToken({ maxDevices: 1 });
    const [key, helper] = [makeDeviceKey(), makeDeviceKey()];
    const keys = {
      helperPublicKey: helper.publicKey,
      helperProof: helper.sign(`NSCLAIM1\n${token}\n${helper.publicKey}`),
    };
    const first = await winClaim(token, key, keys);
    expect(first.status).toBe(201);
    const [before] = await app.db.db.select().from(devices);
    const again = await winClaim(token, key, { ...keys, hostname: 'boshqa-nom' });
    expect(again.status).toBe(201);
    expect(again.json).toEqual(first.json);
    expect(await app.db.db.select().from(devices)).toEqual([before]);
    expect(await app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'device.claim'))).toHaveLength(1);
  });

  test('a replay with another key, helper key, machineId or token is refused as before', async () => {
    const created = await createWinToken();
    const [key, helper] = [makeDeviceKey(), makeDeviceKey()];
    const keys = (token: string, h = helper) => ({
      helperPublicKey: h.publicKey,
      helperProof: h.sign(`NSCLAIM1\n${token}\n${h.publicKey}`),
    });
    expect((await winClaim(created.token, key, keys(created.token))).status).toBe(201);
    const [before] = await app.db.db.select().from(devices);
    const other = await createWinToken();
    const { token } = created;
    for (const [res, reason] of [
      [await winClaim(token, makeDeviceKey(), keys(token)), 'already_enrolled'],
      [await winClaim(token, key, keys(token, makeDeviceKey())), 'already_enrolled'],
      [await winClaim(token, key, { helperPublicKey: undefined, helperProof: undefined }), 'already_enrolled'],
      [await winClaim(other.token, key, keys(other.token)), 'already_enrolled'],
      [await winClaim(token, key, { ...keys(token), machineId: 'guid-2' }), undefined],
    ] as const) {
      expect(res.status).toBe(409);
      expect(res.json.error.reason).toBe(reason);
    }
    // Bekor qilingan token bilan aynan takror ham o'tmaydi.
    expect(
      (await app.request('POST', `/api/v1/enrollments/chromeos/${created.id}/revoke`, { cookie: admin })).status,
    ).toBe(204);
    expect((await winClaim(token, key, keys(token))).status).toBe(401);
    expect(await app.db.db.select().from(devices)).toEqual([before]);
  });

  test('a retired device does not come back with its old keys', async () => {
    const { token } = await createWinToken();
    const key = makeDeviceKey();
    expect((await winClaim(token, key)).status).toBe(201);
    await app.db.db.update(devices).set({ retiredAt: new Date(now) });
    expect((await winClaim(token, key)).status).toBe(409);
    expect(await app.db.db.select().from(devices)).toHaveLength(1);
  });

  test('refused windows room claims write one failed device.claim audit row with the reason, never the token', async () => {
    const created = await createWinToken({ maxDevices: 1 });
    expect((await winClaim(created.token, makeDeviceKey(), { machineId: 'guid-a' })).status).toBe(201);
    const claimAudits = () =>
      app.db.db.select().from(auditEvents).where(eq(auditEvents.action, 'device.claim')).orderBy(auditEvents.at);
    expect(await claimAudits()).toHaveLength(1);

    expect((await winClaim(created.token, makeDeviceKey(), { machineId: 'guid-a' })).json.error.reason).toBe(
      'already_enrolled',
    );
    expect((await winClaim(created.token, makeDeviceKey(), { machineId: 'guid-b' })).json.error.reason).toBe(
      'token_device_limit',
    );
    const [, enrolled, full] = await claimAudits();
    for (const [row, reason] of [
      [enrolled, 'already_enrolled'],
      [full, 'token_device_limit'],
    ] as const) {
      expect(row).toMatchObject({
        organizationId: orgId,
        siteId,
        actorUserId: null,
        result: 'failed',
        targetType: 'enrollment',
        targetId: created.id,
        details: { via: 'room_token', reason },
      });
    }
    expect(JSON.stringify(await claimAudits())).not.toContain(created.token);
    expect(await app.db.db.select().from(devices)).toHaveLength(1);
  });

  test('a failing audit write still answers the original 409 refusal', async () => {
    const created = await createWinToken();
    expect((await winClaim(created.token, makeDeviceKey(), { machineId: 'guid-a' })).status).toBe(201);
    const spy = vi.spyOn(app.get<AuditWriter>(AuditWriter), 'write').mockRejectedValueOnce(new Error('audit down'));
    const again = await winClaim(created.token, makeDeviceKey(), { machineId: 'guid-a' });
    spy.mockRestore();
    expect(again.status).toBe(409);
    expect(again.json.error).toMatchObject({ code: 'conflict', reason: 'already_enrolled' });
    expect(await app.db.db.select().from(auditEvents).where(eq(auditEvents.result, 'failed'))).toHaveLength(0);
  });

  test('a retired device with the same machineId lets a new device enroll', async () => {
    const created = await createWinToken();
    const first = await winClaim(created.token);
    await app.db.db.update(devices).set({ retiredAt: new Date(now) });
    const second = await winClaim(created.token);
    expect(second.status).toBe(201);
    expect(second.json.deviceId).not.toBe(first.json.deviceId);
    expect(await app.db.db.select().from(devices)).toHaveLength(2);
  });

  test('maxDevices, expiry and revocation reject windows claims', async () => {
    const capped = await createWinToken({ maxDevices: 1 });
    expect((await winClaim(capped.token, makeDeviceKey(), { machineId: 'guid-a' })).status).toBe(201);
    const full = await winClaim(capped.token, makeDeviceKey(), { machineId: 'guid-b' });
    expect(full.status).toBe(409);
    expect(full.json.error).toMatchObject({ code: 'conflict', reason: 'token_device_limit' });

    const revoked = await createWinToken();
    expect(
      (await app.request('POST', `/api/v1/enrollments/chromeos/${revoked.id}/revoke`, { cookie: admin })).status,
    ).toBe(204);
    expect((await winClaim(revoked.token, makeDeviceKey(), { machineId: 'guid-c' })).status).toBe(401);

    const short = await createWinToken({ expiresInDays: 1 });
    now += 86_400_000 + 1;
    expect((await winClaim(short.token, makeDeviceKey(), { machineId: 'guid-d' })).status).toBe(401);
    expect(await app.db.db.select().from(devices)).toHaveLength(1);
  });

  test('a ChromeOS token cannot re-key a Windows device by sending its machineId', async () => {
    const win = await createWinToken();
    expect((await winClaim(win.token, makeDeviceKey(), { machineId: 'guid-x' })).status).toBe(201);
    const [before] = await app.db.db.select().from(devices);
    const chromeos = await createToken();
    const res = await claim(chromeos.token, makeDeviceKey(), { machineId: 'guid-x' });
    expect(res.status).toBe(409);
    expect(res.json.error).toMatchObject({ code: 'conflict', reason: 'already_enrolled' });
    const rows = await app.db.db.select().from(devices);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.keyFingerprint).toBe(before?.keyFingerprint);
    expect(Buffer.from(rows[0]?.publicKey ?? []).equals(Buffer.from(before?.publicKey ?? []))).toBe(true);
  });

  test('a windows token on a plain claim is 401; an invalid helper proof creates no device', async () => {
    const win = await createWinToken();
    const plain = await winClaim(win.token, makeDeviceKey(), {
      platform: undefined,
      machineId: undefined,
      capabilities: winReport,
    });
    expect(plain.status).toBe(401);
    const other = makeDeviceKey();
    const bad = await winClaim(win.token, makeDeviceKey(), {
      helperPublicKey: other.publicKey,
      helperProof: other.sign(`NSCLAIM1\nother\n${other.publicKey}`),
    });
    expect(bad.status).toBe(400);
    expect(await app.db.db.select().from(devices)).toHaveLength(0);
    // Rad etilgan helper claim'i token egasi site'ga yoziladi.
    const failed = await app.db.db.select().from(auditEvents).where(eq(auditEvents.result, 'failed'));
    expect(failed.some((a) => a.siteId === siteId)).toBe(true);
  });

  test('windows and chromeos tokens do not mix', async () => {
    const win = await createWinToken();
    const chromeos = await createToken();
    // windows token + ChromeOS claim, chromeos token + Windows claim: ikkalasi ham rad.
    expect((await claim(win.token)).status).toBe(401);
    expect((await winClaim(chromeos.token)).status).toBe(401);
    expect(await app.db.db.select().from(devices)).toHaveLength(0);
    // Ikkalasi o'z platformasida ishlaydi.
    expect((await winClaim(win.token)).status).toBe(201);
    expect((await claim(chromeos.token)).status).toBe(201);
  });
});
