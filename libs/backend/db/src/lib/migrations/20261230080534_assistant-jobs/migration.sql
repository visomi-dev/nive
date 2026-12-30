CREATE TABLE "assistant_job_steps" (
	"job_id" uuid,
	"number" integer,
	CONSTRAINT "assistant_job_steps_pkey" PRIMARY KEY("job_id","number"),
	CONSTRAINT "assistant_job_steps_number" CHECK ("number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "assistant_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" uuid NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"failure_code" text,
	"attempt" integer DEFAULT 0 NOT NULL,
	"next_step" integer DEFAULT 1 NOT NULL,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"run_started_at" timestamp with time zone,
	"next_run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"active_ms" integer DEFAULT 0 NOT NULL,
	"model_calls" integer DEFAULT 0 NOT NULL,
	"cost_micro_usd" integer DEFAULT 0 NOT NULL,
	"batch_id" uuid,
	"batch_part" integer,
	"batch_part_count" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "assistant_jobs_state" CHECK ("state" IN ('queued', 'running', 'waiting_app', 'ready', 'changes_requested', 'confirmed', 'discarded', 'expired', 'failed')),
	CONSTRAINT "assistant_jobs_failure" CHECK (("state" = 'failed') = ("failure_code" IS NOT NULL) AND "failure_code" IN ('temporary_network', 'temporary_provider', 'handler_failed', 'lease_expired', 'time_limit', 'call_limit', 'cost_limit')),
	CONSTRAINT "assistant_jobs_ranges" CHECK ("attempt" BETWEEN 0 AND 4
        AND "next_step" >= 1 AND "active_ms" BETWEEN 0 AND 600000
        AND "model_calls" BETWEEN 0 AND 30
        AND "cost_micro_usd" BETWEEN 0 AND 100000
        AND "expires_at" > "created_at"),
	CONSTRAINT "assistant_jobs_lease" CHECK (("state" = 'running' AND "attempt" > 0 AND "lease_token" IS NOT NULL
          AND "run_started_at" IS NOT NULL AND "lease_expires_at" IS NOT NULL
          AND "lease_expires_at" > "run_started_at")
        OR ("state" <> 'running' AND "lease_token" IS NULL
          AND "run_started_at" IS NULL AND "lease_expires_at" IS NULL)),
	CONSTRAINT "assistant_jobs_batch" CHECK (("batch_id" IS NULL AND "batch_part" IS NULL AND "batch_part_count" IS NULL)
        OR ("batch_id" IS NOT NULL AND "batch_part" IS NOT NULL AND "batch_part_count" IS NOT NULL
          AND "batch_part_count" >= 2 AND "batch_part" BETWEEN 1 AND "batch_part_count"))
);
--> statement-breakpoint
CREATE INDEX "assistant_jobs_user_idx" ON "assistant_jobs" ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "assistant_jobs_due_idx" ON "assistant_jobs" ("next_run_at") WHERE "state" = 'queued';--> statement-breakpoint
CREATE INDEX "assistant_jobs_expiry_idx" ON "assistant_jobs" ("expires_at") WHERE "state" NOT IN ('confirmed', 'discarded', 'expired', 'failed');--> statement-breakpoint
CREATE INDEX "assistant_jobs_lease_expiry_idx" ON "assistant_jobs" ("lease_expires_at") WHERE "state" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_jobs_one_running_per_user" ON "assistant_jobs" ("user_id") WHERE "state" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_jobs_batch_part_idx" ON "assistant_jobs" ("batch_id","batch_part") WHERE "batch_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "assistant_job_steps" ADD CONSTRAINT "assistant_job_steps_job_id_assistant_jobs_id_fkey" FOREIGN KEY ("job_id") REFERENCES "assistant_jobs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "assistant_jobs" ADD CONSTRAINT "assistant_jobs_user_id_auth_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth_users"("id") ON DELETE CASCADE;