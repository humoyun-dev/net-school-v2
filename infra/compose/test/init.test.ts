import { spawnSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ns-init-'));
  copyFileSync(new URL('../init.sh', import.meta.url), join(dir, 'init.sh'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const init = (arg: string) =>
  spawnSync('sh', [join(dir, 'init.sh'), arg], {
    encoding: 'utf8',
    env: { ...process.env, HOME: dir, NETSCHOOL_CA_DIR: join(dir, 'ca') },
  });
const read = (name: string) => readFileSync(join(dir, name));
const cert = () => new X509Certificate(read('secrets/api_tls_cert'));
// Sertifikatdan boshqa hamma narsa: sirlar, .env va CA.
const rest = () =>
  ['.env', ...['secrets', 'ca'].flatMap((d) => readdirSync(join(dir, d)).map((f) => `${d}/${f}`))]
    .filter((f) => f !== 'secrets/api_tls_cert')
    .sort()
    .map((f) => [f, createHash('sha256').update(read(f)).digest('hex')]);

test('a renewed certificate keeps the key, the addresses, the CA and every other secret', () => {
  // Ikkinchi manzil qo'lda qo'shilgan hub: init.sh uni bilmaydi, yangi sertifikatda ham qolishi kerak.
  expect(init('hub.local,IP:127.0.0.1').status).toBe(0);
  const [old, others] = [cert(), rest()];
  const run = init('--renew-cert');
  expect(run.stderr).toBe('');
  expect(run.status).toBe(0);
  const fresh = cert();
  expect(fresh.serialNumber).not.toBe(old.serialNumber);
  expect(fresh.subjectAltName).toBe(old.subjectAltName);
  expect(fresh.subjectAltName).toBe('DNS:hub.local, IP Address:127.0.0.1');
  expect(fresh.verify(new X509Certificate(read('secrets/hub-ca.pem')).publicKey)).toBe(true);
  expect(rest()).toEqual(others);
  // Konteynerdagi foydalanuvchi o'qiy olsin.
  expect(statSync(join(dir, 'secrets/api_tls_cert')).mode & 0o777).toBe(0o644);
});

test('another CA key or a hub that is not set up changes nothing', () => {
  expect(init('--renew-cert').status).toBe(1);
  expect(init('10.0.0.5').status).toBe(0);
  const [before, others] = [read('secrets/api_tls_cert'), rest()];
  const other = spawnSync('openssl', ['genrsa', '2048'], { encoding: 'utf8' }).stdout;
  const key = read('ca/hub-ca.key');
  writeFileSync(join(dir, 'ca/hub-ca.key'), other);
  const run = init('--renew-cert');
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('eskisi joyida');
  writeFileSync(join(dir, 'ca/hub-ca.key'), key);
  expect(read('secrets/api_tls_cert')).toEqual(before);
  expect(rest()).toEqual(others);
  // Maktabning o'z CA'si bergan sertifikat: hubning CA'si bilan almashtirilmaydi.
  const school = join(dir, 'school.key');
  const signed = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', '/CN=School CA'];
  const own = spawnSync('openssl', [...signed, '-addext', 'subjectAltName=IP:10.0.0.5', '-keyout', school], {
    encoding: 'utf8',
  });
  writeFileSync(join(dir, 'secrets/api_tls_cert'), own.stdout);
  const foreign = init('--renew-cert');
  expect(foreign.status).toBe(1);
  expect(foreign.stderr).toContain("maktab CA'simi");
  expect(read('secrets/api_tls_cert').toString()).toBe(own.stdout);
  expect(rest()).toEqual(others);
  // Sozlangan hubni qayta init qilish ham sirlarni almashtirmaydi.
  expect(init('10.0.0.6').status).toBe(1);
  expect(rest()).toEqual(others);
});
