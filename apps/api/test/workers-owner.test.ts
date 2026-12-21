import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { outbox } from '../src/db/schema.ts';
import { startTestApp, type TestApp } from './support/app.ts';
import { seedOrg } from './support/seed.ts';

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
