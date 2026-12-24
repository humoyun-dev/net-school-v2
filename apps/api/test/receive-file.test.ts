import fs, { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, afterEach, expect, test, vi } from 'vitest';
import { receiveFile } from '../src/common/receive-file.ts';

const dir = mkdtempSync(join(tmpdir(), 'ns-receive-'));
afterEach(() => vi.restoreAllMocks());
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Chaqiruvchi shundan keyin `ready` yozadi: baytlar diskka tushmagan bo'lsa yuklash muvaffaqiyatli bo'lmasin.
test('the file is forced to disk before the upload succeeds', async () => {
  const fsync = vi.spyOn(fs, 'fsync');
  const path = join(dir, 'a');
  expect(await receiveFile(Readable.from([Buffer.from('salom')]), path, 100)).toMatchObject({ size: 5 });
  expect(fsync).toHaveBeenCalledTimes(1);
  expect(readFileSync(path, 'utf8')).toBe('salom');
});

test('a failed flush fails the upload', async () => {
  vi.spyOn(fs, 'fsync').mockImplementation((_fd, done) => done(Object.assign(new Error('disk'), { code: 'EIO' })));
  await expect(receiveFile(Readable.from([Buffer.from('salom')]), join(dir, 'b'), 100)).rejects.toMatchObject({
    code: 'EIO',
  });
});
