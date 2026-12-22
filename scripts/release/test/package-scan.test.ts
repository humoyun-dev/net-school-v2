import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { dotnetBundle, msi, msiinfoStub, pe } from './stubs.ts';

const SCAN = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migration', 'package-scan.sh');

let work: string;
let dir: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'package-scan-'));
  dir = join(work, 'pkg');
  mkdirSync(dir);
  mkdirSync(join(work, 'bin'));
  msiinfoStub(join(work, 'bin'));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const scan = (target: string) =>
  spawnSync('sh', [SCAN, target], {
    env: { PATH: `${join(work, 'bin')}:${process.env.PATH}`, HOME: work },
    encoding: 'utf8',
  });
const put = (name: string, content: Buffer | string = 'x') => {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
};

describe('directory target', () => {
  test('a clean directory: exit 0', () => {
    put('NetSchool.Teacher.dll');
    put('NetSchool.Teacher.exe', pe());
    put('NetSchool.msi', msi(['NetSchool.Teacher.dll']));
    expect(scan(dir).status).toBe(0);
  });

  test('an MSI inside the directory is opened', () => {
    put('NetSchool.msi', msi(['NetSchool.Teacher.dll', 'electron.dll']));
    const run = scan(dir);
    expect(run.stdout).toContain('electron.dll');
    expect(run.status).toBe(1);
  });

  test('an MSI that cannot be read is not clean: exit 2', () => {
    put('NetSchool.Teacher.dll');
    put('broken.msi', 'not an msi');
    expect(scan(dir).status).toBe(2);
  });

  test.each(['WebView2Loader.dll', 'Microsoft.Web.WebView2.Core.dll', 'msedgewebview2.exe'])('%s: exit 1', (name) => {
    put(name, name.endsWith('.exe') ? pe() : 'x');
    expect(scan(dir).status).toBe(1);
  });

  test.each(['app.zip', 'setup.nsu', 'runtime.7z', 'x.msix'])('%s cannot be inspected: exit 2', (name) => {
    put('NetSchool.Teacher.dll');
    put(name);
    expect(scan(dir).status).toBe(2);
  });

  test('an archive or a nested MSI listed inside an MSI: exit 2', () => {
    put('a.msi', msi(['NetSchool.dll', 'payload.zip']));
    expect(scan(dir).status).toBe(2);
    put('a.msi', msi(['NetSchool.dll', 'inner.msi']));
    expect(scan(dir).status).toBe(2);
  });

  test('an installer exe with appended data (NSIS, SFX) is not clean: exit 2', () => {
    put('NetSchool.Teacher.dll');
    put('Companion-Setup.exe', pe(4096));
    expect(scan(dir).status).toBe(2);
  });

  test('a symlink is not followed, so the directory is not clean: exit 2', () => {
    put('NetSchool.Teacher.dll');
    symlinkSync(work, join(dir, 'link'));
    expect(scan(dir).status).toBe(2);
  });
});

describe('Setup.exe target', () => {
  const setup = (entries: string[], files = ['NetSchool.Teacher.dll']) =>
    put('Setup.exe', dotnetBundle(entries, [msi(files)]));

  test('clean bundle and MSI: exit 0', () => {
    expect(scan(setup(['NetSchool-Teacher-Setup.dll'])).status).toBe(0);
  });

  test("the bundle's own files are listed, not only the embedded MSI", () => {
    const run = scan(setup(['NetSchool-Teacher-Setup.dll', 'Microsoft.Web.WebView2.Core.dll']));
    expect(run.stdout).toContain('Microsoft.Web.WebView2.Core.dll');
    expect(run.status).toBe(1);
  });

  test('an exe that is not a .NET bundle cannot be inspected: exit 2', () => {
    const path = put('Setup.exe', Buffer.concat([pe(), msi(['NetSchool.Teacher.dll'])]));
    expect(scan(path).status).toBe(2);
  });

  test('a truncated bundle header: exit 2', () => {
    const whole = dotnetBundle(['a.dll', 'b.dll'], [msi(['NetSchool.Teacher.dll'])]);
    expect(scan(put('Setup.exe', whole.subarray(0, whole.length - 3))).status).toBe(2);
  });
});
