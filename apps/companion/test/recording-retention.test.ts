import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { existingRecordingBaseDir } from '../src/main/recording-dir.ts';
import { startRecordingRetention } from '../src/main/recording-retention.ts';
import { pruneArchive } from '../src/main/recording-spool.ts';

vi.mock('../src/main/recording-dir.ts', () => ({ existingRecordingBaseDir: vi.fn() }));
vi.mock('../src/main/recording-spool.ts', () => ({ pruneArchive: vi.fn() }));

it('rechecks D: after a slow failed sweep without overlapping work', async () => {
  const hour = 3_600_000;
  vi.useFakeTimers();
  vi.mocked(existingRecordingBaseDir).mockResolvedValueOnce(null).mockResolvedValue('fixed');
  vi.mocked(pruneArchive)
    .mockImplementationOnce(
      () =>
        new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error(), { code: 'EBUSY' })), 1.5 * hour)),
    )
    .mockResolvedValue(0);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const stop = startRecordingRetention('profile');
  try {
    const archive = join('profile', 'recordings-archive');
    await vi.advanceTimersByTimeAsync(hour);
    expect(pruneArchive).toHaveBeenCalledTimes(1);
    expect(pruneArchive).toHaveBeenCalledWith([archive], expect.any(Number), 7 * 24 * hour, 2 * 1024 ** 3);
    await vi.advanceTimersByTimeAsync(hour);
    expect(warn).toHaveBeenCalledWith('recording: archive prune failed (EBUSY)');
    expect(pruneArchive).toHaveBeenCalledTimes(2);
    expect(pruneArchive).toHaveBeenLastCalledWith(
      [archive, join('fixed', 'recordings-archive')],
      expect.any(Number),
      7 * 24 * hour,
      2 * 1024 ** 3,
    );
  } finally {
    stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});
