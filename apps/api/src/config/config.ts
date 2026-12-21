import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { z } from 'zod';
import { normalizeIp } from '../common/ip.ts';

export interface ApiConfig {
  port: number;
  host: string;
  publicOrigin: string;
  tls: { cert: string; key: string };
  databaseUrl: string;
  // null — MeshCentral ulanmagan; binding endpointlari 409 capability_unavailable.
  mesh: MeshConnection | null;
  // mesh_bindings'da yoziladigan barqaror instance nomi (node ID'lari faqat shu instance ichida unique).
  meshInstanceId: string;
  // Remote session gateway (ikkinchi HTTPS listener); mesh null bo'lsa null — gateway ishga tushmaydi.
  gateway: GatewayConfig | null;
  // Veb-panel build katalogi (index.html bilan); null — API panel bermaydi.
  webDistDir?: string | null;
  // P2c: do'kondagi NetSchool extension ID'lari (Helper forcelist'i uchun); null — hali chiqarilmagan.
  extensionIds?: { chrome: string | null; edge: string | null };
  // P2g: paketlar katalogi (PACKAGES_DIR) va bitta paket chegarasi; null — katalog o'chiq.
  // publishers — o'rnatishga ruxsat berilgan Authenticode noshirlari (SOFTWARE_PUBLISHERS); bo'sh — tarqatib bo'lmaydi.
  // updateKey — NetSchool yangilanishini imzolaydigan ochiq kalit (UPDATE_PUBLIC_KEY); yo'q — yangilanish o'chiq.
  software?: { dir: string; maxBytes: number; publishers: string[]; updateKey?: string | null } | null;
  // P2b: dars fayllari (FILES_DIR); null — o'chiq.
  files?: { dir: string; maxBytes: number; quotaBytes: number; retentionDays: number } | null;
  // Arxiv yo‘li va yangi yozuvga alohida ruxsat.
  recordings?: {
    captureEnabled: boolean;
    dir: string;
    quotaBytes: number;
    retentionDays: number;
    maxSegmentBytes: number;
  } | null;
  // P2a: media server (LiveKit) — ichki HTTP manzili va API kaliti; null — o'qituvchi ekranini uzatish o'chiq.
  media?: { url: string; apiKey: string; apiSecret: string } | null;
  // P3c: kampus hub'i — markaz manzili, markaz CA'si (pin) va maxfiy kalit fayli; null — standalone.
  campus?: CampusConfig | null;
  // Go hub old eshik bo'lganda: shu soket manzillaridan kelgan X-Forwarded-For ishoniladi (TRUSTED_PROXY_ADDRESSES); bo'sh — hech biri.
  trustedProxies?: string[];
  // Fon ishchilari (outbox, maintenance, power, campus-sync) egasi; 'go' bo'lsa NestJS ularni ishga tushirmaydi.
  workersOwner?: 'nest' | 'go';
}

export interface CampusConfig {
  centralUrl: string;
  centralCa: string;
  keyFile: string;
}

export interface GatewayConfig {
  port: number;
  // Brauzer viewer'ni ochadigan origin: ticket URL'i va WS Origin tekshiruvi shunga bog'liq.
  publicOrigin: string;
}

export interface MeshConnection {
  url: string;
  username: string;
  password: string;
  ca: string;
}

export const API_CONFIG = Symbol('API_CONFIG');

// zod url xatosidan keyin ham refine ishlaydi: parse qilinmaydigan qiymatda new URL() otilmasin.
const originSchema = z
  .url({ protocol: /^https$/ })
  .refine((v) => URL.canParse(v) && new URL(v).origin === v, 'must be a bare origin');

// *_FILE (Docker secrets) bo'lsa fayldan o'qiladi; boshi va oxiridagi bo'sh joy (\r\n ham) kesiladi — MeshCentral
// entrypoint.sh service parolini aynan shunday (String.prototype.trim) o'qiydi.
function read(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const file = env[`${name}_FILE`];
  if (file) return readFileSync(file, 'utf8').trim();
  return env[name];
}

