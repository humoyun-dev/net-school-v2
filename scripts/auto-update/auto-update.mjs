// Hub avtomatik yangilanishi (ADR 0032). Hub kompyuterida launchd (macOS) yoki systemd timer (Linux) har 5 daqiqada
// ishga tushiradi. main'da yangi commit bo'lsa, CI yashil va dars yo'q bo'lsa: baza zaxirasi, hubni qayta yig'ish
// (sog'lomlik tekshiruvi, yiqilsa oldingi commit'ga qaytish); kompyuter paketiga tegishli o'zgarish bo'lsa imzolangan
// reliz, hubga yuklash, hamma kompyuterlarga yangilanish va GitHub Release. Imzo kaliti shu kompyuterdan chiqmaydi.
// Parol va tokenlar log'ga yozilmaydi.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  backupsToPrune,
  ciJobs,
  ciVerdict,
  decide,
  meshPinChanged,
  needsPcRelease,
  releaseArtifacts,
  replacesUpdate,
} from './lib.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const composeDir = join(root, 'infra', 'compose');
const stateDir = process.env.NETSCHOOL_AUTO_UPDATE_DIR ?? join(homedir(), '.netschool', 'auto-update');
const statePath = join(stateDir, 'state.json');
const logPath = join(stateDir, 'auto-update.log');
const lockDir = join(stateDir, 'lock');
const KEEP_BACKUPS = 10;
const HEALTH_TIMEOUT_MS = 180_000;
const LOCK_STALE_MS = 2 * 60 * 60 * 1000;
const MAX_RELEASE_ATTEMPTS = 3;
// `--dry-run`: faqat qarorni chiqaradi (hech narsa o'zgartirilmaydi, holat ham yozilmaydi).
const dryRun = process.argv.includes('--dry-run');

function log(msg) {
  appendFileSync(logPath, `${new Date().toISOString()} ${msg}\n`);
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: opts.cwd ?? root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
  }).trim();
}

