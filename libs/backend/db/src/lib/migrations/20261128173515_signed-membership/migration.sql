CREATE TABLE "vault_key_membership" (
	"tenant_id" uuid,
	"scope_id" uuid,
	"domain" text,
	"epoch" integer,
	"record" jsonb NOT NULL,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vault_key_membership_pkey" PRIMARY KEY("tenant_id","scope_id","domain","epoch")
);
--> statement-breakpoint
ALTER TABLE "vault_key_devices" ADD COLUMN "removal_requested" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "vault_key_scopes" ADD COLUMN "membership_head" text;--> statement-breakpoint
ALTER TABLE "vault_key_membership" ADD CONSTRAINT "vault_key_membership_MLLtMRu8Jjou_fkey" FOREIGN KEY ("tenant_id","scope_id","domain") REFERENCES "vault_key_scopes"("tenant_id","scope_id","domain") ON DELETE CASCADE;