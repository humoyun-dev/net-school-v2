import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { centralLink, lessons, outbox } from '../src/db/schema.ts';
import { RECONCILER_ENABLED } from '../src/modules/remote-sessions/reconciler.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { createTestDb } from './support/db.ts';
import { seedOrg, seedRoom, seedUser } from './support/seed.ts';

let app: TestApp | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function dueRow(a: TestApp) {
  const { orgId } = await seedOrg(a.db.db);
  const [row] = await a.db.db
    .insert(outbox)
    .values({
      organizationId: orgId,
      topic: 'notify.devices',
      payload: { deviceIds: [] },
      createdAt: new Date(),
      nextAttemptAt: new Date(),
    })
    .returning();
  if (!row) throw new Error('outbox');
  return row.id;
}

const processedAt = async (a: TestApp, id: number) =>
  (await a.db.db.select().from(outbox).where(eq(outbox.id, id)))[0]?.processedAt;

describe('HUB_WORKERS_OWNER', () => {
  test('nest owner runs the outbox worker', async () => {
    app = await startTestApp({ workers: true, workersOwner: 'nest' });
    const id = await dueRow(app);
    await expect.poll(() => processedAt(app as TestApp, id), { timeout: 3_000, interval: 50 }).toBeInstanceOf(Date);
  });

  test('go owner leaves the outbox row untouched', async () => {
    app = await startTestApp({ workers: true, workersOwner: 'go' });
    const id = await dueRow(app);
    // 250 ms davr: bir soniya ichida nest egasi qatorni olgan bo‘lardi.
    await new Promise((r) => setTimeout(r, 1_200));
    const [row] = await app.db.db.select().from(outbox).where(eq(outbox.id, id));
    expect(row).toMatchObject({ processedAt: null, attempts: 0 });
  });
});

// Maintenance ishchisi ham egaga bo'ysunadi: muddati o'tgan darsni nest egasi (1 s davr) yopadi, go egasi tegmaydi.
async function overdueLesson(a: TestApp) {
  const { orgId, siteId } = await seedOrg(a.db.db);
  const roomId = await seedRoom(a.db.db, orgId, siteId, '101');
  const teacher = await seedUser(a.db.db, orgId, 'teacher1', [{ role: 'teacher', siteId }], { roomIds: [roomId] });
  const [row] = await a.db.db
    .insert(lessons)
    .values({
      organizationId: orgId,
      siteId,
      roomId,
      teacherUserId: teacher,
      startedAt: new Date(Date.now() - 3_600_000),
      scheduledEndAt: new Date(Date.now() - 60_000),
    })
    .returning({ id: lessons.id });
  if (!row) throw new Error('lesson');
  return row.id;
}

const statusOf = async (a: TestApp, id: string) =>
  (await a.db.db.select().from(lessons).where(eq(lessons.id, id)))[0]?.status;

describe('HUB_WORKERS_OWNER maintenance', () => {
  test('nest owner ends an overdue lesson', async () => {
    app = await startTestApp({ workers: true, workersOwner: 'nest' });
    const id = await overdueLesson(app);
    await expect.poll(() => statusOf(app as TestApp, id), { timeout: 4_000, interval: 100 }).toBe('ended');
  });

  test('go owner leaves an overdue lesson active', async () => {
    app = await startTestApp({ workers: true, workersOwner: 'go' });
    const id = await overdueLesson(app);
    // 1 s davr: ikki yarim sekundda nest egasi darsni yopgan bo'lardi.
    await new Promise((r) => setTimeout(r, 2_500));
    expect(await statusOf(app, id)).toBe('active');
  });
});

// Masofaviy sessiyalar shlyuzi Go'da: go egasida NestJS startda Go'ning tirik sessiyalarini `restart` bilan yopmaydi.
describe('HUB_WORKERS_OWNER remote reconciler', () => {
  test('nest owner runs the reconciler', async () => {
    app = await startTestApp({ workers: true, workersOwner: 'nest' });
    expect(app.get(RECONCILER_ENABLED)).toBe(true);
  });

  test('go owner leaves the reconciler to the Go hub', async () => {
    app = await startTestApp({ workers: true, workersOwner: 'go' });
    expect(app.get(RECONCILER_ENABLED)).toBe(false);
  });
});

// Kampus sinxronlashi ham ishchi: nest egasida NestJS uni bootstrap’da boshlaydi, go egasida hech qachon (Go hub bajaradi).
describe('HUB_WORKERS_OWNER campus sync', () => {
  test.each(['nest', 'go'] as const)('%s owner', async (workersOwner) => {
    const db = await createTestDb();
    try {
      await db.db.insert(centralLink).values({ id: 1, hubId: randomUUID(), joinedAt: new Date() });
      // Kalit fayli yo‘q: tick boshlanishi bilan last_error yoziladi, tarmoqqa chiqilmaydi.
      app = await startTestApp({
        db,
        workers: true,
        workersOwner,
        campus: { centralUrl: 'https://localhost:9', centralCa: '', keyFile: '/nonexistent/campus.key' },
      });
      const lastError = async () => (await db.db.select().from(centralLink))[0]?.lastError;
      if (workersOwner === 'nest') {
        await expect.poll(lastError, { timeout: 3_000, interval: 50 }).toContain('ENOENT');
      } else {
        await new Promise((r) => setTimeout(r, 1_200));
        expect(await lastError()).toBeNull();
      }
    } finally {
      await app?.close();
      app = undefined;
      await db.close();
    }
  });
});
