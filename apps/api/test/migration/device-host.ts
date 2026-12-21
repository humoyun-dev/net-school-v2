import { execFile } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ns-device-profile-'));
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
