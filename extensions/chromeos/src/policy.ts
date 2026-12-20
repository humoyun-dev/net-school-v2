import { type DevicePolicy, devicePolicySchema, type PolicyHint, type PolicyReceipt } from '@netschool/contracts';
import { activeRules, type EffectiveWeb, effectiveWeb } from '@netschool/domain';
import { MAX_PATTERNS_PER_REGEX, toDnrRules } from '../../browser/src/rules.ts';
import type { Hub } from './hub.ts';
import { readState, type State, writeState } from './state.ts';

// Maktab web siyosati (P2c): hub'dan olinadi, P2c `toDnrRules` bilan DNR **dynamic** qoidalarga aylanadi (brauzer qayta
// ishga tushsa ham qoladi). Dars bloki (`lock.ts`) session qoidasi: alohida to'plam, id'si 1_000 va ustuvorligi 100 —
// bizning qoidalar ustuvorligi ≤ 3, shuning uchun blok doim ustun.
const POLICY_PATH = '/api/v1/device/policy';
// Bizning diapazon (BASE, BASE + SPAN]: `toDnrRules` id'lari 1 dan boshlanadi, faqat shu diapazon almashtiriladi.
const ID_BASE = 100_000;
const ID_SPAN = 10_000;
const inRange = (id: number) => id > ID_BASE && id <= ID_BASE + ID_SPAN;
// Receipt o'zgarmasa ham shu oraliqda yangilanadi (hub 15 daqiqadan eskisini tasdiq deb hisoblamaydi; Companion 60 s).
const LEASE_ALARM = 'netschool-policy-lease';
const RECEIPT_REFRESH_MS = 60_000;

type Cache = State['policy'];
type Result = State['policyApplied']['result'];
type Layer = 'baseline' | 'lesson';

const lessonKey = (l: { lessonId: string; version: number } | null | undefined) =>
  l ? `${l.lessonId}/${l.version}` : '';

// Har heartbeat'da (hub bilan) yoki hub yo'q paytda (hub = null, faqat lease muddati va qoidalar tekshiruvi).
// Hech qachon otmaydi: siyosat xatosi heartbeat siklini to'xtatmasligi kerak.
export async function syncPolicy(hub: Hub | null, hint: PolicyHint | undefined): Promise<void> {
  try {
    let cache = await readState('policy');
    if (hub && hint) cache = await refresh(hub, hint, cache);
    if (!cache) return;
    // Soat orqaga surilsa ham dars cheklovi lease'dan uzoq turmaydi (lock.ts bilan bir xil).
    const now = Date.now();
    const l = cache.lesson;
    if (l && (now >= l.until || l.until - now > l.leaseMs)) {
      cache = { ...cache, lesson: null };
      await writeState({ policy: cache });
    }
    // Hub yo'q va tick to'xtagan bo'lsa ham lease aniq tugashida uyg'otadi (lock.ts LEASE_ALARM naqshi).
    if (cache.lesson) chrome.alarms.create(LEASE_ALARM, { when: cache.lesson.until });
    const results = await enforce(cache);
    if (hub) await sendReceipts(hub, cache, results);
  } catch {
    // Keyingi heartbeat qayta urinadi.
  }
}

// Revision (hint) o'zgargandagina to'liq siyosat olinadi; bir xil bo'lsa faqat dars lease'i yangilanadi.
async function refresh(hub: Hub, hint: PolicyHint, cache: Cache | undefined): Promise<Cache | undefined> {
  const baselineChanged =
    !cache || cache.baseline.revision.org !== hint.baseline.org || cache.baseline.revision.site !== hint.baseline.site;
  const lessonChanged = hint.lesson !== null && lessonKey(cache?.lesson) !== lessonKey(hint.lesson);
  const now = Date.now();
  if (baselineChanged || lessonChanged) {
    try {
      const policy: DevicePolicy = devicePolicySchema.parse(await hub.json('GET', POLICY_PATH));
      const next: Cache = {
        baseline: policy.baseline,
        lesson: policy.lesson
          ? {
              ...policy.lesson,
              until: now + policy.lesson.leaseSeconds * 1000,
              leaseMs: policy.lesson.leaseSeconds * 1000,
            }
          : null,
      };
      await writeState({ policy: next });
      return next;
    } catch {
      return cache;
    }
  }
  if (!cache) return cache;
  const lesson =
    hint.lesson && cache.lesson
      ? { ...cache.lesson, until: now + cache.lesson.leaseSeconds * 1000, leaseMs: cache.lesson.leaseSeconds * 1000 }
      : null;
  const next: Cache = { ...cache, lesson };
  if (lessonKey(cache.lesson) !== lessonKey(lesson) || lesson) await writeState({ policy: next });
  return next;
}

// DNR'da faqat o'z diapazonimiz: yozish va read-back. Qoida yozildi deb faqat qayta o'qilgach hisoblanadi.
async function write(web: EffectiveWeb, groupSize: number): Promise<number> {
  const rules = toDnrRules(web, groupSize).map((r) => ({ ...r, id: ID_BASE + r.id }));
  if (rules.length > ID_SPAN) throw new Error('too many rules');
  const own = (await chrome.declarativeNetRequest.getDynamicRules()).map((r) => r.id).filter(inRange);
  if (rules.length > 0 || own.length > 0) {
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: own, addRules: rules });
  }
  const back = new Set((await chrome.declarativeNetRequest.getDynamicRules()).map((r) => r.id).filter(inRange));
  if (back.size !== rules.length || !rules.every((r) => back.has(r.id))) throw new NotApplied();
  return rules.length;
}

class NotApplied extends Error {}

