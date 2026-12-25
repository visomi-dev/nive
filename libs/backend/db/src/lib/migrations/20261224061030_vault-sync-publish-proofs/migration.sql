CREATE TABLE "vault_sync_publish_proofs" (
	"tenant_id" uuid,
	"scope_id" uuid,
	"domain" text,
	"cursor" integer,
	"device_id" uuid NOT NULL,
	"epoch" integer NOT NULL,
	"operation_id" uuid NOT NULL,
	"signature" text NOT NULL,
	"member_count" integer NOT NULL,
	"protocol" integer NOT NULL,
	"local_agent" boolean NOT NULL,
	CONSTRAINT "vault_sync_publish_proofs_pkey" PRIMARY KEY("tenant_id","scope_id","domain","cursor")
);
--> statement-breakpoint
CREATE INDEX "vault_sync_publish_device" ON "vault_sync_publish_proofs" ("tenant_id","scope_id","domain","device_id");--> statement-breakpoint
-- Foreign keys briefly exclude writes on the two referenced tables. Roll back if they are busy.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
ALTER TABLE "vault_sync_publish_proofs" ADD CONSTRAINT "vault_sync_publish_proofs_mW4jHkoi0ucd_fkey" FOREIGN KEY ("tenant_id","scope_id","domain","cursor") REFERENCES "vault_opaque_events"("tenant_id","scope_id","domain","cursor") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "vault_sync_publish_proofs" ADD CONSTRAINT "vault_sync_publish_proofs_8LzTIHj5OA9w_fkey" FOREIGN KEY ("tenant_id","scope_id","domain","device_id") REFERENCES "vault_key_devices"("tenant_id","scope_id","domain","id") ON DELETE CASCADE;--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
