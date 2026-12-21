import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { z } from 'zod';

// Imzoli yangilanish paketini yuklashda tekshirish (format: scripts/release/bundle.mjs). Hal qiluvchi tekshiruv
// kompyuterda (helper ichidagi kalit bilan); bu yerda noto'g'ri fayl darhol rad etiladi.
export const BUNDLE_MAGIC = Buffer.from('NSUPDATE1\n');
const MAX_HEADER = 4096;
const manifestSchema = z.object({
  purpose: z.literal('netschool-companion-update'),
  version: z.string().min(1).max(50),
  sequence: z.int().positive(),
  arch: z.enum(['amd64', 'arm64']),
  // os maydonsiz eski paket Windows hisoblanadi.
  os: z.enum(['windows', 'linux', 'darwin']).default('windows'),
  size: z.int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type UpdateManifest = z.infer<typeof manifestSchema>;

// null — format, imzo yoki zip butunligi mos emas. publicKey — xom 32 bayt, base64.
export async function readBundle(path: string, publicKey: string): Promise<UpdateManifest | null> {
  const file = await open(path, 'r');
  const head = Buffer.alloc(MAX_HEADER);
  try {
    await file.read(head, 0, MAX_HEADER, 0);
  } finally {
    await file.close();
  }
  const first = head.indexOf(10);
  const second = head.indexOf(10, first + 1);
  const third = head.indexOf(10, second + 1);
  if (!head.subarray(0, BUNDLE_MAGIC.length).equals(BUNDLE_MAGIC) || second < 0 || third < 0) return null;
  const manifest = head.subarray(first + 1, second);
  const key = createPublicKey({
    format: 'jwk',
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKey, 'base64').toString('base64url') },
  });
  const signature = Buffer.from(head.subarray(second + 1, third).toString('latin1'), 'base64');
  if (!verify(null, manifest, key, signature)) return null;
  let parsed: UpdateManifest;
  try {
    parsed = manifestSchema.parse(JSON.parse(manifest.toString()));
  } catch {
    return null;
  }
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path, { start: third + 1 })) {
    size += (chunk as Buffer).length;
    hash.update(chunk as Buffer);
  }
  return size === parsed.size && hash.digest('hex') === parsed.sha256 ? parsed : null;
}
