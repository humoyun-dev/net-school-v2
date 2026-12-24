import type { BrowserContext, Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { makeDeviceKey } from '../../api/test/support/device.ts';
import { PASSWORD } from '../../api/test/support/seed.ts';
import { startWorld, type World } from './harness.ts';

let world: World;
let context: BrowserContext;
let page: Page;

beforeAll(async () => {
  world = await startWorld();
});
afterAll(async () => {
  await world?.close();
});
beforeEach(async () => {
  await context?.close().catch(() => {});
  context = await world.browser.newContext({ locale: 'uz-UZ' });
  page = await context.newPage();
  await world.heartbeat();
});

async function signIn(username: string, next = '/') {
  await page.goto(`${world.app.origin}/login?next=${encodeURIComponent(next)}`);
  await page.getByLabel('Login').fill(username);
  await page.getByLabel('Parol').fill(PASSWORD);
  await page.getByRole('button', { name: 'Kirish' }).click();
}

async function openRoom() {
  await signIn('teacher1');
  await page.getByRole('main').getByRole('link', { name: '101' }).click();
}

async function waitUntil(check: () => Promise<boolean>, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 200));
  }
}

const tile = (hostname: string) => page.locator('article.tile', { hasText: hostname });
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

describe('web panel in a headless browser', () => {
  test('a teacher signs in, starts a lesson and sees live thumbnails', async () => {
    await openRoom();
    await page.getByRole('button', { name: 'Darsni boshlash' }).click();
    await expect.poll(() => tile('pc-01').count()).toBe(1);
    await expect.poll(() => tile('pc-02').count()).toBe(1);
    const lessonId = await world.activeLessonId();
    for (const d of world.devices) await world.putThumbnail(d, lessonId, JPEG);
    for (const d of world.devices) {
      await expect
        .poll(() => tile(d.hostname).locator('img').getAttribute('src'), { timeout: 10_000 })
        .toMatch(/^blob:/);
    }
  });

  test('a message reaches both devices and the per-device result shows succeeded', async () => {
    await openRoom();
    await page.getByLabel('Xabar matni').fill('Salom, sinf!');
    await page.getByRole('button', { name: 'Xabar yuborish' }).click();
    await waitUntil(async () => (await world.ackAll()) > 0);
    for (const d of world.devices) {
      await expect
        .poll(() => tile(d.hostname).locator('.result').textContent(), { timeout: 10_000 })
        .toBe('Xabar: Bajarildi');
    }
  });

  test('locking then unlocking shows the overlay state per device', async () => {
    await openRoom();
    await page.getByRole('button', { name: 'Bloklash' }).click();
    await waitUntil(async () => (await world.ackAll()) > 0);
    for (const d of world.devices) {
      await expect
        .poll(() => tile(d.hostname).locator('.result').textContent(), { timeout: 10_000 })
        .toBe('Bloklash: Bajarildi');
    }
    await page.getByRole('button', { name: 'Ochish', exact: true }).click();
    await waitUntil(async () => (await world.ackAll()) > 0);
    for (const d of world.devices) {
      await expect
        .poll(() => tile(d.hostname).locator('.result').textContent(), { timeout: 10_000 })
        .toBe('Ochish: Bajarildi');
    }
  });

  test('an org admin shuts down a room after confirming the device count and sees each result', async () => {
    await signIn('admin1', '/power');
    await page.getByLabel('Xonalar', { exact: true }).check();
    await page.getByLabel('101').check();
    await page.getByRole('button', { name: "Kompyuterlarni o'chirish" }).click();
    const dialog = page.getByRole('dialog');
    await expect.poll(() => dialog.getByText('2 ta kompyuter').count()).toBe(1);
    await dialog.getByLabel('Kompyuterlar sonini yozing').fill('2');
    await dialog.getByRole('button', { name: 'Tasdiqlash' }).click();
    // PowerWorker (haqiqiy 1 s tick) yuboradi; kompyuterlar "o'chadi".
    await waitUntil(async () => world.mesh.powerRequests.length === 2);
    for (const d of world.devices) {
      const node = world.mesh.nodes.get(d.nodeId);
      if (node) node.online = false;
    }
    await expect.poll(() => page.locator('.power-succeeded li').count(), { timeout: 15_000 }).toBe(2);
    for (const d of world.devices) {
      const node = world.mesh.nodes.get(d.nodeId);
      if (node) node.online = true;
    }
  });

  test('a teacher has no power page', async () => {
    await signIn('teacher1', '/power');
    await expect.poll(() => page.getByText("Bu sahifaga ruxsatingiz yo'q").count()).toBe(1);
    await expect.poll(() => page.getByRole('link', { name: "Yoqish va o'chirish" }).count()).toBe(0);
  });

  test('a stranger locking the account does not keep out a browser that signed in before', async () => {
    const roomLink = page.getByRole('main').getByRole('link', { name: '101' });
    await signIn('teacher1');
    await roomLink.waitFor();
    await context.clearCookies({ name: '__Host-ns_sid' });
    const wrong = { username: 'teacher1', password: 'nope-nope-nope' };
    for (let i = 0; i < 10; i++) await world.app.request('POST', '/api/v1/auth/login', { body: wrong });

    const stranger = await world.browser.newContext({ locale: 'uz-UZ' });
    const known = page;
    try {
      page = await stranger.newPage();
      await signIn('teacher1');
      await page.getByText("Login yoki parol noto'g'ri").waitFor();
    } finally {
      page = known;
      await stranger.close();
    }
    await signIn('teacher1');
    await roomLink.waitFor();
  });

  // P1f2 dizayni §8: yangi binoni API'ga tegmasdan, faqat brauzerdan ishga tushirish.
  test('an org admin sets up a new site from the browser', async () => {
    const dialog = () => page.getByRole('dialog');
    const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
    const goTo = (name: string) => page.getByRole('link', { name, exact: true }).click();
    const submit = async (name: string) => {
      await dialog().getByRole('button', { name, exact: true }).click();
      await expect.poll(() => dialog().count()).toBe(0);
    };

    await signIn('admin1', '/admin/sites');
    await click("Bino qo'shish");
    await dialog().getByLabel('Nomi').fill('Yangi bino');
    await submit('Saqlash');
    await click('Yangi bino');
    await click('Domenni belgilash');
    await dialog().getByLabel('MeshCentral domeni').fill('lab');
    await submit('Saqlash');
    await click("Xona qo'shish");
    await dialog().getByLabel('Nomi').fill('201');
    await submit('Saqlash');

    await goTo('Foydalanuvchilar');
    await click("Foydalanuvchi qo'shish");
    await dialog().getByLabel('Ism').fill('Yangi Ustoz');
    await dialog().getByLabel('Login').fill('ustoz2');
    await dialog().getByLabel('Bino').selectOption({ label: 'Yangi bino' });
    await dialog().getByRole('button', { name: "Qo'shish", exact: true }).click();
    await expect.poll(() => dialog().locator('code').count()).toBe(1);
    const password = (await dialog().locator('code').textContent()) ?? '';
    await submit('Yopish');

    await goTo('Binolar va xonalar');
    await click('Yangi bino');
    await click("201: o'qituvchi biriktirish");
    await dialog().getByLabel('Yangi Ustoz').check();
    await expect
      .poll(() => page.locator('.group-row', { hasText: '201' }).first().textContent())
      .toContain('Yangi Ustoz');
    await submit('Yopish');

    await goTo('Kompyuterlar');
    await page.getByLabel('Bino').selectOption({ label: 'Yangi bino' });
    await goTo("Kompyuter qo'shish");
    await click('Alohida Windows kompyuter');
    await dialog().getByLabel('Xona').selectOption({ label: '201' });
    await dialog().getByLabel('Nechta kompyuter').fill('3');
    await dialog().getByRole('button', { name: 'Kod olish', exact: true }).click();
    await expect.poll(() => dialog().locator('li code').count()).toBe(3);
    const tokens = await dialog().locator('li code').allTextContents();
    await submit('Yopish');
    for (const [i, token] of tokens.slice(0, 2).entries()) {
      const key = makeDeviceKey();
      const res = await world.app.request('POST', '/api/v1/enrollments/claim', {
        origin: null,
        body: {
          token,
          publicKey: key.publicKey,
          proof: key.sign(`NSCLAIM1\n${token}\n${key.publicKey}`),
          hostname: `pc-new-${i + 1}`,
          capabilities: {
            protocolVersion: 1,
            os: 'windows',
            architecture: 'x64',
            desktopSession: 'windows',
            capabilities: {},
          },
        },
      });
      expect(res.status).toBe(201);
    }

    world.mesh.nodes.set('node-new', { domain: 'lab', name: 'pc-new-1', online: true });
    // Orqaga havolasi tanlangan binoni saqlaydi.
    await goTo('Kompyuterlarga qaytish');
    await expect.poll(() => page.getByText('pc-new-2', { exact: true }).count()).toBe(1);
    await click("pc-new-1ni bog'lash");
    await expect.poll(() => dialog().getByRole('option').count()).toBe(1);
    await submit('Tasdiqlash');
    await expect.poll(() => page.getByRole('button', { name: "pc-new-1ni bog'lash" }).count()).toBe(0);

    await goTo('Amallar tarixi');
    await expect.poll(() => page.getByRole('button', { name: /Kompyuter qo'shish kodlari berildi/ }).count()).toBe(1);
    await expect.poll(() => page.getByRole('button', { name: /Kompyuter ro'yxatdan o'tdi/ }).count()).toBe(2);

    await context.close();
    context = await world.browser.newContext({ locale: 'uz-UZ' });
    page = await context.newPage();
    await page.goto(`${world.app.origin}/login`);
    await page.getByLabel('Login').fill('ustoz2');
    await page.getByLabel('Parol').fill(password);
    await page.getByRole('button', { name: 'Kirish' }).click();
    await page.waitForURL('**/password');
  });

  // P2g: haqiqiy brauzer faylni oqim bilan yuklaydi; Helper'siz kompyuterlar darhol sababi bilan ko'rinadi.
  test('an org admin uploads a package and deploys it to a site', async () => {
    await signIn('admin1', '/software');
    const deb = Buffer.concat([Buffer.from('!<arch>\n'), Buffer.alloc(5000, 1)]);
    await page.getByRole('button', { name: "Dastur qo'shish" }).click();
    await page
      .getByLabel('Dastur fayli')
      .setInputFiles({ name: 'tool.deb', mimeType: 'application/octet-stream', buffer: deb });
    await page.getByLabel('Nomi').fill('Tool');
    await page.getByLabel('Versiya').fill('1.0');
    await page.getByRole('button', { name: "Qo'shish", exact: true }).click();
    await page.getByRole('button', { name: "O'rnatish: Tool 1.0" }).click();
    await page.getByLabel('Maktab 1 bino A').check();
    await page.getByRole('button', { name: 'Davom etish' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Kompyuterlar sonini yozing').fill('2');
    await dialog.getByRole('button', { name: 'Tasdiqlash' }).click();
    await expect
      .poll(() => page.getByText("NetSchool to'liq o'rnatilmagan, uni shu kompyuterga qayta o'rnating").count())
      .toBe(1);
  });
});
