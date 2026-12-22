import { execFile } from 'node:child_process';
import type { TestApp, TestResponse } from '../support/app.ts';

export interface ProbeRequest {
  path: string;
  cookie?: string;
  lifecycle?: { action: 'start' | 'end'; requestId: string; title?: string; durationMinutes?: number };
  message?: { text: string; requestId: string };
  help?: 'clear';
  show?: 'start' | 'renew' | 'stop';
  // POST /lessons/:id/commands: har chaqiruv o'z Idempotency-Key'i bilan; targetDeviceIds yo'q = darsdagi hamma qurilma.
  overlay?: { action: 'lock' | 'unlock'; requestId: string; message?: string; targetDeviceIds?: string[] };
  // GET /commands/:id
  result?: true;
  // GET /events?roomId&after&wait (wait > 0: long-poll)
  events?: { roomId: string; after?: string; wait?: number };
}

export async function probe(
  app: Pick<TestApp, 'origin' | 'ca'>,
  program: 'go' | 'dotnet',
  correlationId: string,
  requests: ProbeRequest[],
): Promise<{ http: number; body: TestResponse['json'] }[]> {
  const args =
    program === 'go'
      ? ['run', 'tests/migration/classroom_probe.go']
      : ['run', '--file', 'tests/migration/ClassroomContract.cs'];
  const payload = { origin: app.origin, ca: app.ca, correlationId, requests };
  // Faqat sinov hubining sessiyalari. Cookie buyruq qatori, fayl va jurnallarga chiqmasin.
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(program, args, { timeout: 100_000 }, (error, out) => (error ? reject(error) : resolve(out)));
    child.stdin?.on('error', reject);
    child.stdin?.end(JSON.stringify(payload));
  });
  // SDK birinchi ishga tushganda o‘z bannerini ham chiqarishi mumkin.
  const rows = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
  if (!Array.isArray(rows) || rows.length !== requests.length) throw new Error('Sinov javoblari soni mos kelmadi');
  return rows;
}
