DROP INDEX "sites_mesh_domain";--> statement-breakpoint
CREATE UNIQUE INDEX "sites_mesh_domain" ON "sites" USING btree ("mesh_domain_id") WHERE "sites"."mesh_domain_id" <> '';