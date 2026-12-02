CREATE TABLE "emergency_pickup_approval_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"booking_id" uuid NOT NULL,
	"child_id" uuid NOT NULL,
	"center_id" uuid NOT NULL,
	"requesting_admin_id" uuid NOT NULL,
	"pickup_person_name" varchar(255) NOT NULL,
	"pickup_person_relationship" varchar(100) NOT NULL,
	"verification_method" varchar(80) DEFAULT 'GOVERNMENT_ID' NOT NULL,
	"identity_document_verified" boolean DEFAULT false NOT NULL,
	"identity_verification_notes" text NOT NULL,
	"reason" text NOT NULL,
	"request_fingerprint" varchar(64) NOT NULL,
	"status" varchar(40) DEFAULT 'PENDING_SECOND_APPROVAL' NOT NULL,
	"second_admin_id" uuid,
	"review_decision" varchar(30),
	"review_notes" text,
	"second_admin_step_up_verified" boolean DEFAULT false NOT NULL,
	"reviewed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"consumed_by_admin_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "emerg_pickup_req_status_valid" CHECK ("status" IN ('PENDING_SECOND_APPROVAL', 'APPROVED', 'REJECTED', 'EXPIRED', 'CONSUMED', 'CANCELLED')),
	CONSTRAINT "emerg_pickup_req_decision_valid" CHECK ("review_decision" IS NULL OR "review_decision" IN ('APPROVED', 'REJECTED')),
	CONSTRAINT "emerg_pickup_req_distinct_admins" CHECK ("second_admin_id" IS NULL OR "second_admin_id" <> "requesting_admin_id"),
	CONSTRAINT "emerg_pickup_req_valid_window" CHECK ("expires_at" > "created_at")
);
--> statement-breakpoint
CREATE TABLE "guardian_verification_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"pickup_id" uuid NOT NULL,
	"child_id" uuid NOT NULL,
	"guardian_user_id" uuid NOT NULL,
	"recipient_email" varchar(255) NOT NULL,
	"challenge_version" integer NOT NULL,
	"delivery_status" varchar(40) DEFAULT 'PENDING' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"last_error" text,
	"requested_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "guardian_verif_outbox_status_valid" CHECK ("delivery_status" IN ('PENDING', 'SENT', 'FAILED', 'SUPERSEDED', 'BLOCKED_UNVERIFIED_EMAIL')),
	CONSTRAINT "guardian_verif_outbox_version_pos" CHECK ("challenge_version" >= 1 AND "attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "attendance_events" ADD COLUMN "emergency_approval_request_id" uuid;--> statement-breakpoint
ALTER TABLE "authorized_pickups" ADD COLUMN "challenge_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "authorized_pickups" ADD COLUMN "guardian_challenge_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "authorized_pickups" ADD COLUMN "guardian_challenge_max_attempts" integer DEFAULT 5 NOT NULL;--> statement-breakpoint
ALTER TABLE "authorized_pickups" ADD COLUMN "guardian_challenge_locked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "authorized_pickups" ADD COLUMN "guardian_challenge_last_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "authorized_pickups" ADD COLUMN "guardian_otp_delivery_status" varchar(40) DEFAULT 'NONE' NOT NULL;--> statement-breakpoint
ALTER TABLE "authorized_pickups" ADD COLUMN "guardian_otp_delivery_error" text;--> statement-breakpoint
ALTER TABLE "booking_operation_idempotency" ADD COLUMN "provider_id" uuid;--> statement-breakpoint
ALTER TABLE "booking_operation_idempotency" ADD COLUMN "center_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "attendance_events_emerg_req_unique_idx" ON "attendance_events" ("emergency_approval_request_id");--> statement-breakpoint
CREATE INDEX "booking_op_idemp_provider_center_idx" ON "booking_operation_idempotency" ("provider_id","center_id");--> statement-breakpoint
CREATE INDEX "emerg_pickup_req_booking_status_idx" ON "emergency_pickup_approval_requests" ("booking_id","status");--> statement-breakpoint
CREATE INDEX "emerg_pickup_req_center_status_idx" ON "emergency_pickup_approval_requests" ("center_id","status","expires_at");--> statement-breakpoint
CREATE INDEX "emerg_pickup_req_child_idx" ON "emergency_pickup_approval_requests" ("child_id");--> statement-breakpoint
CREATE UNIQUE INDEX "guardian_verif_outbox_pickup_ver_idx" ON "guardian_verification_outbox" ("pickup_id","challenge_version");--> statement-breakpoint
CREATE INDEX "guardian_verif_outbox_status_idx" ON "guardian_verification_outbox" ("delivery_status","created_at");--> statement-breakpoint
CREATE INDEX "guardian_verif_outbox_guardian_idx" ON "guardian_verification_outbox" ("guardian_user_id","created_at");--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_rE6gVKJidSmP_fkey" FOREIGN KEY ("emergency_approval_request_id") REFERENCES "emergency_pickup_approval_requests"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "booking_operation_idempotency" ADD CONSTRAINT "booking_operation_idempotency_provider_id_providers_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "booking_operation_idempotency" ADD CONSTRAINT "booking_operation_idempotency_center_id_centers_id_fkey" FOREIGN KEY ("center_id") REFERENCES "centers"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "emergency_pickup_approval_requests" ADD CONSTRAINT "emergency_pickup_approval_requests_booking_id_bookings_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "emergency_pickup_approval_requests" ADD CONSTRAINT "emergency_pickup_approval_requests_child_id_children_id_fkey" FOREIGN KEY ("child_id") REFERENCES "children"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "emergency_pickup_approval_requests" ADD CONSTRAINT "emergency_pickup_approval_requests_center_id_centers_id_fkey" FOREIGN KEY ("center_id") REFERENCES "centers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "emergency_pickup_approval_requests" ADD CONSTRAINT "emergency_pickup_approval_requests_YiafurqJOAay_fkey" FOREIGN KEY ("requesting_admin_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "emergency_pickup_approval_requests" ADD CONSTRAINT "emergency_pickup_approval_requests_T1A2hI7ZtvBF_fkey" FOREIGN KEY ("second_admin_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "emergency_pickup_approval_requests" ADD CONSTRAINT "emergency_pickup_approval_requests_v81vsdY9PRlB_fkey" FOREIGN KEY ("consumed_by_admin_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "guardian_verification_outbox" ADD CONSTRAINT "guardian_verification_outbox_oGfIiMUDEvAe_fkey" FOREIGN KEY ("pickup_id") REFERENCES "authorized_pickups"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "guardian_verification_outbox" ADD CONSTRAINT "guardian_verification_outbox_child_id_children_id_fkey" FOREIGN KEY ("child_id") REFERENCES "children"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "guardian_verification_outbox" ADD CONSTRAINT "guardian_verification_outbox_guardian_user_id_users_id_fkey" FOREIGN KEY ("guardian_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "guardian_verification_outbox" ADD CONSTRAINT "guardian_verification_outbox_requested_by_user_id_users_id_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "authorized_pickups" ADD CONSTRAINT "authorized_pickups_otp_delivery_valid" CHECK ("guardian_otp_delivery_status" IN ('NONE', 'PENDING', 'SENT', 'FAILED', 'RETRY_SCHEDULED', 'BLOCKED_UNVERIFIED_EMAIL'));--> statement-breakpoint
ALTER TABLE "authorized_pickups" ADD CONSTRAINT "authorized_pickups_challenge_counters_valid" CHECK ("challenge_version" >= 1 AND "guardian_challenge_attempts" >= 0 AND "guardian_challenge_max_attempts" >= 1);