CREATE TABLE "vault_household_invites" (
	"id" uuid PRIMARY KEY,
	"tenant_id" uuid NOT NULL,
	"scope_id" uuid NOT NULL,
	"digest" text NOT NULL,
	"email" text NOT NULL,
	"label" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"invitee_id" uuid,
	"challenge" jsonb,
	"proof" jsonb,
	"pairing_r1" text,
	"pairing_a1" jsonb,
	"pairing_r2" text
);
--> statement-breakpoint
ALTER TABLE "persistence_memberships" ADD COLUMN "household_role" text;--> statement-breakpoint
ALTER TABLE "persistence_memberships" ADD COLUMN "household_id" uuid;--> statement-breakpoint
ALTER TABLE "persistence_memberships" ADD COLUMN "household_label" text;--> statement-breakpoint
UPDATE "persistence_memberships" AS membership
SET "household_role" = 'owner', "household_id" = gen_random_uuid()
FROM "persistence_tenants" AS tenant
WHERE membership."tenant_id" = tenant."id" AND membership."owner" AND tenant."vault_kind" = 'family';--> statement-breakpoint
ALTER TABLE "persistence_memberships" ADD CONSTRAINT "persistence_household_member_id" UNIQUE("tenant_id","household_id");--> statement-breakpoint
CREATE UNIQUE INDEX "persistence_household_co_admin" ON "persistence_memberships" ("tenant_id") WHERE "household_role" = 'co-admin' AND "revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "vault_household_invite_scope" ON "vault_household_invites" ("scope_id");--> statement-breakpoint
ALTER TABLE "vault_household_invites" ADD CONSTRAINT "vault_household_invites_PFAlCbZMX86w_fkey" FOREIGN KEY ("tenant_id","scope_id") REFERENCES "persistence_scopes"("tenant_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "persistence_memberships" ADD CONSTRAINT "persistence_household_role" CHECK (
      ("household_role" IS NULL AND "household_id" IS NULL AND "household_label" IS NULL)
      OR ("household_id" IS NOT NULL AND "household_role" IS NOT NULL AND (
        ("owner" AND "household_role" = 'owner')
        OR (NOT "owner" AND "household_role" IN ('co-admin', 'member') AND "household_label" IS NOT NULL)
      ))
    );
