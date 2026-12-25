import { Inject, Injectable } from '@nestjs/common';
import type { CapabilityReport, Device, MeshNode } from '@netschool/contracts';
import type { DeviceSnapshot } from '@netschool/domain';
import { and, desc, eq, isNull, ne } from 'drizzle-orm';
import { Access } from '../../common/access.ts';
import { CLOCK, type Clock } from '../../common/clock.ts';
import { isForeignKeyViolation, isUniqueViolation, isUuid } from '../../common/db-errors.ts';
import { ApiError } from '../../common/errors.ts';
import type { RequestContext } from '../../common/request-context.ts';
import { API_CONFIG, type ApiConfig } from '../../config/config.ts';
import { DB, type Db } from '../../db/client.ts';
import { auditEvents, deviceCapabilities, devices, meshBindings, sites } from '../../db/schema.ts';
import { AuditWriter } from '../audit/audit.writer.ts';
import { EventLog, Outbox } from '../events/event-log.ts';
import { closeRemoteSessions } from '../remote-sessions/closing.ts';
import type { AuthenticatedDevice } from './device-verifier.ts';
import { DevicesService } from './devices.service.ts';
import { DEVICE_MANAGEMENT, type DeviceManagementFactory, requirePort, upstream } from './mesh.ts';
import { siteGroupName } from './mesh-agent-source.ts';

type SiteRow = typeof sites.$inferSelect;
type DeviceRow = typeof devices.$inferSelect;

const firstLabel = (name: string | null): string => (name ?? '').split('.')[0]?.trim().toLowerCase() ?? '';

