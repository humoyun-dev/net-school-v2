// F02/F03: tashqi LAB hubni yuk sinovi uchun to'ldiradi: bino, xonalar, o'qituvchilar (xona boshiga bitta) va partiyali enrollment tokenlari.
// Natija `seed.json` (netschool-load-seed/1) `load-agents.mjs claim` kirishi: har xona uchun enrollment tokenlari va o'qituvchi login.
// Qayta yurish xavfsiz: bino, xona va foydalanuvchi nomi bo'yicha topiladi, enrollment faqat yetishmaganiga yaratiladi.
// Jonli hubga tushib qolmaslik uchun: --origin faqat buyruq qatorida (NETSCHOOL_HUB_* muhit o'zgaruvchilari o'qilmaydi), --lab-hub
// majburiy, origin loopback yoki RFC1918 bo'lmasa qo'shimcha --allow-nonlocal kerak (baland ogohlantirish bilan). Admin paroli
// faqat NETSCHOOL_LOAD_ADMIN_PASSWORD dan olinadi (egasining jonli NETSCHOOL_PASSWORD i emas).
// Maxfiy: seed.json da enrollment tokenlari bor (hubda faqat hash). Fayl 0600 va repodan tashqarida yoziladi, o'qituvchi paroli
// faylga yozilmaydi (faqat NETSCHOOL_TEACHER_PASSWORD).
//   NETSCHOOL_LOAD_ADMIN_PASSWORD=… NETSCHOOL_TEACHER_PASSWORD=… node scripts/migration/load-seed.mjs --lab-hub \
//     --origin https://10.0.0.5:8443 --ca hub-ca.pem --user admin --out ~/seed.json --rooms 10 --pcs-per-room 30 [--prefix f02] [--ttl-minutes 1440]
//   node scripts/migration/load-seed.mjs --lab-hub --origin … --ca … --user … --cleanup ~/seed.json   # API orqali yig'ishtirish
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { connectHub } from '../poc/hub-client.mjs';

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

// Maxfiy fayllar (token, qurilma kaliti) repo ichiga yozilmaydi: haqiqiy katalog bo'yicha tekshiriladi, mutlaq yo'l qaytadi.
export async function outsideRepo(path) {
  await mkdir(dirname(resolve(path)), { recursive: true });
  const dir = await realpath(dirname(resolve(path)));
  const target = join(dir, basename(path));
  const inside = relative(await realpath(repoRoot), target);
  if (!inside.startsWith('..') && !inside.startsWith('/'))
    throw new Error(`${basename(path)} repo ichiga yozilmaydi (maxfiy)`);
  return target;
}

