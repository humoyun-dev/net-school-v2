-- drizzle-kit asosiy kalit nomini bilmaydi va qo‘lda yozishni so‘raydi: 0048 dagi kalitning Postgres bergan nomi.
ALTER TABLE "device_recordings" DROP CONSTRAINT "device_recordings_pkey";--> statement-breakpoint
ALTER TABLE "device_recordings" ADD CONSTRAINT "device_recordings_device_id_enabled_at_pk" PRIMARY KEY("device_id","enabled_at");--> statement-breakpoint
ALTER TABLE "device_recordings" ADD COLUMN "disabled_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "audit_events_mesh_installer" ON "audit_events" USING btree ("organization_id","site_id","at" DESC NULLS LAST) WHERE "audit_events"."action" = 'mesh.agent_installer';--> statement-breakpoint
CREATE UNIQUE INDEX "device_recordings_active" ON "device_recordings" USING btree ("device_id") WHERE "device_recordings"."disabled_at" is null;