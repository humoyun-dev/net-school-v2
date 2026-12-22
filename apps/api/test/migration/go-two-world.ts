import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { expect } from 'vitest';
import type { Db } from '../../src/db/client.ts';
import { commands } from '../../src/db/schema.ts';
import type { TestApp } from '../support/app.ts';
import { type DeviceKey, signingInput } from '../support/device.ts';

// Ikki dunyo (ikki tashkilot) naqshi: bir xil so'rovlar ketma-ketligi NestJS va Go'da, javoblar niqoblanib solishtiriladi.

export type Endpoint = Pick<TestApp, 'request' | 'origin' | 'ca'>;
export type Step = { label: string; status: number; headers: Record<string, string | null>; body: string };

export const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g;
// Ikki tashkilotning identifikatorlari, vaqti va muddat soniyalari farq qiladi; baytlarning qolgani aynan bir xil bo'lishi shart.
export const scrub = (text: string) =>
  text
    .replace(UUID, '<uuid>')
    .replace(TIME, '<time>')
    .replace(/"remainingSeconds":\d+/g, '"remainingSeconds":<n>')
    .replace(/"(seq|cursor)":"\d+"/g, '"$1":"<n>"'); // voqealar seq'i ikki dunyo uchun umumiy hisoblagichdan

export const OCTET = { 'content-type': 'application/octet-stream' };
const SHOWN = [
  'content-type',
  'content-disposition',
  'content-length',
  'accept-ranges',
  'content-range',
  'cache-control',
];

export interface Pc {
  id: string;
  key: DeviceKey;
  helper: DeviceKey;
}

// recorder uchun dunyoning kerakli qismi.
export type Tenant = { orgId: string; cookies: Record<string, string> };

// Bitta so'rovlar ketma-ketligi; har javob scrub qilinib yozib olinadi.
export function recorder<W extends Tenant>(endpoint: Endpoint, w: W, db: Db) {
  const steps: Step[] = [];
  let ts = Date.now();
  const stamp = () => {
    ts = Math.max(ts + 1, Date.now());
    return ts;
  };
  // `sequence` buyruqning global commands.seq'i (qurilma eskirgan buyruqni shu bo'yicha tashlaydi): ikki dunyoda qiymat farq qiladi,
  // shuning uchun u dunyoning o'z buyruqlari ichidagi o'rniga (`#k`) almashtiriladi; DB'da yo'q yoki boshqa tartibdagi qiymat `#-1`/boshqa k beradi.
  const ranked = async (text: string) => {
    if (!text.includes('"sequence":"')) return text;
    const rows = await db
      .select({ seq: commands.seq })
      .from(commands)
      .where(eq(commands.organizationId, w.orgId))
      .orderBy(commands.seq);
    const seqs = rows.map((row) => String(row.seq));
    return text.replace(/"sequence":"(\d+)"/g, (_m, n: string) => `"sequence":"#${seqs.indexOf(n)}"`);
  };
  const record = async (label: string, res: Awaited<ReturnType<Endpoint['request']>>) => {
    const json = (res.headers.get('content-type') ?? '').startsWith('application/json');
    const text = res.bytes.toString('utf8');
    steps.push({
      label,
      status: res.status,
      headers: {
        ...Object.fromEntries(SHOWN.map((h) => [h, res.headers.get(h)])),
        // JSON ETag'i va uzunligi tanadagi identifikatorlar va raqamlarga bog'liq (tana baytlari scrub qilinib solishtiriladi);
        // fayl javoblarida ETag umuman bo'lmasligi shart.
        etag: json ? null : res.headers.get('etag'),
        'content-length': json ? null : res.headers.get('content-length'),
      },
      body: json || res.status === 400 ? await ranked(scrub(text)) : `bin:${res.bytes.length}:${sha(res.bytes)}`,
    });
    return res;
  };
  return {
    steps,
    stamp,
    async as(
      label: string,
      who: keyof W['cookies'] | null,
      method: string,
      path: string,
      init: Parameters<Endpoint['request']>[2] = {},
    ) {
      return record(
        label,
        await endpoint.request(method, path, { cookie: who ? w.cookies[who as string] : undefined, ...init }),
      );
    },
    async dev(
      label: string,
      pc: Pc,
      method: string,
      path: string,
      init: { body?: unknown; raw?: Buffer; helper?: boolean; headers?: Record<string, string> } = {},
    ) {
      const t = stamp();
      const key = init.helper ? pc.helper : pc.key;
      const signed = init.raw ? '' : init.body === undefined ? '' : JSON.stringify(init.body);
      const res = await endpoint.request(method, path, {
        body: init.body,
        raw: init.raw,
        origin: null,
        headers: {
          'x-ns-device-id': pc.id,
          'x-ns-timestamp': String(t),
          'x-ns-signature': key.sign(signingInput(method, path, t, signed)),
          ...(init.helper ? { 'x-ns-signer': 'helper' } : {}),
          ...(init.raw ? OCTET : {}),
          ...init.headers,
        },
      });
      return record(label, res);
    },
  };
}

export function compare(nest: Step[], go: Step[]) {
  expect(go.map((s) => s.label)).toEqual(nest.map((s) => s.label));
  for (const [i, step] of nest.entries()) expect(go[i], step.label).toEqual(step);
}
