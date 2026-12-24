import { afterEach, describe, expect, test, vi } from 'vitest';
import { HubError } from '../src/core/hub-client.ts';
import {
  captureSize,
  isPermanentUploadError,
  type RecordingSegment,
  type RecordingSink,
  type RecordingUploader,
  ScreenRecorder,
  type SpoolEntry,
  type SpoolStore,
  SpoolUploader,
} from '../src/core/recording.ts';

const DIRECTIVE = { lessonId: 'L1', segmentSeconds: 10, fps: 2, maxWidth: 1280, bitrateKbps: 300, hubClock: 0 };

function entry(seq: number, size = 10): SpoolEntry {
  return { key: `k${seq}`, lessonId: 'L1', seq, startedAt: 1_000 * seq, durationMs: 10_000, size };
}

function sinkFake(opts: { sinkStart?: () => Promise<void>; now?: () => number } = {}) {
  let fail: (reason: string) => void = () => {};
  const sink = {
    started: [] as unknown[],
    renewed: [] as number[],
    stops: 0,
    renew: (hubClock: number) => {
      sink.renewed.push(hubClock);
    },
    start: async (o: unknown) => {
      sink.started.push(o);
      await opts.sinkStart?.();
    },
    onFailed: (cb: (reason: string) => void) => {
      fail = cb;
    },
    stop: async () => {
      sink.stops++;
    },
  } satisfies RecordingSink & { started: unknown[]; renewed: number[]; stops: number };
  return {
    sink,
    recorder: new ScreenRecorder({ sink, retryMs: 30_000, now: opts.now }),
    fail: (reason = 'track_ended') => fail(reason),
  };
}

type StoreFake = SpoolStore & { entries: SpoolEntry[]; removed: string[] };

function storeFake(initial: SpoolEntry[]): StoreFake {
  const store: StoreFake = {
    entries: [...initial],
    removed: [] as string[],
    list: async () => [...store.entries],
    read: async (key: string) => Buffer.from(key),
    remove: async (key: string) => {
      store.removed.push(key);
      store.entries = store.entries.filter((e) => e.key !== key);
    },
    totalBytes: async () => store.entries.reduce((n, e) => n + e.size, 0),
  };
  return store;
}

function uploaderFake() {
  const up = {
    done: [] as RecordingSegment[],
    attempts: [] as number[],
    fail: false,
    failWith: null as Error | null,
    gate: null as null | Promise<void>,
    upload: async (s: RecordingSegment, _signal?: AbortSignal) => {
      up.attempts.push(s.seq);
      if (up.gate) await up.gate;
      if (up.fail) throw up.failWith ?? new Error('network');
      up.done.push(s);
    },
  } satisfies RecordingUploader & Record<string, unknown>;
  return up;
}

function spool(initial: SpoolEntry[], maxSpoolBytes = 1_000) {
  const store = storeFake(initial);
  const up = uploaderFake();
  const uploader = new SpoolUploader({
    store,
    uploader: up,
    maxSpoolBytes,
    backoffMinMs: 100,
    backoffMaxMs: 400,
    pollMs: 50,
  });
  return { store, up, uploader };
}