// Yangi ro'yxatdan o'tishda hatto revision teng bo'lsa ham eski qurilmaning qoida va tasdiqlari yaroqsiz.
export async function bindPolicy(enrollment: State['enrollment'], newClaim = false): Promise<void> {
  const owner = `${enrollment.hubOrigin}/${enrollment.siteId}/${enrollment.deviceId}`;
  if (!newClaim && (await readState('policyOwner')) === owner) return;
  await resetPolicy();
  await writeState({ policyOwner: owner });
}

export async function resetPolicy(): Promise<void> {
  await chrome.storage.local.remove(['policyOwner', 'policy', 'policyApplied', 'policySent']);
  await clearOwn();
}

async function clearOwn(): Promise<void> {
  const own = (await chrome.declarativeNetRequest.getDynamicRules()).map((r) => r.id).filter(inRange);
  if (own.length > 0) await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: own });
}

// Regex guruhi RE2 chegarasidan oshishi mumkin: bo'lmasa har pattern alohida qoida (P2c sync.ts bilan bir xil).
async function writeWeb(web: EffectiveWeb): Promise<number> {
  try {
    return await write(web, MAX_PATTERNS_PER_REGEX);
  } catch (err) {
    if (err instanceof NotApplied) throw err;
    return await write(web, 1);
  }
}

const failure = (err: unknown): Result => ({
  state: 'failed',
  code: err instanceof NotApplied ? 'not_applied' : 'dnr_rejected',
});

// Qatlam bo'yicha natija: `lesson` — to'liq (bazaviy + dars) yozuv natijasi, `baseline` — maktab blok ro'yxati.
interface Results {
  baseline: Result;
  lesson: Result;
}

async function enforce(cache: Cache): Promise<Results> {
  const web = effectiveWeb(cache.baseline.document, cache.lesson?.document ?? null);
  const key = JSON.stringify(web);
  const applied = await readState('policyApplied');
  if (applied?.key === key) {
    // Yozilgan qoidalar joyida (SW qayta tug'ilgan, brauzer ham qoldirgan): qayta yozilmaydi; `failed` natija ham
    // (hech narsa yozilmagan, count 0) shu revision uchun qayta urinilmaydi — har 10 s bir xil rad bo'lmasin.
    const present = (await chrome.declarativeNetRequest.getDynamicRules()).filter((r) => inRange(r.id)).length;
    if (present === applied.count) return { baseline: applied.baseline ?? applied.result, lesson: applied.result };
  }
  let lesson: Result = { state: 'applied' };
  let baseline: Result = lesson;
  let count = 0;
  try {
    count = await writeWeb(web);
  } catch (err) {
    lesson = failure(err);
    // Rad etilgan yangilash atomik: eski qoidalar (masalan oldingi dars allowlist'i) qolgan bo'lardi. Dars qatlami
    // qo'llanmadi, lekin maktab blok ro'yxati (ADR 0015: o'qituvchi bazaviyni bekor qila olmaydi) saqlanadi:
    // faqat bazaviy yoziladi. Bu ham rad etilsa — o'z diapazonimiz tozalanadi (cheklovsiz, receipt `failed`).
    count = 0;
    baseline = lesson;
    const baseWeb = effectiveWeb(cache.baseline.document, null);
    if (JSON.stringify(baseWeb) !== key) {
      try {
        count = await writeWeb(baseWeb);
        baseline = { state: 'applied' };
      } catch (baseErr) {
        baseline = failure(baseErr);
      }
    }
    if (baseline.state === 'failed') await clearOwn().catch(() => undefined);
  }
  await writeState({ policyApplied: { key, count, result: lesson, baseline } });
  return { baseline, lesson };
}

// Companion receipt'i: web qoidalari faqat DNR read-back'dan keyin `applied`; brauzer/OS bandlari kengaytmada
// bajarilmaydi (Google Admin boshqaradi) — halol `unsupported`.
async function sendReceipts(hub: Hub, cache: Cache, results: Results): Promise<void> {
  const base = cache.baseline;
  const baseRules: Extract<PolicyReceipt, { layer: 'baseline' }>['rules'] = {};
  if (base.document.web.blocked.length > 0) baseRules['web.blocked'] = results.baseline;
  // `web.*` helper qoidalari ro'yxatida (Windows/macOS/Linux'da helper brauzer siyosatini yozadi), lekin ChromeOS'da
  // ularni shu kengaytma DNR bilan bajaradi: yuqoridagi natija ustiga yozilmaydi.
  for (const key of activeRules('baseline', base.document, 'helper')) {
    if (!key.startsWith('web.')) baseRules[key] = { state: 'unsupported', code: 'chromeos' };
  }
  await send(hub, 'baseline', { layer: 'baseline', revision: base.revision, hash: base.hash, rules: baseRules });
  const l = cache.lesson;
  if (!l) return;
  const rules: Extract<PolicyReceipt, { layer: 'lesson' }>['rules'] = {};
  if (l.document.web.mode !== 'off') rules['web.lesson'] = results.lesson;
  await send(hub, 'lesson', { layer: 'lesson', lessonId: l.lessonId, version: l.version, hash: l.hash, rules });
}

async function send(hub: Hub, layer: Layer, receipt: PolicyReceipt): Promise<void> {
  const sent = (await readState('policySent')) ?? {};
  const key = JSON.stringify(receipt);
  const last = sent[layer];
  const now = Date.now();
  if (last && last.key === key && now >= last.at && now - last.at < RECEIPT_REFRESH_MS) return;
  await hub.json('PUT', `${POLICY_PATH}/receipt`, receipt);
  await writeState({ policySent: { ...sent, [layer]: { key, at: now } } });
}
