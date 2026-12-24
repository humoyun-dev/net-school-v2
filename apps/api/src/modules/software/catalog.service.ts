import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { SoftwarePackage } from '@netschool/contracts';
import { authorize } from '@netschool/domain';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { Access } from '../../common/access.ts';
import { CLOCK, type Clock } from '../../common/clock.ts';
import { isUniqueViolation, isUuid } from '../../common/db-errors.ts';
import { ApiError } from '../../common/errors.ts';
import { receiveFile } from '../../common/receive-file.ts';
import type { RequestContext } from '../../common/request-context.ts';
import { API_CONFIG, type ApiConfig } from '../../config/config.ts';
import { DB, type Db } from '../../db/client.ts';
import { softwarePackages } from '../../db/schema.ts';
import { AuditWriter } from '../audit/audit.writer.ts';
import { readBundle } from './bundle.ts';

export type PackageFormat = 'msi' | 'nsu' | 'deb' | 'rpm' | 'pkg';

// Sarlavha tekshiruvi (imzoni helper tekshiradi; bu yerda noto'g'ri fayl katalogga kirmaydi) va mo'ljallangan OS.
// MSI — OLE compound fayl; deb — ar arxivi; rpm — lead magic; pkg — xar. `nsu` OS'i imzolangan manifestdan.
const MAGIC: Record<Exclude<PackageFormat, 'nsu'>, { head: Buffer; os: string; label: string }> = {
  msi: {
    head: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
    os: 'windows',
    label: 'Windows Installer',
  },
  deb: { head: Buffer.from('!<arch>\n'), os: 'linux', label: 'Debian' },
  rpm: { head: Buffer.from([0xed, 0xab, 0xee, 0xdb]), os: 'linux', label: 'RPM' },
  pkg: { head: Buffer.from('xar!'), os: 'darwin', label: 'macOS installer' },
};
const MAGIC_MAX = 8;

type PackageRow = typeof softwarePackages.$inferSelect;

// Format fayl nomi kengaytmasidan (yuklash so'rovi kengaytmani regex bilan cheklaydi).
export const packageFormat = (fileName: string): PackageFormat =>
  (fileName.toLowerCase().match(/\.(msi|nsu|deb|rpm|pkg)$/)?.[1] as PackageFormat | undefined) ?? 'msi';

const KIND: Record<PackageFormat, SoftwarePackage['kind']> = {
  msi: 'msi',
  nsu: 'netschool',
  deb: 'deb',
  rpm: 'rpm',
  pkg: 'pkg',
};
export const packageKind = (format: PackageFormat): SoftwarePackage['kind'] => KIND[format];

export const presentPackage = (p: PackageRow): SoftwarePackage => ({
  id: p.id,
  kind: packageKind(p.format),
  name: p.name,
  version: p.version,
  fileName: p.fileName,
  size: p.size,
  sha256: p.sha256,
  createdAt: p.createdAt.toISOString(),
});

// shortcut: msi va nsu avvalgidek `.msi` bilan saqlanadi (mavjud fayllarni ko'chirmaslik uchun); Unix paketlari o'z kengaytmasi bilan.
export const packageFile = (dir: string, sha256: string, format: string) =>
  join(dir, `${sha256}.${format === 'deb' || format === 'rpm' || format === 'pkg' ? format : 'msi'}`);

// apps/hub-go/software/purge.go bilan bir xil: kalit, son, muddat va so'rovlar.
// Yuklash va tozalash bir-birini kutadi: fayl nomi SHA-256, qayta yuklangan nusxa eskisi bilan birga o'chib ketmasin.
const lockPackages = (tx: Db) => tx.execute(sql`select pg_advisory_xact_lock(7310003)`);
// Ro'yxatdan chiqqan fayl shuncha turadi: shu paytda yaratilayotgan amal ko'rinib ulgurishi va kampus yuklashi uchun.
const FILE_GRACE_MS = 24 * 3_600_000;
// Har platformada 10 ta NetSchool relizi qoladi, ro'yxatdagilari oldin. Boshqa dasturlar (msi, deb, …) bunga kirmaydi:
// ularni faqat administrator olib tashlaydi. `arch` siz eski relizlar (0040 migratsiyasigacha) Windows x64 edi.
const RELEASES = sql`with releases as (
  select organization_id, sha256, row_number() over (partition by organization_id, os, coalesce(arch, 'amd64')
    order by bool_or(retired_at is null) desc, max(created_at) desc, sha256) > 10 as old
  from software_packages where format = 'nsu' group by organization_id, os, coalesce(arch, 'amd64'), sha256)`;

