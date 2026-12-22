import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import {
  isValidTimezone,
  judgePowerTarget,
  nextOccurrence,
  powerPlatform,
  shouldForcePowerTarget,
} from '../../../../packages/domain/src/index.ts';

// Go sinovlari (apps/hub-go/power) shu faylni o‘qiydi: domen qoidasi o‘zgarsa vektorlar ham yangilanishi shart.
const vectors = JSON.parse(
  readFileSync(new URL('../../../../tests/migration/power-vectors.json', import.meta.url), 'utf8'),
);

test('tests/migration/power-vectors.json matches the domain rules', () => {
  for (const c of vectors.judge)
    expect(judgePowerTarget(c.type, c, c.observation, c.now), JSON.stringify(c)).toEqual(c.want);
  for (const c of vectors.force)
    expect(shouldForcePowerTarget(c.type, c, c.observation, c.now), JSON.stringify(c)).toBe(c.want);
  for (const c of vectors.platform) expect(powerPlatform(c.os), JSON.stringify(c)).toBe(c.want);
  for (const c of vectors.timezones) expect(isValidTimezone(c.tz), c.tz).toBe(c.valid);
  for (const c of vectors.next)
    expect(new Date(nextOccurrence(c, Date.parse(c.after))).toISOString(), JSON.stringify(c)).toBe(c.at);
});

// Node yangilanib yangi mintaqa qo'shilsa, Go jadvali qayta yozilishi kerak (node scripts/migration/gen-zones.mjs).
test('the Go hub zone table lists every zone Node accepts', () => {
  const zones = JSON.parse(
    readFileSync(new URL('../../../../tests/migration/zone-offsets.json', import.meta.url), 'utf8'),
  );
  const listed = new Set(Object.keys(zones).map((n) => n.toLowerCase()));
  expect(Intl.supportedValuesOf('timeZone').filter((n) => !listed.has(n.toLowerCase()))).toEqual([]);
});
