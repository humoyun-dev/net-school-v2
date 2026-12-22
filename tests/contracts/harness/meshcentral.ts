import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { generateMeshPassword } from '@netschool/meshcentral-adapter';

const run = promisify(execFile);
const upstreamDir = resolve(import.meta.dirname, '../../../infra/meshcentral/upstream');
const templatePath = resolve(import.meta.dirname, '../../../infra/meshcentral/config.template.json');
const agentLockPath = resolve(import.meta.dirname, '../../../infra/meshcentral/upstream.lock.json');
const agentCacheDir = resolve(import.meta.dirname, '../../../infra/meshcentral/agent-cache');
const READY_TIMEOUT_MS = 150_000;

export interface MeshCentralInstance {
  url: string; // wss://localhost:<port>/control.ashx
  ca: string; // datapath/root-cert-public.crt PEM
  admin: { username: string; password: string };
  restart(): Promise<void>; // bir xil datapath/port bilan to'xtatib qayta ishga tushiradi
  stop(): Promise<void>; // process kill + datapath o'chirish
}

export function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === 'object') resolvePort(address.port);
        else reject(new Error('no port'));
      });
    });
  });
}

function meshcentral(datapath: string, ...args: string[]) {
  return run(process.execPath, ['meshcentral.js', '--datapath', datapath, ...args], {
    cwd: upstreamDir,
    timeout: READY_TIMEOUT_MS,
  });
}

function httpsOk(url: string, ca: string): Promise<boolean> {
  return new Promise((done) => {
    get(url, { ca, timeout: 2_000 }, (res) => {
      res.resume();
      done(res.statusCode === 200);
    })
      .on('error', () => done(false))
      .on('timeout', function (this: { destroy(): void }) {
        this.destroy();
      });
  });
}

async function waitReady(url: string, datapath: string, logs: () => string): Promise<string> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const ca = await readFile(join(datapath, 'root-cert-public.crt'), 'utf8').catch(() => null);
    if (ca && (await httpsOk(url, ca))) return ca;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`MeshCentral ${READY_TIMEOUT_MS} ms ichida tayyor bo'lmadi:\n${logs()}`);
}

function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((r) => child.once('exit', () => r()));
}

// `pnpm meshcentral:agents` keshidagi Windows agentlarini pin sha384 ini tekshirib `<datapath>/agents` ga qo'yadi (MeshCentral
// shu katalogni birinchi o'qiydi; upstream'ga tegilmaydi). Kesh yo'q bo'lsa `false`.
async function stageAgents(datapath: string): Promise<boolean> {
  const lock = JSON.parse(await readFile(agentLockPath, 'utf8'));
  await mkdir(join(datapath, 'agents'), { recursive: true });
  for (const { name, sha384 } of lock.agentManifest.windows as { name: string; sha384: string }[]) {
    const bytes = await readFile(join(agentCacheDir, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!bytes) return false;
    if (createHash('sha384').update(bytes).digest('hex') !== sha384)
      throw new Error(`${name} pin'ga mos emas: pnpm meshcentral:agents`);
    await writeFile(join(datapath, 'agents', name), bytes);
  }
  return true;
}

// adminPassword faqat harness regressiya testi uchun; odatda tasodifiy parol.
export async function startMeshCentral(opts: { adminPassword?: string } = {}): Promise<MeshCentralInstance> {
  const datapath = await mkdtemp(join(tmpdir(), 'ns-mc-'));
  const port = await freePort();
  // Shablon asos; faqat test muhitiga xos maydonlar ustiga yoziladi.
  const config = JSON.parse(await readFile(templatePath, 'utf8'));
  Object.assign(config.settings, {
    cert: 'localhost',
    port,
    redirPort: 0,
    exactPorts: true,
    selfUpdate: false,
    lanOnly: true,
    autoBackup: false,
    filesPath: join(datapath, 'files'),
  });
  // Agent qo'yilgan bo'lsa ishlab chiqarishdagidek GitHub'dan yuklash o'chadi. Aks holda MeshCentral o'zi fonda yuklaydi va
  // o'rnatuvchi sinovi tarmoq tezligiga bog'liq bo'ladi.
  if (await stageAgents(datapath)) config.settings.agentdownloads = { enabled: false };
  await writeFile(join(datapath, 'config.json'), JSON.stringify(config, null, 2));

  const admin = { username: 'admin', password: opts.adminPassword ?? generateMeshPassword() };
  await meshcentral(
    datapath,
    '--createaccount',
    admin.username,
    // `--pass=` shakli: base64url parol '-' bilan boshlanishi mumkin, minimist esa `--pass -…`ni flag deb o'qiydi.
    `--pass=${admin.password}`,
    '--email',
    'admin@netschool.test',
  );
  await meshcentral(datapath, '--adminaccount', admin.username);

  const httpsUrl = `https://localhost:${port}/`;
  let output = '';
  let child: ChildProcess;
  const launch = async () => {
    output = '';
    child = spawn(process.execPath, ['meshcentral.js', '--datapath', datapath], { cwd: upstreamDir });
    child.stdout?.on('data', (d) => {
      output += d;
    });
    child.stderr?.on('data', (d) => {
      output += d;
    });
    return waitReady(httpsUrl, datapath, () => output);
  };
  const halt = async () => {
    child.kill('SIGTERM');
    await exited(child);
  };

  const ca = await launch();
  return {
    url: `wss://localhost:${port}/control.ashx`,
    ca,
    admin,
    async restart() {
      await halt();
      await launch();
    },
    async stop() {
      await halt();
      await rm(datapath, { recursive: true, force: true });
    },
  };
}
