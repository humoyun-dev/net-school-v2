import { lessonSchema } from '@netschool/contracts';
import { inArray } from 'drizzle-orm';
import { expect } from 'vitest';
import { CLOCK, type Clock } from '../../src/common/clock.ts';
import { devices } from '../../src/db/schema.ts';
import { SessionService, sessionCookie } from '../../src/modules/identity/sessions.ts';
import type { TestApp } from '../support/app.ts';
import { setCapabilities } from '../support/caps.ts';
import { makeDeviceKey, seedDevice } from '../support/device.ts';
import { startLesson } from '../support/lesson.ts';
import { cookieFrom, seedOrg, seedRoom, seedUser } from '../support/seed.ts';
import type { SignedDevice } from './go-message-sockets.ts';

export interface CampusRoom {
  roomId: string;
  lessonId: string;
  teacherId: string;
  teacher: string;
  devices: SignedDevice[];
}

export async function seedCampusRooms(app: TestApp, roomCount: number) {
  if (!Number.isSafeInteger(roomCount) || roomCount < 1) throw new RangeError('Xonalar soni musbat butun son bo‘lsin');
  const db = app.db.db;
  const { orgId, siteId } = await seedOrg(db, 'B01 kampus');
  const sessions = app.get<SessionService>(SessionService);
  const now = app.get<Clock>(CLOCK);
  const rooms: CampusRoom[] = [];
  for (let n = 1; n <= roomCount; n++) {
    // Bir xona bitta tranzaksiyada tayyorlanadi. Dars esa commit'dan keyin odatiy HTTPS orqali ochiladi.
    const room = await db.transaction(async (tx) => {
      const roomId = await seedRoom(tx, orgId, siteId, `B01-${n}`);
      const teacherId = await seedUser(tx, orgId, `b01-${orgId}-${n}`, [{ role: 'teacher', siteId }], {
        roomIds: [roomId],
      });
      // Yuk sinovi login tezligini o‘lchamaydi. Sessiyani hub yaratadi va keyingi so‘rovlarda o‘zi tekshiradi.
      const { token } = await sessions.create(tx, teacherId);
      const teacher = cookieFrom(sessionCookie(token));
      const students: SignedDevice[] = [];
      for (let seat = 1; seat <= 30; seat++) {
        const key = makeDeviceKey();
        const id = await seedDevice(tx, orgId, siteId, key.publicKey, { roomId, hostname: `b01-${n}-pc-${seat}` });
        await setCapabilities(tx, orgId, id, { 'classroom.message': { state: 'available' } });
        students.push({ id, key });
      }
      return { roomId, teacherId, teacher, devices: students };
    });
    const started = await startLesson(app, room.teacher, room.roomId);
    expect(started.status).toBe(201);
    const lesson = lessonSchema.parse(started.json);
    expect(lesson.roomId).toBe(room.roomId);
    expect(lesson.teacherUserId).toBe(room.teacherId);
    expect(lesson.deviceIds).toEqual(room.devices.map((student) => student.id).sort());
    rooms.push({ ...room, lessonId: lesson.id });
  }

  const ids = rooms.flatMap((room) => room.devices.map((student) => student.id));
  // WSS ulanishlari tayyor bo‘lgach, o‘lchovdan oldin faqat shu sinovdagi qurilmalarning vaqtini yangilash mumkin.
  const refreshHeartbeats = async () => {
    await db
      .update(devices)
      .set({ lastHeartbeatAt: new Date(now()) })
      .where(inArray(devices.id, ids));
  };
  await refreshHeartbeats();
  return { rooms, refreshHeartbeats };
}
