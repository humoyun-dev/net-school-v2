import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { loadConfig } from '../src/config/config.ts';

const base = {
  PUBLIC_ORIGIN: 'https://hub.school.lan',
  TLS_CERT: 'CERT',
  TLS_KEY: 'KEY',
  DATABASE_URL: 'postgres://u:p@db/netschool',
};

const mesh = {
  ...base,
  MESHCENTRAL_URL: 'wss://meshcentral:4430/control.ashx',
  MESHCENTRAL_USERNAME: 'netschool-api',
  MESHCENTRAL_PASSWORD: 'mc-secret-value',
  MESHCENTRAL_CA: 'MCCA',
};

function problemsOf(env: NodeJS.ProcessEnv): string {
  try {
    loadConfig(env);
  } catch (err) {
    return String(err);
  }
  return '';
}

describe('gateway config', () => {
  test('gateway requires a public origin when MeshCentral is configured', () => {
    expect(problemsOf(mesh)).toMatch(/GATEWAY_PUBLIC_ORIGIN/);
    for (const bad of ['http://hub.school.lan:8444', 'https://hub.school.lan:8444/rs', 'not a url']) {
      expect(problemsOf({ ...mesh, GATEWAY_PUBLIC_ORIGIN: bad })).toMatch(/GATEWAY_PUBLIC_ORIGIN/);
    }
    const config = loadConfig({ ...mesh, GATEWAY_PUBLIC_ORIGIN: 'https://hub.school.lan:8444' });
    expect(config.gateway).toEqual({ port: 8444, publicOrigin: 'https://hub.school.lan:8444' });
  });

  test('gateway port must differ from the API port', () => {
    const env = { ...mesh, GATEWAY_PUBLIC_ORIGIN: 'https://hub.school.lan:8444' };
    expect(problemsOf({ ...env, GATEWAY_PORT: '8443' })).toMatch(/GATEWAY_PORT/);
    expect(problemsOf({ ...env, API_PORT: '9000', GATEWAY_PORT: '9000' })).toMatch(/GATEWAY_PORT/);
    expect(problemsOf({ ...env, GATEWAY_PORT: 'abc' })).toMatch(/GATEWAY_PORT/);
    expect(problemsOf({ ...env, GATEWAY_PORT: '70000' })).toMatch(/GATEWAY_PORT/);
    expect(loadConfig({ ...env, GATEWAY_PORT: '9444' }).gateway?.port).toBe(9444);
  });

  test('no gateway without MeshCentral', () => {
    const config = loadConfig({ ...base, GATEWAY_PUBLIC_ORIGIN: 'https://hub.school.lan:8444', GATEWAY_PORT: '8443' });
    expect(config.mesh).toBeNull();
    expect(config.gateway).toBeNull();
  });
});

describe('secret files', () => {
  // MeshCentral entrypoint.sh service parolini xuddi shunday (trim) o'qiydi: ikki tomon bir xil parolni ko'radi.
  test('*_FILE values are trimmed of surrounding whitespace including CR', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ns-config-'));
    try {
      const file = join(dir, 'meshcentral_service_password');
      writeFileSync(file, ' \tmc-secret value\r\n\n');
      const { MESHCENTRAL_PASSWORD: _, ...env } = mesh;
      const config = loadConfig({
        ...env,
        MESHCENTRAL_PASSWORD_FILE: file,
        GATEWAY_PUBLIC_ORIGIN: 'https://hub.school.lan:8444',
      });
      expect(config.mesh?.password).toBe('mc-secret value');
      writeFileSync(file, ' \r\n');
      expect(problemsOf({ ...env, MESHCENTRAL_PASSWORD_FILE: file })).toMatch(/MESHCENTRAL_PASSWORD is required/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test('WEB_DIST_DIR must contain index.html', () => {
    const dir = mkdtempSync(join(tmpdir(), 'web-'));
    try {
      expect(problemsOf({ ...base, WEB_DIST_DIR: dir })).toContain('WEB_DIST_DIR must contain index.html');
      writeFileSync(join(dir, 'index.html'), '<!doctype html>');
      expect(loadConfig({ ...base, WEB_DIST_DIR: dir }).webDistDir).toBe(dir);
      expect(loadConfig(base).webDistDir).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test('extension ids are optional and validated', () => {
    expect(loadConfig(base).extensionIds).toEqual({ chrome: null, edge: null });
    const id = 'b'.repeat(32);
    expect(loadConfig({ ...base, NETSCHOOL_EXTENSION_ID_EDGE: id }).extensionIds).toEqual({ chrome: null, edge: id });
    expect(problemsOf({ ...base, NETSCHOOL_EXTENSION_ID_CHROME: 'xyz' })).toContain(
      'NETSCHOOL_EXTENSION_ID_CHROME must be a 32-letter extension id',
    );
  });
});

describe('recordings', () => {
  test('RECORDINGS_DIR yo`q bo`lsa o`chiq', () => {
    expect(loadConfig(base).recordings).toMatchObject({ dir: '/var/lib/netschool/recordings', captureEnabled: false });
    expect(loadConfig({ ...base, RECORDINGS_ENABLED: 'true' }).recordings?.captureEnabled).toBe(true);
    expect(problemsOf({ ...base, RECORDINGS_ENABLED: 'yes' })).toContain('RECORDINGS_ENABLED must be true or false');
  });
  test('default qiymatlar', () => {
    expect(loadConfig({ ...base, RECORDINGS_DIR: '/data/rec' }).recordings).toEqual({
      dir: '/data/rec',
      captureEnabled: false,
      retentionDays: 7,
      quotaBytes: 2 ** 40,
      maxSegmentBytes: 32 * 1024 ** 2,
    });
  });
  test('retention 0 xato', () => {
    expect(problemsOf({ ...base, RECORDINGS_DIR: '/data/rec', RECORDINGS_RETENTION_DAYS: '0' })).toContain(
      'RECORDINGS_RETENTION_DAYS must be a positive integer',
    );
  });
});

describe('Go front door', () => {
  test('TRUSTED_PROXY_ADDRESSES defaults to none and validates IP addresses', () => {
    expect(loadConfig(base).trustedProxies).toEqual([]);
    expect(loadConfig({ ...base, TRUSTED_PROXY_ADDRESSES: '' }).trustedProxies).toEqual([]);
    expect(
      loadConfig({ ...base, TRUSTED_PROXY_ADDRESSES: ' 172.31.250.11 , ::ffff:10.0.0.2,::1 ' }).trustedProxies,
    ).toEqual(['172.31.250.11', '10.0.0.2', '::1']);
    for (const bad of ['hub.school.lan', '10.0.0.0/24', '10.0.0.1,,nope']) {
      expect(problemsOf({ ...base, TRUSTED_PROXY_ADDRESSES: bad })).toContain(
        'TRUSTED_PROXY_ADDRESSES must be a comma-separated list of IP addresses',
      );
    }
  });

  test('HUB_WORKERS_OWNER is nest unless set to go', () => {
    expect(loadConfig(base).workersOwner).toBe('nest');
    expect(loadConfig({ ...base, HUB_WORKERS_OWNER: 'nest' }).workersOwner).toBe('nest');
    expect(loadConfig({ ...base, HUB_WORKERS_OWNER: 'go' }).workersOwner).toBe('go');
    expect(problemsOf({ ...base, HUB_WORKERS_OWNER: 'both' })).toContain('HUB_WORKERS_OWNER must be nest or go');
  });
});