// Companion qurilma ↔ MeshAgent node: faqat admin tasdig'i bilan, node adapter orqali tekshiriladi (spec §6).
@Injectable()
export class MeshBindingService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(DEVICE_MANAGEMENT) private readonly factory: DeviceManagementFactory | null,
    @Inject(Access) private readonly access: Access,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
    @Inject(DevicesService) private readonly devices: DevicesService,
    @Inject(EventLog) private readonly events: EventLog,
    @Inject(Outbox) private readonly outbox: Outbox,
    @Inject(CLOCK) private readonly now: Clock,
  ) {}

  async configureDomain(ctx: RequestContext, siteId: string, meshDomainId: string) {
    const site = await this.#site(ctx, siteId, 'site.configure_mesh');
    await this.access.require(
      ctx,
      'site.configure_mesh',
      { organizationId: site.organizationId, siteId: site.id },
      { targetType: 'site', targetId: site.id },
    );
    try {
      return await this.db.transaction(async (tx) => {
        const [locked] = await tx.select().from(sites).where(eq(sites.id, site.id)).for('update');
        if (locked?.meshDomainId !== meshDomainId) {
          const [bound] = await tx
            .select({ id: meshBindings.deviceId })
            .from(meshBindings)
            .where(eq(meshBindings.siteId, site.id))
            .limit(1);
          if (bound) throw new ApiError('conflict', 'Site has bound devices', 'site_has_bound_devices');
        }
        await tx.update(sites).set({ meshDomainId }).where(eq(sites.id, site.id));
        await this.audit.write(
          tx,
          {
            organizationId: site.organizationId,
            siteId: site.id,
            actorUserId: this.access.actor(ctx).userId,
            action: 'site.configure_mesh',
            targetType: 'site',
            targetId: site.id,
            result: 'succeeded',
            details: { meshDomainId, previous: locked?.meshDomainId ?? null },
          },
          ctx.correlationId,
        );
        return { id: site.id, meshDomainId };
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw new ApiError('conflict', 'Mesh domain is used by another site', 'mesh_domain_taken');
      // Parallel bog'lash commit bo'lgan: FK (site_id, mesh_domain_id) domain almashtirishni to'xtatdi.
      if (isForeignKeyViolation(err))
        throw new ApiError('conflict', 'Site has bound devices', 'site_has_bound_devices');
      throw err;
    }
  }

  async nodes(ctx: RequestContext, siteId: string): Promise<MeshNode[]> {
    const site = await this.#site(ctx, siteId, 'device.manage');
    await this.access.require(
      ctx,
      'device.manage',
      { organizationId: site.organizationId, siteId: site.id },
      { targetType: 'site', targetId: site.id },
    );
    return (await this.#snapshots(site)).map(({ snapshot: s, boundDeviceId }) => ({
      meshNodeId: s.upstream.meshNodeId,
      name: s.name,
      hostname: s.hostname,
      osDescription: s.osDescription,
      agentOnline: s.agentOnline,
      boundDeviceId,
    }));
  }

  async #snapshots(site: SiteRow): Promise<{ snapshot: DeviceSnapshot; boundDeviceId: string | null }[]> {
    const { port, scope } = requirePort(this.factory, this.config.meshInstanceId, site);
    const groups = await this.#groups(site);
    const snapshots = (await upstream(() => port.listDevices(site.id))).filter(
      (s) => !groups || groups.has(s.meshGroupId ?? ''),
    );
    const bound = await this.db
      .select({ deviceId: meshBindings.deviceId, meshNodeId: meshBindings.meshNodeId })
      .from(meshBindings)
      .where(
        and(eq(meshBindings.meshInstanceId, scope.meshInstanceId), eq(meshBindings.meshDomainId, scope.meshDomainId)),
      );
    const byNode = new Map(bound.map((b) => [b.meshNodeId, b.deviceId]));
    return snapshots.map((snapshot) => ({ snapshot, boundDeviceId: byNode.get(snapshot.upstream.meshNodeId) ?? null }));
  }

  async bind(ctx: RequestContext, deviceId: string, meshNodeId: string): Promise<Device> {
    const device = await this.devices.manageable(ctx, deviceId);
    const [site] = await this.db.select().from(sites).where(eq(sites.id, device.siteId));
    if (!site) throw new Error('device site missing');
    const agent = await this.#link(device, site, meshNodeId, this.access.actor(ctx).userId, ctx.correlationId, {});
    const [caps] = await this.db.select().from(deviceCapabilities).where(eq(deviceCapabilities.deviceId, device.id));
    const locked = await this.devices.lockedDevices(this.db, [device.id]);
    return this.devices.present(
      device,
      (caps?.report as CapabilityReport | undefined) ?? null,
      agent,
      locked.has(device.id),
    );
  }

  // Setup: qurilma faqat o'zini, o'z binosidagi onlayn va bog'lanmagan, hostname'i mos node'ga bog'laydi.
  async autoBind(device: AuthenticatedDevice, correlationId: string): Promise<{ meshNodeId: string }> {
    const [row] = await this.db
      .select()
      .from(devices)
      .where(and(eq(devices.id, device.id), isNull(devices.retiredAt)));
    const [site] = await this.db.select().from(sites).where(eq(sites.id, device.siteId));
    if (!row || !site) throw new ApiError('unauthenticated');
    const { port } = requirePort(this.factory, this.config.meshInstanceId, site);
    const [existing] = await this.db.select().from(meshBindings).where(eq(meshBindings.deviceId, row.id));
    if (existing) {
      // O'chirilib qayta o'rnatilgan MeshAgent yangi node bo'ladi: bog'langani onlayn bo'lmasa pastda o'rniga mosi
      // qidiriladi. MeshCentral javob bermasa bog'lanishga tegilmaydi.
      const nodes = await port.listDevices(site.id).catch(() => null);
      if (!nodes || nodes.some((n) => n.upstream.meshNodeId === existing.meshNodeId && n.agentOnline))
        return { meshNodeId: existing.meshNodeId };
    }

    // MeshCentral `host` agent IP'si bo'lishi mumkin: OS kompyuter nomi (`rname`, yo'q bo'lsa `name`) bilan
    // solishtiriladi, ikki tomonda ham faqat birinchi DNS yorlig'i (`PC-01.lan` == `pc-01`).
    const label = firstLabel(row.hostname);
    if (!label) throw new ApiError('conflict', 'No matching mesh node for this device', 'mesh_node_not_found');
    // Faqat shu binoning NetSchool guruhi: domenning boshqa guruhidagi mos nom nomzod emas (ADR 0031).
    const groupId = await this.#siteGroupId(site);
    if (!groupId) throw new ApiError('conflict', 'No matching mesh node for this device', 'mesh_node_not_found');
    const snapshots = await this.#snapshots(site);
    // Inventar kelguncha boshqa so'rov shu qurilmani bog'lab bo'lishi mumkin.
    const mine = snapshots.find(
      (n) => n.boundDeviceId === row.id && n.snapshot.upstream.meshNodeId !== existing?.meshNodeId,
    );
    if (mine) return { meshNodeId: mine.snapshot.upstream.meshNodeId };
    const candidates = snapshots.filter(
      (n) =>
        n.snapshot.meshGroupId === groupId &&
        n.boundDeviceId === null &&
        n.snapshot.agentOnline &&
        firstLabel(n.snapshot.computerName ?? n.snapshot.name) === label,
    );
    if (candidates.length === 0)
      throw new ApiError('conflict', 'No matching mesh node for this device', 'mesh_node_not_found');
    // Bir binoda bir xil nomli faol qurilma bir nechta bo'lsa (masalan nomi o'zgartirilgan soxta), tanlab bo'lmaydi.
    const peers = await this.db
      .select({ hostname: devices.hostname })
      .from(devices)
      .where(and(eq(devices.siteId, site.id), isNull(devices.retiredAt)));
    const [only] = candidates;
    if (!only || candidates.length > 1 || peers.filter((p) => firstLabel(p.hostname) === label).length > 1)
      throw new ApiError('conflict', 'Several candidates match this device', 'mesh_node_ambiguous');
    const meshNodeId = only.snapshot.upstream.meshNodeId;
    try {
      await this.#link(row, site, meshNodeId, null, correlationId, { via: 'auto' }, existing?.meshNodeId);
      if (existing) this.outbox.kick();
    } catch (err) {
      // Bir qurilmaning parallel chaqiruvi: yutgan so'rov shu node'ga bog'lagan bo'lsa bu ham muvaffaqiyat.
      if (err instanceof ApiError && err.reason === 'device_bound_elsewhere') {
        const [now] = await this.db.select().from(meshBindings).where(eq(meshBindings.deviceId, row.id));
        if (now?.meshNodeId === meshNodeId) return { meshNodeId };
      }
      throw err;
    }
    return { meshNodeId };
  }

  // Bino ko'ra oladigan MeshCentral guruhlari. null — cheklov yo'q: domain'da shu binodan boshqasi yo'q. Default domain'ni
  // bir nechta bino bo'lishsa har biri faqat o'rnatuvchisi berilgan guruhlardagi node'larni ko'radi va bog'laydi (ADR 0005).
  async #groups(site: SiteRow): Promise<Set<string> | null> {
    const [other] = await this.db
      .select({ id: sites.id })
      .from(sites)
      .where(and(eq(sites.meshDomainId, site.meshDomainId ?? ''), ne(sites.id, site.id)))
      .limit(1);
    if (!other) return null;
    const rows = await this.db
      .select({ details: auditEvents.details })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.organizationId, site.organizationId),
          eq(auditEvents.siteId, site.id),
          eq(auditEvents.action, 'mesh.agent_installer'),
        ),
      );
    const issued = rows
      .map((r) => (r.details as { meshid?: unknown } | null)?.meshid)
      .filter((id): id is string => typeof id === 'string');
    if (issued.length > 0) return new Set(issued);
    const byName = await this.#siteGroupId(site);
    return new Set(byName ? [byName] : []);
  }

  // Bino guruhining mesh id'si: o'rnatuvchi (hub endpoint yoki CLI) oxirgi marta shu guruhdan berilgan (audit);
  // audit yo'q bo'lsa `NetSchool — <bino>` guruhi nomi bo'yicha (faqat o'qish, guruh yaratilmaydi).
  async #siteGroupId(site: SiteRow): Promise<string | null> {
    const [row] = await this.db
      .select({ details: auditEvents.details })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.organizationId, site.organizationId),
          eq(auditEvents.siteId, site.id),
          eq(auditEvents.action, 'mesh.agent_installer'),
        ),
      )
      .orderBy(desc(auditEvents.at))
      .limit(1);
    const meshid = (row?.details as { meshid?: unknown } | undefined)?.meshid;
    if (typeof meshid === 'string') return meshid;
    const { port } = requirePort(this.factory, this.config.meshInstanceId, site);
    return upstream(() => port.findDeviceGroup(siteGroupName(site.name)));
  }

  // Qo'lda (admin) va avtomatik yo'l uchun umumiy: node'ni adapter orqali tekshirib, `mesh_bindings` qatorini yozadi.
  // Qaytadi: node'dagi agent holati; qurilma shu node'ga allaqachon bog'langan bo'lsa qator qayta yozilmaydi.
  // `replaces` — o'rniga bog'lanadigan eski node.
  async #link(
    device: DeviceRow,
    site: SiteRow,
    meshNodeId: string,
    boundBy: string | null,
    correlationId: string,
    extra: Record<string, unknown>,
    replaces?: string,
  ): Promise<'online' | 'offline'> {
    const { port, scope } = requirePort(this.factory, this.config.meshInstanceId, site);
    const [bound] = await this.db.select().from(meshBindings).where(eq(meshBindings.deviceId, device.id));
    const existing = bound?.meshNodeId === replaces ? undefined : bound;
    if (existing && existing.meshNodeId !== meshNodeId)
      throw new ApiError('conflict', 'Device is bound to another node', 'device_bound_elsewhere');

    const result = await upstream(() =>
      port.reconcileEnrollment({ siteId: site.id, deviceId: device.id, upstream: { ...scope, meshNodeId } }),
    );
    if (result.status === 'node_not_found')
      throw new ApiError('conflict', 'Mesh node not found in this site', 'mesh_node_not_found');
    const agent = result.snapshot.agentOnline ? 'online' : 'offline';
    if (existing) return agent;
    const groups = await this.#groups(site);
    if (groups && !groups.has(result.snapshot.meshGroupId ?? ''))
      throw new ApiError('conflict', 'Mesh node not found in this site', 'mesh_node_not_found');

    try {
      await this.db.transaction(async (tx) => {
        // MeshCentral so'rovi davomida qurilma retire qilingan bo'lishi mumkin: qayta tekshirib, retire'ni
        // commit'gacha ushlab turamiz. Site domain'i esa FK (site_id, mesh_domain_id) bilan himoyalangan.
        const [live] = await tx
          .select({ id: devices.id })
          .from(devices)
          .where(and(eq(devices.id, device.id), isNull(devices.retiredAt)))
          .for('share');
        if (!live) throw new ApiError('conflict', 'Device was retired');
        const [removed] = replaces
          ? await tx
              .delete(meshBindings)
              .where(and(eq(meshBindings.deviceId, device.id), eq(meshBindings.meshNodeId, replaces)))
              .returning()
          : [];
        if (removed) {
          // unbind kabi: eski node'ga ochilgan sessiyalar ham yopiladi.
          await closeRemoteSessions(
            tx,
            { deviceId: device.id },
            'device_left',
            new Date(this.now()),
            boundBy,
            correlationId,
            { events: this.events, outbox: this.outbox, audit: this.audit },
          );
          await this.audit.write(
            tx,
            {
              organizationId: device.organizationId,
              siteId: device.siteId,
              actorUserId: boundBy,
              action: 'device.unbind',
              targetType: 'device',
              targetId: device.id,
              result: 'succeeded',
              details: { meshNodeId: replaces, via: 'auto' },
            },
            correlationId,
          );
        }
        await tx.insert(meshBindings).values({
          deviceId: device.id,
          organizationId: device.organizationId,
          siteId: device.siteId,
          meshInstanceId: scope.meshInstanceId,
          meshDomainId: scope.meshDomainId,
          meshNodeId,
          boundBy,
        });
        await this.audit.write(
          tx,
          {
            organizationId: device.organizationId,
            siteId: device.siteId,
            actorUserId: boundBy,
            action: 'device.bind',
            targetType: 'device',
            targetId: device.id,
            result: 'succeeded',
            details: { meshNodeId, ...extra },
          },
          correlationId,
        );
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw new ApiError('conflict', 'Mesh node or device is already bound', 'device_bound_elsewhere');
      if (isForeignKeyViolation(err)) throw new ApiError('conflict', 'Site mesh domain changed');
      throw err;
    }
    return agent;
  }

  // Bog'lanish bilan qurilmaning masofaviy sessiyalari ham yopiladi: principal eski node'ga huquqini saqlamaydi va node
  // boshqa qurilmaga bog'lansa begona xona qurilmasiga kirib qolmaydi. Chaqiruvchi commit'dan keyin kick (remote.revoke).
  async unbind(ctx: RequestContext, deviceId: string): Promise<void> {
    const device = await this.devices.manageable(ctx, deviceId);
    await this.db.transaction(async (tx) => {
      const [removed] = await tx.delete(meshBindings).where(eq(meshBindings.deviceId, device.id)).returning();
      if (!removed) throw new ApiError('conflict', 'Device is not bound');
      const actorUserId = this.access.actor(ctx).userId;
      await closeRemoteSessions(
        tx,
        { deviceId: device.id },
        'device_left',
        new Date(this.now()),
        actorUserId,
        ctx.correlationId,
        { events: this.events, outbox: this.outbox, audit: this.audit },
      );
      await this.devices.ok(tx, ctx, 'device.unbind', device, { meshNodeId: removed.meshNodeId });
    });
    this.outbox.kick();
  }

  async #site(ctx: RequestContext, siteId: string, action: 'site.configure_mesh' | 'device.manage'): Promise<SiteRow> {
    const actor = this.access.actor(ctx);
    const [row] = isUuid(siteId)
      ? await this.db
          .select()
          .from(sites)
          .where(and(eq(sites.id, siteId), eq(sites.organizationId, actor.organizationId)))
      : [];
    return row ?? this.access.deny(ctx, action, { targetType: 'site', targetId: siteId });
  }
}
