import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.ts';
import { commands, commandTargets, lessons, powerActions, powerActionTargets } from '../../db/schema.ts';

const MINUTE = 60_000;

type LessonRow = typeof lessons.$inferSelect;

// Ogohlantirish yopilgan dars qurilmalariga ham yetadi: hub yopilgan dars uchun faqat `message.show` yetkazadi.
export async function warnRestart(
  tx: Db,
  lesson: LessonRow,
  deviceIds: string[],
  now: number,
  delayMinutes: 1 | 10,
  issuedBy: string,
): Promise<void> {
  const at = new Date(now);
  const [command] = await tx
    .insert(commands)
    .values({
      organizationId: lesson.organizationId,
      siteId: lesson.siteId,
      lessonId: lesson.id,
      issuedBy,
      type: 'message.show',
      payload: { text: `Dars tugadi. Ishingizni saqlang: kompyuter ${delayMinutes} daqiqadan keyin qayta yuklanadi.` },
      issuedAt: at,
      // Matn nisbiy ("N daqiqadan keyin"): kech yetsa yolg'on bo'ladi, shuning uchun 1 daqiqa yashaydi.
      expiresAt: new Date(now + MINUTE),
    })
    .returning({ id: commands.id });
  if (!command) throw new Error('command insert failed');
  await tx.insert(commandTargets).values(
    deviceIds.map((deviceId) => ({
      commandId: command.id,
      deviceId,
      organizationId: lesson.organizationId,
      status: 'pending',
      updatedAt: at,
    })),
  );
}

// Qayta yuklash — oddiy rejalashtirilgan quvvat amali (ADR 0010): PowerWorker bajaradi, majburiy bosqich ham o'shada.
export async function scheduleRestart(
  tx: Db,
  lesson: LessonRow,
  deviceIds: string[],
  now: number,
  delayMinutes: 1 | 10,
  requestedBy: string,
): Promise<void> {
  if (deviceIds.length === 0) return;
  await tx.insert(powerActions).values({
    organizationId: lesson.organizationId,
    lessonId: lesson.id,
    type: 'reboot',
    scope: { kind: 'devices', deviceIds },
    siteIds: [lesson.siteId],
    status: 'scheduled',
    runAt: new Date(now + delayMinutes * MINUTE),
    requestedBy,
    createdAt: new Date(now),
  });
  await warnRestart(tx, lesson, deviceIds, now, delayMinutes, requestedBy);
}

// Yetib bormagan ogohlantirishlar: yopilgan darsda ochiq `message.show` faqat shular.
export async function withdrawWarnings(tx: Db, lessonIds: string[], now: number): Promise<void> {
  if (lessonIds.length === 0) return;
  const at = new Date(now);
  await tx
    .update(commandTargets)
    .set({ status: 'cancelled', updatedAt: at, finishedAt: at })
    .where(
      and(
        inArray(commandTargets.status, ['pending', 'sent']),
        inArray(
          commandTargets.commandId,
          tx
            .select({ id: commands.id })
            .from(commands)
            .where(and(inArray(commands.lessonId, lessonIds), eq(commands.type, 'message.show'))),
        ),
      ),
    );
}

// Yangi dars: shu xonaning va shu qurilmalarning (boshqa xonadan ko'chirilgan) dars-tugashi qayta yuklashi to'xtaydi.
// Boshlanmagan amal bekor qilinadi; boshlanganida ham yumshoq, ham majburiy bosqichning qolgan yuborishlari to'xtaydi.
export async function cancelRestarts(
  tx: Db,
  room: { id: string; organizationId: string },
  deviceIds: string[],
  now: number,
): Promise<void> {
  const rows = await tx
    .select({ action: powerActions, roomId: lessons.roomId })
    .from(powerActions)
    .innerJoin(lessons, eq(lessons.id, powerActions.lessonId))
    .where(
      and(eq(powerActions.organizationId, room.organizationId), inArray(powerActions.status, ['scheduled', 'running'])),
    )
    // PowerWorker shu qatorni qulflagan bo'lsa kutiladi va yangi holati ko'riladi.
    .for('update', { of: powerActions });
  const incoming = new Set(deviceIds);
  const hit = rows.filter(
    (r) => r.roomId === room.id || (r.action.scope as { deviceIds: string[] }).deviceIds.some((d) => incoming.has(d)),
  );
  const at = new Date(now);
  for (const { action } of hit) {
    if (action.status === 'scheduled') {
      await tx.update(powerActions).set({ status: 'cancelled', completedAt: at }).where(eq(powerActions.id, action.id));
    } else {
      await tx
        .update(powerActionTargets)
        .set({ status: 'cancelled', finishedAt: at, updatedAt: at })
        .where(
          and(eq(powerActionTargets.actionId, action.id), inArray(powerActionTargets.status, ['pending', 'sent'])),
        );
    }
  }
  await withdrawWarnings(
    tx,
    hit.flatMap((r) => (r.action.lessonId ? [r.action.lessonId] : [])),
    now,
  );
}
