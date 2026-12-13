CREATE TABLE "security_audit_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"event_id" varchar(120) NOT NULL,
	"dedupe_key" varchar(180) NOT NULL,
	"action" varchar(120) NOT NULL,
	"entity_type" varchar(80) NOT NULL,
	"entity_id" varchar(120),
	"actor_user_id" uuid,
	"actor_email" varchar(255) NOT NULL,
	"actor_type" varchar(32) DEFAULT 'SYSTEM' NOT NULL,
	"context_label" varchar(120) DEFAULT 'security_audit' NOT NULL,
	"safe_payload" jsonb NOT NULL,
	"status" varchar(32) DEFAULT 'PENDING' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_by_worker_id" varchar(120),
	"claimed_at" timestamp with time zone,
	"lease_expires_at" timestamp with time zone,
	"last_error" text,
	"alerted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "security_audit_outbox_status_valid" CHECK ("status" IN ('PENDING', 'PROCESSING', 'RETRY_SCHEDULED', 'DELIVERED', 'DEAD_LETTER')),
	CONSTRAINT "security_audit_outbox_actor_type_valid" CHECK ("actor_type" IN ('ADMIN', 'PROVIDER', 'SYSTEM', 'ANONYMOUS')),
	CONSTRAINT "security_audit_outbox_attempts_non_negative" CHECK ("attempt_count" >= 0 AND "max_attempts" >= 1)
);
--> statement-breakpoint
ALTER TABLE "admin_audit_logs" ADD COLUMN "event_dedupe_key" varchar(180);--> statement-breakpoint
CREATE UNIQUE INDEX "admin_audit_logs_event_dedupe_key_unique_idx" ON "admin_audit_logs" ("event_dedupe_key");--> statement-breakpoint
CREATE UNIQUE INDEX "security_audit_outbox_event_id_unique_idx" ON "security_audit_outbox" ("event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "security_audit_outbox_dedupe_key_unique_idx" ON "security_audit_outbox" ("dedupe_key");--> statement-breakpoint
CREATE INDEX "security_audit_outbox_status_next_attempt_idx" ON "security_audit_outbox" ("status","next_attempt_at","created_at");--> statement-breakpoint
CREATE INDEX "security_audit_outbox_processing_lease_idx" ON "security_audit_outbox" ("status","lease_expires_at");--> statement-breakpoint
CREATE INDEX "security_audit_outbox_actor_idx" ON "security_audit_outbox" ("actor_user_id","created_at");--> statement-breakpoint
ALTER TABLE "security_audit_outbox" ADD CONSTRAINT "security_audit_outbox_actor_user_id_users_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL;