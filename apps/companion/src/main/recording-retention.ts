import { join } from 'node:path';
import { existingRecordingBaseDir } from './recording-dir.ts';
import { pruneArchive } from './recording-spool.ts';

const HOUR_MS = 60 * 60 * 1000;
const MAX_AGE_MS = 7 * 24 * HOUR_MS;
const MAX_BYTES = 2 * 1024 ** 3;

export function startRecordingRetention(userData: string): () => void {
  let running = false;
  async function sweep(): Promise<void> {
    if (running) return;
    running = true;
    try {
      const archives = [join(userData, 'recordings-archive')];
      const base = await existingRecordingBaseDir(userData);
      if (base) archives.push(join(base, 'recordings-archive'));
      await pruneArchive(archives, Date.now(), MAX_AGE_MS, MAX_BYTES);
    } catch (err) {
      console.warn(`recording: archive prune failed (${(err as NodeJS.ErrnoException | null)?.code ?? 'error'})`);
    } finally {
      running = false;
    }
  }

  void sweep();
  const timer = setInterval(() => void sweep(), HOUR_MS).unref();
  return () => clearInterval(timer);
}
