import { createPrivateKey, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { commandTargets } from '../../api/src/db/schema.ts';
import { startTestApp, type TestApp } from '../../api/test/support/app.ts';
import { setCapabilities, setHeartbeat } from '../../api/test/support/caps.ts';
import { seedDevice } from '../../api/test/support/device.ts';
import { startLesson } from '../../api/test/support/lesson.ts';
import { loginAs } from '../../api/test/support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../../api/test/support/seed.ts';
import { StateCache } from '../src/core/cache.ts';
import { createClock } from '../src/core/clock.ts';
import { CommandProcessor } from '../src/core/commands.ts';
import { LessonFiles, safeName } from '../src/core/files.ts';
import { HubClient, HubError } from '../src/core/hub-client.ts';
import { generateDeviceKey, RequestSigner } from '../src/core/identity.ts';
import { OverlayController } from '../src/core/overlay.ts';

const temp = (name: string) => mkdtempSync(join(tmpdir(), name));

describe('file names from the hub', () => {
  test.each([
    ['Vazifa 1.docx', 'Vazifa 1.docx'],
    ['..\\..\\Windows\\evil.exe', '.._.._Windows_evil.exe'],
    ['../../etc/passwd', '.._.._etc_passwd'],
    ['a:b*c?d"e<f>g|h.txt', 'a_b_c_d_e_f_g_h.txt'],
    ['con', '_con'],
    ['LPT1.txt', '_LPT1.txt'],
    ['report. . .', 'report'],
    ['..', 'fayl'],
    ['   ', 'fayl'],
  ])('%j becomes %j', (name, expected) => {
    expect(safeName(name)).toBe(expected);
  });

  test('a very long name keeps its extension', () => {
    const out = safeName(`${'a'.repeat(300)}.pptx`);
    expect(out.length).toBeLessThanOrEqual(150);
    expect(out.endsWith('.pptx')).toBe(true);
  });
});

describe('with a hub', () => {
  let app: TestApp;
  let teacher: string;
  let roomId: string;
  let lessonId: string;
  let files: LessonFiles;
  let hub: HubClient;
  // Qayta yetkazish daqiqadan keyin: hub soati testda suriladi.
  let skew = 0;
  let signer: RequestSigner;
  const folder = join(temp('ns-companion-'), 'NetSchool');

  beforeAll(async () => {
    app = await startTestApp({
      now: () => Date.now() + skew,
      files: { dir: temp('ns-hub-files-'), maxBytes: 5_000_000, quotaBytes: 50_000_000, retentionDays: 30 },
    });
    const { orgId, siteId } = await seedOrg(app.db.db);
    roomId = await seedRoom(app.db.db, orgId, siteId, '101');
    await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
    teacher = await loginAs(app, 'teacher1');
    const key = generateDeviceKey();
    const deviceId = await seedDevice(app.db.db, orgId, siteId, key.publicKey, { roomId });
    await setCapabilities(app.db.db, orgId, deviceId, { 'classroom.files': { state: 'available' } });
    await setHeartbeat(app.db.db, deviceId, Date.now());
    lessonId = (await startLesson(app, teacher, roomId)).json.id;
    signer = new RequestSigner({ deviceId, publicKey: key.publicKey, privateKey: createPrivateKey(key.privateKeyPem) });
    hub = new HubClient({ origin: app.origin, ca: app.ca, signer });
    files = new LessonFiles({ hub, folder });
  });
  afterAll(async () => {
    hub?.close();
    await app?.close();
  });

  const share = async (body: Buffer, name: string) => {
    const res = await app.request('POST', `/api/v1/lessons/${lessonId}/files?name=${encodeURIComponent(name)}`, {
      cookie: teacher,
      raw: body,
    });
    expect(res.status).toBe(201);
    return res.json as { id: string };
  };

  test('a shared file is saved and never overwrites an existing one', async () => {
    const body = randomBytes(300_000);
    const { id } = await share(body, 'Vazifa.zip');
    const payload = { fileId: id, name: 'Vazifa.zip', size: body.length, sha256: await sha(body) };
    expect(await files.receive(payload)).toBe('Vazifa.zip');
    expect(readFileSync(join(folder, 'Vazifa.zip')).equals(body)).toBe(true);
    writeFileSync(join(folder, 'Vazifa.zip'), "o'quvchining ishi");
    expect(await files.receive(payload)).toBe('Vazifa (2).zip');
    expect(readFileSync(join(folder, 'Vazifa.zip'), 'utf8')).toBe("o'quvchining ishi");
    expect(readdirSync(folder).sort()).toEqual(['Vazifa (2).zip', 'Vazifa.zip']);
  });

  test('a file with the wrong checksum is not kept', async () => {
    const body = randomBytes(1000);
    const { id } = await share(body, 'x.bin');
    const before = readdirSync(folder);
    await expect(
      files.receive({ fileId: id, name: 'x.bin', size: body.length, sha256: '0'.repeat(64) }),
    ).rejects.toThrow();
    expect(readdirSync(folder)).toEqual(before);
  });

  // Uchdan-uchgacha: birinchi yuklash uzildi → hub bir daqiqadan keyin qayta beradi → fayl tushadi, natija
  // `succeeded`.
  test('a delivery interrupted by the network arrives on redelivery', async () => {
    let fail = true;
    const flaky = {
      receive: async (payload: unknown) => {
        if (!fail) return files.receive(payload);
        fail = false;
        throw new HubError('network', 'down');
      },
    };
    const cache = StateCache.open(':memory:');
    const clock = createClock({ perfNowMs: () => 0, uptimeSeconds: () => 1, wallMs: Date.now });
    const saved: string[] = [];
    const processor = new CommandProcessor({
      hub,
      cache,
      overlay: new OverlayController(clock, cache, () => {}),
      ui: { showMessage: () => {}, showFile: (name) => saved.push(name) },
      files: flaky,
    });
    const pull = async () =>
      (await hub.json('GET', '/api/v1/device/commands?wait=0', undefined, z.object({ commands: z.array(z.unknown()) })))
        .commands;
    const body = randomBytes(5000);
    await share(body, 'qayta.bin');
    // Oldingi testlarning buyruqlari ham navbatda: faqat shu faylnikini olamiz.
    const mine = async () =>
      (await pull()).filter((c) => (c as { payload: { name?: string } }).payload.name === 'qayta.bin');
    await processor.handleBatch(await mine());
    await new Promise((r) => setTimeout(r, 100));
    expect(saved).toEqual([]);
    skew += 61_000;
    signer.syncClock(Date.now() + skew);
    await processor.handleBatch(await mine());
    await expect.poll(() => saved).toEqual(['qayta.bin']);
    expect(readFileSync(join(folder, 'qayta.bin')).equals(body)).toBe(true);
    await expect
      .poll(async () => (await app.db.db.select().from(commandTargets)).map((t) => t.status))
      .toContain('succeeded');
  });

  test('the student can keep or discard an interrupted declaration and later start again', async () => {
    const path = join(temp('ns-work-'), 'chala.txt');
    writeFileSync(path, randomBytes(123));
    const choice = vi
      .fn<() => Promise<'retry' | 'discard' | 'keep'>>()
      .mockResolvedValueOnce('keep')
      .mockResolvedValueOnce('discard');
    const upload = vi.spyOn(hub, 'upload').mockRejectedValueOnce(new HubError('network', 'disconnected'));
    try {
      await expect(files.submit(lessonId, path, choice)).rejects.toMatchObject({ kind: 'network' });
      expect(await files.submit(lessonId, path, choice)).toBe(false);
      expect(await files.submit(lessonId, path, choice)).toBe(false);
      expect(upload).toHaveBeenCalledTimes(1);
      expect(await files.submit(lessonId, path, choice)).toBe(true);
      expect(upload).toHaveBeenCalledTimes(2);
      expect(upload.mock.calls[1]?.[0]).not.toBe(upload.mock.calls[0]?.[0]);
      expect(choice).toHaveBeenCalledTimes(2);
    } finally {
      upload.mockRestore();
    }
  });

  test('submitted work reaches the teacher', async () => {
    const path = join(temp('ns-work-'), 'Mening ishim.txt');
    const body = randomBytes(200_000);
    writeFileSync(path, body);
    await files.submit(lessonId, path, async () => 'retry');
    const list = await app.request('GET', `/api/v1/rooms/${roomId}/lesson-files`, { cookie: teacher });
    const sent = list.json.files.find(
      (f: { kind: string; name: string }) => f.kind === 'submission' && f.name === 'Mening ishim.txt',
    );
    expect(sent).toMatchObject({ name: 'Mening ishim.txt', size: body.length });
    const got = await app.request('GET', `/api/v1/lesson-files/${sent.id}/content`, { cookie: teacher });
    expect(got.bytes.equals(body)).toBe(true);
  });
});

async function sha(body: Buffer): Promise<string> {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(body).digest('hex');
}
