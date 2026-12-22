// Yuk generatori jonli hubga tushib qolmasin: --lab-hub va ichki manzil talablari (load-seed.mjs bilan bir xil qoida).
// Claim va run yo'llarining o'zi apps/api/test/migration/f03-gateways.e2e.ts da haqiqiy hubda sinaladi.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';

const script = resolve(import.meta.dirname, '../load-agents.mjs');
const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
const target = ['--ca', '/nonexistent-ca.pem', '--fleet', '/nonexistent-fleet.jsonl'];

test('refuses to start without --lab-hub, on a public host or without TLS', () => {
  for (const [args, reason] of [
    [['run', '--origin', 'https://10.0.0.5:8443'], /ishlatilishi/],
    [['run', '--lab-hub', '--origin', 'https://hub.example.com'], /ichki manzil emas/],
    [['claim', '--lab-hub', '--origin', 'http://127.0.0.1:8443'], /https/],
  ] as const) {
    const result = run(...args, ...target);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(reason);
  }
});