export function loadConfig(env: NodeJS.ProcessEnv): ApiConfig {
  const problems: string[] = [];
  const need = (name: string): string => {
    const value = read(env, name);
    if (!value) problems.push(`${name} is required`);
    return value ?? '';
  };

  const publicOrigin = need('PUBLIC_ORIGIN');
  if (publicOrigin && !originSchema.safeParse(publicOrigin).success) {
    problems.push('PUBLIC_ORIGIN must be an https origin without a path');
  }
  const cert = need('TLS_CERT');
  const key = need('TLS_KEY');
  const databaseUrl = need('DATABASE_URL');
  const meshUrl = read(env, 'MESHCENTRAL_URL');
  let mesh: MeshConnection | null = null;
  if (meshUrl) {
    if (!/^wss:\/\/[^/]+\/.+/.test(meshUrl)) problems.push('MESHCENTRAL_URL must be a wss:// URL');
    mesh = {
      url: meshUrl,
      username: need('MESHCENTRAL_USERNAME'),
      password: need('MESHCENTRAL_PASSWORD'),
      ca: need('MESHCENTRAL_CA'),
    };
  }
  const meshInstanceId = env.MESH_INSTANCE_ID ?? 'local';
  if (!/^[a-z0-9_-]{1,64}$/i.test(meshInstanceId))
    problems.push('MESH_INSTANCE_ID must be 1-64 letters, digits, _ or -');
  const port = Number(env.API_PORT ?? 8443);
  if (!isPort(port)) problems.push('API_PORT must be a port number');
  // Gateway faqat MeshCentral bilan: viewer sessiyalari shu upstream'ga proxy qilinadi.
  let gateway: GatewayConfig | null = null;
  if (mesh) {
    const gatewayOrigin = read(env, 'GATEWAY_PUBLIC_ORIGIN');
    if (!gatewayOrigin) problems.push('GATEWAY_PUBLIC_ORIGIN is required when MESHCENTRAL_URL is set');
    else if (!originSchema.safeParse(gatewayOrigin).success)
      problems.push('GATEWAY_PUBLIC_ORIGIN must be an https origin without a path');
    const gatewayPort = Number(env.GATEWAY_PORT ?? 8444);
    if (!isPort(gatewayPort)) problems.push('GATEWAY_PORT must be a port number');
    else if (gatewayPort === port) problems.push('GATEWAY_PORT must differ from API_PORT');
    gateway = { port: gatewayPort, publicOrigin: gatewayOrigin ?? '' };
  }

  const webDistDir = read(env, 'WEB_DIST_DIR') || null;
  if (webDistDir && !existsSync(join(webDistDir, 'index.html'))) problems.push('WEB_DIST_DIR must contain index.html');

  const extensionId = (name: string): string | null => {
    const value = read(env, name) || null;
    if (value !== null && !/^[a-p]{32}$/.test(value)) problems.push(`${name} must be a 32-letter extension id`);
    return value;
  };
  const extensionIds = {
    chrome: extensionId('NETSCHOOL_EXTENSION_ID_CHROME'),
    edge: extensionId('NETSCHOOL_EXTENSION_ID_EDGE'),
  };

  const packagesDir = read(env, 'PACKAGES_DIR') || null;
  const maxBytes = Number(env.SOFTWARE_MAX_BYTES ?? 2 * 1024 ** 3);
  // DB'da o'lcham 32 bitli butun son.
  if (!Number.isInteger(maxBytes) || maxBytes <= 0 || maxBytes > 2 ** 31)
    problems.push('SOFTWARE_MAX_BYTES must be a positive integer up to 2147483648');

  const filesDir = read(env, 'FILES_DIR') || null;
  const number = (name: string, fallback: number, max: number) => {
    const value = Number(env[name] || fallback);
    if (!Number.isInteger(value) || value <= 0 || value > max) problems.push(`${name} must be a positive integer`);
    return value;
  };
  const fileLimits = {
    maxBytes: number('FILES_MAX_BYTES', 100 * 1024 ** 2, 2 ** 31 - 1),
    quotaBytes: number('FILES_QUOTA_BYTES', 20 * 1024 ** 3, Number.MAX_SAFE_INTEGER),
    retentionDays: number('FILES_RETENTION_DAYS', 30, 3650),
  };

  const recordingsDir = read(env, 'RECORDINGS_DIR') || '/var/lib/netschool/recordings';
  const enabled = read(env, 'RECORDINGS_ENABLED') || 'false';
  if (!['true', 'false'].includes(enabled)) problems.push('RECORDINGS_ENABLED must be true or false');
  const recordingLimits = {
    // Egasi qarori (2026-12-20): yozuvlar 1 haftadan keyin o'chadi.
    retentionDays: number('RECORDINGS_RETENTION_DAYS', 7, 3650),
    quotaBytes: number('RECORDINGS_QUOTA_BYTES', 2 ** 40, Number.MAX_SAFE_INTEGER),
    maxSegmentBytes: number('RECORDINGS_MAX_SEGMENT_BYTES', 32 * 1024 ** 2, 2 ** 31 - 1),
  };

  const mediaUrl = read(env, 'LIVEKIT_URL') || null;
  let media: { url: string; apiKey: string; apiSecret: string } | null = null;
  if (mediaUrl) {
    // Ichki tarmoq manzili (compose ichida); brauzerlar hub'ning o'z TLS'i orqali ulanadi.
    if (!/^http:\/\/[^/]+$/.test(mediaUrl)) problems.push('LIVEKIT_URL must be an internal http://host:port address');
    const apiSecret = need('LIVEKIT_API_SECRET');
    if (apiSecret && apiSecret.length < 32) problems.push('LIVEKIT_API_SECRET must be at least 32 characters');
    media = { url: mediaUrl, apiKey: need('LIVEKIT_API_KEY'), apiSecret };
  }

  // Faqat server sozlamasidan (paneldan o'zgarmaydi). Windows ko'rsatadigan "Thumbprint" (SHA-1): sertifikat oynasidan
  // nusxalangan bo'sh joy, ':' va ko'rinmas U+200E olib tashlanadi.
  const publishers = (read(env, 'SOFTWARE_PUBLISHERS') || '')
    .split(/[,;]/)
    .map((entry) => entry.replace(/[\s:\u200e]/g, '').toLowerCase())
    .filter(Boolean);
  if (publishers.some((p) => !/^[0-9a-f]{40}$/.test(p)))
    problems.push('SOFTWARE_PUBLISHERS must be certificate thumbprints (40 hex digits), separated by commas');

  const updateKey = read(env, 'UPDATE_PUBLIC_KEY') || null;
  if (updateKey !== null && !/^[A-Za-z0-9+/]{43}=$/.test(updateKey))
    problems.push('UPDATE_PUBLIC_KEY must be a base64 Ed25519 public key');

  const campus = loadCampusConfig(env, problems);

  const trustedProxies = (env.TRUSTED_PROXY_ADDRESSES ?? '').split(',').map((entry) => entry.trim());
  if (trustedProxies.length === 1 && trustedProxies[0] === '') trustedProxies.pop();
  if (trustedProxies.some((entry) => isIP(entry) === 0))
    problems.push('TRUSTED_PROXY_ADDRESSES must be a comma-separated list of IP addresses');
  const workersOwner = env.HUB_WORKERS_OWNER || 'nest';
  if (workersOwner !== 'nest' && workersOwner !== 'go') problems.push('HUB_WORKERS_OWNER must be nest or go');

  // Xabar faqat o'zgaruvchi nomlarini aytadi, qiymatlarni emas.
  if (problems.length > 0) throw new Error(`Invalid configuration: ${problems.join('; ')}`);
  return {
    port,
    host: env.API_HOST ?? '0.0.0.0',
    publicOrigin,
    tls: { cert, key },
    databaseUrl,
    mesh,
    meshInstanceId,
    gateway,
    webDistDir,
    extensionIds,
    software: packagesDir
      ? { dir: packagesDir, maxBytes: Math.min(maxBytes, 2 ** 31 - 1), publishers, updateKey }
      : null,
    files: filesDir ? { dir: filesDir, ...fileLimits } : null,
    recordings: { dir: recordingsDir, captureEnabled: enabled === 'true', ...recordingLimits },
    media,
    campus,
    trustedProxies: trustedProxies.map(normalizeIp),
    workersOwner: workersOwner === 'go' ? 'go' : 'nest',
  };
}

