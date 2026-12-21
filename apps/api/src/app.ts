import 'reflect-metadata';
import { Global, type INestApplication, Module, type Type } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { THUMBNAIL_MAX_BYTES } from '@netschool/domain';
import { json, type NextFunction, type Request, type Response, raw } from 'express';
import { CLOCK } from './common/clock.ts';
import { correlationMiddleware } from './common/correlation.ts';
import { ErrorFilter } from './common/error-filter.ts';
import { Idempotency } from './common/idempotency.ts';
import { OriginGuard } from './common/origin-guard.ts';
import { trustProxies } from './common/request-context.ts';
import { UpgradeRouter } from './common/upgrade-router.ts';
import { API_CONFIG, type ApiConfig } from './config/config.ts';
import { DB, type Db } from './db/client.ts';
import { AccountsModule } from './modules/accounts/accounts.module.ts';
import { AuditModule } from './modules/audit/audit.module.ts';
import { CampusModule } from './modules/campus/campus.module.ts';
import { CampusVerifier } from './modules/campus/campus-verifier.ts';
import { CommandsModule } from './modules/commands/commands.module.ts';
import { DeviceVerifier } from './modules/devices/device-verifier.ts';
import { DevicesModule } from './modules/devices/devices.module.ts';
import { DEVICE_MANAGEMENT, type DeviceManagementFactory } from './modules/devices/mesh.ts';
import { MESH_AGENT_SOURCE, type MeshAgentSource, meshAgentSource } from './modules/devices/mesh-agent-source.ts';
import { EventsModule } from './modules/events/events.module.ts';
import { EventsApiModule } from './modules/events/events-api.module.ts';
import { HealthController, MESH_LINK, type MeshLink } from './modules/health/health.controller.ts';
import { HelpRequestsModule } from './modules/help-requests/help-requests.module.ts';
import { IdentityModule } from './modules/identity/identity.module.ts';
import { LessonFilesModule } from './modules/lesson-files/lesson-files.module.ts';
import { LessonsModule } from './modules/lessons/lessons.module.ts';
import { MediaModule } from './modules/media/media.module.ts';
import { OrganizationModule } from './modules/organization/organization.module.ts';
import { PolicyModule } from './modules/policy/policy.module.ts';
import { PowerModule } from './modules/power/power.module.ts';
import { RecordingsModule } from './modules/recordings/recordings.module.ts';
import { RECONCILER_ENABLED } from './modules/remote-sessions/reconciler.ts';
import { REMOTE_UPSTREAM, type RemoteUpstream } from './modules/remote-sessions/remote-gateway.ts';
import { RemoteSessionsModule } from './modules/remote-sessions/remote-sessions.module.ts';
import { SoftwareModule } from './modules/software/software.module.ts';
import { THUMBNAIL_POST_PATH } from './modules/thumbnails/device-thumbnail.controller.ts';
import { ThumbnailsModule } from './modules/thumbnails/thumbnails.module.ts';
import { WORKERS_ENABLED } from './modules/workers/outbox.worker.ts';
import { WorkersModule } from './modules/workers/workers.module.ts';
import { mountStaticWeb } from './web/static-web.ts';

export interface CreateAppOptions {
  db: Db;
  now?: () => number;
  controllers?: Type[];
  // MeshCentral adapter; null yoki berilmasa — MeshCentral'siz rejim.
  deviceManagement?: DeviceManagementFactory | null;
  // Qurilma uchun MeshAgent o'rnatuvchisi; berilmasa config.mesh'dan yaratiladi (u ham null bo'lsa — o'chiq).
  meshAgents?: MeshAgentSource | null;
  // Remote session gateway upstream'i; null yoki berilmasa (yoki config.gateway null) — gateway o'chiq.
  remote?: RemoteUpstream | null;
  // MeshCentral control ulanishi holati (healthz); null yoki berilmasa — `mesh: disabled`.
  mesh?: MeshLink | null;
  // Fon workerlari (outbox, maintenance); testlar false bilan tick'ni qo'lda chaqiradi.
  workers?: boolean;
  logger?: false | ('log' | 'warn' | 'error')[];
}

