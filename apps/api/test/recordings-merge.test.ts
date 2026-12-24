import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { auditEvents, lessonRecordings } from '../src/db/schema.ts';
import { MergeCache } from '../src/modules/recordings/merge-cache.ts';
import { RecordingsService } from '../src/modules/recordings/recordings.service.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { makeDeviceKey, seedDevice } from './support/device.ts';
import { loginAs } from './support/login.ts';
import { seedOrg, seedRoom, seedUser } from './support/seed.ts';

const root = mkdtempSync(join(tmpdir(), 'ns-merge-test-'));
const dir = join(root, 'archive');
const cacheDir = join(root, 'cache');
const bin = join(root, 'bin');
const runs = join(root, 'runs');
const hold = join(root, 'hold');
const realPath = process.env.PATH;
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

// Soxta ffmpeg: har ishga tushishni (chiqish fayli paydo bo'lgach) qayd qiladi, `hold` fayli turganda kutadi va bo'laklarni oddiy ulab yozadi.
// `BROKEN` bo'lagi bo'lsa haqiqiysidek xato bilan tugaydi.
const FAKE = `#!/bin/sh
args="$*"
while [ $# -gt 1 ]; do [ "$1" = -i ] && list=$2; shift; done
echo partial > "$1"
echo "$args" >> '${runs}'
while [ -e '${hold}' ]; do sleep 0.02; done
sed "s/^file '\\(.*\\)'$/\\1/" "$list" | while read -r piece; do cat "$piece"; done > "$1"
! grep -q BROKEN "$1"
`;

let now = 1_830_000_000_000;
let app: TestApp;
let orgId: string;
let siteId: string;
let pcId: string;
let admin: string;
let admin2: string;
let teacher: string;

