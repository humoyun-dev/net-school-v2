// F02/F03: tashqi hubni yuk sinovi uchun to'ldiradi: bino, xonalar, o'qituvchilar (xona boshiga bitta) va partiyali enrollment tokenlari.
// Natija `seed.json` (netschool-load-seed/1) DeviceHost `agents --manifest` ga kirish: har xona uchun enrollment tokenlari va o'qituvchi login.
// Qayta yurish xavfsiz: bino, xona va foydalanuvchi nomi bo'yicha topiladi, enrollment faqat yetishmaganiga yaratiladi.
// Maxfiy: seed.json da enrollment tokenlari bor (hubda faqat hash, token faqat shu yerda). Fayl 0600 va repodan tashqarida yoziladi,
// o'qituvchi paroli faylga yozilmaydi (faqat NETSCHOOL_TEACHER_PASSWORD muhit o'zgaruvchisi).
//   NETSCHOOL_PASSWORD=… NETSCHOOL_TEACHER_PASSWORD=… node scripts/migration/load-seed.mjs --origin https://hub --ca hub-ca.pem \
//     --user admin --out ~/seed.json --rooms 10 --pcs-per-room 30 [--prefix lt] [--ttl-minutes 1440]
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { connectHub } from '../poc/hub-client.mjs';
import { cliOptions } from '../poc/hubctl.mjs';

export const SCHEMA = 'netschool-load-seed/1';
const BATCH = 60; // POST /enrollments/batch chegarasi
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const whole = (value, name, min, max) => {
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(`${name} ${min}..${max} oralig'ida butun son bo'lishi kerak`);
  return value;
};
// Hub IP bo'yicha daqiqasiga 30 ta login qabul qiladi (LoginThrottle): 429 bo'lsa oyna tugashini kutib qayta urinadi.
async function login(hub, credentials, { sleep, retryMs }) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await connectHub({ origin: hub.origin, ca: hub.ca, ...credentials });
    } catch (error) {
      if (error?.status !== 429 || attempt >= 3) throw error;
      await sleep(retryMs);
    }
  }
}
const pad = (n) => String(n).padStart(3, '0');

