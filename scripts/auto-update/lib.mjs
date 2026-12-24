// Avtomatik yangilashning qaror qismi (ADR 0032): sof funksiyalar, Docker/git/gh'siz sinaladi.

// Kompyuterlarga boradigan paketga (Companion + helper) ta'sir qiladigan yo'llar. Testlar, e2e va hujjatlar paketga
// kirmaydi: ular o'zgarsa reliz yig'ilmaydi va kompyuterlar yangilanmaydi.
const PC_PATHS = [
  'apps/companion/',
  'native/helper/',
  'packages/contracts/',
  'packages/domain/',
  'scripts/release.mjs',
  'scripts/build-helper.mjs',
  'scripts/helper/',
  'pnpm-lock.yaml',
];

export function needsPcRelease(changedFiles) {
  return changedFiles.some(
    (f) => PC_PATHS.some((p) => f === p || f.startsWith(p)) && !/(^|\/)(test|e2e)\//.test(f) && !f.endsWith('.md'),
  );
}

// MeshCentral pin'i (submodule havolasi) o'zgarganmi: agent keshi aynan shu pin'niki bo'lishi kerak.
export function meshPinChanged(changedFiles) {
  return changedFiles.includes('infra/meshcentral/upstream');
}

const RED = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale']);
const GREEN = new Set(['success', 'skipped', 'neutral']);

// `.github/workflows/ci.yml` dagi ish (job) nomlari: check-run nomi shu (ish'larda `name:` yo'q).
export function ciJobs(yaml) {
  const lines = yaml.split('\n');
  const jobs = lines.indexOf('jobs:');
  if (jobs < 0) return [];
  const names = [];
  for (const line of lines.slice(jobs + 1)) {
    if (/^\S/.test(line)) break;
    const m = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (m) names.push(m[1]);
  }
  return names;
}

// GitHub check-run'lari bo'yicha: bittasi yiqilgan — 'red'; majburiy ishlardan biri hali yo'q (push'dan keyin CI hali
// boshlanmagan) yoki tugamagan — 'pending'; hammasi o'tgan — 'green'.
export function ciVerdict(checkRuns, required = []) {
  if (checkRuns.some((r) => r.status === 'completed' && RED.has(r.conclusion))) return 'red';
  if (required.some((name) => !checkRuns.some((r) => r.name === name))) return 'pending';
  if (checkRuns.length === 0 || checkRuns.some((r) => r.status !== 'completed')) return 'pending';
  return checkRuns.every((r) => GREEN.has(r.conclusion)) ? 'green' : 'red';
}

// Bir tsikl qarori. Hech qachon egasining ishiga tegmaydi: branch main bo'lmasa, kuzatiladigan fayllar o'zgargan
// yoki lokal commit bo'lsa — kutadi. Dars paytida hub qayta ishga tushirilmaydi.
export function decide(s) {
  if (s.head === s.remote) return { action: 'idle', reason: 'up_to_date' };
  if (s.branch !== 'main') return { action: 'wait', reason: 'not_on_main' };
  if (s.dirty) return { action: 'wait', reason: 'dirty_checkout' };
  if (!s.fastForward) return { action: 'wait', reason: 'local_commits' };
  if (s.remote === s.failedSha) return { action: 'wait', reason: 'failed_before' };
  if (s.ci === 'red') return { action: 'wait', reason: 'ci_red' };
  if (s.ci !== 'green') return { action: 'wait', reason: 'ci_pending' };
  if (s.activeLessons > 0) return { action: 'wait', reason: 'lesson_active' };
  return { action: 'deploy', reason: 'new_commit' };
}

// `pnpm release` chiqishidan paket yo'llari (scripts/release.mjs shu ikki qatorni yozadi).
export function releaseArtifacts(output) {
  const nsu = output.match(/paneldan yangilash:\s+(\S+\.nsu)/)?.[1] ?? null;
  const zip = output.match(/qo'lda o'rnatish \(birinchi marta\):\s+(\S+\.zip)/)?.[1] ?? null;
  const version = nsu?.match(/netschool-([^/]+)\.nsu$/)?.[1] ?? null;
  return nsu && zip && version ? { nsu, zip, version } : null;
}

// Avtomatik zaxiralardan eng yangi `keep` tasi qoladi (nomida vaqt bor, shuning uchun alifbo tartibi = vaqt tartibi).
export function backupsToPrune(names, keep) {
  const auto = names.filter((n) => /^backup-netschool-auto-.+\.sql$/.test(n)).sort();
  return auto.slice(0, Math.max(0, auto.length - keep));
}

// Faqat yangi amal qamragan va hali bajarilmagan qurilmalarni almashtiramiz.
export function replacesUpdate(current, old) {
  if (
    current.id === old.id ||
    old.type !== 'update' ||
    old.packageName !== 'NetSchool' ||
    !['running', 'paused'].includes(old.status) ||
    !current.packageOs ||
    !current.packageArch ||
    old.packageOs !== current.packageOs ||
    old.packageArch !== current.packageArch
  )
    return false;
  const covered = new Set(
    current.targets?.filter((t) => ['pending', 'queued', 'done'].includes(t.status)).map((t) => t.deviceId),
  );
  const pending = old.targets?.filter((t) => ['pending', 'queued'].includes(t.status));
  return Boolean(pending?.length && pending.every((t) => covered.has(t.deviceId)));
}
