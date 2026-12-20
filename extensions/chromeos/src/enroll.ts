import { type CapabilityReport, type ClaimRequest, claimResponseSchema } from '@netschool/contracts';
import { loadConfig, TEST_BUILD } from './config.ts';
import { Hub, HubError } from './hub.ts';
import { DeviceIdentity } from './identity.ts';
import { bindPolicy, resetPolicy } from './policy.ts';
import { clearState, readState, writeState } from './state.ts';

export type EnrollResult = { deviceId: string } | { error: string };

const CLAIM_PATH = '/api/v1/enrollments/claim';
// `conflict` — shu machineId bilan bir vaqtdagi birinchi claim'lar, `device_active` — eski profil heartbeat'i hali
// to'xtamagan (≤30 s), `rate_limited` — IP bo'yicha throttle (butun sinf bitta NAT ortida). Boshqa rad o'tkinchi emas.
// SW `setTimeout` paytida o'ldirilishi mumkin: kutish qisqa (tasodifiy siljish bilan), qolganini alarm qayta urinadi.
const RETRY_MS = [1_000, 3_000, 9_000];
const RETRY_CODES = new Set(['conflict', 'device_active', 'rate_limited']);

type Attribute = 'getDirectoryDeviceId' | 'getDeviceHostname' | 'getDeviceAssetId' | 'getDeviceSerialNumber';

// Boshqarilmagan qurilmada yoki majburan o'rnatilmagan kengaytmada API yo'q yoki bo'sh qator qaytaradi.
// Callback shakli: Chrome 137'da ham ishlaydi.
function deviceAttribute(name: Attribute): Promise<string> {
  const api = chrome.enterprise?.deviceAttributes;
  if (!api) return Promise.resolve('');
  return new Promise<string>((resolve) => api[name]((value) => resolve(value ?? ''))).catch(() => '');
}

// Hub `hostname`ni `[\x21-\x7e]{1,253}` deb talab qiladi: bo'sh joy va ASCII bo'lmagan belgilar almashtiriladi.
async function hostname(): Promise<string> {
  const raw =
    (await deviceAttribute('getDeviceHostname')) ||
    (await deviceAttribute('getDeviceAssetId')) ||
    (await deviceAttribute('getDeviceSerialNumber')) ||
    'chromebook';
  return raw.replace(/[^\x21-\x7e]/g, '-').slice(0, 253);
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function claim(hub: Hub, body: ClaimRequest, sleep: (ms: number) => Promise<void>): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await hub.json('POST', CLAIM_PATH, body);
    } catch (err) {
      const wait = RETRY_MS[attempt];
      if (!(err instanceof HubError) || !RETRY_CODES.has(err.code) || wait === undefined) throw err;
      await sleep(wait * (1 + Math.random() / 2));
    }
  }
}

async function fail(error: string): Promise<EnrollResult> {
  await writeState({ enrollError: error });
  return { error };
}

async function enroll(capabilities: CapabilityReport, sleep: (ms: number) => Promise<void>): Promise<EnrollResult> {
  const config = await loadConfig();
  if (!config) return fail('not_configured');
  const saved = await readState('enrollment');
  const existing = await DeviceIdentity.load();
  if (existing && saved?.hubOrigin === config.hubOrigin) {
    await bindPolicy(saved);
    return { deviceId: saved.deviceId };
  }
  if (saved && saved.hubOrigin !== config.hubOrigin) await resetPolicy();

  // Boshqariladigan Chromebook'ning Google Admin'dagi id'si; yo'q bo'lsa zaxira id o'ylab topilmaydi.
  const machineId = TEST_BUILD ? TEST_BUILD.machineId : await deviceAttribute('getDirectoryDeviceId');
  if (!machineId) return fail('no_machine_id');

  // Kalit qayta ishlatiladi (javob yo'qolgan claim'ni qayta yuborish yoki hub almashishi): hub shu machineId'ni re-key qiladi.
  const identity = existing ?? (await DeviceIdentity.create());
  const publicKey = identity.publicKeySpki();
  let deviceId: string;
  let siteId: string;
  try {
    const raw = await claim(
      new Hub(config.hubOrigin),
      {
        token: config.enrollmentToken,
        publicKey,
        proof: await identity.claimProof(config.enrollmentToken),
        hostname: await hostname(),
        capabilities,
        platform: 'chromeos',
        machineId,
      },
      sleep,
    );
    ({ deviceId, siteId } = claimResponseSchema.parse(raw));
  } catch (err) {
    return fail(err instanceof HubError ? err.code : 'invalid_response');
  }
  const enrollment = { deviceId, siteId, hubOrigin: config.hubOrigin };
  await bindPolicy(enrollment, true);
  await writeState({ enrollment });
  await clearState('enrollError');
  return { deviceId };
}

let inflight: Promise<EnrollResult> | null = null;

// Bir vaqtda bittasi (onStartup, onInstalled va alarm birga kelishi mumkin): kalit va claim bitta bo'ladi.
export function ensureEnrolled(capabilities: CapabilityReport, sleep = defaultSleep): Promise<EnrollResult> {
  inflight ??= enroll(capabilities, sleep).finally(() => {
    inflight = null;
  });
  return inflight;
}
