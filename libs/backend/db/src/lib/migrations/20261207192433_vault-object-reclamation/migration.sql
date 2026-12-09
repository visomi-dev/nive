CREATE TABLE "vault_backup_reclamation" (
	"tenant_id" uuid,
	"scope_id" uuid,
	"domain" text,
	"id" uuid,
	CONSTRAINT "vault_backup_reclamation_pkey" PRIMARY KEY("tenant_id","scope_id","domain","id")
);
--> statement-breakpoint
ALTER TABLE "vault_backup_reclamation" ADD CONSTRAINT "vault_backup_reclamation_sldwrZ5Ex9XS_fkey" FOREIGN KEY ("tenant_id","scope_id") REFERENCES "persistence_scopes"("tenant_id","id") ON DELETE CASCADE;