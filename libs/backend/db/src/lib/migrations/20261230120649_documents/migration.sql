CREATE TABLE "assistant_job_documents" (
	"user_id" uuid NOT NULL,
	"job_id" uuid,
	"document_id" uuid,
	CONSTRAINT "assistant_job_documents_pkey" PRIMARY KEY("job_id","document_id")
);
--> statement-breakpoint
CREATE TABLE "documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" uuid NOT NULL,
	"ciphertext_bytes" integer NOT NULL,
	"received_bytes" integer DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"cleanup_at" timestamp with time zone,
	"last_part_write_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "documents_owner_id" UNIQUE("user_id","id"),
	CONSTRAINT "documents_size" CHECK ("ciphertext_bytes" BETWEEN 1 AND 10065536
      AND "received_bytes" BETWEEN 0 AND "ciphertext_bytes"),
	CONSTRAINT "documents_state" CHECK (("state" = 'ready' AND "cleanup_at" IS NULL AND "received_bytes" = "ciphertext_bytes")
      OR ("state" IN ('pending', 'deleting') AND "cleanup_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "assistant_jobs" ADD CONSTRAINT "assistant_jobs_owner_id" UNIQUE("user_id","id");--> statement-breakpoint
CREATE INDEX "assistant_job_documents_document_idx" ON "assistant_job_documents" ("document_id");--> statement-breakpoint
CREATE INDEX "documents_cleanup_idx" ON "documents" ("cleanup_at") WHERE "cleanup_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "assistant_job_documents" ADD CONSTRAINT "assistant_job_documents_job_owner_fk" FOREIGN KEY ("user_id","job_id") REFERENCES "assistant_jobs"("user_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "assistant_job_documents" ADD CONSTRAINT "assistant_job_documents_document_owner_fk" FOREIGN KEY ("user_id","document_id") REFERENCES "documents"("user_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_user_id_auth_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth_users"("id") ON DELETE CASCADE;