beforeAll(async () => {
  mkdirSync(bin);
  writeFileSync(join(bin, 'ffmpeg'), FAKE);
  chmodSync(join(bin, 'ffmpeg'), 0o755);
  app = await startTestApp({
    now: () => now,
    recordings: { captureEnabled: true, dir, maxSegmentBytes: 5000, quotaBytes: 50_000, retentionDays: 7 },
  });
  app.get<RecordingsService>(RecordingsService).merged.dir = cacheDir;
});
beforeEach(async () => {
  process.env.PATH = `${bin}:${realPath}`;
  for (const path of [dir, runs, hold]) rmSync(path, { recursive: true, force: true });
  mkdirSync(dir);
  now += 3_600_000;
  await app.db.reset();
  ({ orgId, siteId } = await seedOrg(app.db.db));
  const roomId = await seedRoom(app.db.db, orgId, siteId, '101');
  await seedUser(app.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
  await seedUser(app.db.db, orgId, 'admin1', [{ role: 'school_admin', siteId }]);
  await seedUser(app.db.db, orgId, 'admin2', [{ role: 'school_admin', siteId }]);
  teacher = await loginAs(app, 'teacher1');
  admin = await loginAs(app, 'admin1');
  admin2 = await loginAs(app, 'admin2');
  pcId = await seedDevice(app.db.db, orgId, siteId, makeDeviceKey().publicKey, { roomId, hostname: 'pc-01' });
});
afterEach(() => {
  process.env.PATH = realPath;
});
afterAll(async () => {
  await app?.close();
  rmSync(root, { recursive: true, force: true });
});

const mp4 = (text: string) => Buffer.from(`\0\0\0\x18ftyp${text}`, 'latin1');
const webm = (text: string) => Buffer.from(`\x1a\x45\xdf\xa3${text}`, 'latin1');
// Tayyor darssiz bo'lak: qator va diskdagi bayt.
async function piece(seq: number, data: Buffer) {
  const id = randomUUID();
  await app.db.db.insert(lessonRecordings).values({
    id,
    organizationId: orgId,
    siteId,
    lessonId: null,
    deviceId: pcId,
    seq,
    startedAt: new Date(now + seq * 1000),
    durationMs: 1000,
    size: data.length,
    sha256: 'a'.repeat(64),
    status: 'ready',
    createdAt: new Date(now),
  });
  writeFileSync(join(dir, id), data);
  return id;
}
// `to` — oraliqdagi oxirgi `seq` (kirmaydi).
const video = (cookie: string, init: { headers?: Record<string, string>; signal?: AbortSignal } = {}, to = 100) =>
  app.request('GET', videoUrl(to), { cookie, ...init });
const videoUrl = (to = 100) =>
  `/api/v1/devices/${pcId}/recording.mp4?from=${new Date(now).toISOString()}&to=${new Date(now + to * 1000).toISOString()}`;
const started = () => (existsSync(runs) ? readFileSync(runs, 'utf8').trim().split('\n') : []);
// Tayyor video nomi — 64 belgili kalit; qolgani birlashtirishning vaqtinchalik fayli va ro'yxati.
const leftovers = () => readdirSync(cacheDir).filter((name) => !/^[0-9a-f]{64}$/.test(name));
const views = async () =>
  (await app.db.db.select().from(auditEvents)).filter((e) => e.action === 'recording.view' && e.result === 'succeeded');

describe('merged video of one computer', () => {
  test('is merged once and then answers full, range, unsatisfiable and HEAD requests from the same file', async () => {
    await piece(1, mp4('two'));
    await piece(0, mp4('one'));
    const whole = Buffer.concat([mp4('one'), mp4('two')]);
    const full = await video(admin);
    expect(full.status).toBe(200);
    expect(full.bytes).toEqual(whole);
    expect(full.headers.get('content-type')).toBe('video/mp4');
    expect(full.headers.get('content-disposition')).toBe("inline; filename*=UTF-8''pc-01.mp4");
    expect(full.headers.get('content-length')).toBe(String(whole.length));
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(full.headers.get('etag')).toMatch(/^"[0-9a-f]{64}"$/);
    expect(full.headers.get('cache-control')).toBeNull();

    const part = await video(admin, {
      headers: { range: 'bytes=4-7', 'if-range': full.headers.get('etag') ?? '' },
    });
    expect(part.status).toBe(206);
    expect(part.bytes.toString()).toBe('ftyp');
    expect(part.headers.get('content-range')).toBe(`bytes 4-7/${whole.length}`);
    expect(part.headers.get('etag')).toBe(full.headers.get('etag'));

    const beyond = await video(admin, { headers: { range: `bytes=${whole.length}-` } });
    expect(beyond.status).toBe(416);
    expect(beyond.headers.get('content-range')).toBe(`bytes */${whole.length}`);
    expect(beyond.bytes).toHaveLength(0);

    const head = await app.request('HEAD', videoUrl(), { cookie: admin });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe(String(whole.length));
    expect(head.bytes).toHaveLength(0);

    expect(started()).toHaveLength(1);
    expect(started()[0]).toContain('-c copy -movflags +faststart -f mp4');
  });

  test('is audited once per administrator, and the permission is checked on every request', async () => {
    await piece(0, mp4('one'));
    // Pleyer bir vaqtda bir necha so'rov ochadi.
    await Promise.all([video(admin), video(admin, { headers: { range: 'bytes=0-3' } })]);
    expect((await video(admin)).status).toBe(200);
    expect((await video(teacher)).status).toBe(403);
    expect(await views()).toHaveLength(1);
    expect((await video(admin2)).status).toBe(200);
    const rows = await views();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.actorUserId)).size).toBe(2);
    expect(rows[0]).toMatchObject({ targetType: 'device', targetId: pcId, details: { deviceId: pcId, segments: 1 } });
    expect(started()).toHaveLength(1);
  });

  test('a new piece in the range makes a new video', async () => {
    await piece(0, mp4('one'));
    const before = await video(admin);
    await piece(1, mp4('two'));
    const after = await video(admin);
    expect(after.bytes).toEqual(Buffer.concat([mp4('one'), mp4('two')]));
    expect(after.headers.get('etag')).not.toBe(before.headers.get('etag'));
  });

  test('WebM pieces stay WebM', async () => {
    await piece(0, webm('one'));
    await piece(1, webm('two'));
    const res = await video(admin);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('video/webm');
    expect(res.headers.get('content-disposition')).toBe("inline; filename*=UTF-8''pc-01.webm");
    expect(started()[0]).toContain('-c copy -fflags +bitexact -f webm');
    expect(started()[0]).not.toContain('faststart');
  });

  test('MP4 and WebM pieces in one range are refused without running ffmpeg', async () => {
    await piece(0, webm('one'));
    await piece(1, mp4('two'));
    const res = await video(admin);
    expect([res.status, res.json.error.code]).toEqual([409, 'capability_unavailable']);
    expect(started()).toEqual([]);
    expect(await views()).toEqual([]);
  });

  test('simultaneous requests run one merge at a time and share its result', async () => {
    await piece(0, mp4('one'));
    await piece(1, mp4('two'));
    await piece(2, webm('three'));
    writeFileSync(hold, '');
    const same = [video(admin, {}, 2), video(admin, {}, 2), video(admin2, {}, 2)];
    const other = video(admin, {}, 1);
    await vi.waitFor(() => expect(started()).toHaveLength(1));
    // Aralash oraliq navbat kutmasdan rad etiladi.
    expect((await video(admin)).status).toBe(409);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(started()).toHaveLength(1);
    rmSync(hold);
    expect((await Promise.all([...same, other])).map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(started()).toHaveLength(2);
  });

  test('leaving the page stops the merge, removes its file and frees the queue', async () => {
    await piece(0, mp4('one'));
    await piece(1, mp4('two'));
    writeFileSync(hold, '');
    const [running, waiting] = [new AbortController(), new AbortController()];
    const first = video(admin, { signal: running.signal }).catch(() => 'left');
    await vi.waitFor(() => expect(started()).toHaveLength(1));
    const second = video(admin, { signal: waiting.signal }, 1).catch(() => 'left');
    const third = video(admin2);
    waiting.abort();
    running.abort();
    expect(await Promise.all([first, second])).toEqual(['left', 'left']);
    // `hold` hali turibdi: navbat faqat birinchi ffmpeg to'xtatilgani uchun bo'shaydi.
    await vi.waitFor(() => expect(started()).toHaveLength(2));
    expect(leftovers()).toHaveLength(2);
    rmSync(hold);
    expect((await third).status).toBe(200);
    expect(started()).toHaveLength(2);
  });

  test('a failed merge is a 500, leaves nothing behind and is not remembered', async () => {
    const id = await piece(0, mp4('BROKEN'));
    const res = await video(admin);
    expect([res.status, res.json.error.code]).toEqual([500, 'internal']);
    expect(leftovers()).toEqual([]);
    expect(await views()).toEqual([]);
    writeFileSync(join(dir, id), mp4('fine'));
    expect((await video(admin)).status).toBe(200);
  });

  test('404 when there are no pieces in the range or none of them is on disk', async () => {
    expect((await video(admin)).status).toBe(404);
    rmSync(join(dir, await piece(0, mp4('one'))));
    expect((await video(admin)).status).toBe(404);
    expect(started()).toEqual([]);
  });

  test.runIf(hasFfmpeg)('the real ffmpeg joins pieces into one mp4 (stream copy)', async () => {
    process.env.PATH = realPath;
    for (const seq of [0, 1]) {
      const src = join(root, `src-${seq}.mp4`);
      const input = ['-f', 'lavfi', '-i', 'testsrc=duration=0.2:size=128x96:rate=5', '-pix_fmt', 'yuv420p'];
      expect(spawnSync('ffmpeg', ['-y', '-loglevel', 'error', ...input, src]).status).toBe(0);
      await piece(seq, readFileSync(src));
    }
    const res = await video(admin);
    expect(res.status).toBe(200);
    expect(res.bytes.toString('latin1', 4, 8)).toBe('ftyp');
  });
});