export async function createApp(config: ApiConfig, opts: CreateAppOptions): Promise<INestApplication> {
  // Hamma modul ko'radigan umumiy qiymatlar.
  @Global()
  @Module({
    providers: [
      { provide: API_CONFIG, useValue: config },
      { provide: DB, useValue: opts.db },
      { provide: CLOCK, useValue: opts.now ?? Date.now },
      { provide: DEVICE_MANAGEMENT, useValue: opts.deviceManagement ?? null },
      { provide: REMOTE_UPSTREAM, useValue: opts.remote ?? null },
      {
        provide: MESH_AGENT_SOURCE,
        useValue: opts.meshAgents !== undefined ? opts.meshAgents : config.mesh ? meshAgentSource(config.mesh) : null,
      },
      { provide: MESH_LINK, useValue: opts.mesh ?? null },
      Idempotency,
      // Imzo qoidasi guard va WS upgrade uchun umumiy; har modulga alohida berilmaydi.
      DeviceVerifier,
      UpgradeRouter,
      // HUB_WORKERS_OWNER=go: outbox, maintenance, power va campus-sync ishchilarini Go egallaydi.
      { provide: WORKERS_ENABLED, useValue: (opts.workers ?? false) && config.workersOwner !== 'go' },
      // Masofaviy sessiyalar shlyuzi Go'da (registry Go xotirasida): startdagi `restart` yopish va principal tozalash ham Go'da.
      { provide: RECONCILER_ENABLED, useValue: (opts.workers ?? false) && config.workersOwner !== 'go' },
    ],
    exports: [
      API_CONFIG,
      DB,
      CLOCK,
      DEVICE_MANAGEMENT,
      REMOTE_UPSTREAM,
      MESH_AGENT_SOURCE,
      MESH_LINK,
      Idempotency,
      DeviceVerifier,
      UpgradeRouter,
      WORKERS_ENABLED,
      RECONCILER_ENABLED,
    ],
  })
  class CoreModule {}

  @Module({
    imports: [
      CoreModule,
      AuditModule,
      EventsModule,
      IdentityModule,
      OrganizationModule,
      DevicesModule,
      LessonsModule,
      CommandsModule,
      HelpRequestsModule,
      ThumbnailsModule,
      RemoteSessionsModule,
      PowerModule,
      PolicyModule,
      AccountsModule,
      SoftwareModule,
      LessonFilesModule,
      RecordingsModule,
      MediaModule,
      CampusModule,
      WorkersModule,
      EventsApiModule,
    ],
    controllers: [HealthController, ...(opts.controllers ?? [])],
    providers: [
      { provide: APP_FILTER, useClass: ErrorFilter },
      { provide: APP_GUARD, useClass: OriginGuard },
    ],
  })
  class AppModule {}

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    httpsOptions: { cert: config.tls.cert, key: config.tls.key },
    bodyParser: false,
    rawBody: true, // qurilma imzosi aynan kelgan baytlar ustida tekshiriladi
    logger: opts.logger ?? ['log', 'warn', 'error'],
  });
  app.disable('x-powered-by');
  app.use(correlationMiddleware);
  if (config.trustedProxies?.length) app.use(trustProxies(new Set(config.trustedProxies)));
  // Kampus snapshot'i (≤ 5000 kompyuter) uchun 8 MiB faqat shu yo'lda va faqat bekor qilinmagan hub ID'si va oynadagi
  // vaqt bilan (tana imzodan oldin o'qiladi); qolgani umumiy 64 KB parserga. Birinchi o'qigan parser oqimni oladi,
  // umumiy parser keyin o'tkazib yuboradi. rawBody — imzo aynan kelgan baytlar ustida.
  const campus = app.get(CampusVerifier);
  const largeJson = json({
    limit: '8mb',
    verify: (req, _res, buf) => {
      (req as { rawBody?: Buffer }).rawBody = buf;
    },
  });
  app.use('/api/v1/campus/sync', (req: Request, res: Response, next: NextFunction) => {
    campus.mayCarryLargeBody(req.headers).then(
      (large) => (large ? largeJson(req, res, next) : next()),
      () => next(),
    );
  });
  // Qurilma miniaturasi: faqat `image/jpeg`, THUMBNAIL_MAX_BYTES gacha; imzo aynan kelgan baytlar ustida.
  app.use(
    THUMBNAIL_POST_PATH,
    raw({
      type: 'image/jpeg',
      limit: THUMBNAIL_MAX_BYTES,
      verify: (req, _res, buf) => {
        (req as { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );
  app.useBodyParser('json', { limit: '64kb' });
  if (config.webDistDir)
    mountStaticWeb(app, { dir: config.webDistDir, gatewayOrigin: config.gateway?.publicOrigin ?? null });
  return app;
}
