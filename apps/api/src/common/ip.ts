// IPv4-mapped IPv6 ("::ffff:10.0.0.2") ko'rinishini IPv4 ga keltiradi: ikki ko'rinish bir manzil.
export function normalizeIp(ip: string): string {
  return ip.toLowerCase().replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, '$1');
}
