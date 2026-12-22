import { spawnSync } from 'node:child_process';

// Server major versiyasiga mos pg_dump host'da bo‘lmasa (laboratoriya: server 17, host 16), vositalar PG konteyneri tarmog‘ida
// postgres:17 ichida yuradi. Konteyner ichida server 5432 da, host porti emas.
export function toolchain(url: URL): { container?: string; env: Record<string, string>; url: (u: string) => string } {
  const listed = spawnSync('docker', ['ps', '--format', '{{.Names}} {{.Ports}}'], { encoding: 'utf8' });
  const container =
    listed.status === 0
      ? listed.stdout
          .split('\n')
          .find((line) => line.includes(`:${url.port || 5432}->`))
          ?.split(' ')[0]
      : undefined;
  if (!container) return { env: {}, url: (u) => u };
  return {
    container,
    env: { RESTORE_CHECK_DOCKER_NETWORK: `container:${container}` },
    url(u) {
      const copy = new URL(u);
      copy.port = '5432';
      return copy.toString();
    },
  };
}