// seed.json enrollment tokenlarini saqlaydi: fayl 0600.
export async function writeSeed(path, manifest) {
  const target = await outsideRepo(path);
  await writeFile(target, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  await chmod(target, 0o600);
  return target;
}

const PRIVATE_V4 = /^(127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+)$/;
export const isLabHost = (hostname) => hostname === 'localhost' || hostname === '[::1]' || PRIVATE_V4.test(hostname);

// Maqsad hub: faqat buyruq qatoridan. NETSCHOOL_HUB_* (egasining jonli hubi) hech qachon o'qilmaydi.
export function parseTarget(argv, env = process.env) {
  const { values } = parseArgs({
    args: argv,
    strict: false,
    options: {
      origin: { type: 'string' },
      ca: { type: 'string' },
      user: { type: 'string' },
      'lab-hub': { type: 'boolean' },
      'allow-nonlocal': { type: 'boolean' },
    },
  });
  if (!values.origin)
    throw new Error(
      "--origin buyruq qatorida majburiy (NETSCHOOL_HUB_ORIGIN o'qilmaydi: jonli hubga tushmaslik uchun)",
    );
  if (!values['lab-hub'])
    throw new Error(
      '--lab-hub majburiy: bu skript lab hubga bino, xona, foydalanuvchi va tokenlar yaratadi, jonli hubga emas',
    );
  const url = URL.parse(values.origin);
  if (url?.protocol !== 'https:') throw new Error("--origin https:// manzil bo'lishi kerak (TLS o'chirilmaydi)");
  const warnings = [];
  if (!isLabHost(url.hostname)) {
    if (!values['allow-nonlocal']) {
      throw new Error(
        `${url.hostname} loopback yoki ichki (RFC1918) lab manzil emas. Aniq lab hub bo'lsa --allow-nonlocal bering`,
      );
    }
    warnings.push(
      `DIQQAT: ${url.origin} lokal lab manzil emas. Bu hubda bino, xonalar, foydalanuvchilar va tokenlar yaratiladi. Jonli hub emasligiga ishonch hosil qiling.`,
    );
  }
  if (!values.ca || !values.user) throw new Error('--ca (hub CA fayli) va --user majburiy');
  const password = env.NETSCHOOL_LOAD_ADMIN_PASSWORD;
  if (!password) throw new Error("NETSCHOOL_LOAD_ADMIN_PASSWORD kerak (NETSCHOOL_PASSWORD o'qilmaydi)");
  return { hub: { origin: url.origin, ca: readFileSync(values.ca), username: values.user, password }, warnings };
}

// Lab hubdagi ushbu seed yaratganlarni API orqali yig'adi: qurilmalar o'chiriladi, kutilayotgan tokenlar bekor qilinadi, o'qituvchilar
// xonadan olinadi va o'chiriladi (disabled). API da bino va xonani o'chirish yo'q: ular bo'sh qobiq bo'lib qoladi, qayta seed
// ularni qayta ishlatadi. To'liq o'chirish: runbook (faqat lab bazasi).
export async function cleanup(hub, manifest) {
  if (manifest?.schema !== SCHEMA) throw new Error(`seed ${SCHEMA} emas`);
  if (manifest.origin !== hub.origin)
    throw new Error(`seed ${manifest.origin} uchun, hub ${hub.origin}: boshqa hubni tozalamaydi`);
  const pending = new Set(
    (await hub.get(`/api/v1/sites/${manifest.site.id}/enrollments`)).enrollments
      .filter((e) => e.status === 'pending')
      .map((e) => e.id),
  );
  const done = { devices: 0, enrollments: 0, teachers: 0 };
  for (const room of manifest.rooms) {
    if (!room.name.startsWith(`${manifest.prefix}-`)) throw new Error(`${room.name}: prefiksga mos emas, tegilmadi`);
    for (const device of (await hub.get(`/api/v1/rooms/${room.id}/devices`)).devices) {
      await hub.send('DELETE', `/api/v1/devices/${device.id}`);
      done.devices++;
    }
    for (const enrollment of room.enrollments.filter((e) => pending.has(e.id))) {
      await hub.send('DELETE', `/api/v1/enrollments/${enrollment.id}`);
      done.enrollments++;
    }
    if (!room.teacher.username.startsWith(`${manifest.prefix}-t`))
      throw new Error(`${room.teacher.username}: prefiksga mos emas, tegilmadi`);
    await hub.send('DELETE', `/api/v1/rooms/${room.id}/teachers/${room.teacher.id}`);
    await hub.send('PATCH', `/api/v1/users/${room.teacher.id}`, { disabled: true });
    done.teachers++;
  }
  return done;
}

async function main() {
  const argv = process.argv.slice(2);
  const { values } = parseArgs({
    args: argv,
    strict: false,
    options: {
      out: { type: 'string' },
      rooms: { type: 'string' },
      'pcs-per-room': { type: 'string', default: '30' },
      prefix: { type: 'string', default: 'f02' },
      'ttl-minutes': { type: 'string', default: '1440' },
      cleanup: { type: 'string' },
    },
  });
  const { hub: target, warnings } = parseTarget(argv);
  for (const warning of warnings) console.error(`!!! ${warning}`);
  const hub = await connectHub(target);
  if (values.cleanup) {
    const done = await cleanup(hub, JSON.parse(await readFile(resolve(values.cleanup), 'utf8')));
    console.log(
      `cleanup: ${done.devices} qurilma, ${done.enrollments} token, ${done.teachers} o'qituvchi. Bino va xonalar qoladi (runbook)`,
    );
    return;
  }
  if (!values.out || !values.rooms) throw new Error('--out va --rooms majburiy (fayl yuqoridagi sarlavhada)');
  const out = resolve(values.out);
  const previous = await readFile(out, 'utf8').then(JSON.parse, (e) =>
    e.code === 'ENOENT' ? null : Promise.reject(e),
  );
  const manifest = await seed(
    hub,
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