export async function seed(hub, options, previous = null) {
  const prefix = options.prefix ?? 'lt';
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(prefix)) throw new Error('prefix: kichik harf, raqam va "-" (31 belgigacha)');
  const rooms = whole(options.rooms, 'rooms', 1, 500);
  const perRoom = whole(options.pcsPerRoom, 'pcsPerRoom', 1, 1000);
  const ttl = whole(options.ttlMinutes ?? 1440, 'ttlMinutes', 5, 1440);
  const password = options.teacherPassword;
  if (typeof password !== 'string' || password.length < 12 || password.length > 256) {
    throw new Error("o'qituvchi paroli kamida 12 belgi (NETSCHOOL_TEACHER_PASSWORD)");
  }
  const wait = { sleep: options.sleep ?? delay, retryMs: options.retryMs ?? 61_000 };
  if (previous && previous.schema !== SCHEMA) throw new Error(`oldingi seed ${SCHEMA} emas`);

  const siteName = options.siteName ?? prefix;
  let site = (await hub.get('/api/v1/sites')).sites.find((s) => s.name === siteName);
  site ??= await hub.send('POST', '/api/v1/sites', { name: siteName });

  const roomRows = (await hub.get(`/api/v1/sites/${site.id}/rooms`)).rooms;
  const users = (await hub.get('/api/v1/users')).users;
  const enrollments = (await hub.get(`/api/v1/sites/${site.id}/enrollments`)).enrollments;
  const kept = new Map((previous?.rooms ?? []).map((r) => [r.name, r.enrollments]));
  const out = [];
  for (let n = 1; n <= rooms; n++) {
    const name = `${prefix}-r${pad(n)}`;
    const room =
      roomRows.find((r) => r.name === name) ?? (await hub.send('POST', `/api/v1/sites/${site.id}/rooms`, { name }));
    const username = `${prefix}-t${pad(n)}`;
    let teacher = users.find((u) => u.username === username);
    if (teacher?.mustChangePassword) {
      throw new Error(
        `${username}: boshlang'ich parol almashtirilmagan (oldingi yurish uzilgan). Panelda parolni tiklab qayta yurgizing`,
      );
    }
    if (!teacher) {
      const initial = randomBytes(18).toString('base64url'); // faqat bir marta, parol almashtirish uchun
      teacher = await hub.send('POST', '/api/v1/users', {
        username,
        displayName: username,
        password: initial,
        roles: [{ role: 'teacher', siteId: site.id }],
      });
      const own = await login(hub, { username, password: initial, allowPasswordChange: true }, wait);
      await own.send('POST', '/api/v1/auth/password', { currentPassword: initial, newPassword: password });
    }
    const assigned = (await hub.get(`/api/v1/rooms/${room.id}/teachers`)).teachers;
    if (!assigned.some((t) => t.userId === teacher.id))
      await hub.send('PUT', `/api/v1/rooms/${room.id}/teachers/${teacher.id}`);

    const mine = enrollments.filter((e) => e.roomId === room.id);
    const pending = new Set(mine.filter((e) => e.status === 'pending').map((e) => e.id));
    const own = (kept.get(name) ?? []).filter((e) => pending.has(e.id));
    if (pending.size > own.length) {
      throw new Error(
        `${name}: ${pending.size - own.length} ta kutilayotgan token seed.json da yo'q (fayl yo'qolganmi?). Ularni panelda bekor qiling`,
      );
    }
    const claimed = mine.filter((e) => e.status === 'claimed').length;
    const tokens = [...own];
    for (let need = Math.max(0, perRoom - own.length - claimed); need > 0; need -= BATCH) {
      const made = await hub.send('POST', '/api/v1/enrollments/batch', {
        siteId: site.id,
        roomId: room.id,
        count: Math.min(need, BATCH),
        expiresInMinutes: ttl,
      });
      tokens.push(...made.enrollments.map((e) => ({ id: e.id, token: e.token, expiresAt: e.expiresAt })));
    }
    out.push({ id: room.id, name, teacher: { id: teacher.id, username }, claimed, enrollments: tokens });
  }
  return { schema: SCHEMA, origin: hub.origin, prefix, site: { id: site.id, name: site.name }, rooms: out };
}

// Tokenlar maxfiy: repo ichiga yozilmaydi, fayl 0600.
export async function writeSeed(path, manifest) {
  const dir = await realpath(dirname(resolve(path)));
  const target = join(dir, basename(path));
  const inside = relative(await realpath(repoRoot), target);
  if (!inside.startsWith('..') && !inside.startsWith('/'))
    throw new Error('seed.json repo ichiga yozilmaydi (tokenlar maxfiy)');
  await mkdir(dir, { recursive: true });
  await writeFile(target, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  await chmod(target, 0o600);
  return target;
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    strict: false,
    options: {
      out: { type: 'string' },
      rooms: { type: 'string' },
      'pcs-per-room': { type: 'string', default: '30' },
      prefix: { type: 'string', default: 'lt' },
      'ttl-minutes': { type: 'string', default: '1440' },
    },
  });
  if (!values.out || !values.rooms) throw new Error('--out va --rooms majburiy (fayl yuqoridagi sarlavhada)');
  const { hub } = cliOptions(process.argv.slice(2));
  const out = resolve(values.out);
  const previous = await readFile(out, 'utf8').then(JSON.parse, (e) =>
    e.code === 'ENOENT' ? null : Promise.reject(e),
  );
  const manifest = await seed(
    await connectHub(hub),
    {
      prefix: values.prefix,
      rooms: Number(values.rooms),
      pcsPerRoom: Number(values['pcs-per-room']),
      ttlMinutes: Number(values['ttl-minutes']),
      teacherPassword: process.env.NETSCHOOL_TEACHER_PASSWORD,
    },
    previous,
  );
  await writeSeed(out, manifest);
  const tokens = manifest.rooms.reduce((sum, r) => sum + r.enrollments.length, 0);
  console.log(`seed: ${manifest.rooms.length} xona, ${tokens} token -> ${out} (0600)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`load-seed: ${err instanceof Error ? err.message : err}`);
    process.exitCode = 1;
  });
}
