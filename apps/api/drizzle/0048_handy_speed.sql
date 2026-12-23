CREATE TABLE "device_recordings" (
	"device_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"site_id" uuid NOT NULL,
	"enabled_at" timestamp with time zone NOT NULL,
	"enabled_by" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "device_recordings" ADD CONSTRAINT "device_recordings_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "device_recordings_site" ON "device_recordings" USING btree ("site_id");