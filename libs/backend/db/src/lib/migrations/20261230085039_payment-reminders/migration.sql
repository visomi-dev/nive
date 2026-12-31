CREATE TABLE "notification_payment_reminders" (
	"user_id" uuid,
	"reference" uuid,
	"local_date" date NOT NULL,
	"local_time" time(0) NOT NULL,
	"time_zone" varchar(64) NOT NULL,
	"repeat" text NOT NULL,
	"original_day" smallint NOT NULL,
	"next_send_at" timestamp with time zone,
	"claimed_at" timestamp with time zone,
	CONSTRAINT "notification_payment_reminders_pkey" PRIMARY KEY("user_id","reference"),
	CONSTRAINT "notification_payment_reminder_repeat" CHECK ("repeat" IN ('none', 'monthly')),
	CONSTRAINT "notification_payment_reminder_day" CHECK ("original_day" BETWEEN 1 AND 31),
	CONSTRAINT "notification_payment_reminder_reference" CHECK ("reference"::text ~ '^.{14}4.{3}-[89ab]')
);
--> statement-breakpoint
CREATE INDEX "notification_payment_reminders_due_idx" ON "notification_payment_reminders" ("next_send_at") WHERE "next_send_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_payment_reminders" ADD CONSTRAINT "notification_payment_reminders_user_id_auth_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth_users"("id") ON DELETE CASCADE;