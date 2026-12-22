import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', 'nsmig-compose.sh');
const lab = mkdtempSync(join(tmpdir(), 'nsmig-lab-'));
afterAll(() => rmSync(lab, { recursive: true, force: true }));

const dry = (...args: string[]) =>
  spawnSync('bash', [script, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NSMIG_DRY_RUN: '1', NSMIG_LAB_DIR: lab },
  });

describe('nsmig-compose.sh', () => {
  test.each(['netschool', 'nsmig_e01', 'nsmig-', 'NSMIG-e01', 'nsmig-e01;x', ''])('rejects project name %j', (name) => {
    const run = dry(name, 'ps');
    expect(run.status).toBe(2);
    expect(run.stdout).toBe('');
  });

  test('dry run prints the isolated argv and touches nothing', () => {
    const run = dry('nsmig-e01', 'up', '-d', 'postgres');
    expect(run.status).toBe(0);
    const lines = run.stdout.trim().split('\n');
    const argv = lines.find((l) => l.startsWith('docker compose')) ?? '';
    expect(argv).toContain('-p nsmig-e01 ');
    expect(argv.match(/ -f /g)).toHaveLength(2);
    expect(argv).toContain('compose.yaml');
    expect(argv).toContain('compose.nsmig.yaml');
    expect(argv.endsWith('up -d postgres')).toBe(true);
    // Hech narsa yaratilmaydi: lab katalogi bo'sh.
    expect(existsSync(join(lab, 'compose'))).toBe(false);
  });

  test('CA directory lives in the lab copy, never in ~/.netschool', () => {
    const run = dry('nsmig-e01', 'ps');
    const ca = /^NETSCHOOL_CA_DIR=(.+)$/m.exec(run.stdout)?.[1] ?? '';
    expect(ca).toBe(join(lab, 'compose', 'nsmig-e01', 'ca'));
    expect(ca.startsWith(join(homedir(), '.netschool'))).toBe(false);
  });

  test('default lab directory keeps the CA under migration-lab, not in ~/.netschool', () => {
    const home = mkdtempSync(join(tmpdir(), 'nsmig-home-'));
    try {
      const run = spawnSync('bash', [script, 'nsmig-e01', 'ps'], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: home, NSMIG_DRY_RUN: '1' },
      });
      const ca = /^NETSCHOOL_CA_DIR=(.+)$/m.exec(run.stdout)?.[1] ?? '';
      expect(ca).toBe(join(home, '.netschool', 'migration-lab', 'compose', 'nsmig-e01', 'ca'));
      expect(ca).not.toBe(join(home, '.netschool'));
      expect(existsSync(join(home, '.netschool'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('subnet and ports cannot collide with the live hub', () => {
    const out = dry('nsmig-e01', 'ps').stdout;
    expect(out).toMatch(/^HUB_SUBNET=172\.30\.\d+\.0\/24$/m);
    expect(out).not.toContain('172.31.250');
    expect(out).toMatch(/^API_IP=172\.30\.\d+\.10$/m);
    expect(out).toMatch(/^NSMIG_REPO=\/.+/m);
  });
});
