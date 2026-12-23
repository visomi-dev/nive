CREATE TABLE "vault_recovery_copies" (
	"tenant_id" uuid,
	"scope_id" uuid,
	"domain" text,
	"device_id" uuid,
	"copy" jsonb NOT NULL,
	CONSTRAINT "vault_recovery_copies_pkey" PRIMARY KEY("tenant_id","scope_id","domain","device_id"),
	CONSTRAINT "vault_recovery_copy_size" CHECK (octet_length("copy"::text) <= 16000)
);
--> statement-breakpoint
ALTER TABLE "vault_recovery_copies" ADD CONSTRAINT "vault_recovery_copies_identity_fk" FOREIGN KEY ("tenant_id","scope_id","domain","device_id") REFERENCES "vault_key_devices"("tenant_id","scope_id","domain","id") ON DELETE CASCADE;
--> statement-breakpoint
-- The database retires copies even when an older gateway changes membership.
CREATE FUNCTION "remove_inactive_vault_recovery_copy"() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  EXECUTE pg_catalog.format(
    'DELETE FROM %I.vault_recovery_copies WHERE tenant_id = $1 AND scope_id = $2 AND domain = $3 AND device_id = $4',
    TG_TABLE_SCHEMA
  ) USING NEW."tenant_id", NEW."scope_id", NEW."domain", NEW."id";
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "vault_recovery_copy_identity_inactive"
AFTER UPDATE OF "revoked_at", "removal_requested" ON "vault_key_devices"
FOR EACH ROW WHEN (NEW."revoked_at" IS NOT NULL OR NEW."removal_requested")
EXECUTE FUNCTION "remove_inactive_vault_recovery_copy"();
--> statement-breakpoint
-- Delete the copies when vault deletion begins, including when object cleanup is interrupted.
CREATE FUNCTION "remove_deleting_vault_recovery_copies"() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  EXECUTE pg_catalog.format(
    'DELETE FROM %I.vault_recovery_copies WHERE tenant_id = $1 AND scope_id = $2',
    TG_TABLE_SCHEMA
  ) USING NEW."tenant_id", NEW."id";
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "vault_recovery_copy_vault_deleting"
AFTER UPDATE OF "deleting_backup" ON "persistence_scopes"
FOR EACH ROW WHEN (NEW."deleting_backup")
EXECUTE FUNCTION "remove_deleting_vault_recovery_copies"();