describe('screen recorder (capture only)', () => {
  test('start() passes the lesson to the sink; stop() stops only the sink', async () => {
    const f = sinkFake();
    expect(f.recorder.state()).toBe('off');
    await f.recorder.start(DIRECTIVE);
    expect(f.sink.started).toEqual([DIRECTIVE]);
    expect(f.recorder.state()).toBe('on');
    await f.recorder.stop();
    expect(f.sink.stops).toBe(1);
    expect(f.recorder.state()).toBe('off');
    // Capture-only: sink'dan boshqa hech narsa chaqirilmaydi (ScreenRecorder spool'ni bilmaydi).
    expect(f.sink.started).toHaveLength(1);
  });

  test('stop() when off is a no-op and does not touch the sink', async () => {
    const f = sinkFake();
    await f.recorder.stop();
    await f.recorder.stop();
    expect(f.sink.stops).toBe(0);
    expect(f.recorder.state()).toBe('off');
  });

  test('start() is idempotent while running and restarts cleanly after stop()', async () => {
    const f = sinkFake();
    await f.recorder.start(DIRECTIVE);
    await f.recorder.start({ ...DIRECTIVE, hubClock: 7 });
    expect(f.sink.started).toHaveLength(1);
    expect(f.sink.renewed).toEqual([7]);
    await f.recorder.stop();
    await f.recorder.start(DIRECTIVE);
    expect(f.sink.started).toHaveLength(2);
  });

  test('a changed lessonId restarts the sink with the new lesson instead of keeping the old one', async () => {
    const f = sinkFake();
    await f.recorder.start(DIRECTIVE);
    await f.recorder.start(DIRECTIVE); // o'sha dars: no-op
    expect(f.sink.started).toHaveLength(1);
    await f.recorder.start({ ...DIRECTIVE, lessonId: 'L2' });
    expect(f.sink.stops).toBe(1);
    expect(f.sink.started).toEqual([DIRECTIVE, { ...DIRECTIVE, lessonId: 'L2' }]);
    expect(f.recorder.state()).toBe('on');
  });

  test('an external stop() landing during the lesson-change restart keeps capture off', async () => {
    let releaseStop: () => void = () => {};
    const f = sinkFake();
    const stop = f.sink.stop;
    f.sink.stop = async () => {
      await stop();
      if (f.sink.stops === 1)
        await new Promise<void>((r) => {
          releaseStop = r;
        });
    };
    await f.recorder.start(DIRECTIVE);
    const restarting = f.recorder.start({ ...DIRECTIVE, lessonId: 'L2' }); // ichki stop() kutmoqda
    await Promise.resolve();
    const external = f.recorder.stop();
    releaseStop();
    await restarting;
    await external;
    expect(f.sink.started).toEqual([DIRECTIVE]); // L2 uchun sink ishga tushmadi
    expect(f.recorder.state()).toBe('off');
  });

  test('a new lesson retries capture after the previous lesson was unsupported', async () => {
    let fail = true;
    const f = sinkFake({
      sinkStart: async () => {
        if (fail) throw new Error('no permission');
      },
    });
    await f.recorder.start(DIRECTIVE);
    expect(f.recorder.state()).toBe('unsupported');
    fail = false;
    await f.recorder.start({ ...DIRECTIVE, lessonId: 'L2' });
    expect(f.recorder.state()).toBe('on');
  });

  test('a sink that cannot capture makes the state unsupported and waits retryMs before trying again', async () => {
    let now = 1_000;
    let fail = true;
    const f = sinkFake({
      now: () => now,
      sinkStart: async () => {
        if (fail) throw new Error('no permission');
      },
    });
    await f.recorder.start(DIRECTIVE);
    expect(f.recorder.state()).toBe('unsupported');
    expect(f.sink.stops).toBe(1); // yarim ochilgan sink to'xtatildi
    now += 29_999;
    await f.recorder.start(DIRECTIVE); // hali erta: qayta urinmaydi
    expect(f.sink.started).toHaveLength(1);
    now += 1;
    await f.recorder.start(DIRECTIVE); // yana xato: keyingi urinish yana 30 s dan keyin
    expect(f.sink.started).toHaveLength(2);
    expect(f.recorder.state()).toBe('unsupported');
    now += 10_000;
    await f.recorder.start(DIRECTIVE);
    expect(f.sink.started).toHaveLength(2);
    fail = false;
    now += 20_000;
    await f.recorder.start(DIRECTIVE); // shu darsning o'zida tiklandi
    expect(f.sink.started).toEqual([DIRECTIVE, DIRECTIVE, DIRECTIVE]);
    expect(f.recorder.state()).toBe('on');
    await f.recorder.stop();
    expect(f.recorder.state()).toBe('off');
  });

  test('stop() while sink.start() is pending leaves the sink stopped and the state off', async () => {
    let resolveStart: () => void = () => {};
    const f = sinkFake({
      sinkStart: () =>
        new Promise<void>((r) => {
          resolveStart = r;
        }),
    });
    const starting = f.recorder.start(DIRECTIVE);
    await f.recorder.stop();
    expect(f.sink.stops).toBe(1);
    resolveStart();
    await starting;
    expect(f.sink.stops).toBe(2); // kech ishga tushgan sink qayta to'xtatildi
    expect(f.recorder.state()).toBe('off');
  });

  test('the last capture failure code is kept while unsupported and cleared by stop()', async () => {
    let now = 1_000;
    let err: Error | null = new Error('gum_NotReadableError');
    const f = sinkFake({
      now: () => now,
      sinkStart: async () => {
        if (err) throw err;
      },
    });
    expect(f.recorder.failure()).toBeNull();
    await f.recorder.start(DIRECTIVE);
    expect(f.recorder.failure()).toBe('gum_NotReadableError');
    err = new Error('screen capture failed: C:\\Users\\x'); // kod emas: yo'l/matn hubga ketmaydi
    now += 30_000;
    await f.recorder.start(DIRECTIVE);
    expect(f.recorder.failure()).toBe('error');
    err = null;
    now += 30_000;
    await f.recorder.start(DIRECTIVE);
    expect(f.recorder.failure()).toBeNull();
    f.fail('track_ended');
    await Promise.resolve();
    expect(f.recorder.failure()).toBe('track_ended');
    await f.recorder.stop();
    expect(f.recorder.failure()).toBeNull();
  });

  test('a retry still in progress keeps the state unsupported until the sink has started', async () => {
    let now = 1_000;
    let release: () => void = () => {};
    let gate = false;
    const f = sinkFake({
      now: () => now,
      sinkStart: () =>
        gate
          ? new Promise<void>((r) => {
              release = r;
            })
          : Promise.reject(new Error('locked')),
    });
    await f.recorder.start(DIRECTIVE);
    expect(f.recorder.state()).toBe('unsupported');
    gate = true;
    now += 30_000;
    const retry = f.recorder.start(DIRECTIVE);
    expect(f.recorder.state()).toBe('unsupported'); // sink hali ochilmagan: 'on' deb aytilmaydi
    release();
    await retry;
    expect(f.recorder.state()).toBe('on');
  });

  test('capture dying after a successful start resumes in the same lesson after retryMs (e.g. Win+L)', async () => {
    let now = 1_000;
    const f = sinkFake({ now: () => now });
    await f.recorder.start(DIRECTIVE);
    f.fail();
    await Promise.resolve();
    expect(f.recorder.state()).toBe('unsupported');
    expect(f.sink.stops).toBe(1);
    await f.recorder.start(DIRECTIVE); // keyingi heartbeat: hali erta
    expect(f.sink.started).toHaveLength(1);
    now += 30_000;
    await f.recorder.start(DIRECTIVE);
    expect(f.sink.started).toEqual([DIRECTIVE, DIRECTIVE]);
    expect(f.recorder.state()).toBe('on');
    await f.recorder.stop(); // dars tugadi
    expect(f.recorder.state()).toBe('off');
  });
});

