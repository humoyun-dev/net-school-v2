import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { type Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// Oqimni yangi faylga yozadi va shu paytda hash'laydi. pipeline: yozish xatosi (disk to'la, huquq yo'q) so'rovning
// xatosi bo'ladi, butun jarayonni yiqitmaydi. Chegaradan oshsa `tooLarge` — tana oxirigacha o'qiladi (mijoz javobni
// olsin), lekin diskka yozilmaydi. Chaqiruvchi faylni har holda o'chiradi yoki joyiga ko'chiradi.
export async function receiveFile(body: Readable, path: string, maxBytes: number, headBytes = 0) {
  const hash = createHash('sha256');
  let size = 0;
  let head = Buffer.alloc(0);
  let tooLarge = false;
  const inspect = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (head.length < headBytes) head = Buffer.concat([head, chunk]).subarray(0, headBytes);
      tooLarge ||= size > maxBytes;
      if (tooLarge) return done();
      hash.update(chunk);
      done(null, chunk);
    },
  });
  // flush: yopishdan oldin fsync. Chaqiruvchi shundan keyin bazaga `ready` yozadi: elektr o'chsa fayl bo'sh qolmasin.
  await pipeline(body, inspect, createWriteStream(path, { flags: 'wx', flush: true }));
  return { size, sha256: hash.digest('hex'), head, tooLarge };
}
