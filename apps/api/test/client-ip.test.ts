import { describe, expect, test } from 'vitest';
import { clientIpOf } from '../src/common/request-context.ts';

const trusted = new Set(['10.0.0.5', '::1']);

describe('clientIpOf', () => {
  test('uses the socket address when no proxy is trusted', () => {
    expect(clientIpOf('10.0.0.5', '1.2.3.4', new Set())).toBe('10.0.0.5');
    expect(clientIpOf(undefined, undefined, new Set())).toBe('');
  });

  test('trusted peer: the right-most forwarded entry wins', () => {
    expect(clientIpOf('10.0.0.5', '192.168.1.9', trusted)).toBe('192.168.1.9');
    // Go mijoz yuborgan qiymatning o‘ng tomoniga o‘zi ko‘rgan manzilni qo‘shadi.
    expect(clientIpOf('10.0.0.5', '6.6.6.6, 192.168.1.9', trusted)).toBe('192.168.1.9');
    expect(clientIpOf('::ffff:10.0.0.5', '2001:db8::7', trusted)).toBe('2001:db8::7');
    expect(clientIpOf('::1', '::ffff:192.168.1.9', trusted)).toBe('192.168.1.9');
  });

  test('untrusted peer: the socket address, even with the header present', () => {
    expect(clientIpOf('203.0.113.8', '192.168.1.9', trusted)).toBe('203.0.113.8');
    expect(clientIpOf('203.0.113.8', '6.6.6.6, 192.168.1.9', trusted)).toBe('203.0.113.8');
  });

  test('trusted peer without a usable header falls back to the socket address', () => {
    expect(clientIpOf('10.0.0.5', undefined, trusted)).toBe('10.0.0.5');
    expect(clientIpOf('10.0.0.5', '', trusted)).toBe('10.0.0.5');
    expect(clientIpOf('10.0.0.5', 'not-an-ip', trusted)).toBe('10.0.0.5');
    expect(clientIpOf('10.0.0.5', '1.2.3.4,', trusted)).toBe('10.0.0.5');
  });
});