describe('isPermanentUploadError', () => {
  test('hub 4xx except 401/408/409/429 is permanent', () => {
    for (const status of [400, 403, 404, 413])
      expect(isPermanentUploadError(new HubError('http', 'x', status))).toBe(true);
  });
  test('401, 408, 409, 429, 5xx, network errors and non-hub errors are transient', () => {
    for (const status of [401, 408, 409, 429, 500, 503])
      expect(isPermanentUploadError(new HubError('http', 'x', status))).toBe(false);
    expect(isPermanentUploadError(new HubError('network', 'x'))).toBe(false);
    expect(isPermanentUploadError(new Error('x'))).toBe(false);
  });
});

describe('spool uploader (fake store and uploader)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('uploads oldest first one at a time and removes each entry after ack', async () => {
    vi.useFakeTimers();
    const f = spool([entry(0), entry(1), entry(2)]);
    let release: () => void = () => {};
    f.up.gate = new Promise<void>((r) => {
      release = r;
    });
    expect(f.uploader.state()).toBe('idle');
    f.uploader.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.up.attempts).toEqual([0]); // bir vaqtda bitta
    expect(f.uploader.state()).toBe('uploading');
    expect(f.store.removed).toEqual([]); // ack'gacha o'chirilmaydi
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.up.done.map((s) => s.seq)).toEqual([0, 1, 2]);
    expect(f.up.done[0]).toMatchObject({ lessonId: 'L1', startedAt: 0, durationMs: 10_000 });
    expect(f.up.done[0]?.bytes.toString()).toBe('k0');
    expect(f.store.removed).toEqual(['k0', 'k1', 'k2']);
    expect(f.uploader.state()).toBe('idle');
    await f.uploader.stop();
  });

  test('stop() aborts an in-flight upload promptly and keeps the entry spooled', async () => {
    const f = spool([entry(0)]);
    let seen: AbortSignal | undefined;
    f.up.upload = (s, signal) => {
      f.up.attempts.push(s.seq);
      seen = signal;
      return new Promise<void>((_ok, fail) => {
        signal?.addEventListener('abort', () => fail(new Error('aborted')));
      });
    };
    f.uploader.start();
    await vi.waitFor(() => expect(f.up.attempts).toEqual([0]));
    await f.uploader.stop(); // osilgan yuklashni kutmaydi
    expect(seen?.aborted).toBe(true);
    expect(f.store.removed).toEqual([]);
    expect(f.store.entries).toHaveLength(1);
    f.uploader.start(); // yangi ishga tushish oldindan bekor qilinmagan
    await vi.waitFor(() => expect(f.up.attempts).toEqual([0, 0]));
    expect(seen?.aborted).toBe(false);
    await f.uploader.stop();
  });

  test('a permanently rejected entry is removed and the next one is uploaded', async () => {
    vi.useFakeTimers();
    const f = spool([entry(0), entry(1)]);
    const ok = f.up.upload;
    f.up.upload = async (s) => {
      if (s.seq === 0) {
        f.up.attempts.push(0);
        throw Object.assign(new Error('hub 400'), { permanent: true });
      }
      await ok(s);
    };
    f.uploader.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.up.attempts).toEqual([0, 1]); // 0 qayta urinilmadi
    expect(f.up.done.map((s) => s.seq)).toEqual([1]);
    expect(f.store.removed).toEqual(['k0', 'k1']);
    await f.uploader.stop();
  });

  test('with an archive, accepted segments are archived and only rejected ones are removed', async () => {
    vi.useFakeTimers();
    const f = spool([entry(0), entry(1)]);
    const archived: string[] = [];
    f.store.archive = async (key: string) => {
      archived.push(key);
      f.store.entries = f.store.entries.filter((e) => e.key !== key);
    };
    const ok = f.up.upload;
    f.up.upload = async (s) => {
      if (s.seq === 0) throw Object.assign(new Error('hub 400'), { permanent: true });
      await ok(s);
    };
    f.uploader.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(archived).toEqual(['k1']); // hub qabul qilgani kompyuterda qoladi
    expect(f.store.removed).toEqual(['k0']); // rad etilgani o'chadi
    await f.uploader.stop();
  });

  test('a transient error is retried with backoff and the entry is not removed', async () => {
    vi.useFakeTimers();
    const f = spool([entry(0), entry(1)]);
    f.up.fail = true;
    f.uploader.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.up.attempts).toEqual([0]);
    expect(f.uploader.state()).toBe('buffering');
    await vi.advanceTimersByTimeAsync(100); // 1-qayta urinish
    await vi.advanceTimersByTimeAsync(200); // 2-qayta urinish (backoff ikki baravar)
    expect(f.up.attempts).toEqual([0, 0, 0]);
    expect(f.store.removed).toEqual([]);
    f.up.fail = false;
    await vi.advanceTimersByTimeAsync(400);
    expect(f.up.done.map((s) => s.seq)).toEqual([0, 1]); // tartib saqlangan
    expect(f.store.removed).toEqual(['k0', 'k1']);
    expect(f.uploader.state()).toBe('idle');
    await f.uploader.stop();
  });

  test('evicts the oldest entries on start when the spool is over the cap', async () => {
    vi.useFakeTimers();
    const f = spool([entry(0), entry(1), entry(2)], 25);
    f.up.fail = true; // yuklash bo'lmaydi: faqat evict kuzatiladi
    f.uploader.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.store.removed).toEqual(['k0']); // 30 > 25: bitta eski bo'lak yetadi
    await f.uploader.stop();
  });

  test('picks up entries written while idle (re-list) and stop() halts the loop', async () => {
    vi.useFakeTimers();
    const f = spool([]);
    f.uploader.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.up.attempts).toEqual([]);
    f.store.entries.push(entry(5));
    await vi.advanceTimersByTimeAsync(50);
    expect(f.up.done.map((s) => s.seq)).toEqual([5]);
    await f.uploader.stop();
    f.store.entries.push(entry(6));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.up.attempts).toEqual([5]);
  });

  test('a plain hub 400 (no permanent flag) is dropped instead of blocking the queue', async () => {
    vi.useFakeTimers();
    const f = spool([entry(0), entry(1)]);
    const ok = f.up.upload;
    f.up.upload = async (s) => {
      if (s.seq === 0) {
        f.up.attempts.push(0);
        throw new HubError('http', 'hub answered 400', 400);
      }
      await ok(s);
    };
    f.uploader.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.up.done.map((s) => s.seq)).toEqual([1]);
    expect(f.store.removed).toEqual(['k0', 'k1']);
    await f.uploader.stop();
  });

  test('a hub 409 (recording disabled on the hub) keeps the spooled segment and retries', async () => {
    vi.useFakeTimers();
    const f = spool([entry(0)]);
    f.up.upload = async (s) => {
      f.up.attempts.push(s.seq);
      throw new HubError('http', 'capability_unavailable', 409);
    };
    f.uploader.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.store.removed).toEqual([]);
    expect(f.uploader.state()).toBe('buffering');
    const first = f.up.attempts.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.up.attempts.length).toBeGreaterThan(first); // qayta uriniladi
    expect(f.store.removed).toEqual([]);
    await f.uploader.stop();
  });

  test('a transiently locked entry (EBUSY) is retried and not removed', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const f = spool([entry(0)]);
    const read = f.store.read;
    let locked = true;
    f.store.read = async (key) => {
      if (locked) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return read(key);
    };
    f.uploader.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.store.removed).toEqual([]);
    expect(f.up.attempts).toEqual([]);
    locked = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.up.attempts).toEqual([0]);
    expect(f.store.removed).toEqual(['k0']);
    warn.mockRestore();
    await f.uploader.stop();
  });

  test('a vanished entry (ENOENT) is dropped and the queue advances', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const f = spool([entry(0), entry(1)]);
    const read = f.store.read;
    f.store.read = async (key) => {
      if (key === 'k0') throw Object.assign(new Error('boom'), { code: 'ENOENT' });
      return read(key);
    };
    f.uploader.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.up.attempts).toEqual([1]);
    expect(f.store.removed).toEqual(['k0', 'k1']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ENOENT'));
    warn.mockRestore();
    await f.uploader.stop();
  });

  test('stop() during an in-flight upload waits for the ack, removes it, then does nothing more', async () => {
    vi.useFakeTimers();
    const f = spool([entry(0), entry(1)]);
    let release: () => void = () => {};
    f.up.gate = new Promise<void>((r) => {
      release = r;
    });
    f.uploader.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopping = f.uploader.stop();
    release();
    await stopping;
    expect(f.store.removed).toEqual(['k0']); // ack olingan bo'lak o'chirildi
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.up.attempts).toEqual([0]); // keyingisi yuklanmadi
    expect(f.store.removed).toEqual(['k0']);
    expect(f.uploader.state()).toBe('idle');
  });

  test('stop() during backoff clears the timer and resets the state', async () => {
    vi.useFakeTimers();
    const f = spool([entry(0)]);
    f.up.fail = true;
    f.uploader.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.uploader.state()).toBe('buffering');
    await f.uploader.stop();
    expect(f.uploader.state()).toBe('idle');
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.up.attempts).toEqual([0]);
  });

  test('start() during a pending stop() does not run two drain loops', async () => {
    vi.useFakeTimers();
    const f = spool([entry(0)]);
    let release: () => void = () => {};
    f.up.gate = new Promise<void>((r) => {
      release = r;
    });
    f.uploader.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopping = f.uploader.stop(); // yuklash hali tugamagan
    f.uploader.start();
    f.store.entries.push(entry(1));
    f.up.gate = null;
    release();
    await stopping;
    await vi.advanceTimersByTimeAsync(0);
    expect(f.up.attempts.filter((n) => n === 1)).toHaveLength(1);
    expect(f.up.attempts.filter((n) => n === 0)).toHaveLength(1);
    await f.uploader.stop();
  });

  test('evicts mid-drain: entries over the cap that appear during backoff are dropped oldest first', async () => {
    vi.useFakeTimers();
    const f = spool([entry(0), entry(1)], 25);
    f.up.fail = true;
    f.uploader.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.up.attempts).toEqual([0]);
    f.store.entries.push(entry(2)); // 30 > 25
    f.up.fail = false;
    await vi.advanceTimersByTimeAsync(100);
    expect(f.store.removed[0]).toBe('k0'); // eng eskisi evict qilindi
    expect(f.up.done.map((s) => s.seq)).toEqual([1, 2]);
    await f.uploader.stop();
  });
});

describe('captureSize', () => {
  test.each([
    [1920, 1080, 1280, 720],
    [1366, 768, 1280, 720],
    [1920, 1200, 1152, 720], // 16:10 ham 720 balandlikdan oshmaydi
    [1280, 1024, 900, 720],
    [1024, 768, 960, 720],
    [800, 600, 800, 600], // kattalashtirilmaydi
  ])('%ix%i fits the 720p box as %ix%i', (w, h, ew, eh) => {
    expect(captureSize(w, h, 1280)).toEqual({ width: ew, height: eh });
  });
});
