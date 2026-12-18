ALTER TABLE "vault_household_invites" ADD COLUMN "pairing_origin" jsonb;--> statement-breakpoint
ALTER TABLE "vault_key_challenges" ADD COLUMN "pairing_origin" jsonb;--> statement-breakpoint
ALTER TABLE "vault_household_invites" ALTER COLUMN "label" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "persistence_memberships" DROP CONSTRAINT "persistence_household_role", ADD CONSTRAINT "persistence_household_role" CHECK (
      ("household_role" IS NULL AND "household_id" IS NULL AND "household_label" IS NULL)
      OR ("household_id" IS NOT NULL AND "household_role" IS NOT NULL AND (
        ("owner" AND "household_role" = 'owner')
        OR (NOT "owner" AND "household_role" IN ('co-admin', 'member'))
      ))
    );