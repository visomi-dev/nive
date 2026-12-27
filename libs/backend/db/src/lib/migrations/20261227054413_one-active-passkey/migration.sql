CREATE UNIQUE INDEX "auth_credentials_one_active_per_user_idx" ON "auth_credentials" ("user_id") WHERE "revoked_at" IS NULL;--> statement-breakpoint
ALTER TABLE "auth_credentials" DROP COLUMN "pending_grant_id";--> statement-breakpoint
ALTER TABLE "auth_credentials" ALTER COLUMN "purpose" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "auth_users" ALTER COLUMN "deferred_recovery_eligible" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "auth_challenges" DROP CONSTRAINT "auth_challenges_purpose_check", ADD CONSTRAINT "auth_challenges_purpose_check" CHECK ("purpose" IN ('vault-authentication', 'combined-signup', 'combined-authentication', 'combined-enrollment', 'combined-step-up', 'combined-replacement'));--> statement-breakpoint
ALTER TABLE "auth_challenges" DROP CONSTRAINT "auth_challenges_subject_check", ADD CONSTRAINT "auth_challenges_subject_check" CHECK ("purpose" = 'combined-authentication' OR "subject_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "auth_credentials" DROP CONSTRAINT "auth_credentials_purpose_check", ADD CONSTRAINT "auth_credentials_purpose_check" CHECK ("purpose" = 'combined');
