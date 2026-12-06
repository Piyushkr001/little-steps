CREATE TABLE "provider_otp_challenges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" uuid NOT NULL,
	"provider_id" uuid NOT NULL,
	"email" varchar(255) NOT NULL,
	"otp_hash" varchar(255) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"resend_available_at" timestamp with time zone NOT NULL,
	"resend_count" integer DEFAULT 0 NOT NULL,
	"ip_address" varchar(64),
	"user_agent" text,
	"consumed_at" timestamp with time zone,
	"invalidated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_otp_attempts_nonneg" CHECK ("attempts" >= 0),
	CONSTRAINT "provider_otp_max_attempts_pos" CHECK ("max_attempts" >= 1)
);
--> statement-breakpoint
CREATE TABLE "provider_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" uuid NOT NULL,
	"provider_id" uuid NOT NULL,
	"session_token_hash" varchar(255) NOT NULL UNIQUE,
	"csrf_token" varchar(128) NOT NULL,
	"ip_address" varchar(64),
	"user_agent" text,
	"expires_at" timestamp with time zone NOT NULL,
	"last_active_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_reason" varchar(255),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "provider_otp_user_id_idx" ON "provider_otp_challenges" ("user_id");--> statement-breakpoint
CREATE INDEX "provider_otp_provider_id_idx" ON "provider_otp_challenges" ("provider_id");--> statement-breakpoint
CREATE INDEX "provider_otp_email_idx" ON "provider_otp_challenges" ("email");--> statement-breakpoint
CREATE INDEX "provider_otp_expires_at_idx" ON "provider_otp_challenges" ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_sessions_token_hash_idx" ON "provider_sessions" ("session_token_hash");--> statement-breakpoint
CREATE INDEX "provider_sessions_user_id_idx" ON "provider_sessions" ("user_id");--> statement-breakpoint
CREATE INDEX "provider_sessions_provider_id_idx" ON "provider_sessions" ("provider_id");--> statement-breakpoint
CREATE INDEX "provider_sessions_expires_at_idx" ON "provider_sessions" ("expires_at");--> statement-breakpoint
ALTER TABLE "provider_otp_challenges" ADD CONSTRAINT "provider_otp_challenges_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_otp_challenges" ADD CONSTRAINT "provider_otp_challenges_provider_id_providers_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_sessions" ADD CONSTRAINT "provider_sessions_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_sessions" ADD CONSTRAINT "provider_sessions_provider_id_providers_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE CASCADE;