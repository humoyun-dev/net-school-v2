CREATE TABLE "thumbnail_watches" (
	"device_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"watched_until" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "thumbnail_watches" ADD CONSTRAINT "thumbnail_watches_device_fk" FOREIGN KEY ("organization_id","device_id") REFERENCES "public"."devices"("organization_id","id") ON DELETE cascade ON UPDATE no action;