CREATE TABLE "notification_push_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" uuid NOT NULL,
	"session_id" varchar(128) NOT NULL UNIQUE,
	"endpoint" text NOT NULL UNIQUE,
	"p256dh" text NOT NULL,
	"auth" text NOT NULL,
	"locale" text NOT NULL,
	"vault_device_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_push_endpoint_format" CHECK (octet_length("endpoint") <= 2048 AND "endpoint" ~ '^https://[a-z0-9.-]+/[^[:space:]#]*$'),
	CONSTRAINT "notification_push_p256dh_format" CHECK ("p256dh" ~ '^B[A-P][A-Za-z0-9_-]{84}[AEIMQUYcgkosw048]$'),
	CONSTRAINT "notification_push_auth_format" CHECK ("auth" ~ '^[A-Za-z0-9_-]{21}[AQgw]$'),
	CONSTRAINT "notification_push_locale" CHECK ("locale" IN ('en', 'es'))
);
--> statement-breakpoint
CREATE INDEX "notification_push_subscriptions_user_idx" ON "notification_push_subscriptions" ("user_id");--> statement-breakpoint
ALTER TABLE "notification_push_subscriptions" ADD CONSTRAINT "notification_push_subscriptions_user_id_auth_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth_users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notification_push_subscriptions" ADD CONSTRAINT "notification_push_subscriptions_FAV4wk2sXEYk_fkey" FOREIGN KEY ("session_id") REFERENCES "auth_sessions"("sid") ON DELETE CASCADE;
--> statement-breakpoint
CREATE FUNCTION "remove_revoked_session_push_subscription"() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  EXECUTE pg_catalog.format(
    'DELETE FROM %I.notification_push_subscriptions WHERE session_id = $1', TG_TABLE_SCHEMA
  ) USING NEW."sid";
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "notification_push_session_revoked"
AFTER UPDATE ON "auth_sessions"
FOR EACH ROW WHEN (OLD."revoked_at" IS NULL AND NEW."revoked_at" IS NOT NULL)
EXECUTE FUNCTION "remove_revoked_session_push_subscription"();
--> statement-breakpoint
CREATE FUNCTION "remove_revoked_device_push_subscriptions"() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  EXECUTE pg_catalog.format(
    'DELETE FROM %I.notification_push_subscriptions WHERE user_id = $1 AND vault_device_id = $2', TG_TABLE_SCHEMA
  ) USING NEW."owner_id", NEW."id";
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "notification_push_device_revoked"
AFTER UPDATE OF "revoked_at" ON "vault_key_devices"
FOR EACH ROW WHEN (OLD."revoked_at" IS NULL AND NEW."revoked_at" IS NOT NULL)
EXECUTE FUNCTION "remove_revoked_device_push_subscriptions"();