describe('merged video cache', () => {
  const make = (name: string) => {
    const cache = new MergeCache();
    cache.dir = join(root, name);
    const never = new AbortController().signal;
    let builds = 0;
    const get = async (key: string) =>
      (await cache.find(key)) ??
      cache.add(key, 'mp4', never, async (out) => {
        builds++;
        writeFileSync(out, key);
        // Vaqtinchalik fayl bilan birga ham to'rttadan oshmaydi.
        expect(readdirSync(cache.dir).length).toBeLessThanOrEqual(4);
      });
    return { dir: cache.dir, get, builds: () => builds };
  };
  afterEach(() => {
    vi.useRealTimers();
  });

  test('keeps the four most recently used files and wipes leftovers only on first use', async () => {
    const { dir: files, get, builds } = make('lru');
    mkdirSync(files);
    writeFileSync(join(files, 'leftover'), 'old');
    for (const key of ['a', 'b', 'c', 'd', 'a', 'e']) await get(key);
    expect(readdirSync(files).sort()).toEqual(['a', 'c', 'd', 'e']);
    expect(builds()).toBe(5);
  });

  test('deletes a file one hour after its last use', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { dir: files, get, builds } = make('idle');
    await get('a');
    vi.advanceTimersByTime(3_599_000);
    await get('a');
    vi.advanceTimersByTime(3_599_000);
    expect(readdirSync(files)).toEqual(['a']);
    vi.advanceTimersByTime(1_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(readdirSync(files)).toEqual([]));
    await get('a');
    expect(builds()).toBe(2);
  });

  test('merges again when something else deleted the file', async () => {
    const { dir: files, get, builds } = make('gone');
    await get('a');
    rmSync(files, { recursive: true });
    expect(existsSync((await get('a')).path)).toBe(true);
    expect(builds()).toBe(2);
  });
});
