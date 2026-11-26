CREATE TABLE "authorized_pickups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"child_id" uuid NOT NULL,
	"parent_id" uuid NOT NULL,
	"center_id" uuid,
	"pickup_person_name" varchar(255) NOT NULL,
	"relationship" varchar(100) NOT NULL,
	"contact_phone" varchar(50),
	"verification_method" varchar(60) DEFAULT 'GOVERNMENT_ID' NOT NULL,
	"pin_hash" varchar(255),
	"authorization_status" varchar(40) DEFAULT 'PENDING_GUARDIAN' NOT NULL,
	"authorization_source" varchar(60) DEFAULT 'GUARDIAN_CHALLENGE_OTP' NOT NULL,
	"guardian_challenge_hash" varchar(255),
	"guardian_challenge_expires_at" timestamp with time zone,
	"guardian_confirmed_at" timestamp with time zone,
	"effective_from" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	"revoked_reason" text,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "authorized_pickups_status_valid" CHECK ("authorization_status" IN ('PENDING_GUARDIAN', 'ACTIVE', 'REVOKED', 'EXPIRED')),
	CONSTRAINT "authorized_pickups_method_valid" CHECK ("verification_method" IN ('GOVERNMENT_ID', 'GUARDIAN_PIN', 'AUTHORIZED_PICKUP_LIST')),
	CONSTRAINT "authorized_pickups_source_valid" CHECK ("authorization_source" IN ('AUTHENTICATED_GUARDIAN', 'GUARDIAN_CHALLENGE_OTP')),
	CONSTRAINT "authorized_pickups_window_valid" CHECK ("expires_at" IS NULL OR "expires_at" > "effective_from")
);
--> statement-breakpoint
CREATE TABLE "booking_operation_idempotency" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"actor_id" uuid NOT NULL,
	"actor_scope" varchar(40) DEFAULT 'ADMIN' NOT NULL,
	"operation" varchar(60) NOT NULL,
	"target_resource_id" varchar(128),
	"idempotency_key" varchar(128) NOT NULL,
	"request_fingerprint" varchar(64) NOT NULL,
	"status" varchar(30) DEFAULT 'COMPLETED' NOT NULL,
	"result_resource_id" uuid,
	"response_status_code" integer,
	"response_snapshot" jsonb,
	"completed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "booking_op_idemp_status_valid" CHECK ("status" IN ('IN_PROGRESS', 'COMPLETED', 'FAILED'))
);
--> statement-breakpoint
ALTER TABLE "attendance_events" ADD COLUMN "authorized_pickup_id" uuid;--> statement-breakpoint
ALTER TABLE "attendance_events" ADD COLUMN "override_approved_by" uuid;--> statement-breakpoint
ALTER TABLE "attendance_events" ADD COLUMN "override_reason" text;--> statement-breakpoint
ALTER TABLE "booking_notification_outbox" ADD COLUMN "in_app_status" varchar(30) DEFAULT 'PENDING' NOT NULL;--> statement-breakpoint
ALTER TABLE "booking_notification_outbox" ADD COLUMN "in_app_delivered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "booking_notification_outbox" ADD COLUMN "email_status" varchar(30) DEFAULT 'PENDING' NOT NULL;--> statement-breakpoint
ALTER TABLE "booking_notification_outbox" ADD COLUMN "email_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "booking_notification_outbox" ADD COLUMN "max_attempts" integer DEFAULT 5 NOT NULL;--> statement-breakpoint
ALTER TABLE "booking_notification_outbox" ADD COLUMN "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "booking_notification_outbox" ADD COLUMN "claimed_by_worker_id" varchar(120);--> statement-breakpoint
ALTER TABLE "booking_notification_outbox" ADD COLUMN "claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "booking_notification_outbox" ADD COLUMN "lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "center_booking_policies" ADD COLUMN "staffing_assignment_mode" varchar(40) DEFAULT 'ROSTER_RATIO_WITH_OPTIONAL_NAMED' NOT NULL;--> statement-breakpoint
ALTER TABLE "children" ADD COLUMN "date_of_birth" varchar(10);--> statement-breakpoint
ALTER TABLE "children" ADD COLUMN "age_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "children" ADD COLUMN "age_verification_source" varchar(60);--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "source_outbox_id" uuid;--> statement-breakpoint
CREATE INDEX "authorized_pickups_child_status_idx" ON "authorized_pickups" ("child_id","authorization_status");--> statement-breakpoint
CREATE INDEX "authorized_pickups_parent_idx" ON "authorized_pickups" ("parent_id");--> statement-breakpoint
CREATE INDEX "authorized_pickups_center_idx" ON "authorized_pickups" ("center_id");--> statement-breakpoint
CREATE INDEX "booking_notif_outbox_claim_idx" ON "booking_notification_outbox" ("status","next_attempt_at","lease_expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "booking_op_idemp_actor_key_idx" ON "booking_operation_idempotency" ("actor_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "booking_op_idemp_expires_idx" ON "booking_operation_idempotency" ("expires_at");--> statement-breakpoint
CREATE INDEX "booking_op_idemp_resource_idx" ON "booking_operation_idempotency" ("operation","target_resource_id");--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_source_outbox_unique_idx" ON "notifications" ("source_outbox_id");--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_Z26g26PlEGvs_fkey" FOREIGN KEY ("authorized_pickup_id") REFERENCES "authorized_pickups"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_override_approved_by_users_id_fkey" FOREIGN KEY ("override_approved_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "authorized_pickups" ADD CONSTRAINT "authorized_pickups_child_id_children_id_fkey" FOREIGN KEY ("child_id") REFERENCES "children"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "authorized_pickups" ADD CONSTRAINT "authorized_pickups_parent_id_users_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "authorized_pickups" ADD CONSTRAINT "authorized_pickups_center_id_centers_id_fkey" FOREIGN KEY ("center_id") REFERENCES "centers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "authorized_pickups" ADD CONSTRAINT "authorized_pickups_revoked_by_users_id_fkey" FOREIGN KEY ("revoked_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "authorized_pickups" ADD CONSTRAINT "authorized_pickups_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "authorized_pickups" ADD CONSTRAINT "authorized_pickups_updated_by_users_id_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "booking_operation_idempotency" ADD CONSTRAINT "booking_operation_idempotency_actor_id_users_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_ZJwhXrysC3JI_fkey" FOREIGN KEY ("source_outbox_id") REFERENCES "booking_notification_outbox"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "attendance_events" DROP CONSTRAINT "attendance_events_booking_id_bookings_id_fkey", ADD CONSTRAINT "attendance_events_booking_id_bookings_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "booking_notification_outbox" ADD CONSTRAINT "booking_notif_in_app_status_valid" CHECK ("in_app_status" IN ('PENDING', 'DELIVERED', 'SKIPPED'));--> statement-breakpoint
ALTER TABLE "booking_notification_outbox" ADD CONSTRAINT "booking_notif_email_status_valid" CHECK ("email_status" IN ('PENDING', 'SENT', 'SKIPPED_UNCONFIGURED', 'SKIPPED_NO_RECIPIENT', 'RETRY_SCHEDULED', 'PERMANENTLY_FAILED'));--> statement-breakpoint
ALTER TABLE "booking_notification_outbox" ADD CONSTRAINT "booking_notif_max_attempts_pos" CHECK ("max_attempts" >= 1);--> statement-breakpoint
ALTER TABLE "center_booking_policies" ADD CONSTRAINT "center_policy_staffing_mode_valid" CHECK ("staffing_assignment_mode" IN ('NAMED_SHIFT_REQUIRED', 'ROSTER_RATIO_WITH_OPTIONAL_NAMED'));--> statement-breakpoint
ALTER TABLE "children" ADD CONSTRAINT "children_age_months_bounds" CHECK ("age_months" >= 0 AND "age_months" <= 240);--> statement-breakpoint
ALTER TABLE "children" ADD CONSTRAINT "children_age_verif_source_valid" CHECK ("age_verification_source" IS NULL OR "age_verification_source" IN ('GUARDIAN_ATTESTED', 'ADMIN_VERIFIED', 'DOCUMENT_VERIFIED', 'UNVERIFIED'));--> statement-breakpoint
ALTER TABLE "booking_notification_outbox" DROP CONSTRAINT "booking_notif_outbox_status_valid", ADD CONSTRAINT "booking_notif_outbox_status_valid" CHECK ("status" IN ('PENDING', 'PROCESSING', 'DELIVERED', 'RETRY_SCHEDULED', 'FAILED', 'PERMANENTLY_FAILED'));