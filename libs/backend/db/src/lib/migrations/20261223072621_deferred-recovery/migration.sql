ALTER TABLE "vault_key_scopes" ADD COLUMN "deferred_recovery" boolean;
--> statement-breakpoint
ALTER TABLE "auth_users" ADD COLUMN "deferred_recovery_eligible" boolean;
--> statement-breakpoint
ALTER TABLE "auth_users" ALTER COLUMN "deferred_recovery_eligible" SET DEFAULT true;
