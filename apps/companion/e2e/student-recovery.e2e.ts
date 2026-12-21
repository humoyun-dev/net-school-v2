import { execFile, execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { deviceCommandsResponseSchema } from '@netschool/contracts';
import { expect, test } from 'vitest';
import { issueCommand } from '../../api/test/support/lesson.ts';
import { loginAs } from '../../api/test/support/login.ts';
import { capabilityReport } from '../src/core/capabilities.ts';
import { HubClient } from '../src/core/hub-client.ts';
import { RequestSigner } from '../src/core/identity.ts';
import { loadEnrollment } from '../src/core/machine-store.ts';
import { createWorld, type World } from './harness.ts';

const lab = process.env.NETSCHOOL_B04_RECOVERY_LAB ?? '';
const run = promisify(execFile);

async function confirmDelivery(world: World, teacher: string, dir: string, text: string) {
  const enrolled = loadEnrollment(dir);
  if (!enrolled || enrolled.config.hubOrigin !== world.app.origin || !enrolled.ca)
    throw new Error('Sinov profili yaroqsiz');
  expect(enrolled.config.deviceId).toBe(world.deviceId);
  const hub = new HubClient({
    origin: world.app.origin,
    ca: enrolled.ca,
    signer: new RequestSigner(enrolled.identity),
  });
  try {
    await hub.json('POST', '/api/v1/device/heartbeat', {}, null);
    const report = capabilityReport({ platform: 'win32', arch: 'x64', sessionType: null, screenAccess: 'unknown' });
    await hub.json('PUT', '/api/v1/device/capabilities', report, null);
    const sent = await issueCommand(world.app, teacher, world.lessonId, { type: 'message.show', payload: { text } });
    expect(sent.status).toBe(202);
    const delivery = await hub.json('GET', '/api/v1/device/commands?wait=0', undefined, deviceCommandsResponseSchema);
    expect(delivery.commands).toHaveLength(1);
    expect(delivery.commands[0]).toMatchObject({
      commandId: sent.json.id,
      targetDeviceId: world.deviceId,
      payload: { text },
    });
    await hub.json('POST', `/api/v1/device/commands/${sent.json.id}/receipt`, { status: 'acknowledged' }, null);
    const view = await world.app.request('GET', `/api/v1/commands/${sent.json.id}`, { cookie: teacher });
    expect(view.status).toBe(200);
    expect(view.json.targets).toEqual([expect.objectContaining({ deviceId: world.deviceId, status: 'acknowledged' })]);
  } finally {
    hub.close();
  }
}

test.skipIf(!lab)(
  'restored Student MSI preserves the enrolled Companion identity for the next lesson message',
  async () => {
    const world = await createWorld({ teacherOwned: true });
    try {
      const teacher = await loginAs(world.app, 'teacher1');
      await confirmDelivery(world, teacher, world.machineDir, 'Yangilashdan avvalgi xabar');
      const restored = join(world.root, 'restored');
      mkdirSync(restored, { mode: 0o700 });
      const recipe = resolve(import.meta.dirname, '../../../packaging/windows/student/check-wine.sh');
      const mounts = ['previous', 'current', 'bootstrap', 'previous-payload', 'current-payload'].flatMap((name) => [
        '-v',
        `${realpathSync(join(lab, name))}:/packages/${name}:ro`,
      ]);
      // Wine obrazdagi tester hisobida ishlaydi. Tiklangan kalit faqat xususiy tmpfs orqali qaytadi.
      const started = await run('docker', [
        'run',
        '--detach',
        '--rm',
        '--init',
        '--pull=never',
        '--platform=linux/amd64',
        '--network=none',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--env=B04_ENROLLED_FIXTURE=1',
        '--tmpfs',
        '/b04-restored:rw,noexec,nosuid,size=64k,mode=0700,uid=1000,gid=1000',
        '-v',
        `${world.machineDir}:/b04-enrolled:ro`,
        '-v',
        `${recipe}:/check.sh:ro`,
        ...mounts,
        'netschool-student-b04-wine',
        'sleep',
        '225',
      ]);
      const container = started.stdout.trim();
      try {
        const wine = run(
          'docker',
          [
            'exec',
            container,
            'timeout',
            '180s',
            'xvfb-run',
            '-a',
            'sh',
            '/check.sh',
            '/packages',
            '/packages/current-payload',
            '/packages/previous-payload',
          ],
          { timeout: 210_000 },
        );
        wine.child.stdout?.pipe(process.stdout, { end: false });
        await wine;
        for (const file of ['device.json', 'device.key', 'hub-ca.pem']) {
          const path = join(restored, file);
          const output = openSync(path, 'wx', 0o600);
          try {
            execFileSync('docker', ['exec', container, 'cat', `/b04-restored/${file}`], {
              stdio: ['ignore', output, 'pipe'],
              timeout: 10_000,
            });
          } finally {
            closeSync(output);
          }
          expect(readFileSync(path).equals(readFileSync(join(world.machineDir, file)))).toBe(true);
        }
      } finally {
        await run('docker', ['rm', '--force', container]);
      }
      await confirmDelivery(world, teacher, restored, 'Tiklashdan keyingi xabar');
    } finally {
      try {
        await world.app.close();
      } finally {
        rmSync(world.root, { recursive: true, force: true });
      }
    }
  },
  240_000,
);
