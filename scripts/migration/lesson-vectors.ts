// Go `policy` (URL pattern, dars hujjati, content hash) va `media` (LiveKit tokeni) sinovlari uchun vektorlar:
// TS kodining o‘zidan hosil qilinadi. Yangilash: node scripts/migration/lesson-vectors.ts
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { canonical } from '../../apps/api/src/common/canonical-json.ts';
import { accessToken } from '../../apps/api/src/modules/media/livekit.ts';
import { lessonDocumentSchema } from '../../packages/contracts/src/api/v1/policy.ts';
import { normalizePattern } from '../../packages/domain/src/policy/url-pattern.ts';

const SOURCES = ['packages/domain/src/policy/url-pattern.ts', 'apps/api/src/modules/media/livekit.ts'];
export const VECTORS_PATH = fileURLToPath(new URL('../../tests/migration/lesson-vectors.json', import.meta.url));

// Har xil chekka holatlar: sxema, port, wildcard, IDN, IPv4, yo‘l kanonizatsiyasi, uzunlik.
const PATTERNS = [
  'Docs.Example.com',
  '  docs.example.com  ',
  'https://Docs.Example.com/',
  'HTTP://a.b/Path/X',
  'example.com:8080/Foo',
  'example.com:65535',
  'example.com:65536',
  'example.com:123456',
  '*.Example.COM',
  '*.',
  '*',
  '**.a.b',
  'a.b/',
  'a.b//',
  'a.b/x//y/',
  'a.b/./x',
  'a.b/../x',
  'a.b/%64ocs',
  'a.b/x;y',
  'a.b/Ünicode',
  'a.b?x=1',
  'a.b#frag',
  'a b.com',
  'a..b',
  '.a.b',
  'a.b.',
  'a.b..',
  '-a-.b-',
  'a_b.com',
  'localhost',
  '127.0.0.1',
  '127.1',
  '1.2.3',
  '1.2.3.4.5',
  '0x7f.1',
  '0x7f.0x0.0x0.0x1',
  '010.1.1.1',
  '300.1.1.1',
  '256.256.256.256',
  '4294967295',
  '4294967296',
  'example.123',
  'example.0x1',
  'a1.2b',
  'bücher.de',
  'BÜCHER.DE/Pfad',
  'xn--bcher-kva.de',
  'XN--BCHER-KVA.de',
  'xn--',
  'xn--a.b',
  'уз.уз',
  'ўқув.уз',
  'faß.de',
  'ǅ.example',
  'ｅｘａｍｐｌｅ.com',
  '１２７.０.０.１',
  'a­.b',
  'a‍.b',
  'ab--c.com',
  'javascript:alert(1)',
  'javascript:1',
  'data:text/plain,hi',
  'ftp://a.b',
  'ws://a.b',
  'mailto:x@y.z',
  'file:///etc/passwd',
  'foo:bar',
  'foo:80',
  'a.b:80/x',
  '[::1]',
  'user@host.com',
  'a.b/%2f',
  `${'x'.repeat(63)}.com`,
  `${'a'.repeat(280)}.com`,
  `${'a'.repeat(297)}.co`,
  `${'a.'.repeat(149)}b`,
  '',
  '   ',
  '/',
  '/path',
  '😀.com',
  '﻿a.b',
  'Ａ.B',
  'ß',
  'á.b',
];

const DOCUMENTS = [
  { schemaVersion: 1, web: { mode: 'off', patterns: [] } },
  { schemaVersion: 1, web: { mode: 'allowlist', patterns: ['Docs.Example.com', 'docs.example.com', 'b.com/X'] } },
  { schemaVersion: 1, web: { mode: 'blocklist', patterns: ['game.com', 'https://GAME.com/', 'a.com'] } },
  { schemaVersion: 1.0, web: { mode: 'off', patterns: [] } },
  { schemaVersion: 2, web: { mode: 'off', patterns: [] } },
  { schemaVersion: '1', web: { mode: 'off', patterns: [] } },
  { schemaVersion: 1, web: { mode: 'other', patterns: [] } },
  { schemaVersion: 1, web: { mode: 'off' } },
  { schemaVersion: 1, web: { patterns: [] } },
  { schemaVersion: 1, web: { mode: 'off', patterns: [], extra: 1 } },
  { schemaVersion: 1, web: { mode: 'off', patterns: [1] } },
  { schemaVersion: 1, web: { mode: 'off', patterns: ['bad pattern'] } },
  { schemaVersion: 1, web: { mode: 'off', patterns: null } },
  { schemaVersion: 1, web: { mode: 'off', patterns: ['ok.com', 'javascript:x'] } },
  { schemaVersion: 1, web: { mode: 'allowlist', patterns: Array.from({ length: 500 }, (_, i) => `h${i}.com`) } },
  { schemaVersion: 1, web: { mode: 'allowlist', patterns: Array.from({ length: 501 }, (_, i) => `h${i}.com`) } },
  {
    schemaVersion: 1,
    web: { mode: 'allowlist', patterns: [...Array.from({ length: 500 }, () => 'same.com'), 'x.com'] },
  },
  { schemaVersion: 1 },
  { web: { mode: 'off', patterns: [] } },
  { schemaVersion: 1, web: { mode: 'off', patterns: [] }, extra: true },
  { schemaVersion: 1, web: [] },
  { schemaVersion: 1, web: null },
  [],
  null,
  'text',
];

const SECRET = 's'.repeat(40);
const TOKENS = [
  {
    identity: 'user-1',
    video: {
      room: 'room-1',
      roomJoin: true,
      canPublish: true,
      canSubscribe: false,
      canPublishData: false,
      canPublishSources: ['screen_share', 'screen_share_audio'],
    },
    nowMs: 1_800_000_000_123,
  },
  {
    identity: 'device-1',
    video: {
      room: 'room-2',
      roomJoin: true,
      canPublish: false,
      canSubscribe: true,
      canPublishData: false,
      hidden: true,
    },
    nowMs: 1_800_000_999_999,
  },
  {
    identity: 'presenter-r',
    video: {
      room: 'r',
      roomJoin: true,
      canPublish: true,
      canSubscribe: false,
      canPublishData: false,
      canPublishSources: ['screen_share'],
    },
    nowMs: 1_700_000_000_000,
  },
  { identity: 'netschool-hub', video: { roomCreate: true }, nowMs: 1_800_000_000_000 },
];

export function generate(): string {
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  return `${JSON.stringify(
    {
      sources: Object.fromEntries(
        SOURCES.map((s) => [s, sha256(readFileSync(new URL(`../../${s}`, import.meta.url), 'utf8'))]),
      ),
      patterns: PATTERNS.map((input) => ({ input, normalized: normalizePattern(input) })),
      documents: DOCUMENTS.map((input) => {
        const parsed = lessonDocumentSchema.safeParse(input);
        return parsed.success
          ? {
              input,
              valid: true,
              document: parsed.data,
              canonical: canonical(parsed.data),
              hash: sha256(canonical(parsed.data)),
            }
          : { input, valid: false };
      }),
      apiKey: 'APItest',
      apiSecret: SECRET,
      tokens: TOKENS.map((t) => ({
        ...t,
        token: accessToken({ url: 'http://x', apiKey: 'APItest', apiSecret: SECRET }, t.identity, t.video, t.nowMs),
      })),
    },
    null,
    2,
  )}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(VECTORS_PATH, generate());
