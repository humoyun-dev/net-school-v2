import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { DeviceKey } from '../support/device.ts';

// `build-device-host.sh` yig'gan ekransiz .NET agent (MIGRATION_DEVICE_HOST). Berilmasa e2e o'tkazib yuboriladi.
export const deviceHost = process.env.MIGRATION_DEVICE_HOST;

export interface HostKey extends DeviceKey {
  privateKeyPem: string;
}

// Companion `generateDeviceKey` formati: SPKI base64url ochiq kalit va PKCS#8 PEM.
export function makeHostKey(): HostKey {
  const pair = generateKeyPairSync('ed25519');
  return {
    publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    privateKeyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    sign: (message) => sign(null, Buffer.from(message), pair.privateKey).toString('base64url'),
  };
}

// Companion `saveEnrollment` yozadigan baytlar (machine-store.ts): device.json, device.key, hub-ca.pem.
export async function writeProfile(
  hub: { origin: string; ca: string },
  device: { id: string; siteId: string; key: HostKey },
  // Berilmasa vaqtinchalik katalog; `--agents` uchun `<root>/<i>`.
  into?: string,
): Promise<string> {
  const dir = into ?? (await mkdtemp(join(tmpdir(), 'ns-device-profile-')));
  await mkdir(dir, { recursive: true });
  const config = {
    hubOrigin: hub.origin,
    deviceId: device.id,
    siteId: device.siteId,
    publicKey: device.key.publicKey,
    enrolledAt: new Date().toISOString(),
  };
  await writeFile(join(dir, 'device.json'), `${JSON.stringify(config, null, 2)}\n`);
  await writeFile(join(dir, 'device.key'), device.key.privateKeyPem);
  await writeFile(join(dir, 'hub-ca.pem'), hub.ca);
  return dir;
}

export interface HostReply {
  http: number;
  // biome-ignore lint/suspicious/noExplicitAny: hub javobi sinov ichida erkin o'qiladi
  body: any;
}

export async function hostRequest(profile: string, method: string, path: string, body?: unknown): Promise<HostReply> {
  if (!deviceHost) throw new Error('MIGRATION_DEVICE_HOST sinov agentiga ishora qilishi kerak');
  const args = ['request', '--profile', profile, '--method', method, '--path', path];
  if (body !== undefined) args.push('--body', JSON.stringify(body));
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(deviceHost, args, { timeout: 30_000 }, (error, out) => (error ? reject(error) : resolve(out)));
  });
  return JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
}

// Helper kalitidagi hub javobini .NET parseridan o'tkazadi; natija o'qilgan maydonlar.
export async function hostParse(kind: 'helper-policy' | 'lock-state', body: unknown): Promise<unknown> {
  if (!deviceHost) throw new Error('MIGRATION_DEVICE_HOST sinov agentiga ishora qilishi kerak');
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(deviceHost, [kind, JSON.stringify(body)], { timeout: 30_000 }, (error, out) =>
      error ? reject(error) : resolve(out),
    );
  });
  return JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
}

// `enroll` rejimi (xizmatning `enroll` buyrug'i). Token muhit o'zgaruvchisida: argv'ga tushmaydi.
export async function hostEnroll(
  dirs: { profile: string; helper: string },
  token: string,
  args: string[],
  machineGuid?: string,
): Promise<{ code: number; text: string }> {
  if (!deviceHost) throw new Error('MIGRATION_DEVICE_HOST sinov agentiga ishora qilishi kerak');
  const argv = ['enroll', '--profile', dirs.profile, '--helper', dirs.helper];
  if (machineGuid) argv.push('--machine-guid', machineGuid);
  return new Promise((resolve) => {
    execFile(
      deviceHost,
      [...argv, ...args],
      { timeout: 30_000, env: { ...process.env, NETSCHOOL_ENROLL_TOKEN: token } },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? -1) : 0, text: `${stdout}\n${stderr}` }),
    );
  });
}

// `run` rejimi: stdout'dagi JSON qatorlar (`status`, `message`, `notice`) yig'iladi, stdin'ga qator yoziladi.
// biome-ignore lint/suspicious/noExplicitAny: xost qatorlari sinov ichida erkin o'qiladi
export type HostLine = any;

export interface HostRun {
  lines: HostLine[];
  child: ChildProcess;
  send(line: string): void;
  // Birinchi mos qatorni kutadi (allaqachon kelganlari ham hisobga olinadi).
  waitFor(predicate: (line: HostLine) => boolean, what: string, ms?: number): Promise<HostLine>;
  // `quit` yuboradi va chiqish kodini kutadi.
  quit(): Promise<number | null>;
  kill(): void;
}

export function runHost(profile: string, state: string, extra: string[] = []): HostRun {
  if (!deviceHost) throw new Error('MIGRATION_DEVICE_HOST sinov agentiga ishora qilishi kerak');
  const child = spawn(deviceHost, ['run', '--profile', profile, '--state', state, ...extra], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines: HostLine[] = [];
  createInterface({ input: child.stdout }).on('line', (text) => {
    try {
      lines.push(JSON.parse(text));
    } catch {
      lines.push({ type: 'garbage', text });
    }
  });
  child.stdin.on('error', () => {});
  const exited = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));
  return {
    lines,
    child,
    send: (line) => void child.stdin.write(`${line}\n`),
    async waitFor(predicate, what, ms = 20_000) {
      const deadline = Date.now() + ms;
      for (;;) {
        const found = lines.find(predicate);
        if (found) return found;
        if (child.exitCode !== null) throw new Error(`xost tugadi: ${what} kutilgan edi`);
        if (Date.now() > deadline)
          throw new Error(`vaqtida kelmadi: ${what}; qatorlar: ${JSON.stringify(lines.slice(-5))}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    },
    async quit() {
      child.stdin.write('quit\n');
      return exited;
    },
    kill: () => void child.kill('SIGKILL'),
  };
}
