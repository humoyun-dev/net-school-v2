import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { WallpaperImages } from '../src/core/wallpaper-image.ts';

const bytes = Buffer.from('not really a jpeg');
const sha = createHash('sha256').update(bytes).digest('hex');
const image = { sha256: sha, contentType: 'image/jpeg' as const, size: bytes.length };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wallpaper-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const settle = () => new Promise((r) => setTimeout(r, 50));

function make(content: Buffer, now = () => 0) {
  const paths: string[] = [];
  const errors: unknown[] = [];
  const hub = {
    download: vi.fn(async (path: string, to: string) => {
      paths.push(path);
      await writeFile(to, content, { flag: 'wx' });
    }),
  };
  return { hub, paths, errors, images: new WallpaperImages({ hub, dir, now, log: (_m, e) => errors.push(e) }) };
}

describe('wallpaper image', () => {
  test('an image with a matching sha256 is saved and set', async () => {
    const t = make(bytes);
    expect(t.images.target(image)).toEqual({ sha256: sha, path: null });
    await settle();
    const target = t.images.target(image);
    expect(target?.path).toBe(join(dir, `${sha}.jpg`));
    expect(await readFile(join(dir, `${sha}.jpg`))).toEqual(bytes);
    expect(t.paths).toEqual([`/api/v1/device/wallpaper/${sha}`]);
    expect(await readdir(dir)).toEqual([`${sha}.jpg`]);
  });

  test('a mismatching download is not set and is retried only after the backoff', async () => {
    let now = 0;
    const t = make(Buffer.from('tampered'), () => now);
    t.images.target(image);
    await settle();
    expect(t.images.target(image)?.path).toBeNull();
    expect(t.errors).toHaveLength(1);
    expect(await readdir(dir)).toEqual([]);
    await settle();
    expect(t.hub.download).toHaveBeenCalledTimes(1);
    now = 61_000;
    t.images.target(image);
    await settle();
    expect(t.hub.download).toHaveBeenCalledTimes(2);
  });

  test('only the current image file is kept', async () => {
    const old = 'b'.repeat(64);
    await writeFile(join(dir, `${old}.png`), 'old');
    await writeFile(join(dir, 'wallpaper-lock.json'), '{}');
    const t = make(bytes);
    t.images.target(image);
    await vi.waitFor(async () => expect((await readdir(dir)).sort()).toEqual([`${sha}.jpg`, 'wallpaper-lock.json']));
  });

  test('a verified file from a previous run is reused without downloading, a tampered one is replaced', async () => {
    await writeFile(join(dir, `${sha}.jpg`), bytes);
    const t = make(bytes);
    t.images.target(image);
    await settle();
    expect(t.hub.download).not.toHaveBeenCalled();
    expect(t.images.target(image)?.path).toBe(join(dir, `${sha}.jpg`));

    await writeFile(join(dir, `${sha}.jpg`), 'tampered');
    const t2 = make(bytes);
    t2.images.target(image);
    await settle();
    expect(t2.hub.download).toHaveBeenCalledTimes(1);
    expect(await readFile(join(dir, `${sha}.jpg`))).toEqual(bytes);
  });

  test('no image means no download', async () => {
    const t = make(bytes);
    expect(t.images.target(null)).toBeNull();
    await settle();
    expect(t.hub.download).not.toHaveBeenCalled();
  });
});
