ALTER TABLE "vault_opaque_streams" ADD COLUMN "snapshot_proof" jsonb;--> statement-breakpoint
ALTER TABLE "vault_opaque_streams" ADD COLUMN "snapshot_units" jsonb;--> statement-breakpoint
ALTER TABLE "vault_opaque_streams" ADD CONSTRAINT "vault_stream_snapshot" CHECK (("snapshot_proof" IS NULL) = ("snapshot_units" IS NULL));
