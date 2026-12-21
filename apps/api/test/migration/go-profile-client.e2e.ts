import { eq } from 'drizzle-orm';
import { expect } from 'vitest';
import { users } from '../../src/db/schema.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import { binary, profileMigration } from './go-message-fixture.ts';
import { probe } from './probe.ts';

profileMigration.skipIf(!binary || !process.env.TEST_DATABASE_URL)(
  '.NET GetSessionAsync Nest sessiyasini ikkala HTTPS manzilida o‘qiydi',
  async ({ hub: { nest, go } }) => {
    const db = nest.db.db;
    const { orgId, siteId } = await seedOrg(db);
    const roomId = await seedRoom(db, orgId, siteId, 'Informatika');
    const teacherRole = { role: 'teacher' as const, siteId };
    const adminRole = { role: 'school_admin' as const, siteId: null };
    const teacher = await seedUser(db, orgId, 'profile-teacher', [teacherRole], { roomIds: [roomId] });
    await db.update(users).set({ displayName: 'Sinov o‘qituvchisi' }).where(eq(users.id, teacher));
    const admin = await seedUser(db, orgId, 'profile-admin', [adminRole], { mustChangePassword: true });
    const teacherCookie = await loginAs(nest, 'profile-teacher');
    const adminCookie = await loginAs(nest, 'profile-admin');
    const revoked = await loginAs(nest, 'profile-teacher');
    expect((await nest.request('POST', '/api/v1/auth/logout', { cookie: revoked })).status).toBe(204);

    const path = '/api/v1/me';
    const requests = [teacherCookie, adminCookie, revoked].map((cookie) => ({ path, cookie }));
    const correlationId = 'native-profile-read';
    for (const endpoint of [nest, go]) {
      const rows = await probe({ ...nest, ...endpoint }, 'dotnet', correlationId, requests);
      expect(rows).toEqual([
        {
          http: 200,
          body: {
            user: {
              id: teacher,
              username: 'profile-teacher',
              displayName: 'Sinov o‘qituvchisi',
              mustChangePassword: false,
            },
            organizationId: orgId,
            assignments: [teacherRole],
            roomIds: [roomId],
          },
        },
        {
          http: 200,
          body: {
            user: { id: admin, username: 'profile-admin', displayName: 'profile-admin', mustChangePassword: true },
            organizationId: orgId,
            assignments: [adminRole],
            roomIds: [],
          },
        },
        { http: 401, body: { error: { code: 'unauthenticated', message: 'Authentication required', correlationId } } },
      ]);
    }
  },
);
