CREATE TABLE "ns_message_sessions" (
	"device_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"site_id" uuid NOT NULL,
	"key_fingerprint" text NOT NULL,
	"gateway_id" integer NOT NULL,
	"session_id" uuid DEFAULT gen_random_uuid() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ns_message_sessions" ADD CONSTRAINT "ns_message_sessions_device_fk" FOREIGN KEY ("organization_id","device_id") REFERENCES "public"."devices"("organization_id","id") ON DELETE cascade ON UPDATE no action;