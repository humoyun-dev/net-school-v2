import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { type MediaConfig, profileMigration } from './go-message-fixture.ts';

export interface LiveKitCall {
  path: string;
  body: { name?: string; room?: string; emptyTimeout?: number };
  claims: { iss: string; sub: string; nbf: number; exp: number; video: Record<string, unknown> };
}

export interface FakeLiveKit {
  calls: LiveKitCall[];
  // true bo‘lsa Twirp chaqiruvlari 500 qaytaradi.
  fail: boolean;
  config: MediaConfig;
}

export const KEY = 'APItest';
const SECRET = 's'.repeat(40);

// Soxta LiveKit: Twirp chaqiruvlarini yozib oladi (ikkala server ham shu yerga murojaat qiladi).
// Imzo ham tekshiriladi: noto‘g‘ri sir bilan kelgan chaqiruv 401 oladi va yozilmaydi.
export const lessonsMigration = profileMigration
  .extend<{ livekit: FakeLiveKit }>({
    // biome-ignore lint/correctness/noEmptyPattern: vitest fixture imzosi birinchi argumentda destrukturizatsiya talab qiladi
    livekit: async ({}, use) => {
      const server = createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => {
          raw += c;
        });
        req.on('end', () => {
          const token = String(req.headers.authorization).replace('Bearer ', '');
          const [header, payload, signature] = token.split('.');
          const valid = signature === createHmac('sha256', SECRET).update(`${header}.${payload}`).digest('base64url');
          if (valid) {
            state.calls.push({
              path: req.url ?? '',
              body: JSON.parse(raw || '{}'),
              claims: JSON.parse(Buffer.from(payload ?? '', 'base64url').toString()),
            });
          }
          res.writeHead(!valid ? 401 : state.fail ? 500 : 200, { 'content-type': 'application/json' }).end('{}');
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      const state: FakeLiveKit = {
        calls: [],
        fail: false,
        config: { url: `http://127.0.0.1:${port}`, apiKey: KEY, apiSecret: SECRET },
      };
      await use(state);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  })
  // Mavjud sozlamalarni boshqa `extend` chaqiruvida almashtirish kerak (tur shuni talab qiladi).
  .extend({
    recordings: true,
    media: async ({ livekit }, use) => {
      await use(livekit.config);
    },
  });
