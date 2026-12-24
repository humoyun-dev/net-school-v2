import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: [
            'packages/*/test/**/*.test.ts',
            'apps/*/test/**/*.test.{ts,tsx}',
            'extensions/*/test/**/*.test.ts',
            'infra/*/test/**/*.test.ts',
            'scripts/*/test/**/*.test.ts',
          ],
          // Baza ochadigan yoki node jarayonlarini ishga tushiradigan testga to‘liq suite yukida 5 s yetmaydi.
          testTimeout: 30_000,
        },
      },
      {
        test: {
          name: 'migration',
          // Ikkala to‘plam ayni .NET sinov dasturini yig‘adi.
          fileParallelism: false,
          include: ['apps/api/test/migration/**/*.e2e.ts'],
          testTimeout: 120_000,
          hookTimeout: 60_000,
        },
      },
      {
        // Haqiqiy Electron (xvfb/ekran kerak): `pnpm test`ga kirmaydi, alohida ishga tushiriladi.
        test: {
          name: 'companion-e2e',
          include: ['apps/companion/e2e/**/*.e2e.ts'],
          testTimeout: 90_000,
          hookTimeout: 120_000,
          fileParallelism: false,
        },
      },
      {
        // A03: alohida virtual ekranda haqiqiy o‘qituvchi va talaba ilovalarini sinash.
        test: {
          name: 'classroom-lab',
          include: ['apps/companion/e2e/*.load.ts'],
          testTimeout: 300_000,
          hookTimeout: 120_000,
          fileParallelism: false,
        },
      },
      {
        // Headless Chromium + panel build: `pnpm test`ga kirmaydi (pnpm test:e2e:web).
        test: {
          name: 'web-e2e',
          include: ['apps/web/e2e/**/*.e2e.ts'],
          testTimeout: 90_000,
          hookTimeout: 120_000,
          fileParallelism: false,
        },
      },
      {
        // ChromeOS kengaytmasi (test build) Chromium'ning yangi headless rejimida, haqiqiy hub'ga qarshi:
        // `pnpm test:e2e:chromeos`. Kengaytmani test o'zi build qiladi (hub porti tasodifiy).
        test: {
          name: 'chromeos-e2e',
          include: ['extensions/chromeos/e2e/**/*.e2e.ts'],
          testTimeout: 150_000,
          hookTimeout: 120_000,
          fileParallelism: false,
        },
      },
      {
        // Haqiqiy Electron qobig'i (displey kerak): `pnpm test:e2e:desktop`.
        test: {
          name: 'desktop-e2e',
          include: ['apps/desktop/e2e/**/*.e2e.ts'],
          testTimeout: 90_000,
          hookTimeout: 120_000,
          fileParallelism: false,
        },
      },
      {
        // P2f sintetik yuk sinovi (`pnpm test:load`, TEST_DATABASE_URL bilan); CI va `pnpm test`ga kirmaydi.
        test: {
          name: 'load',
          include: ['apps/api/load/**/*.load.ts'],
          testTimeout: 300_000,
          hookTimeout: 180_000,
          fileParallelism: false,
        },
      },
      {
        // Spec §15.1 qabul mezonlari: real MeshCentral + hub + Companion yadrosi (`pnpm test:e2e`).
        test: {
          name: 'e2e',
          include: ['tests/e2e/**/*.e2e.ts'],
          testTimeout: 90_000,
          hookTimeout: 180_000,
          fileParallelism: false,
        },
      },
      {
        test: {
          name: 'contract',
          // *.contract.ts: Go hub binari (MIGRATION_GO_HUB) bilan ayni pinlangan MeshCentral holatlari.
          include: ['tests/contracts/**/*.test.ts', 'tests/contracts/**/*.contract.ts'],
          testTimeout: 60_000,
          hookTimeout: 180_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
