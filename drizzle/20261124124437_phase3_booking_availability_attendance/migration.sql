CREATE TABLE "attendance_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"booking_id" uuid NOT NULL,
	"child_id" uuid NOT NULL,
	"center_id" uuid NOT NULL,
	"event_type" varchar(50) NOT NULL,
	"event_timestamp" timestamp with time zone NOT NULL,
	"performed_by" uuid,
	"performed_by_role" varchar(50) NOT NULL,
	"authorized_guardian_name" varchar(255),
	"authorized_guardian_relationship" varchar(100),
	"pickup_verification_method" varchar(80),
	"pickup_verified" boolean DEFAULT false NOT NULL,
	"notes" text,
	"corrects_event_id" uuid,
	"correction_metadata" jsonb,
	"idempotency_key" varchar(128),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attendance_events_type_valid" CHECK ("event_type" IN ('CHECK_IN', 'CHECK_OUT', 'LATE_CHECK_IN', 'LATE_PICKUP', 'NO_SHOW', 'ATTENDANCE_CORRECTION'))
);
--> statement-breakpoint
CREATE TABLE "booking_allocations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"booking_id" uuid NOT NULL,
	"center_id" uuid NOT NULL,
	"age_group" varchar(60) NOT NULL,
	"allocation_start" timestamp with time zone NOT NULL,
	"allocation_end" timestamp with time zone NOT NULL,
	"capacity_units" integer DEFAULT 1 NOT NULL,
	"status" varchar(40) DEFAULT 'CONFIRMED' NOT NULL,
	"hold_expires_at" timestamp with time zone,
	"released_at" timestamp with time zone,
	"release_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "booking_alloc_valid_range" CHECK ("allocation_end" > "allocation_start"),
	CONSTRAINT "booking_alloc_units_pos" CHECK ("capacity_units" > 0),
	CONSTRAINT "booking_alloc_status_valid" CHECK ("status" IN ('HELD', 'CONFIRMED', 'CHECKED_IN', 'RELEASED', 'EXPIRED', 'CANCELLED'))
);
--> statement-breakpoint
CREATE TABLE "booking_notification_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"booking_id" uuid NOT NULL,
	"recipient_user_id" uuid,
	"recipient_email" varchar(255),
	"event_type" varchar(80) NOT NULL,
	"channel" varchar(40) DEFAULT 'IN_APP_AND_EMAIL' NOT NULL,
	"payload" jsonb NOT NULL,
	"status" varchar(30) DEFAULT 'PENDING' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"idempotency_key" varchar(160) NOT NULL,
	"delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "booking_notif_outbox_status_valid" CHECK ("status" IN ('PENDING', 'DELIVERED', 'FAILED'))
);
--> statement-breakpoint
CREATE TABLE "caregiver_assignments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"booking_id" uuid NOT NULL,
	"caregiver_id" uuid NOT NULL,
	"center_id" uuid NOT NULL,
	"shift_id" uuid,
	"age_group" varchar(60) NOT NULL,
	"assigned_start" timestamp with time zone NOT NULL,
	"assigned_end" timestamp with time zone NOT NULL,
	"status" varchar(40) DEFAULT 'ASSIGNED' NOT NULL,
	"assigned_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "caregiver_assign_valid_range" CHECK ("assigned_end" > "assigned_start"),
	CONSTRAINT "caregiver_assign_status_valid" CHECK ("status" IN ('ASSIGNED', 'ACTIVE', 'COMPLETED', 'RELEASED', 'REASSIGNMENT_REQUIRED'))
);
--> statement-breakpoint
CREATE TABLE "caregiver_shifts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"caregiver_id" uuid NOT NULL,
	"center_id" uuid NOT NULL,
	"shift_start" timestamp with time zone NOT NULL,
	"shift_end" timestamp with time zone NOT NULL,
	"status" varchar(40) DEFAULT 'SCHEDULED' NOT NULL,
	"supported_age_groups" jsonb DEFAULT '[]' NOT NULL,
	"max_concurrent_children" integer NOT NULL,
	"breaks" jsonb DEFAULT '[]' NOT NULL,
	"notes" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "caregiver_shifts_valid_range" CHECK ("shift_end" > "shift_start"),
	CONSTRAINT "caregiver_shifts_max_children_pos" CHECK ("max_concurrent_children" > 0),
	CONSTRAINT "caregiver_shifts_status_valid" CHECK ("status" IN ('SCHEDULED', 'ACTIVE', 'COMPLETED', 'CANCELLED', 'ABSENT'))
);
--> statement-breakpoint
CREATE TABLE "center_availability_exceptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"center_id" uuid NOT NULL,
	"start_time" timestamp with time zone NOT NULL,
	"end_time" timestamp with time zone NOT NULL,
	"exception_type" varchar(50) NOT NULL,
	"reason" text NOT NULL,
	"reduced_capacity" integer,
	"special_open_time" varchar(5),
	"special_close_time" varchar(5),
	"blocks_overnight" boolean DEFAULT false NOT NULL,
	"override_metadata" jsonb DEFAULT '{}' NOT NULL,
	"created_by" uuid,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "center_avail_exc_valid_range" CHECK ("end_time" > "start_time"),
	CONSTRAINT "center_avail_exc_reduced_cap_nonneg" CHECK ("reduced_capacity" IS NULL OR "reduced_capacity" >= 0),
	CONSTRAINT "center_avail_exc_type_valid" CHECK ("exception_type" IN ('CLOSURE', 'BLACKOUT', 'REDUCED_CAPACITY', 'SPECIAL_HOURS', 'STAFFING_SHORTAGE', 'EMERGENCY'))
);
--> statement-breakpoint
CREATE TABLE "center_availability_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"center_id" uuid NOT NULL,
	"day_of_week" integer NOT NULL,
	"open_time" varchar(5) NOT NULL,
	"close_time" varchar(5) NOT NULL,
	"is_closed" boolean DEFAULT false NOT NULL,
	"supports_overnight" boolean DEFAULT false NOT NULL,
	"supported_care_types" jsonb DEFAULT '[]' NOT NULL,
	"min_duration_minutes" integer,
	"max_duration_minutes" integer,
	"full_day_start_time" varchar(5),
	"full_day_end_time" varchar(5),
	"overnight_start_time" varchar(5),
	"overnight_end_time" varchar(5),
	"min_advance_minutes" integer DEFAULT 0 NOT NULL,
	"max_advance_days" integer,
	"booking_cutoff_minutes" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "center_avail_rules_day_range" CHECK ("day_of_week" >= 0 AND "day_of_week" <= 6),
	CONSTRAINT "center_avail_rules_min_dur_pos" CHECK ("min_duration_minutes" IS NULL OR "min_duration_minutes" > 0),
	CONSTRAINT "center_avail_rules_max_dur_valid" CHECK ("max_duration_minutes" IS NULL OR "min_duration_minutes" IS NULL OR "max_duration_minutes" >= "min_duration_minutes"),
	CONSTRAINT "center_avail_rules_advance_nonneg" CHECK ("min_advance_minutes" >= 0 AND "booking_cutoff_minutes" >= 0),
	CONSTRAINT "center_avail_rules_max_adv_pos" CHECK ("max_advance_days" IS NULL OR "max_advance_days" > 0)
);
--> statement-breakpoint
CREATE TABLE "center_booking_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"center_id" uuid NOT NULL UNIQUE,
	"policy_version" integer DEFAULT 1 NOT NULL,
	"currency" varchar(10) NOT NULL,
	"hourly_rate" numeric(10,2),
	"full_day_rate" numeric(10,2),
	"overnight_rate" numeric(10,2),
	"minimum_charge" numeric(10,2) DEFAULT '0.00' NOT NULL,
	"rounding_increment_minutes" integer DEFAULT 15 NOT NULL,
	"full_day_window_start" varchar(5),
	"full_day_window_end" varchar(5),
	"overnight_window_start" varchar(5),
	"overnight_window_end" varchar(5),
	"check_in_early_grace_minutes" integer DEFAULT 15 NOT NULL,
	"check_in_late_grace_minutes" integer DEFAULT 30 NOT NULL,
	"check_out_grace_minutes" integer DEFAULT 15 NOT NULL,
	"no_show_cutoff_minutes" integer DEFAULT 60 NOT NULL,
	"cancellation_cutoff_minutes" integer DEFAULT 120 NOT NULL,
	"modification_cutoff_minutes" integer DEFAULT 120 NOT NULL,
	"hold_duration_minutes" integer DEFAULT 15 NOT NULL,
	"overnight_safety_policy_verified" boolean DEFAULT false NOT NULL,
	"cancellation_policy_text" text,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "center_policy_version_pos" CHECK ("policy_version" >= 1),
	CONSTRAINT "center_policy_rates_nonneg" CHECK (("hourly_rate" IS NULL OR "hourly_rate" >= 0) AND ("full_day_rate" IS NULL OR "full_day_rate" >= 0) AND ("overnight_rate" IS NULL OR "overnight_rate" >= 0) AND "minimum_charge" >= 0),
	CONSTRAINT "center_policy_rounding_pos" CHECK ("rounding_increment_minutes" > 0),
	CONSTRAINT "center_policy_windows_nonneg" CHECK ("check_in_early_grace_minutes" >= 0 AND "check_in_late_grace_minutes" >= 0 AND "check_out_grace_minutes" >= 0 AND "no_show_cutoff_minutes" >= 0 AND "cancellation_cutoff_minutes" >= 0 AND "modification_cutoff_minutes" >= 0 AND "hold_duration_minutes" > 0)
);
--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "age_group" varchar(60);--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "currency" varchar(10);--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "pricing_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "idempotency_key" varchar(128);--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "staffing_flagged" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "staffing_flag_reason" text;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "cancelled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "expired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "checked_in_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "checked_out_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "capacity_rules" ADD COLUMN "staff_count" integer;--> statement-breakpoint
ALTER TABLE "capacity_rules" ADD COLUMN "children_per_staff" integer;--> statement-breakpoint
ALTER TABLE "capacity_rules" ADD COLUMN "min_age_months" integer;--> statement-breakpoint
ALTER TABLE "capacity_rules" ADD COLUMN "max_age_months" integer;--> statement-breakpoint
ALTER TABLE "capacity_rules" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "centers" ADD COLUMN "timezone" varchar(100);--> statement-breakpoint
ALTER TABLE "centers" ADD COLUMN "overnight_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "centers" ADD COLUMN "currency" varchar(10);--> statement-breakpoint
CREATE INDEX "attendance_events_booking_idx" ON "attendance_events" ("booking_id","event_timestamp");--> statement-breakpoint
CREATE INDEX "attendance_events_center_idx" ON "attendance_events" ("center_id","event_timestamp");--> statement-breakpoint
CREATE INDEX "attendance_events_child_idx" ON "attendance_events" ("child_id");--> statement-breakpoint
CREATE UNIQUE INDEX "attendance_events_idempotency_idx" ON "attendance_events" ("idempotency_key");--> statement-breakpoint
CREATE INDEX "booking_alloc_center_range_idx" ON "booking_allocations" ("center_id","allocation_start","allocation_end");--> statement-breakpoint
CREATE INDEX "booking_alloc_center_age_status_idx" ON "booking_allocations" ("center_id","age_group","status");--> statement-breakpoint
CREATE INDEX "booking_alloc_booking_status_idx" ON "booking_allocations" ("booking_id","status");--> statement-breakpoint
CREATE INDEX "booking_alloc_hold_exp_idx" ON "booking_allocations" ("hold_expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "booking_notif_outbox_idemp_idx" ON "booking_notification_outbox" ("idempotency_key");--> statement-breakpoint
CREATE INDEX "booking_notif_outbox_status_idx" ON "booking_notification_outbox" ("status","created_at");--> statement-breakpoint
CREATE INDEX "booking_notif_outbox_booking_idx" ON "booking_notification_outbox" ("booking_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bookings_idempotency_key_idx" ON "bookings" ("idempotency_key");--> statement-breakpoint
CREATE INDEX "bookings_center_time_range_idx" ON "bookings" ("center_id","start_time","end_time");--> statement-breakpoint
CREATE INDEX "bookings_child_id_idx" ON "bookings" ("child_id");--> statement-breakpoint
CREATE INDEX "capacity_rules_center_age_group_idx" ON "capacity_rules" ("center_id","age_group");--> statement-breakpoint
CREATE INDEX "caregiver_assign_booking_idx" ON "caregiver_assignments" ("booking_id");--> statement-breakpoint
CREATE INDEX "caregiver_assign_caregiver_range_idx" ON "caregiver_assignments" ("caregiver_id","assigned_start","assigned_end");--> statement-breakpoint
CREATE INDEX "caregiver_assign_center_range_idx" ON "caregiver_assignments" ("center_id","assigned_start","assigned_end");--> statement-breakpoint
CREATE INDEX "caregiver_shifts_center_range_idx" ON "caregiver_shifts" ("center_id","shift_start","shift_end");--> statement-breakpoint
CREATE INDEX "caregiver_shifts_caregiver_range_idx" ON "caregiver_shifts" ("caregiver_id","shift_start","shift_end");--> statement-breakpoint
CREATE INDEX "caregiver_shifts_status_idx" ON "caregiver_shifts" ("status");--> statement-breakpoint
CREATE INDEX "center_avail_exc_center_range_idx" ON "center_availability_exceptions" ("center_id","start_time","end_time");--> statement-breakpoint
CREATE INDEX "center_avail_exc_type_idx" ON "center_availability_exceptions" ("exception_type");--> statement-breakpoint
CREATE UNIQUE INDEX "center_avail_rules_center_day_idx" ON "center_availability_rules" ("center_id","day_of_week");--> statement-breakpoint
CREATE INDEX "center_avail_rules_active_idx" ON "center_availability_rules" ("center_id","is_active");--> statement-breakpoint
CREATE UNIQUE INDEX "center_booking_policies_center_idx" ON "center_booking_policies" ("center_id");--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_booking_id_bookings_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_child_id_children_id_fkey" FOREIGN KEY ("child_id") REFERENCES "children"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_center_id_centers_id_fkey" FOREIGN KEY ("center_id") REFERENCES "centers"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_performed_by_users_id_fkey" FOREIGN KEY ("performed_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "booking_allocations" ADD CONSTRAINT "booking_allocations_booking_id_bookings_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "booking_allocations" ADD CONSTRAINT "booking_allocations_center_id_centers_id_fkey" FOREIGN KEY ("center_id") REFERENCES "centers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "booking_notification_outbox" ADD CONSTRAINT "booking_notification_outbox_booking_id_bookings_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "booking_notification_outbox" ADD CONSTRAINT "booking_notification_outbox_recipient_user_id_users_id_fkey" FOREIGN KEY ("recipient_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "caregiver_assignments" ADD CONSTRAINT "caregiver_assignments_booking_id_bookings_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "caregiver_assignments" ADD CONSTRAINT "caregiver_assignments_caregiver_id_caregivers_id_fkey" FOREIGN KEY ("caregiver_id") REFERENCES "caregivers"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "caregiver_assignments" ADD CONSTRAINT "caregiver_assignments_center_id_centers_id_fkey" FOREIGN KEY ("center_id") REFERENCES "centers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "caregiver_assignments" ADD CONSTRAINT "caregiver_assignments_shift_id_caregiver_shifts_id_fkey" FOREIGN KEY ("shift_id") REFERENCES "caregiver_shifts"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "caregiver_assignments" ADD CONSTRAINT "caregiver_assignments_assigned_by_users_id_fkey" FOREIGN KEY ("assigned_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "caregiver_shifts" ADD CONSTRAINT "caregiver_shifts_caregiver_id_caregivers_id_fkey" FOREIGN KEY ("caregiver_id") REFERENCES "caregivers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "caregiver_shifts" ADD CONSTRAINT "caregiver_shifts_center_id_centers_id_fkey" FOREIGN KEY ("center_id") REFERENCES "centers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "caregiver_shifts" ADD CONSTRAINT "caregiver_shifts_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "center_availability_exceptions" ADD CONSTRAINT "center_availability_exceptions_center_id_centers_id_fkey" FOREIGN KEY ("center_id") REFERENCES "centers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "center_availability_exceptions" ADD CONSTRAINT "center_availability_exceptions_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "center_availability_rules" ADD CONSTRAINT "center_availability_rules_center_id_centers_id_fkey" FOREIGN KEY ("center_id") REFERENCES "centers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "center_booking_policies" ADD CONSTRAINT "center_booking_policies_center_id_centers_id_fkey" FOREIGN KEY ("center_id") REFERENCES "centers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "center_booking_policies" ADD CONSTRAINT "center_booking_policies_updated_by_users_id_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "capacity_rules" ADD CONSTRAINT "capacity_rules_staff_count_pos" CHECK ("staff_count" IS NULL OR "staff_count" > 0);--> statement-breakpoint
ALTER TABLE "capacity_rules" ADD CONSTRAINT "capacity_rules_children_per_staff_pos" CHECK ("children_per_staff" IS NULL OR "children_per_staff" > 0);--> statement-breakpoint
ALTER TABLE "capacity_rules" ADD CONSTRAINT "capacity_rules_age_months_valid" CHECK ("min_age_months" IS NULL OR "max_age_months" IS NULL OR ("min_age_months" >= 0 AND "max_age_months" >= "min_age_months"));