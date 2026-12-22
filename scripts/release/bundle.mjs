// Imzoli yangilanish paketi (.nsu): `NSUPDATE1\n<manifest JSON>\n<base64 imzo>\n<zip>`. Imzo (Ed25519) manifestning
// aynan shu baytlariga qo'yiladi, manifest esa zip'ni o'lchami va SHA-256 bilan bog'laydi. Tekshiruvchilar:
// native/helper/internal/update (kompyuterda) va apps/api/src/modules/software/bundle.ts (yuklashda).
import { createHash, createPublicKey, sign } from 'node:crypto';

export const MAGIC = 'NSUPDATE1';
export const PURPOSE = 'netschool-companion-update';

export function makeBundle({ zip, privateKey, version, sequence, arch, os = 'windows' }) {
  const manifest = Buffer.from(
    JSON.stringify({
      purpose: PURPOSE,
      version,
      sequence,
      arch,
      os,
      size: zip.length,
      sha256: createHash('sha256').update(zip).digest('hex'),
    }),
  );
  const signature = sign(null, manifest, privateKey).toString('base64');
  return Buffer.concat([Buffer.from(`${MAGIC}\n`), manifest, Buffer.from(`\n${signature}\n`), zip]);
}

// Helper va hub'ga beriladigan ko'rinish: xom 32 bayt, base64.
export function rawPublicKey(key) {
  const publicKey = key.type === 'public' ? key : createPublicKey(key);
  return Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
}