// CENTRAL_URL berilsa uchala qiymat majburiy (API va CLI uchun umumiy). CAMPUS_KEY_FILE — yoziladigan fayl yo'li,
// uning mazmuni o'qilmaydi (read() emas).
export function loadCampusConfig(env: NodeJS.ProcessEnv, problems: string[]): CampusConfig | null {
  const centralUrl = read(env, 'CENTRAL_URL');
  if (!centralUrl) return null;
  if (!originSchema.safeParse(centralUrl).success) problems.push('CENTRAL_URL must be an https origin without a path');
  const centralCa = read(env, 'CENTRAL_CA');
  if (!centralCa) problems.push('CENTRAL_CA_FILE is required when CENTRAL_URL is set');
  const keyFile = env.CAMPUS_KEY_FILE;
  if (!keyFile) problems.push('CAMPUS_KEY_FILE is required when CENTRAL_URL is set');
  return { centralUrl, centralCa: centralCa ?? '', keyFile: keyFile ?? '' };
}

function isPort(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 65535;
}

// MESHCENTRAL_URL (wss://host:port/control.ashx) dagi HTTPS origin: viewer sahifalari va WS shu yerdan proxy qilinadi.
export function meshHttpsOrigin(mesh: MeshConnection): string {
  return `https://${new URL(mesh.url).host}`;
}
