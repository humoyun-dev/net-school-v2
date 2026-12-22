import { existsSync, readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { CRITERIA, GATE_ROWS } from '../criteria.mjs';

const docs = new URL('../../../docs/', import.meta.url);

test.each(['README', 'paketlar', 'tiklash', 'tarmoq', 'qabul-bayonnomasi'])('%s.md: relative links exist', (name) => {
  const file = new URL(`handover/${name}.md`, docs);
  const links = [...readFileSync(file, 'utf8').matchAll(/\]\((?!https?:|#)([^)#\s]+)/g)].map((m) => m[1] ?? '');
  expect(links.length).toBeGreaterThan(0);
  expect(links.filter((link) => !existsSync(new URL(link, file)))).toEqual([]);
});

// `| \`ID\` | ... | holat |` qatorlari: ID -> oxirgi katak.
const statuses = (path: string) =>
  Object.fromEntries(
    readFileSync(new URL(path, docs), 'utf8')
      .split('\n')
      .filter((line) => line.startsWith('| `'))
      .map((line) => line.split('|').map((cell) => cell.trim()))
      .map((cells) => [cells[1]?.replaceAll('`', ''), cells.at(-2)]),
  );

test('the acceptance record repeats every index row with the same status', () => {
  const index = { ...statuses('poc/migration-criteria.md'), ...statuses('poc/migration-gates.md') };
  expect(Object.keys(index).sort()).toEqual([...Object.keys(CRITERIA), ...Object.keys(GATE_ROWS)].sort());
  expect(statuses('handover/qabul-bayonnomasi.md')).toEqual(index);
});
