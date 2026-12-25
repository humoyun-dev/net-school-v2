import { describe, expect, test } from 'vitest';
import { helperLockStateSchema, helperStatusSchema } from '../src/index.ts';

const status = {
  version: '0.1.0',
  hook: 'active',
  policy: 'off',
  processGuard: 'failed',
  cad: 'unavailable',
  companion: 'no_session',
  meshAgent: 'restarted',
};

describe('helper contracts', () => {
  test('lock state accepts the idle and locked shapes', () => {
    expect(
      helperLockStateSchema.safeParse({
        locked: false,
        sequence: null,
        leaseSeconds: 120,
        baseline: { org: 0, site: 0 },
        accountAction: null,
        softwareAction: null,
        appBlockSuspension: null,
        meshAgentOnline: null,
      }).success,
    ).toBe(true);
    expect(
      helperLockStateSchema.safeParse({
        locked: true,
        sequence: '42',
        leaseSeconds: 120,
        baseline: { org: 0, site: 0 },
        accountAction: '6f1c2f0e-8d5b-4c53-9a53-2b8f3b1a7c11',
        softwareAction: null,
        appBlockSuspension: null,
        meshAgentOnline: null,
      }).success,
    ).toBe(true);
    expect(
      helperLockStateSchema.safeParse({
        locked: true,
        sequence: 42,
        leaseSeconds: 120,
        baseline: { org: 0, site: 0 },
        accountAction: null,
        softwareAction: null,
        appBlockSuspension: null,
        meshAgentOnline: null,
      }).success,
    ).toBe(false);
    expect(
      helperLockStateSchema.safeParse({
        locked: true,
        sequence: '42',
        leaseSeconds: 0,
        baseline: { org: 0, site: 0 },
        accountAction: null,
        softwareAction: null,
        appBlockSuspension: null,
        meshAgentOnline: null,
      }).success,
    ).toBe(false);
    // P2h: istisno ishorasi uuid yoki null.
    const full = {
      locked: false,
      sequence: null,
      leaseSeconds: 120,
      baseline: { org: 0, site: 0 },
      accountAction: null,
      softwareAction: null,
      meshAgentOnline: null,
    };
    expect(
      helperLockStateSchema.safeParse({ ...full, appBlockSuspension: '6f1c2f0e-8d5b-4c53-9a53-2b8f3b1a7c11' }).success,
    ).toBe(true);
    expect(helperLockStateSchema.safeParse({ ...full, appBlockSuspension: 'x' }).success).toBe(false);
    expect(helperLockStateSchema.safeParse(full).success).toBe(false);
    // Revision va hisob amali ishorasi majburiy.
    const idle = { locked: false, sequence: null, leaseSeconds: 120 };
    expect(helperLockStateSchema.safeParse({ ...idle, accountAction: null }).success).toBe(false);
    expect(helperLockStateSchema.safeParse({ ...idle, baseline: { org: 0, site: 0 } }).success).toBe(false);
    expect(
      helperLockStateSchema.safeParse({ ...idle, baseline: { org: 0, site: 0 }, accountAction: 'x' }).success,
    ).toBe(false);
  });

  test('status accepts only the documented values', () => {
    expect(helperStatusSchema.safeParse(status).success).toBe(true);
    for (const bad of [
      { ...status, hook: 'running' },
      { ...status, cad: 'active' },
      { ...status, companion: 'stopped' },
      { ...status, meshAgent: 'off' },
      { ...status, version: '' },
      { ...status, policy: undefined },
    ]) {
      expect(helperStatusSchema.safeParse(bad).success).toBe(false);
    }
  });

  test('helper status accepts an optional ip and drops an invalid one', () => {
    expect(helperStatusSchema.parse({ ...status, ip: '180.181.0.43' }).ip).toBe('180.181.0.43');
    for (const ip of ['<b>', '', 5, 'fe80::1%12'])
      expect(helperStatusSchema.parse({ ...status, ip }).ip).toBeUndefined();
  });

  test('helper status accepts an optional inventory', () => {
    const admin = { sid: 'S-1-5-21-1-2-3-1001', name: 'student', kind: 'local', enabled: true, builtin: false };
    const inventory = {
      admins: [admin],
      consoleUser: { sid: admin.sid, name: 'student', admin: true },
      domainJoined: false,
      edition: 'Professional',
      build: 19045,
    };
    expect(helperStatusSchema.safeParse(status).success).toBe(true);
    expect(helperStatusSchema.parse({ ...status, inventory }).inventory).toEqual(inventory);
    expect(helperStatusSchema.safeParse({ ...status, inventory: { ...inventory, consoleUser: null } }).success).toBe(
      true,
    );
    // Helper jurnalidagi o'tkazilgan hisoblar (ixtiyoriy).
    expect(
      helperStatusSchema.parse({ ...status, inventory: { ...inventory, demoted: ['student'] } }).inventory,
    ).toEqual({
      ...inventory,
      demoted: ['student'],
    });
  });

  test('inventory accepts uid admins', () => {
    const admin = { sid: 'uid:1000', name: 'student', kind: 'local', enabled: true, builtin: false };
    const inventory = { admins: [admin], consoleUser: null, domainJoined: false, edition: 'Linux', build: 0 };
    expect(helperStatusSchema.parse({ ...status, inventory }).inventory).toEqual(inventory);
    // Yaroqsiz uid hamon tashlanadi.
    for (const sid of ['uid:', 'uid:-1', 'uid:12345678901', 'uid:1x']) {
      const parsed = helperStatusSchema.safeParse({
        ...status,
        inventory: { ...inventory, admins: [{ ...admin, sid }] },
      });
      expect(parsed.data).toEqual(status);
    }
  });

  test('an invalid inventory is dropped and the rest of the status is kept', () => {
    const admin = { sid: 'S-1-5-21-1-2-3-1001', name: 'student', kind: 'local', enabled: true, builtin: false };
    const inventory = { admins: [admin], consoleUser: null, domainJoined: false, edition: 'Pro', build: 19045 };
    for (const bad of [
      { ...inventory, admins: [{ ...admin, kind: 'robot' }] },
      { ...inventory, admins: Array.from({ length: 101 }, () => admin) },
      { ...inventory, admins: [{ ...admin, sid: 'S-1-0x5-1' }] },
      { ...inventory, admins: [{ ...admin, name: 'x'.repeat(257) }] },
      { ...inventory, demoted: [''] },
      'inventar',
    ]) {
      const parsed = helperStatusSchema.safeParse({ ...status, inventory: bad });
      expect(parsed.success).toBe(true);
      expect(parsed.data).toEqual(status);
    }
  });
});
