import { createHash, generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { makeBundle, rawPublicKey } from '../../../scripts/release/bundle.mjs';

describe('signed update bundle', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const zip = randomBytes(3000);

  test('signs a manifest that pins the zip, then appends the zip', () => {
    const bundle = makeBundle({ zip, privateKey, version: 'abc1234', sequence: 1800000000, arch: 'amd64' });
    const [magic, manifestLine, signatureLine] = bundle.subarray(0, 600).toString('latin1').split('\n');
    expect(magic).toBe('NSUPDATE1');
    expect(JSON.parse(manifestLine as string)).toEqual({
      purpose: 'netschool-companion-update',
      version: 'abc1234',
      sequence: 1800000000,
      arch: 'amd64',
      os: 'windows',
      size: zip.length,
      sha256: createHash('sha256').update(zip).digest('hex'),
    });
    expect(
      verify(null, Buffer.from(manifestLine as string), publicKey, Buffer.from(signatureLine as string, 'base64')),
    ).toBe(true);
    expect(bundle.subarray(bundle.length - zip.length).equals(zip)).toBe(true);
  });

  test('the manifest carries the target os, windows by default', () => {
    const os = (input: object) =>
      JSON.parse(
        makeBundle({ zip, privateKey, version: 'v', sequence: 1, arch: 'arm64', ...input })
          .subarray(0, 600)
          .toString('latin1')
          .split('\n')[1] as string,
      ).os;
    expect(os({})).toBe('windows');
    expect(os({ os: 'darwin' })).toBe('darwin');
  });

  test('the public key is the raw 32 bytes the helper is built with', () => {
    expect(Buffer.from(rawPublicKey(publicKey), 'base64')).toHaveLength(32);
  });
});
