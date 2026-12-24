import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { HASH_PREFIX } from './password.ts';

export const BROWSER_COOKIE = '__Host-ns_browser';
const MAX_ACCOUNTS = 5;
const MARK = /^[\w-]{22}\.[\w-]{43}$/;

// Shu hisobga avval kirgan brauzer belgisi (browser.go bilan bir xil). Kalit parol xeshi: tuzi har hisobda alohida, shuning
// uchun belgi boshqa hisobga yaramaydi, parol almashsa yoki tiklansa o'zi kuchini yo'qotadi, alohida sir va jadval kerak emas.
// Belgi kirish huquqi bermaydi: parol baribir tekshiriladi.
function sign(nonce: string, passwordHash: string): string {
  return `${nonce}.${createHmac('sha256', passwordHash).update(nonce).digest('base64url')}`;
}

// Bitta brauzerdan bir necha hisobga kirilishi mumkin: cookie'da oxirgi MAX_ACCOUNTS ta belgi. Shakli buzuq qism tashlanadi.
const marksOf = (cookie: string | undefined) => (cookie ?? '').split('~', MAX_ACCOUNTS).filter((m) => MARK.test(m));

const isSigned = (mark: string, passwordHash: string) =>
  timingSafeEqual(Buffer.from(mark), Buffer.from(sign(mark.slice(0, 22), passwordHash)));

// Shu hisobning belgisi. Xizmat hisobining xeshi ochiq o'zgarmas ('!'): undan belgini har kim yasay oladi, shuning uchun rad.
export function knownMark(cookie: string | undefined, passwordHash: string): string | undefined {
  if (!passwordHash.startsWith(HASH_PREFIX)) return undefined;
  return marksOf(cookie).find((m) => isSigned(m, passwordHash));
}

// Shu hisobning eski belgisi yangisiga almashadi; parol almashganda yangi belgi `nextHash` bilan imzolanadi.
export function browserCookie(cookie: string | undefined, passwordHash: string, nextHash = passwordHash): string {
  const others = marksOf(cookie).filter((m) => !isSigned(m, passwordHash));
  const marks = [sign(randomBytes(16).toString('base64url'), nextHash), ...others].slice(0, MAX_ACCOUNTS);
  return `${BROWSER_COOKIE}=${marks.join('~')}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=31536000`;
}
