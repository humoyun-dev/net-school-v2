import { Controller, Get, Inject, Query, Req, Res, StreamableFile, UseGuards } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { CLOCK, type Clock } from '../../common/clock.ts';
import { correlationIdOf } from '../../common/correlation.ts';
import { ApiError } from '../../common/errors.ts';
import { DeviceRoute } from '../../common/route-flags.ts';
import { parseBody } from '../../common/validation.ts';
import { DB, type Db } from '../../db/client.ts';
import { sites } from '../../db/schema.ts';
import { AuditWriter } from '../audit/audit.writer.ts';
import { LoginThrottle } from '../identity/login-throttle.ts';
import { authenticatedDevice, DeviceAuthGuard } from './device-auth.guard.ts';
import { MESH_AGENT_SOURCE, type MeshAgentSource, siteGroupName } from './mesh-agent-source.ts';

const CACHE_TTL_MS = 10 * 60_000;
// Bitta qurilma soatiga 5 martagacha yuklay oladi (keshdan berilgani ham hisoblanadi).
const DOWNLOADS_PER_HOUR = 5;
const query = z.object({ arch: z.enum(['x64', 'arm64']) });

type Installer = { meshid: string; bytes: Buffer };

// Setup PC enrollment'dan keyin o'z binosining MeshAgent o'rnatuvchisini shu yerdan oladi (CLI'dagi
// `mesh-agent-installer` bilan bir xil guruh va audit). Bino+arch bo'yicha 10 daqiqa xotirada saqlanadi.
@Controller('api/v1/device/mesh-agent')
@DeviceRoute()
@UseGuards(DeviceAuthGuard)
export class MeshAgentController {
  // Va'da saqlanadi: bir vaqtda kelgan so'rovlar bitta yuklab olishni bo'lishadi. Xato keshlanmaydi.
  readonly #cache = new Map<string, { at: number; value: Promise<Installer> }>();
  // LoginThrottle qat'iy oyna (soat boshidan sanaydi), sirpanuvchi emas; xotirada, bitta jarayon uchun.
  readonly #throttle: LoginThrottle;

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly now: Clock,
    @Inject(MESH_AGENT_SOURCE) private readonly source: MeshAgentSource | null,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
  ) {
    this.#throttle = new LoginThrottle(now, DOWNLOADS_PER_HOUR, 60 * 60_000);
  }

  get cacheSize(): number {
    return this.#cache.size;
  }

  @Get()
  async download(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Query() raw: unknown,
  ): Promise<StreamableFile> {
    const device = authenticatedDevice(req);
    const { arch } = parseBody(query, raw);
    if (!this.source) throw new ApiError('capability_unavailable');
    if (!this.#throttle.hit(device.id)) throw new ApiError('rate_limited');
    const [site] = await this.db.select().from(sites).where(eq(sites.id, device.siteId));
    if (!site) throw new ApiError('not_found');

    // Service account default domain'da: o'rnatuvchi faqat shu domain'dagi guruhdan beriladi. Boshqa domain'li bino
    // uchun guruh/node noto'g'ri domain'ga tushardi (bog'lash ko'rmaydi): yuklash ham, audit ham yo'q.
    if (site.meshDomainId !== null && site.meshDomainId !== '')
      throw new ApiError(
        'conflict',
        'Installer is served for the default MeshCentral domain only',
        'mesh_domain_unsupported',
      );
    // Agent default domain'dagi guruhga o'rnatiladi: site hali bog'lanmagan bo'lsa shu domain'ga bog'lanadi.
    if (site.meshDomainId === null) {
      await this.db.transaction(async (tx) => {
        const linked = await tx
          .update(sites)
          .set({ meshDomainId: '' })
          .where(and(eq(sites.id, site.id), isNull(sites.meshDomainId)))
          .returning({ id: sites.id });
        // Faqat bog'lashda yutgan so'rov audit yozadi (panel yo'lidagi `site.configure_mesh` bilan bir xil).
        if (linked.length > 0)
          await this.audit.write(
            tx,
            {
              organizationId: site.organizationId,
              siteId: site.id,
              actorUserId: null,
              action: 'site.configure_mesh',
              targetType: 'site',
              targetId: site.id,
              result: 'succeeded',
              details: { meshDomainId: '', previous: null, via: 'device', deviceId: device.id },
            },
            correlationIdOf(req),
          );
      });
    }

    // Kalitda site nomi bor: bino nomi o'zgarsa guruh ham o'zgaradi, eski o'rnatuvchi berilmaydi.
    const key = `${site.id}:${site.name}:${arch}`;
    const t = this.now();
    let entry = this.#cache.get(key);
    if (!entry || t - entry.at >= CACHE_TTL_MS) {
      const value = this.source.installer(siteGroupName(site.name), arch);
      entry = { at: t, value };
      for (const [k, e] of this.#cache) if (t - e.at >= CACHE_TTL_MS) this.#cache.delete(k);
      this.#cache.set(key, entry);
      value.catch(() => this.#cache.get(key)?.value === value && this.#cache.delete(key));
    }
    let installer: Installer;
    try {
      installer = await entry.value;
    } catch {
      throw new ApiError('upstream_unavailable');
    }

    await this.audit.write(
      this.db,
      {
        organizationId: site.organizationId,
        siteId: site.id,
        actorUserId: null,
        action: 'mesh.agent_installer',
        targetType: 'site',
        targetId: site.id,
        result: 'succeeded',
        details: { via: 'device', arch, meshid: installer.meshid, deviceId: device.id },
      },
      correlationIdOf(req),
    );
    res.setHeader('cache-control', 'no-store');
    return new StreamableFile(installer.bytes, {
      type: 'application/octet-stream',
      disposition: 'attachment; filename="meshagent.exe"',
      length: installer.bytes.length,
    });
  }
}