// COMPOSE_FILE (masalan `compose.yaml:compose.poc.yaml:compose.media.yaml`) launchd/systemd muhitidan olinadi.
const compose = (args) => run('docker', ['compose', ...args], { cwd: composeDir });
const sql = (query) =>
  compose(['exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'netschool', '-At', '-c', query]);

function readState() {
  return existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
}

// Nom almashtirish ham diskka yetib borsin: keyingi qadam Git HEAD'ni o'zgartirishi mumkin.
function publishFile(tmp, dest) {
  renameSync(tmp, dest);
  const dir = openSync(dirname(dest), 'r');
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

function writeState(s) {
  const tmp = `${statePath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600, flush: true });
  publishFile(tmp, statePath);
}

function envValue(name) {
  const line = readFileSync(join(composeDir, '.env'), 'utf8')
    .split('\n')
    .find((l) => l.startsWith(`${name}=`));
  return line?.slice(name.length + 1).trim() ?? null;
}

// Hub'ga shu kompyuterning o'zidan (127.0.0.1) ulanamiz, sertifikat PUBLIC_ORIGIN nomi bo'yicha tekshiriladi (TLS o'chirilmaydi).
function hubTls() {
  const origin = envValue('PUBLIC_ORIGIN');
  if (!origin) throw new Error("infra/compose/.env: PUBLIC_ORIGIN yo'q");
  const url = new URL(origin);
  const port = url.port || '443';
  const ca = join(composeDir, 'secrets', 'hub-ca.pem');
  return {
    origin: url.origin,
    args: ['--resolve', `${url.hostname}:${port}:127.0.0.1`, ...(existsSync(ca) ? ['--cacert', ca] : [])],
  };
}

function healthy() {
  const { origin, args } = hubTls();
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const reply = run('curl', [
        '-fsS',
        '-w',
        '\n%{http_code} %{content_type}',
        '-m',
        '5',
        ...args,
        `${origin}/api/v1/healthz`,
      ]);
      const split = reply.lastIndexOf('\n');
      if (/^200 application\/json(?:;|$)/i.test(reply.slice(split + 1))) {
        const body = JSON.parse(reply.slice(0, split));
        if (body.status === 'ok' && body.db === 'ok') return true;
      }
    } catch {}
    execFileSync('sleep', ['5']);
  }
  return false;
}

function backup(sha) {
  const dir = join(composeDir, 'secrets');
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const file = join(dir, `backup-netschool-auto-${stamp}-${sha.slice(0, 7)}.sql`);
  const tmp = `${file}.part`;
  try {
    const fd = openSync(tmp, 'w+', 0o600);
    try {
      execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'pg_dump', '-U', 'postgres', '-d', 'netschool'], {
        cwd: composeDir,
        stdio: ['ignore', fd, 'pipe'],
      });
      const tail = Buffer.alloc(Math.min(4096, fstatSync(fd).size));
      const n = readSync(fd, tail, 0, tail.length, fstatSync(fd).size - tail.length);
      if (!tail.toString('utf8', 0, n).includes('-- PostgreSQL database dump complete'))
        throw new Error("zaxira to'liq emas");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    publishFile(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  for (const old of backupsToPrune(readdirSync(dir), KEEP_BACKUPS)) rmSync(join(dir, old));
  return file;
}

// package.json dagi `meshcentral:agents`. pnpm orqali emas: u avval ishlab turgan checkout'da `install` qilib yuborishi mumkin.
const MESH_AGENTS = [
  'infra/meshcentral/upstream/agents/check-releases.js',
  '--output',
  'infra/meshcentral/agent-cache',
];

// Yig'ish xatosi ham "sog'lom emas" hisoblanadi: orqaga qaytish ishlashi kerak.
function safeRebuild(pinChanged, rollback = false) {
  try {
    // `git merge` va `git reset` submodule faylini almashtirmaydi, image esa MeshCentral va agentlarni shu papkalardan oladi.
    run('git', ['submodule', 'update', '--init']);
    if (pinChanged)
      try {
        run(process.execPath, MESH_AGENTS);
      } catch (err) {
        if (!rollback) throw err;
        // Tarmoq yo'qligi eski hubni ko'tarishga to'siq bo'lmasin: agentlarsiz ham panel va darslar ishlaydi.
        log(
          `eski MeshCentral agentlari olinmadi (${err.message.split('\n')[0]}): "pnpm meshcentral:agents" ni bajarib, hubni qo'lda qayta yig'ing`,
        );
      }
    compose(['up', '-d', '--build']);
  } catch (err) {
    log(`yig'ish xatosi: ${err.message.split('\n')[0]}`);
    return false;
  }
  return healthy();
}

function finishDeploy(state) {
  const { prev, sha, base } = state.pendingDeploy;
  const pinChanged = meshPinChanged(run('git', ['diff', '--name-only', `${prev}..${sha}`]).split('\n'));
  if (!state.pendingDeploy.rollback) {
    run('git', ['merge', '--ff-only', '-q', sha]);
    if (safeRebuild(pinChanged)) {
      state.deployed = sha;
      const changed = run('git', ['diff', '--name-only', `${base}..${sha}`]).split('\n');
      if (needsPcRelease(changed)) state.release = { base, sha, attempts: 0 };
      delete state.pendingDeploy;
      writeState(state);
      log(`hub ${sha.slice(0, 7)} sog'lom`);
      return;
    }
    state.pendingDeploy.rollback = true;
    writeState(state);
  }
  // Qaytish ham uzilishi mumkin: eski konteyner sog'lom bo'lguncha bosqich saqlanadi.
  run('git', ['reset', '--keep', prev]);
  if (!safeRebuild(pinChanged, true)) throw new Error('oldingi hub tiklanmadi');
  state.failedSha = sha;
  delete state.pendingDeploy;
  writeState(state);
}

// Hub API (admin). Parol vaqtinchalik 0600 faylda, buyruq qatorida ham, log'da ham ko'rinmaydi.
function withHub(fn) {
  const { origin, args } = hubTls();
  const tmp = mkdtempSync(join(tmpdir(), 'ns-auto-'));
  const jar = join(tmp, 'cookies');
  const api = (method, path, extra = []) =>
    run('curl', [
      '-sS',
      '--fail-with-body',
      '-X',
      method,
      '-b',
      jar,
      '-c',
      jar,
      ...args,
      '-H',
      `Origin: ${origin}`,
      ...extra,
      `${origin}${path}`,
    ]);
  const json = (method, path, body) =>
    JSON.parse(
      api(method, path, [
        '-H',
        'Content-Type: application/json',
        '-H',
        `Idempotency-Key: ${randomUUID()}`,
        '--data',
        JSON.stringify(body),
      ]) || 'null',
    );
  try {
    const login = join(tmp, 'login.json');
    const password = readFileSync(join(composeDir, 'secrets', 'admin_password'), 'utf8').trim();
    writeFileSync(login, JSON.stringify({ username: process.env.NETSCHOOL_ADMIN_USER ?? 'admin', password }), {
      mode: 0o600,
    });
    api('POST', '/api/v1/auth/login', [
      '-H',
      'Content-Type: application/json',
      '--data',
      `@${login}`,
      '-o',
      '/dev/null',
    ]);
    rmSync(login);
    return fn({ api, json });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function publishToHub({ nsu, version }) {
  return withHub(({ api, json }) => {
    const name = nsu.split('/').pop();
    const pkg = JSON.parse(
      api('POST', `/api/v1/software/packages?name=NetSchool&version=${encodeURIComponent(version)}&fileName=${name}`, [
        '-H',
        'Content-Type: application/octet-stream',
        '--data-binary',
        `@${nsu}`,
      ]),
    );
    const old = JSON.parse(api('GET', '/api/v1/software/actions')).actions.filter(
      (a) => a.type === 'update' && a.packageName === 'NetSchool' && ['running', 'paused'].includes(a.status),
    );
    const req = { type: 'update', packageId: pkg.id, scope: { kind: 'organization' }, batchSize: 50 };
    const { deviceCount, eligibleCount } = json('POST', '/api/v1/software/actions/preview', req);
    if ((eligibleCount ?? deviceCount) === 0) return `paket ${version} yuklandi, mos kompyuter yo'q`;
    const created = json('POST', '/api/v1/software/actions', { ...req, confirmDeviceCount: deviceCount });
    const detail = (id) => JSON.parse(api('GET', `/api/v1/software/actions/${id}`));
    const current = detail(created.id);
    for (const a of old) {
      if (replacesUpdate(current, detail(a.id))) json('POST', `/api/v1/software/actions/${a.id}/cancel`, {});
    }
    return `paket ${version} yuklandi, ${eligibleCount ?? deviceCount} ta kompyuterga yangilanish navbatda`;
  });
}

function release(state) {
  const r = state.release;
  r.attempts = (r.attempts ?? 0) + 1;
  writeState(state);
  const checkout = mkdtempSync(join(tmpdir(), 'ns-release-'));
  run('git', ['worktree', 'add', '--detach', checkout, r.sha]);
  try {
    run('pnpm', ['install', '--frozen-lockfile'], { cwd: checkout });
    const out = run('pnpm', ['release'], { cwd: checkout });
    const art = releaseArtifacts(out);
    if (!art) throw new Error('reliz chiqishidan paket topilmadi');
    // Qo'lda o'rnatish uchun avvalgi chiqish papkasida ham tayyor nusxa qolsin.
    const outDir = join(root, 'apps', 'companion', 'out');
    mkdirSync(outDir, { recursive: true });
    for (const file of [art.nsu, art.zip]) {
      const dest = join(outDir, basename(file));
      const tmp = `${dest}.${randomUUID()}.tmp`;
      try {
        copyFileSync(file, tmp);
        renameSync(tmp, dest);
      } finally {
        rmSync(tmp, { force: true });
      }
    }
    log(publishToHub(art));
    try {
      const notes = run('git', ['log', '--oneline', '--no-merges', `${r.base}..${r.sha}`]).slice(0, 20_000);
      run('gh', [
        'release',
        'create',
        `netschool-${art.version}`,
        art.nsu,
        art.zip,
        '--target',
        r.sha,
        '--title',
        `NetSchool ${art.version}`,
        '--notes',
        `Avtomatik reliz (ADR 0032).\n\n${notes}`,
      ]);
      log(`GitHub Release netschool-${art.version}`);
    } catch (err) {
      log(`GitHub Release chiqmadi (hub va kompyuterlar yangilandi): ${err.message.split('\n')[0]}`);
    }
  } finally {
    run('git', ['worktree', 'remove', '--force', checkout]);
  }
  delete state.release;
}

function lock() {
  // Eski skript birinchi yangilash paytida hali ishlayotgan bo'lishi mumkin.
  if (existsSync(lockDir) && Date.now() - statSync(lockDir).mtimeMs < LOCK_STALE_MS) return null;
  const db = new DatabaseSync(join(stateDir, 'lock.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    return db;
  } catch (err) {
    db.close();
    if (err.errcode === 5) return null; // SQLITE_BUSY: boshqa sikl ishlayapti.
    throw err;
  }
}

function cycle() {
  const state = readState();
  const head = run('git', ['rev-parse', 'HEAD']);
  if (state.pendingDeploy) {
    const { prev, sha } = state.pendingDeploy;
    if (
      ![prev, sha].includes(head) ||
      run('git', ['branch', '--show-current']) !== 'main' ||
      // Merge'dan keyin uzilgan bo'lsa submodule hali eski: bu egasining o'zgarishi emas, uni finishDeploy() moslaydi.
      run('git', ['status', '--porcelain', '--untracked-files=no', '--ignore-submodules'])
    )
      return;
    if (dryRun) {
      console.log(`chala deploy: ${sha}`);
      return;
    }
    const pg = compose(['ps', '--status', 'running', '-q', 'postgres']);
    if (pg) {
      try {
        if (Number(sql("select count(*) from lessons where status = 'active'")) > 0) return;
      } catch {
        log('chala deploy: baza javob bermadi, konteynerlar tiklanadi');
      }
    }
    finishDeploy(state);
    return;
  }
  run('git', ['fetch', '--no-tags', '-q', 'origin', 'main']);
  const remote = run('git', ['rev-parse', 'origin/main']);
  let verdict = { action: 'idle', reason: 'up_to_date' };
  if (head !== remote) {
    let fastForward = true;
    try {
      run('git', ['merge-base', '--is-ancestor', 'HEAD', 'origin/main']);
    } catch {
      fastForward = false;
    }
    const runs = JSON.parse(
      run('gh', [
        'api',
        `repos/{owner}/{repo}/commits/${remote}/check-runs?per_page=100`,
        '-q',
        '.check_runs | map({name, status, conclusion})',
      ]),
    );
    verdict = decide({
      head,
      remote,
      branch: run('git', ['rev-parse', '--abbrev-ref', 'HEAD']),
      dirty: run('git', ['status', '--porcelain', '--untracked-files=no']) !== '',
      fastForward,
      failedSha: state.failedSha ?? null,
      ci: ciVerdict(runs, ciJobs(run('git', ['show', 'origin/main:.github/workflows/ci.yml']))),
      activeLessons: Number(sql("select count(*) from lessons where status = 'active'")),
    });
  }
  // Har kutish sababi bir marta yoziladi (har 5 daqiqada bir xil qator log'ni to'ldirmasin).
  const key = `${verdict.reason}@${remote.slice(0, 7)}`;
  if (verdict.action === 'wait' && state.lastWait !== key) log(`kutilmoqda: ${verdict.reason} (${remote.slice(0, 7)})`);
  state.lastWait = verdict.action === 'wait' ? key : undefined;
  if (dryRun) {
    console.log(`${verdict.action}: ${verdict.reason} (HEAD ${head.slice(0, 7)}, origin/main ${remote.slice(0, 7)})`);
    return;
  }

  if (verdict.action === 'deploy') {
    const file = backup(remote);
    log(`deploy ${head.slice(0, 7)} -> ${remote.slice(0, 7)} (zaxira ${file.split('/').pop()})`);
    state.pendingDeploy = { prev: head, sha: remote, base: state.release?.base ?? head };
    writeState(state);
    finishDeploy(state);
  }

  const r = state.release;
  if (r && r.sha === run('git', ['rev-parse', 'HEAD']) && (r.attempts ?? 0) < MAX_RELEASE_ATTEMPTS) {
    try {
      release(state);
    } catch (err) {
      log(`reliz yiqildi (${r.attempts}/${MAX_RELEASE_ATTEMPTS}): ${err.message.split('\n')[0]}`);
    }
    writeState(state);
  }
  writeState(state);
}

mkdirSync(stateDir, { recursive: true, mode: 0o700 });
const guard = lock();
if (guard) {
  try {
    cycle();
  } catch (err) {
    log(`xato: ${err.message.split('\n')[0]}`);
    process.exitCode = 1;
  } finally {
    guard.close();
  }
}
