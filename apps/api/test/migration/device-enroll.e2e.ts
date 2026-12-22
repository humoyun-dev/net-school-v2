import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeCert } from '@netschool/test-support';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { devices } from '../../src/db/schema.ts';
import { startTestApp } from '../support/app.ts';
import { helperRequest } from '../support/device.ts';
import { loginAs } from '../support/login.ts';
import { seedOrg, seedUser } from '../support/seed.ts';
import { deviceHost, hostEnroll, hostRequest } from './device-host.ts';

// Task 17: .NET ro'yxatdan o'tishi Nest hubida (claim `go-routes.txt` da yo'q, Go hub varianti yo'q).
test.skipIf(!deviceHost)(
  '.NET enrolls with nse_ and nsk_ tokens; a used token exits 4, a wrong CA exits 3',
  async () => {
    const app = await startTestApp();
    try {
      const org = await seedOrg(app.db.db);
      await seedUser(app.db.db, org.orgId, 'admin1', [{ role: 'school_admin', siteId: org.siteId }]);
      const admin = await loginAs(app, 'admin1');
      const create = async (path: string, body: object): Promise<string> => {
        const res = await app.request('POST', path, { body, cookie: admin });
        expect(res.status).toBe(201);
        return res.json.token as string;
      };
      const once = () => create('/api/v1/enrollments', { siteId: org.siteId });

      const root = await mkdtemp(join(tmpdir(), 'ns-enroll-'));
      const ca = join(root, 'hub-ca.pem');
      await writeFile(ca, app.ca);
      const machine = (name: string) => ({
        profile: join(root, name, 'companion'),
        helper: join(root, name, 'helper'),
      });
      const args = ['--hub', app.origin, '--ca', ca];

      // Noto'g'ri CA: 3, token sarflanmaydi.
      const foreign = join(root, 'foreign.pem');
      await writeFile(foreign, (await makeCert('localhost')).cert);
      const token = await once();
      const wrong = await hostEnroll(machine('pc1'), token, ['--hub', app.origin, '--ca', foreign]);
      expect(wrong.code, wrong.text).toBe(3);
      expect(wrong.text).not.toContain(token);
      expect(existsSync(machine('pc1').profile)).toBe(false);

      const first = await hostEnroll(machine('pc1'), token, args);
      expect(first.code, first.text).toBe(0);
      expect(first.text).not.toContain(token);
      expect((await readdir(machine('pc1').profile)).sort()).toEqual(['device.json', 'device.key', 'hub-ca.pem']);
      const config = JSON.parse(await readFile(join(machine('pc1').profile, 'device.json'), 'utf8'));
      expect(first.text).toContain(config.deviceId);
      // Saqlangan qurilma kaliti bilan imzolangan heartbeat.
      expect((await hostRequest(machine('pc1').profile, 'POST', '/api/v1/device/heartbeat', {})).http).toBe(200);
      // Helper kaliti ham claim qilingan: uning imzosi bilan helper yo'li ishlaydi.
      const helperPem = await readFile(join(machine('pc1').helper, 'helper.key'), 'utf8');
      const helper = {
        publicKey: '',
        sign: (message: Buffer | string) =>
          sign(null, Buffer.from(message), createPrivateKey(helperPem)).toString('base64url'),
      };
      const lock = await helperRequest(app, helper, config.deviceId, 'GET', '/api/v1/device/helper/lock-state');
      expect(lock.status).toBe(200);

      // Ishlatilgan token: 4, hech narsa yozilmaydi.
      const used = await hostEnroll(machine('pc2'), token, args);
      expect(used.code, used.text).toBe(4);
      expect(used.text).not.toContain(token);
      expect(existsSync(machine('pc2').profile)).toBe(false);
      expect(existsSync(join(machine('pc2').helper, 'helper.key'))).toBe(false);

      // Xona tokeni: MachineGuid bilan, ko'p martalik; shu MachineGuid qayta kelsa 4.
      const room = await create('/api/v1/enrollments/chromeos', {
        siteId: org.siteId,
        expiresInDays: 1,
        platform: 'windows',
      });
      const guid = randomUUID();
      const third = await hostEnroll(machine('pc3'), room, args, guid);
      expect(third.code, third.text).toBe(0);
      expect(third.text).not.toContain(room);
      const id = JSON.parse(await readFile(join(machine('pc3').profile, 'device.json'), 'utf8')).deviceId;
      const [row] = await app.db.db.select().from(devices).where(eq(devices.id, id));
      expect(row?.machineId).toBe(guid);
      const twin = await hostEnroll(machine('pc4'), room, args, guid);
      expect(twin.code, twin.text).toBe(4);
      expect(twin.text).toContain('already_enrolled');
    } finally {
      await app.close();
    }
  },
);
