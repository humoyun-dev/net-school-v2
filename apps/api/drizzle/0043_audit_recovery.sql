ALTER TABLE "lesson_recordings" DROP CONSTRAINT "lesson_recordings_status";--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN "campus_pending" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "campus_action_receipts" ADD COLUMN "result_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "campus_action_receipts" ADD COLUMN "needs_refresh" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "campus_actions" ADD COLUMN "result_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "lessons" ADD COLUMN "recording_authorized" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "audit_events_campus_pending" ON "audit_events" USING btree ("at","id") WHERE "audit_events"."campus_pending";--> statement-breakpoint
ALTER TABLE "lesson_recordings" ADD CONSTRAINT "lesson_recordings_status" CHECK ("lesson_recordings"."status" in ('pending', 'ready', 'deleting'));