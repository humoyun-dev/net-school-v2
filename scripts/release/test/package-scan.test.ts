import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { dotnetBundle, msi, msiinfoStub, pe, stub, unreadableMsi } from './stubs.ts';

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

const scan = (target: string, args: string[] = [], script = SCAN) =>
  spawnSync('sh', [script, ...args, target], {
    // UTF-8 lokal: operator qobig'idagidek.
    env: { PATH: `${join(work, 'bin')}:${process.env.PATH}`, HOME: work, LANG: 'en_US.UTF-8' },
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
    put('Companion.exe', pe(4096));
    expect(scan(dir).status).toBe(2);
  });

  test('a symlink is not followed, so the directory is not clean: exit 2', () => {
    put('NetSchool.Teacher.dll');
    symlinkSync(work, join(dir, 'link'));
    expect(scan(dir).status).toBe(2);
  });
});

describe('what is found but cannot be read is never clean', () => {
  const evidence = () => join(work, 'm14.json');
  const release = () => [
    ...['--evidence', evidence(), '--environment', 'release'],
    ...['--hub', '1.0.0', '--student', '1.0.0', '--teacher', '1.0.0'],
  ];
  const brokenReader = () => stub(join(work, 'bin'), 'msiinfo', 'process.exit(1);');
  const setupWith = (...inner: Buffer[]) => dotnetBundle(['NetSchool-Teacher-Setup.dll'], inner);

  // Nusxadan ishga tushadi: dalil yozilganda repoda __pycache__ qolsa, `verify --release` daraxtni toza demaydi.
  test('a working reader writes passed M14 evidence (control) and leaves no bytecode cache', () => {
    const tools = join(work, 'tools', 'scripts', 'migration');
    mkdirSync(tools, { recursive: true });
    for (const name of ['package-scan.sh', 'evidence.py']) copyFileSync(join(dirname(SCAN), name), join(tools, name));
    put('NetSchool.Teacher.dll');
    expect(scan(dir, release(), join(tools, 'package-scan.sh')).status).toBe(0);
    expect(JSON.parse(readFileSync(evidence(), 'utf8')).steps[0]).toMatchObject({ id: 'M14', status: 'passed' });
    expect(existsSync(join(tools, '__pycache__'))).toBe(false);
  });

  // macOS find 0400/0600 katalogni 0 kod bilan "bo'sh" deb o'qiydi. root ruxsat bitlarini chetlab o'tadi.
  test.skipIf(process.getuid?.() === 0)('a directory that cannot be searched: exit 2, no evidence', () => {
    put('NetSchool.Teacher.dll');
    const sub = join(dir, 'sub');
    mkdirSync(sub);
    writeFileSync(join(sub, 'electron.dll'), 'x');
    chmodSync(sub, 0o400);
    try {
      const run = scan(dir, release());
      expect(run.status).toBe(2);
      expect(run.stderr).toContain("ochib bo'lmaydigan katalog");
      expect(existsSync(evidence())).toBe(false);
    } finally {
      chmodSync(sub, 0o755);
    }
  });

  // UTF-8 lokalda `grep .` cp1251 yoki buzuq baytli nomli qatorni tashlab yuborardi.
  test('non-UTF-8 names in an MSI are still residue', () => {
    put('NetSchool.msi', msi(['ok.dll', '\xff.asar', '\xe2\xe5\xe1webview2.dll']));
    const run = scan(dir, release());
    expect(run.stdout).toContain('2 qoldiq');
    expect(run.status).toBe(1);
    expect(JSON.parse(readFileSync(evidence(), 'utf8')).steps[0]).toMatchObject({ id: 'M14', status: 'failed' });
  });

  test('a reader that does not run: exit 2 before anything is scanned, no evidence', () => {
    put('NetSchool.Teacher.dll');
    brokenReader();
    const run = scan(dir, release());
    expect(run.stderr).toContain("o'quvchi ishlamayapti");
    expect(run.status).toBe(2);
    expect(existsSync(evidence())).toBe(false);
  });

  // Host'da msitools bo'lsa docker zaxira yo'li ishlatilmaydi.
  test.runIf(spawnSync('sh', ['-c', 'command -v msiinfo']).status !== 0)(
    'a failing docker fallback with a Setup.exe that carries electron.dll: exit 2, no evidence',
    () => {
      put('NetSchool-Teacher-Setup.exe', setupWith(msi(['electron.dll'])));
      rmSync(join(work, 'bin', 'msiinfo'));
      stub(join(work, 'bin'), 'docker', 'process.exit(1);');
      expect(scan(dir, release()).status).toBe(2);
      expect(existsSync(evidence())).toBe(false);
    },
  );

  test('a Setup.exe in a directory whose embedded MSI cannot be read', () => {
    put('NetSchool-Teacher-Setup.exe', setupWith(unreadableMsi()));
    expect(scan(dir, release()).status).toBe(2);
    expect(existsSync(evidence())).toBe(false);
  });

  test('a second embedded MSI that cannot be read, as a target and in a directory', () => {
    const path = put('Setup.exe', setupWith(msi(['NetSchool.Teacher.dll']), unreadableMsi()));
    expect(scan(path, release()).status).toBe(2);
    expect(scan(dir).status).toBe(2);
    expect(existsSync(evidence())).toBe(false);
  });

  test('an embedded MSI in any other exe of a directory must be readable too', () => {
    const image = pe();
    unreadableMsi().copy(image, 600);
    put('NetSchool.Teacher.exe', image);
    expect(scan(dir).status).toBe(2);
  });

  test('a Setup.exe in a directory with no MSI at all', () => {
    put('NetSchool-Teacher-Setup.exe', setupWith());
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
