import { generateKeyPairSync } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { campusClaimResultSchema } from '@netschool/contracts';
import { asc, eq } from 'drizzle-orm';
import { auditEvents, centralLink, organizations } from '../db/schema.ts';
import { ensureServiceUser } from '../modules/campus/campus-executor.service.ts';
import { centralError, postCentral } from '../modules/campus/central-client.ts';
import type { CliEnv, ExitCode } from './types.ts';

// Kampus hub'ini markazga bog'laydi: Ed25519 kalit (faqat keyFile'da, 0600), token bilan claim, central_link.
// Kalit va token hech qayerga chiqarilmaydi.
export async function joinCentral(env: CliEnv, { token }: { token: string }): Promise<ExitCode> {
  const campus = env.campus;
  if (!campus) {
    env.stdout.write('campus-join needs CENTRAL_URL, CENTRAL_CA_FILE and CAMPUS_KEY_FILE\n');
    return 1;
  }
  if (!token) {
    env.stdout.write('usage: netschool-admin campus-join --token <token>\n');
    return 1;
  }
  const [link] = await env.db.select({ hubId: centralLink.hubId }).from(centralLink);
  if (link) {
    env.stdout.write(`already joined as campus hub ${link.hubId}\n`);
    return 1;
  }
  // Claim'dan oldin: undan keyingi xato token sarflangan, bog'siz hub qoldiradi. Tashkilot hali yo'q bo'lsa —
  // birinchi sinxronlash tick'i yaratadi.
  const [org] = await env.db
    .select({ id: organizations.id })
    .from(organizations)
    .orderBy(asc(organizations.createdAt))
    .limit(1);
  const serviceUserId = org ? await ensureServiceUser(env.db, org.id) : null;
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  try {
    // 'wx': mavjud faylni (boshqa kalit bo'lishi mumkin) hech qachon ustidan yozmaydi.
    writeFileSync(campus.keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    env.stdout.write(`key file already exists: ${campus.keyFile}\n`);
    return 2;
  }
  try {
    const res = await postCentral(
      campus,
      '/api/v1/campus/claim',
      JSON.stringify({ token, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') }),
    );
    if (res.status !== 201) {
      env.stdout.write(`${centralError(res).message}\n`);
      rmSync(campus.keyFile, { force: true });
      return 2;
    }
    const claimed = campusClaimResultSchema.parse(res.json);
    await env.db.transaction(async (tx) => {
      await tx.insert(centralLink).values({ id: 1, hubId: claimed.hubId, joinedAt: new Date(), serviceUserId });
      // Qayta bog'langan kampus auditi yangi hub ID'si bilan boshidan yuboriladi.
      await tx.update(auditEvents).set({ campusPending: true }).where(eq(auditEvents.campusPending, false));
    });
    env.stdout.write(`joined ${claimed.organizationName} as campus hub ${claimed.hubId}\n`);
    return 0;
  } catch (err) {
    // Tarmoq yoki TLS xatosi: yarim bog' qolmaydi, keyingi urinish yangi kalit yaratadi.
    rmSync(campus.keyFile, { force: true });
    throw err;
  }
}
