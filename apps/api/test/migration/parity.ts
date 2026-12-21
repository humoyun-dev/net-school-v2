import { expect } from 'vitest';
import type { TestApp, TestResponse } from '../support/app.ts';

type Endpoint = Pick<TestApp, 'request'>;
export type Hub = { nest: Endpoint; go: Endpoint };

export interface ParityCase {
  name: string;
  method: string;
  path: string;
  cookie?: string;
  headers?: Record<string, string>;
  // Matn xom bayt sifatida `application/json` turi bilan ketadi (buzilgan yoki katta tana), boshqa qiymat JSON qilinadi.
  body?: unknown;
  // Standart holatda har server o‘z Origin’ini oladi. `null` bo‘lsa sarlavha yuborilmaydi.
  origin?: string | null;
  expectStatus: number;
  // Faqat tartibi farq qilishi mumkin bo‘lgan javoblar uchun. Bunda baytlar va ETag solishtirilmaydi.
  normalize?(json: unknown): unknown;
}

// Xato konvertidagi correlationId ikkala serverda bir xil bo‘lishi uchun qat’iy ID yuboriladi.
const correlationId = 'parity-check';

function view(res: TestResponse, c: ParityCase) {
  return {
    status: res.status,
    ...(c.normalize
      ? { json: c.normalize(res.json) }
      : { bytes: res.bytes.toString('latin1'), etag: res.headers.get('etag') }),
    contentType: res.headers.get('content-type'),
    cacheControl: res.headers.get('cache-control'),
  };
}

// Har holatni NestJS va Go’ga yuborib, mijoz ko‘radigan javobni solishtiradi.
export async function parity(hub: Hub, cases: ParityCase[]) {
  for (const c of cases) {
    const raw = typeof c.body === 'string';
    const send = (endpoint: Endpoint) =>
      endpoint.request(c.method, c.path, {
        cookie: c.cookie,
        origin: c.origin,
        headers: {
          'x-correlation-id': correlationId,
          ...(raw ? { 'content-type': 'application/json' } : {}),
          ...c.headers,
        },
        ...(raw ? { raw: Buffer.from(c.body as string) } : { body: c.body }),
      });
    const nest = await send(hub.nest);
    expect(nest.status, `${c.name}: NestJS`).toBe(c.expectStatus);
    expect(view(await send(hub.go), c), c.name).toEqual(view(nest, c));
  }
}
