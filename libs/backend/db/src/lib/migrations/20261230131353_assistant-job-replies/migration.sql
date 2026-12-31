ALTER TABLE "assistant_jobs" ADD COLUMN "first_result_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "assistant_jobs" ADD COLUMN "result_id" uuid;--> statement-breakpoint
ALTER TABLE "assistant_jobs" ADD COLUMN "change_ids" uuid[] DEFAULT ARRAY[]::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "assistant_jobs" ADD COLUMN "decision_id" uuid;--> statement-breakpoint
ALTER TABLE "assistant_jobs" ADD COLUMN "change_code" text;--> statement-breakpoint
ALTER TABLE "assistant_jobs" ADD CONSTRAINT "assistant_jobs_review" CHECK (cardinality("change_ids") <= 5
        AND (cardinality("change_ids") = 0 OR "result_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "assistant_jobs" ADD CONSTRAINT "assistant_jobs_change_code" CHECK ("change_code" IS NULL OR (cardinality("change_ids") > 0
        AND "state" IN ('ready', 'confirmed', 'discarded')
        AND "change_code" IN ('temporary_network', 'temporary_provider', 'handler_failed', 'lease_expired', 'time_limit', 'call_limit', 'cost_limit', 'assistant_change_off_topic')));