@Injectable()
export class CatalogService {
  readonly #log = new Logger('CatalogService');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly now: Clock,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(Access) private readonly access: Access,
    @Inject(AuditWriter) private readonly audit: AuditWriter,
  ) {}

  // Katalogni o'rnatish huquqi bor har kim (istalgan binoda) ko'radi.
  async list(ctx: RequestContext): Promise<SoftwarePackage[]> {
    const actor = this.access.actor(ctx);
    const sites = [null, ...new Set(actor.assignments.map((a) => a.siteId).filter((s) => s !== null))];
    const allowed = sites.some(
      (siteId) => authorize(actor, 'software.deploy', { organizationId: actor.organizationId, siteId }).allowed,
    );
    if (!allowed) return this.access.deny(ctx, 'software.deploy', { targetType: 'software_catalog', targetId: '*' });
    const rows = await this.db
      .select()
      .from(softwarePackages)
      .where(and(eq(softwarePackages.organizationId, actor.organizationId), isNull(softwarePackages.retiredAt)))
      .orderBy(desc(softwarePackages.createdAt));
    return rows.map(presentPackage);
  }

  async upload(
    ctx: RequestContext,
    meta: { name: string; version: string; fileName: string },
    body: Readable,
  ): Promise<SoftwarePackage> {
    const actor = await this.#publisher(ctx, meta.fileName);
    const { dir, maxBytes } = this.#store();
    await mkdir(dir, { recursive: true });
    const temp = join(dir, `.upload-${randomUUID()}`);
    try {
      const { size, sha256, head, tooLarge } = await receiveFile(body, temp, maxBytes, MAGIC_MAX);
      if (tooLarge) throw new ApiError('validation_failed', 'File is too large');
      const format = packageFormat(meta.fileName);
      const stored = { ...meta, format, os: 'windows', arch: null as string | null };
      if (format === 'nsu') {
        const key = this.#store().updateKey;
        const manifest = key ? await readBundle(temp, key) : null;
        if (!manifest) throw new ApiError('validation_failed', 'File is not an update signed with the release key');
        // Nom va versiya imzolangan manifestdan: admin qo'lda yozgani bilan adashtirilmaydi.
        stored.name = 'NetSchool';
        stored.version = manifest.version;
        stored.os = manifest.os;
        stored.arch = manifest.arch;
      } else {
        const expected = MAGIC[format];
        if (!head.subarray(0, expected.head.length).equals(expected.head)) {
          throw new ApiError('validation_failed', `File is not a ${expected.label} package`);
        }
        stored.os = expected.os;
      }
      return await this.db.transaction(async (tx) => {
        await lockPackages(tx);
        // Takror (parallel yuklash ham) qisman unique indeks bilan rad etiladi.
        const [row] = await tx
          .insert(softwarePackages)
          .values({
            organizationId: actor.organizationId,
            ...stored,
            size,
            sha256,
            createdBy: actor.userId,
            createdAt: new Date(this.now()),
          })
          .returning();
        if (!row) throw new Error('package insert failed');
        await this.#ok(tx, ctx, 'software.package_upload', row.id, {
          ...stored,
          size,
          sha256,
          ...(ctx.centralActor ? { centralActor: ctx.centralActor } : {}),
        });
        // Fayl yozuvdan keyin joyiga qo'yiladi: rename yiqilsa yozuv ham bekor bo'ladi.
        await rename(temp, packageFile(dir, sha256, format));
        return presentPackage(row);
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw new ApiError('conflict', 'This file is already in the catalog', 'package_exists');
      throw err;
    } finally {
      await rm(temp, { force: true });
    }
  }

  // Fayl bu yerda o'chirilmaydi: boshlangan amallar uni hali yuklayotgan bo'lishi mumkin (NetSchool relizini `purge` o'chiradi).
  async retire(ctx: RequestContext, id: string): Promise<void> {
    const actor = await this.#publisher(ctx, id);
    await this.db.transaction(async (tx) => {
      const [row] = isUuid(id)
        ? await tx
            .update(softwarePackages)
            .set({ retiredAt: new Date(this.now()) })
            .where(
              and(
                eq(softwarePackages.id, id),
                eq(softwarePackages.organizationId, actor.organizationId),
                isNull(softwarePackages.retiredAt),
              ),
            )
            .returning()
        : [];
      if (!row) throw new ApiError('not_found');
      await this.#ok(tx, ctx, 'software.package_retire', row.id, { name: row.name, version: row.version });
    });
  }

  // Eski NetSchool relizlari (maintenance ishchisi): avval ro'yxatdan chiqadi, fayli bir kundan keyin va hech kim yuklab
  // olmaydigan bo'lgach o'chadi. Qatorlar qoladi: o'rnatish tarixi ularga bog'langan. O'chgan fayllar sonini qaytaradi.
  async purge(now: number): Promise<number> {
    const { software } = this.config;
    if (!software) return 0;
    const at = new Date(now).toISOString();
    const cut = new Date(now - FILE_GRACE_MS).toISOString();
    const failures: unknown[] = [];
    let removed = 0;
    await this.db.transaction(async (tx) => {
      await lockPackages(tx);
      const { rows: retired } = (await tx.execute(sql`${RELEASES}
        update software_packages p set retired_at = ${at}::timestamptz from releases r
        where r.old and p.organization_id = r.organization_id and p.sha256 = r.sha256 and p.format = 'nsu' and p.retired_at is null
        returning p.id, p.organization_id, p.name, p.version`)) as unknown as {
        rows: { id: string; organization_id: string; name: string; version: string }[];
      };
      for (const p of retired) {
        await this.audit.write(
          tx,
          {
            organizationId: p.organization_id,
            actorUserId: null,
            action: 'software.package_retire',
            targetType: 'software_package',
            targetId: p.id,
            result: 'succeeded',
            details: { name: p.name, version: p.version, reason: 'old' },
          },
          `maintenance-${randomUUID()}`,
        );
      }
      // Fayl kerak: ayni fayl biror katalogda bor yoki yaqinda chiqqan; tugamagan tarqatish; kampusga berilgan amal
      // (campus-actions.service.ts `downloadPackage` sharti).
      const { rows: files } = (await tx.execute(sql`${RELEASES}
        select r.sha256 from releases r group by r.sha256 having bool_and(r.old)
          and not exists (select 1 from software_packages p where p.sha256 = r.sha256
            and (p.retired_at is null or p.retired_at > ${cut}::timestamptz))
          and not exists (select 1 from software_actions a join software_packages p on p.id = a.package_id where p.sha256 = r.sha256
            and (a.status in ('running', 'paused')
              or exists (select 1 from software_action_targets t where t.action_id = a.id and t.status = 'pending')))
          and not exists (select 1 from campus_actions c where c.kind = 'software' and c.payload->'package'->>'sha256' = r.sha256
            and (c.status in ('pending', 'delivered') or c.created_at >= ${cut}::timestamptz))
        order by r.sha256`)) as unknown as { rows: { sha256: string }[] };
      for (const { sha256 } of files) {
        try {
          await rm(packageFile(software.dir, sha256, 'nsu'));
          removed += 1;
          this.#log.log(`Old release file removed: ${sha256}`);
        } catch (err) {
          // Oldin o'chgan. Boshqa xato qolgan fayllarni to'xtatmaydi, keyingi o'tishda qayta uriniladi.
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') failures.push(err);
        }
      }
    });
    if (failures.length > 0)
      throw new AggregateError(failures, `${failures.length} old release files were not removed`);
    return removed;
  }

  #publisher(ctx: RequestContext, target: string) {
    const actor = this.access.actor(ctx);
    return this.access.require(
      ctx,
      'software.publish',
      { organizationId: actor.organizationId, siteId: null },
      { targetType: 'software_package', targetId: target },
    );
  }

  #store() {
    if (!this.config.software) throw new ApiError('capability_unavailable', 'Package storage is not configured');
    return this.config.software;
  }

  #ok(tx: Db, ctx: RequestContext, action: string, id: string, details: Record<string, unknown>) {
    const actor = this.access.actor(ctx);
    return this.audit.write(
      tx,
      {
        organizationId: actor.organizationId,
        actorUserId: actor.userId,
        action,
        targetType: 'software_package',
        targetId: id,
        result: 'succeeded',
        details,
      },
      ctx.correlationId,
    );
  }
}
