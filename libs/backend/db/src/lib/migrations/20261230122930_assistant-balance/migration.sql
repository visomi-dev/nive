CREATE TABLE "assistant_balance_accounts" (
	"user_id" uuid PRIMARY KEY,
	"available_micro_usd" integer NOT NULL,
	CONSTRAINT "assistant_balance_nonnegative" CHECK ("available_micro_usd" BETWEEN 0 AND 5000000)
);
--> statement-breakpoint
CREATE TABLE "assistant_balance_ledger" (
	"operation_id" uuid,
	"user_id" uuid NOT NULL,
	"job_id" uuid,
	"lease_token" uuid,
	"kind" integer,
	"amount_micro_usd" integer NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"cache_read_tokens" integer DEFAULT 0 NOT NULL,
	"cache_write_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "assistant_balance_ledger_pkey" PRIMARY KEY("operation_id","kind"),
	CONSTRAINT "assistant_balance_ledger_operation" CHECK (("kind" = 0 AND "job_id" IS NULL AND "lease_token" IS NULL
        AND "amount_micro_usd" = 5000000)
      OR ("kind" BETWEEN 1 AND 4 AND "job_id" IS NOT NULL AND "lease_token" IS NOT NULL
        AND "amount_micro_usd" BETWEEN 0 AND 100000)),
	CONSTRAINT "assistant_balance_ledger_tokens" CHECK (least("input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens") >= 0)
);
--> statement-breakpoint
CREATE TABLE "assistant_balance_months" (
	"month" date PRIMARY KEY,
	"model_micro_usd" integer DEFAULT 0 NOT NULL,
	"server_ms" integer DEFAULT 0 NOT NULL,
	"notice" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "assistant_balance_month_ranges" CHECK ("model_micro_usd" BETWEEN 0 AND 50000000
        AND "server_ms" >= 0 AND "notice" BETWEEN 0 AND 2)
);
--> statement-breakpoint
CREATE TABLE "assistant_grant_emails" (
	"fingerprint" varchar(64) PRIMARY KEY,
	CONSTRAINT "assistant_grant_email_fingerprint" CHECK ("fingerprint" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE INDEX "assistant_balance_ledger_user_idx" ON "assistant_balance_ledger" ("user_id","at");--> statement-breakpoint
CREATE INDEX "assistant_balance_ledger_job_idx" ON "assistant_balance_ledger" ("job_id");--> statement-breakpoint
ALTER TABLE "assistant_balance_accounts" ADD CONSTRAINT "assistant_balance_accounts_user_id_auth_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth_users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "assistant_balance_ledger" ADD CONSTRAINT "assistant_balance_ledger_syw551icKo1y_fkey" FOREIGN KEY ("user_id") REFERENCES "assistant_balance_accounts"("user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "assistant_balance_ledger" ADD CONSTRAINT "assistant_balance_ledger_job_id_assistant_jobs_id_fkey" FOREIGN KEY ("job_id") REFERENCES "assistant_jobs"("id") ON DELETE CASCADE;
--> statement-breakpoint
CREATE FUNCTION assistant_balance_ledger_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'assistant_balance_ledger_append_only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER assistant_balance_ledger_append_only
BEFORE UPDATE OR DELETE ON assistant_balance_ledger
FOR EACH ROW EXECUTE FUNCTION assistant_balance_ledger_append_only();
