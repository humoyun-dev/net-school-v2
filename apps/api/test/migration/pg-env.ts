// Sinov bazasi manzilidan psql va reconnect_watch.py uchun PG* o'zgaruvchilari (SSL sozlamalari process.env dan qoladi).
export function pgEnv(databaseUrl: string) {
  const url = new URL(databaseUrl);
  return {
    ...process.env,
    PGHOST: url.hostname,
    PGPORT: url.port,
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: url.pathname.slice(1),
  };
}
