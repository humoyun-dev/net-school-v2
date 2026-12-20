CREATE TABLE "lesson_recording_grants" (
	"organization_id" uuid NOT NULL,
	"site_id" uuid NOT NULL,
	"lesson_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "lesson_recording_grants_lesson_id_device_id_starts_at_pk" PRIMARY KEY("lesson_id","device_id","starts_at")
);
--> statement-breakpoint
ALTER TABLE "lesson_recording_grants" ADD CONSTRAINT "lesson_recording_grants_lesson_id_device_id_lesson_devices_lesson_id_device_id_fk" FOREIGN KEY ("lesson_id","device_id") REFERENCES "public"."lesson_devices"("lesson_id","device_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lesson_recording_grants_expiry" ON "lesson_recording_grants" USING btree ("expires_at");