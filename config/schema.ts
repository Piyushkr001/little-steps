import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

// ==========================================
// 1. Enums
// ==========================================

export const userRoleEnum = pgEnum("user_role", [
  "PARENT",
  "PROVIDER",
  "CAREGIVER",
  "ADMIN",
  "SUPER_ADMIN",
]);

export const accountStatusEnum = pgEnum("account_status", [
  "ACTIVE",
  "SUSPENDED",
  "DISABLED",
  "PENDING",
]);

export const verificationStatusEnum = pgEnum("verification_status", [
  "NOT_SUBMITTED",
  "PENDING",
  "UNDER_REVIEW",
  "APPROVED",
  "REJECTED",
  "EXPIRED",
  "SUSPENDED",
]);

export const centerListingStatusEnum = pgEnum("center_listing_status", [
  "ACTIVE",
  "SUSPENDED",
  "INACTIVE",
  "PENDING_APPROVAL",
]);

export const bookingStatusEnum = pgEnum("booking_status", [
  "REQUESTED",
  "CONFIRMED",
  "REJECTED",
  "CANCELLED",
  "CHECKED_IN",
  "COMPLETED",
  "EXPIRED",
  "NO_SHOW",
]);

export const incidentStatusEnum = pgEnum("incident_status", [
  "REPORTED",
  "UNDER_REVIEW",
  "INVESTIGATING",
  "RESOLVED",
  "CLOSED",
]);

export const incidentSeverityEnum = pgEnum("incident_severity", [
  "LOW",
  "MEDIUM",
  "HIGH",
  "CRITICAL",
]);

// ==========================================
// 2. Authentication & Authorization Tables
// ==========================================

export const users = pgTable(
  "users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    email: varchar("email", { length: 255 }).notNull().unique(),
    name: varchar("name", { length: 255 }).notNull(),
    phone: varchar("phone", { length: 50 }),
    avatarUrl: text("avatar_url"),
    role: userRoleEnum("role").notNull().default("PARENT"),
    status: accountStatusEnum("status").notNull().default("ACTIVE"),
    emailVerified: boolean("email_verified").notNull().default(false),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
    suspendedReason: text("suspended_reason"),
    suspendedAt: timestamp("suspended_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("users_email_idx").on(t.email),
    index("users_role_status_idx").on(t.role, t.status),
    index("users_created_at_idx").on(t.createdAt),
  ]
);

export const userRoles = pgTable(
  "user_roles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: userRoleEnum("role").notNull(),
    assignedBy: uuid("assigned_by").references(() => users.id, {
      onDelete: "set null",
    }),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("user_roles_user_id_idx").on(t.userId),
    index("user_roles_role_active_idx").on(t.role, t.isActive),
  ]
);

export const adminProfiles = pgTable(
  "admin_profiles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .unique()
      .references(() => users.id, { onDelete: "cascade" }),
    department: varchar("department", { length: 120 })
      .notNull()
      .default("Operations"),
    title: varchar("title", { length: 120 })
      .notNull()
      .default("Platform Administrator"),
    isApproved: boolean("is_approved").notNull().default(false),
    permissions: jsonb("permissions").$type<string[]>().notNull().default([]),
    provisionedBy: uuid("provisioned_by").references(() => users.id, {
      onDelete: "set null",
    }),
    lastOtpVerifiedAt: timestamp("last_otp_verified_at", {
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [uniqueIndex("admin_profiles_user_id_idx").on(t.userId)]
);

export const adminOtpChallenges = pgTable(
  "admin_otp_challenges",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    email: varchar("email", { length: 255 }).notNull(),
    otpHash: varchar("otp_hash", { length: 255 }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    resendAvailableAt: timestamp("resend_available_at", {
      withTimezone: true,
    }).notNull(),
    resendCount: integer("resend_count").notNull().default(0),
    ipAddress: varchar("ip_address", { length: 64 }),
    userAgent: text("user_agent"),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("admin_otp_user_id_idx").on(t.userId),
    index("admin_otp_email_idx").on(t.email),
    index("admin_otp_expires_at_idx").on(t.expiresAt),
  ]
);

export const adminSessions = pgTable(
  "admin_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionTokenHash: varchar("session_token_hash", { length: 255 })
      .notNull()
      .unique(),
    csrfToken: varchar("csrf_token", { length: 128 }).notNull(),
    ipAddress: varchar("ip_address", { length: 64 }),
    userAgent: text("user_agent"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastActiveAt: timestamp("last_active_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedReason: varchar("revoked_reason", { length: 255 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("admin_sessions_token_hash_idx").on(t.sessionTokenHash),
    index("admin_sessions_user_id_idx").on(t.userId),
    index("admin_sessions_expires_at_idx").on(t.expiresAt),
  ]
);

// ==========================================
// 3. Provider & Centre Management Tables
// ==========================================

export const providers = pgTable(
  "providers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    organizationName: varchar("organization_name", { length: 255 }).notNull(),
    registrationNumber: varchar("registration_number", { length: 100 })
      .notNull()
      .unique(),
    taxId: varchar("tax_id", { length: 100 }),
    contactEmail: varchar("contact_email", { length: 255 }).notNull(),
    contactPhone: varchar("contact_phone", { length: 50 }).notNull(),
    website: varchar("website", { length: 255 }),
    address: text("address").notNull(),
    city: varchar("city", { length: 120 }).notNull(),
    state: varchar("state", { length: 120 }).notNull(),
    postalCode: varchar("postal_code", { length: 30 }).notNull(),
    verificationStatus: verificationStatusEnum("verification_status")
      .notNull()
      .default("PENDING"),
    subscriptionTier: varchar("subscription_tier", { length: 60 })
      .notNull()
      .default("STANDARD"),
    subscriptionActive: boolean("subscription_active").notNull().default(true),
    isPublished: boolean("is_published").notNull().default(false),
    yearsInOperation: integer("years_in_operation").default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("providers_owner_user_idx").on(t.ownerUserId),
    index("providers_verification_status_idx").on(t.verificationStatus),
    index("providers_city_idx").on(t.city),
  ]
);

export const providerOtpChallenges = pgTable(
  "provider_otp_challenges",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    providerId: uuid("provider_id")
      .notNull()
      .references(() => providers.id, { onDelete: "cascade" }),
    email: varchar("email", { length: 255 }).notNull(),
    otpHash: varchar("otp_hash", { length: 255 }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    resendAvailableAt: timestamp("resend_available_at", {
      withTimezone: true,
    }).notNull(),
    resendCount: integer("resend_count").notNull().default(0),
    ipAddress: varchar("ip_address", { length: 64 }),
    userAgent: text("user_agent"),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("provider_otp_user_id_idx").on(t.userId),
    index("provider_otp_provider_id_idx").on(t.providerId),
    index("provider_otp_email_idx").on(t.email),
    index("provider_otp_expires_at_idx").on(t.expiresAt),
    check("provider_otp_attempts_nonneg", sql`${t.attempts} >= 0`),
    check("provider_otp_max_attempts_pos", sql`${t.maxAttempts} >= 1`),
  ]
);

export const providerSessions = pgTable(
  "provider_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    providerId: uuid("provider_id")
      .notNull()
      .references(() => providers.id, { onDelete: "cascade" }),
    sessionTokenHash: varchar("session_token_hash", { length: 255 })
      .notNull()
      .unique(),
    csrfToken: varchar("csrf_token", { length: 128 }).notNull(),
    ipAddress: varchar("ip_address", { length: 64 }),
    userAgent: text("user_agent"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastActiveAt: timestamp("last_active_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedReason: varchar("revoked_reason", { length: 255 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("provider_sessions_token_hash_idx").on(t.sessionTokenHash),
    index("provider_sessions_user_id_idx").on(t.userId),
    index("provider_sessions_provider_id_idx").on(t.providerId),
    index("provider_sessions_expires_at_idx").on(t.expiresAt),
  ]
);

export interface OperatingHoursSchedule {
  [day: string]: {
    open: string;
    close: string;
    is24Hours?: boolean;
    closed?: boolean;
  };
}

export const centers = pgTable(
  "centers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    providerId: uuid("provider_id")
      .notNull()
      .references(() => providers.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 255 }).notNull(),
    slug: varchar("slug", { length: 255 }).notNull().unique(),
    description: text("description"),
    address: text("address").notNull(),
    city: varchar("city", { length: 120 }).notNull(),
    state: varchar("state", { length: 120 }).notNull(),
    postalCode: varchar("postal_code", { length: 30 }).notNull(),
    phone: varchar("phone", { length: 50 }).notNull(),
    email: varchar("email", { length: 255 }).notNull(),
    ageGroupsSupported: jsonb("age_groups_supported")
      .$type<string[]>()
      .notNull()
      .default([]),
    operatingHours: jsonb("operating_hours")
      .$type<OperatingHoursSchedule>()
      .notNull()
      .default({}),
    timezone: varchar("timezone", { length: 100 }),
    is24x7: boolean("is_24x7").notNull().default(false),
    overnightEnabled: boolean("overnight_enabled").notNull().default(false),
    currency: varchar("currency", { length: 10 }),
    approvedCapacity: integer("approved_capacity").notNull().default(20),
    currentOccupancy: integer("current_occupancy").notNull().default(0),
    hourlyRate: numeric("hourly_rate", { precision: 10, scale: 2 })
      .notNull()
      .default("18.00"),
    dailyRate: numeric("daily_rate", { precision: 10, scale: 2 })
      .notNull()
      .default("120.00"),
    verificationStatus: verificationStatusEnum("verification_status")
      .notNull()
      .default("PENDING"),
    listingStatus: centerListingStatusEnum("listing_status")
      .notNull()
      .default("PENDING_APPROVAL"),
    suspendedReason: text("suspended_reason"),
    rating: numeric("rating", { precision: 3, scale: 2 }),
    verifiedBy: uuid("verified_by").references(() => users.id, {
      onDelete: "set null",
    }),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    verificationExpiresAt: timestamp("verification_expires_at", {
      withTimezone: true,
    }),
    reviewComments: text("review_comments"),
    rejectionReason: text("rejection_reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("centers_provider_id_idx").on(t.providerId),
    index("centers_listing_status_idx").on(t.listingStatus),
    index("centers_verification_status_idx").on(t.verificationStatus),
    index("centers_city_idx").on(t.city),
    check("centers_approved_capacity_nonneg", sql`${t.approvedCapacity} >= 0`),
    check("centers_current_occupancy_nonneg", sql`${t.currentOccupancy} >= 0`),
    check("centers_hourly_rate_nonneg", sql`${t.hourlyRate} >= 0`),
    check("centers_daily_rate_nonneg", sql`${t.dailyRate} >= 0`),
    check(
      "centers_rating_range_chk",
      sql`${t.rating} IS NULL OR (${t.rating} >= 0 AND ${t.rating} <= 5)`
    ),
  ]
);

export const caregivers = pgTable(
  "caregivers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    fullName: varchar("full_name", { length: 255 }).notNull(),
    email: varchar("email", { length: 255 }).notNull(),
    phone: varchar("phone", { length: 50 }),
    roleTitle: varchar("role_title", { length: 120 })
      .notNull()
      .default("Lead Caregiver"),
    certifications: jsonb("certifications")
      .$type<string[]>()
      .notNull()
      .default([]),
    backgroundCheckStatus: varchar("background_check_status", { length: 50 })
      .notNull()
      .default("NOT_VERIFIED"),
    yearsExperience: integer("years_experience").notNull().default(2),
    isActive: boolean("is_active").notNull().default(true),
    verifiedBy: uuid("verified_by").references(() => users.id, {
      onDelete: "set null",
    }),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    verificationExpiresAt: timestamp("verification_expires_at", {
      withTimezone: true,
    }),
    reviewComments: text("review_comments"),
    rejectionReason: text("rejection_reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("caregivers_center_id_idx").on(t.centerId),
    index("caregivers_bg_status_idx").on(t.backgroundCheckStatus),
    check("caregivers_years_exp_nonneg", sql`${t.yearsExperience} >= 0`),
    check(
      "caregivers_bg_status_valid",
      sql`${t.backgroundCheckStatus} IN ('NOT_VERIFIED', 'PENDING', 'UNDER_REVIEW', 'VERIFIED', 'REJECTED', 'EXPIRED', 'SUSPENDED')`
    ),
  ]
);

export const verificationDocuments = pgTable(
  "verification_documents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    providerId: uuid("provider_id")
      .notNull()
      .references(() => providers.id, { onDelete: "cascade" }),
    centerId: uuid("center_id").references(() => centers.id, {
      onDelete: "set null",
    }),
    caregiverId: uuid("caregiver_id").references(() => caregivers.id, {
      onDelete: "set null",
    }),
    documentCategory: varchar("document_category", { length: 60 })
      .notNull()
      .default("PROVIDER"),
    documentType: varchar("document_type", { length: 100 }).notNull(),
    documentTitle: varchar("document_title", { length: 255 }).notNull(),
    storageReference: varchar("storage_reference", { length: 500 }).notNull(),
    originalFileName: varchar("original_file_name", { length: 255 }),
    mimeType: varchar("mime_type", { length: 100 })
      .notNull()
      .default("application/pdf"),
    fileSizeBytes: integer("file_size_bytes").notNull().default(0),
    checksumSha256: varchar("checksum_sha256", { length: 128 }),
    malwareScanStatus: varchar("malware_scan_status", { length: 50 })
      .notNull()
      .default("PENDING"),
    malwareScanProvider: varchar("malware_scan_provider", { length: 80 }),
    malwareScannedAt: timestamp("malware_scanned_at", { withTimezone: true }),
    malwareScanResult: text("malware_scan_result"),
    quarantinedAt: timestamp("quarantined_at", { withTimezone: true }),
    status: varchar("status", { length: 50 }).notNull().default("SUBMITTED"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    uploadedBy: uuid("uploaded_by").references(() => users.id, {
      onDelete: "set null",
    }),
    reviewedBy: uuid("reviewed_by").references(() => users.id, {
      onDelete: "set null",
    }),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewNotes: text("review_notes"),
    rejectionReason: text("rejection_reason"),
    replacementRequested: boolean("replacement_requested")
      .notNull()
      .default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("verification_documents_provider_id_idx").on(t.providerId),
    index("verification_documents_center_id_idx").on(t.centerId),
    index("verification_documents_caregiver_id_idx").on(t.caregiverId),
    index("verification_documents_status_idx").on(t.status),
    index("verification_documents_malware_status_idx").on(t.malwareScanStatus),
    check("verification_documents_size_nonneg", sql`${t.fileSizeBytes} >= 0`),
    check(
      "verification_documents_size_max",
      sql`${t.fileSizeBytes} <= 10485760`
    ),
    check(
      "verification_documents_status_valid",
      sql`${t.status} IN ('SUBMITTED', 'UNDER_REVIEW', 'VERIFIED', 'REJECTED', 'EXPIRED')`
    ),
    check(
      "verification_documents_malware_status_valid",
      sql`${t.malwareScanStatus} IN ('PENDING', 'SCANNING', 'CLEAN', 'INFECTED', 'ERROR')`
    ),
    check(
      "verification_documents_category_valid",
      sql`${t.documentCategory} IN ('PROVIDER', 'CENTER', 'CAREGIVER')`
    ),
  ]
);

export const providerVerifications = pgTable(
  "provider_verifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    providerId: uuid("provider_id")
      .notNull()
      .references(() => providers.id, { onDelete: "cascade" }),
    status: verificationStatusEnum("status").notNull().default("PENDING"),
    reviewerId: uuid("reviewer_id").references(() => users.id, {
      onDelete: "set null",
    }),
    submittedAt: timestamp("submitted_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewComments: text("review_comments"),
    rejectionReason: text("rejection_reason"),
    requestedDocuments: jsonb("requested_documents")
      .$type<string[]>()
      .notNull()
      .default([]),
    documentReferences: jsonb("document_references")
      .$type<string[]>()
      .notNull()
      .default([]),
    checklistState: jsonb("checklist_state")
      .$type<Record<string, boolean>>()
      .notNull()
      .default({}),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("provider_verifications_provider_id_idx").on(t.providerId),
    index("provider_verifications_status_idx").on(t.status),
    index("provider_verifications_reviewer_id_idx").on(t.reviewerId),
  ]
);

export const centerVerifications = pgTable(
  "center_verifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "cascade" }),
    providerId: uuid("provider_id")
      .notNull()
      .references(() => providers.id, { onDelete: "cascade" }),
    status: verificationStatusEnum("status").notNull().default("PENDING"),
    reviewerId: uuid("reviewer_id").references(() => users.id, {
      onDelete: "set null",
    }),
    submittedAt: timestamp("submitted_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewComments: text("review_comments"),
    rejectionReason: text("rejection_reason"),
    requestedDocuments: jsonb("requested_documents")
      .$type<string[]>()
      .notNull()
      .default([]),
    documentReferences: jsonb("document_references")
      .$type<string[]>()
      .notNull()
      .default([]),
    checklistState: jsonb("checklist_state")
      .$type<Record<string, boolean>>()
      .notNull()
      .default({}),
    safetyComplianceNotes: text("safety_compliance_notes"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("center_verifications_center_id_idx").on(t.centerId),
    index("center_verifications_provider_id_idx").on(t.providerId),
    index("center_verifications_status_idx").on(t.status),
    index("center_verifications_reviewer_id_idx").on(t.reviewerId),
  ]
);

export const caregiverVerifications = pgTable(
  "caregiver_verifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    caregiverId: uuid("caregiver_id")
      .notNull()
      .references(() => caregivers.id, { onDelete: "cascade" }),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "cascade" }),
    providerId: uuid("provider_id")
      .notNull()
      .references(() => providers.id, { onDelete: "cascade" }),
    status: varchar("status", { length: 50 }).notNull().default("NOT_VERIFIED"),
    reviewerId: uuid("reviewer_id").references(() => users.id, {
      onDelete: "set null",
    }),
    submittedAt: timestamp("submitted_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewComments: text("review_comments"),
    rejectionReason: text("rejection_reason"),
    documentReferences: jsonb("document_references")
      .$type<string[]>()
      .notNull()
      .default([]),
    checklistState: jsonb("checklist_state")
      .$type<Record<string, boolean>>()
      .notNull()
      .default({}),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("caregiver_verifications_caregiver_id_idx").on(t.caregiverId),
    index("caregiver_verifications_center_id_idx").on(t.centerId),
    index("caregiver_verifications_provider_id_idx").on(t.providerId),
    index("caregiver_verifications_status_idx").on(t.status),
    check(
      "caregiver_verifications_status_valid",
      sql`${t.status} IN ('NOT_VERIFIED', 'PENDING', 'UNDER_REVIEW', 'VERIFIED', 'REJECTED', 'EXPIRED', 'SUSPENDED')`
    ),
  ]
);

export const verificationReviewHistory = pgTable(
  "verification_review_history",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    subjectType: varchar("subject_type", { length: 50 }).notNull(),
    subjectId: uuid("subject_id").notNull(),
    verificationId: uuid("verification_id"),
    previousStatus: varchar("previous_status", { length: 50 }),
    newStatus: varchar("new_status", { length: 50 }).notNull(),
    decision: varchar("decision", { length: 60 }).notNull(),
    reviewerId: uuid("reviewer_id").references(() => users.id, {
      onDelete: "set null",
    }),
    reviewerEmail: varchar("reviewer_email", { length: 255 }).notNull(),
    reviewComments: text("review_comments"),
    rejectionReason: text("rejection_reason"),
    evidenceSnapshot: jsonb("evidence_snapshot")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("verification_review_history_subject_idx").on(
      t.subjectType,
      t.subjectId
    ),
    index("verification_review_history_verification_id_idx").on(
      t.verificationId
    ),
    index("verification_review_history_created_at_idx").on(t.createdAt),
    check(
      "verification_review_history_subject_type_valid",
      sql`${t.subjectType} IN ('PROVIDER', 'CENTER', 'CAREGIVER', 'DOCUMENT')`
    ),
  ]
);

// ==========================================
// 4. Booking & Capacity Management Tables
// ==========================================

export const children = pgTable(
  "children",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    parentId: uuid("parent_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    firstName: varchar("first_name", { length: 120 }).notNull(),
    dateOfBirth: varchar("date_of_birth", { length: 10 }),
    ageMonths: integer("age_months").notNull(),
    ageGroup: varchar("age_group", { length: 60 }).notNull(),
    ageVerifiedAt: timestamp("age_verified_at", { withTimezone: true }),
    ageVerificationSource: varchar("age_verification_source", { length: 60 }),
    hasMedicalNotes: boolean("has_medical_notes").notNull().default(false),
    emergencyContactPhone: varchar("emergency_contact_phone", { length: 50 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("children_parent_id_idx").on(t.parentId),
    check("children_age_months_bounds", sql`${t.ageMonths} >= 0 AND ${t.ageMonths} <= 240`),
    check(
      "children_age_verif_source_valid",
      sql`${t.ageVerificationSource} IS NULL OR ${t.ageVerificationSource} IN ('GUARDIAN_ATTESTED', 'ADMIN_VERIFIED', 'DOCUMENT_VERIFIED', 'UNVERIFIED')`
    ),
  ]
);

export interface BookingPricingSnapshot {
  policyVersion: number;
  currency: string;
  careType: "HOURLY" | "FULL_DAY" | "OVERNIGHT";
  billableMinutes: number;
  billedUnits: number;
  unitLabel: string;
  unitRate: string;
  subtotal: string;
  minimumCharge: string;
  minimumChargeApplied: boolean;
  totalAmount: string;
  lineItems: Array<{
    code: string;
    label: string;
    quantity: number;
    unitPrice: string;
    amount: string;
  }>;
  quotedAt: string;
}

export const bookings = pgTable(
  "bookings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    bookingReference: varchar("booking_reference", { length: 40 })
      .notNull()
      .unique(),
    parentId: uuid("parent_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    childId: uuid("child_id")
      .notNull()
      .references(() => children.id, { onDelete: "restrict" }),
    providerId: uuid("provider_id")
      .notNull()
      .references(() => providers.id, { onDelete: "restrict" }),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "restrict" }),
    status: bookingStatusEnum("status").notNull().default("REQUESTED"),
    careType: varchar("care_type", { length: 60 })
      .notNull()
      .default("FULL_DAY"),
    ageGroup: varchar("age_group", { length: 60 }),
    startTime: timestamp("start_time", { withTimezone: true }).notNull(),
    endTime: timestamp("end_time", { withTimezone: true }).notNull(),
    totalAmount: numeric("total_amount", { precision: 10, scale: 2 }).notNull(),
    currency: varchar("currency", { length: 10 }),
    pricingSnapshot: jsonb("pricing_snapshot").$type<BookingPricingSnapshot>(),
    paymentStatus: varchar("payment_status", { length: 50 })
      .notNull()
      .default("PENDING"),
    idempotencyKey: varchar("idempotency_key", { length: 128 }),
    hasConflict: boolean("has_conflict").notNull().default(false),
    staffingFlagged: boolean("staffing_flagged").notNull().default(false),
    staffingFlagReason: text("staffing_flag_reason"),
    cancellationReason: text("cancellation_reason"),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    expiredAt: timestamp("expired_at", { withTimezone: true }),
    checkedInAt: timestamp("checked_in_at", { withTimezone: true }),
    checkedOutAt: timestamp("checked_out_at", { withTimezone: true }),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("bookings_reference_idx").on(t.bookingReference),
    uniqueIndex("bookings_idempotency_key_idx").on(t.idempotencyKey),
    index("bookings_center_status_idx").on(t.centerId, t.status),
    index("bookings_center_time_range_idx").on(
      t.centerId,
      t.startTime,
      t.endTime
    ),
    index("bookings_provider_id_idx").on(t.providerId),
    index("bookings_parent_id_idx").on(t.parentId),
    index("bookings_child_id_idx").on(t.childId),
    index("bookings_start_time_idx").on(t.startTime),
    check("bookings_total_amount_nonneg", sql`${t.totalAmount} >= 0`),
    check("bookings_valid_time_range", sql`${t.endTime} > ${t.startTime}`),
    check(
      "bookings_payment_status_valid",
      sql`${t.paymentStatus} IN ('UNPAID', 'PENDING', 'PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED', 'FAILED')`
    ),
  ]
);

export const bookingStatusHistory = pgTable(
  "booking_status_history",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    bookingId: uuid("booking_id")
      .notNull()
      .references(() => bookings.id, { onDelete: "cascade" }),
    fromStatus: bookingStatusEnum("from_status"),
    toStatus: bookingStatusEnum("to_status").notNull(),
    changedBy: uuid("changed_by").references(() => users.id, {
      onDelete: "set null",
    }),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("booking_status_history_booking_id_idx").on(t.bookingId)]
);

export const capacityRules = pgTable(
  "capacity_rules",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "cascade" }),
    ageGroup: varchar("age_group", { length: 60 }).notNull(),
    maxChildren: integer("max_children").notNull(),
    caregiverRatio: varchar("caregiver_ratio", { length: 30 })
      .notNull()
      .default("1:4"),
    staffCount: integer("staff_count"),
    childrenPerStaff: integer("children_per_staff"),
    minAgeMonths: integer("min_age_months"),
    maxAgeMonths: integer("max_age_months"),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("capacity_rules_center_id_idx").on(t.centerId),
    index("capacity_rules_center_age_group_idx").on(t.centerId, t.ageGroup),
    check("capacity_rules_max_children_pos", sql`${t.maxChildren} > 0`),
    check(
      "capacity_rules_staff_count_pos",
      sql`${t.staffCount} IS NULL OR ${t.staffCount} > 0`
    ),
    check(
      "capacity_rules_children_per_staff_pos",
      sql`${t.childrenPerStaff} IS NULL OR ${t.childrenPerStaff} > 0`
    ),
    check(
      "capacity_rules_age_months_valid",
      sql`${t.minAgeMonths} IS NULL OR ${t.maxAgeMonths} IS NULL OR (${t.minAgeMonths} >= 0 AND ${t.maxAgeMonths} >= ${t.minAgeMonths})`
    ),
  ]
);

export const centerAvailabilityRules = pgTable(
  "center_availability_rules",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "cascade" }),
    dayOfWeek: integer("day_of_week").notNull(),
    openTime: varchar("open_time", { length: 5 }).notNull(),
    closeTime: varchar("close_time", { length: 5 }).notNull(),
    isClosed: boolean("is_closed").notNull().default(false),
    supportsOvernight: boolean("supports_overnight").notNull().default(false),
    supportedCareTypes: jsonb("supported_care_types")
      .$type<string[]>()
      .notNull()
      .default([]),
    minDurationMinutes: integer("min_duration_minutes"),
    maxDurationMinutes: integer("max_duration_minutes"),
    fullDayStartTime: varchar("full_day_start_time", { length: 5 }),
    fullDayEndTime: varchar("full_day_end_time", { length: 5 }),
    overnightStartTime: varchar("overnight_start_time", { length: 5 }),
    overnightEndTime: varchar("overnight_end_time", { length: 5 }),
    minAdvanceMinutes: integer("min_advance_minutes").notNull().default(0),
    maxAdvanceDays: integer("max_advance_days"),
    bookingCutoffMinutes: integer("booking_cutoff_minutes").notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("center_avail_rules_center_day_idx").on(t.centerId, t.dayOfWeek),
    index("center_avail_rules_active_idx").on(t.centerId, t.isActive),
    check(
      "center_avail_rules_day_range",
      sql`${t.dayOfWeek} >= 0 AND ${t.dayOfWeek} <= 6`
    ),
    check(
      "center_avail_rules_min_dur_pos",
      sql`${t.minDurationMinutes} IS NULL OR ${t.minDurationMinutes} > 0`
    ),
    check(
      "center_avail_rules_max_dur_valid",
      sql`${t.maxDurationMinutes} IS NULL OR ${t.minDurationMinutes} IS NULL OR ${t.maxDurationMinutes} >= ${t.minDurationMinutes}`
    ),
    check(
      "center_avail_rules_advance_nonneg",
      sql`${t.minAdvanceMinutes} >= 0 AND ${t.bookingCutoffMinutes} >= 0`
    ),
    check(
      "center_avail_rules_max_adv_pos",
      sql`${t.maxAdvanceDays} IS NULL OR ${t.maxAdvanceDays} > 0`
    ),
  ]
);

export const centerAvailabilityExceptions = pgTable(
  "center_availability_exceptions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "cascade" }),
    startTime: timestamp("start_time", { withTimezone: true }).notNull(),
    endTime: timestamp("end_time", { withTimezone: true }).notNull(),
    exceptionType: varchar("exception_type", { length: 50 }).notNull(),
    reason: text("reason").notNull(),
    reducedCapacity: integer("reduced_capacity"),
    specialOpenTime: varchar("special_open_time", { length: 5 }),
    specialCloseTime: varchar("special_close_time", { length: 5 }),
    blocksOvernight: boolean("blocks_overnight").notNull().default(false),
    overrideMetadata: jsonb("override_metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdBy: uuid("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("center_avail_exc_center_range_idx").on(
      t.centerId,
      t.startTime,
      t.endTime
    ),
    index("center_avail_exc_type_idx").on(t.exceptionType),
    check(
      "center_avail_exc_valid_range",
      sql`${t.endTime} > ${t.startTime}`
    ),
    check(
      "center_avail_exc_reduced_cap_nonneg",
      sql`${t.reducedCapacity} IS NULL OR ${t.reducedCapacity} >= 0`
    ),
    check(
      "center_avail_exc_type_valid",
      sql`${t.exceptionType} IN ('CLOSURE', 'BLACKOUT', 'REDUCED_CAPACITY', 'SPECIAL_HOURS', 'STAFFING_SHORTAGE', 'EMERGENCY')`
    ),
  ]
);

export const centerBookingPolicies = pgTable(
  "center_booking_policies",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    centerId: uuid("center_id")
      .notNull()
      .unique()
      .references(() => centers.id, { onDelete: "cascade" }),
    policyVersion: integer("policy_version").notNull().default(1),
    currency: varchar("currency", { length: 10 }).notNull(),
    hourlyRate: numeric("hourly_rate", { precision: 10, scale: 2 }),
    fullDayRate: numeric("full_day_rate", { precision: 10, scale: 2 }),
    overnightRate: numeric("overnight_rate", { precision: 10, scale: 2 }),
    minimumCharge: numeric("minimum_charge", { precision: 10, scale: 2 })
      .notNull()
      .default("0.00"),
    roundingIncrementMinutes: integer("rounding_increment_minutes")
      .notNull()
      .default(15),
    fullDayWindowStart: varchar("full_day_window_start", { length: 5 }),
    fullDayWindowEnd: varchar("full_day_window_end", { length: 5 }),
    overnightWindowStart: varchar("overnight_window_start", { length: 5 }),
    overnightWindowEnd: varchar("overnight_window_end", { length: 5 }),
    checkInEarlyGraceMinutes: integer("check_in_early_grace_minutes")
      .notNull()
      .default(15),
    checkInLateGraceMinutes: integer("check_in_late_grace_minutes")
      .notNull()
      .default(30),
    checkOutGraceMinutes: integer("check_out_grace_minutes")
      .notNull()
      .default(15),
    noShowCutoffMinutes: integer("no_show_cutoff_minutes")
      .notNull()
      .default(60),
    cancellationCutoffMinutes: integer("cancellation_cutoff_minutes")
      .notNull()
      .default(120),
    modificationCutoffMinutes: integer("modification_cutoff_minutes")
      .notNull()
      .default(120),
    holdDurationMinutes: integer("hold_duration_minutes")
      .notNull()
      .default(15),
    overnightSafetyPolicyVerified: boolean("overnight_safety_policy_verified")
      .notNull()
      .default(false),
    staffingAssignmentMode: varchar("staffing_assignment_mode", { length: 40 })
      .notNull()
      .default("ROSTER_RATIO_WITH_OPTIONAL_NAMED"),
    cancellationPolicyText: text("cancellation_policy_text"),
    updatedBy: uuid("updated_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("center_booking_policies_center_idx").on(t.centerId),
    check("center_policy_version_pos", sql`${t.policyVersion} >= 1`),
    check(
      "center_policy_rates_nonneg",
      sql`(${t.hourlyRate} IS NULL OR ${t.hourlyRate} >= 0) AND (${t.fullDayRate} IS NULL OR ${t.fullDayRate} >= 0) AND (${t.overnightRate} IS NULL OR ${t.overnightRate} >= 0) AND ${t.minimumCharge} >= 0`
    ),
    check(
      "center_policy_rounding_pos",
      sql`${t.roundingIncrementMinutes} > 0`
    ),
    check(
      "center_policy_windows_nonneg",
      sql`${t.checkInEarlyGraceMinutes} >= 0 AND ${t.checkInLateGraceMinutes} >= 0 AND ${t.checkOutGraceMinutes} >= 0 AND ${t.noShowCutoffMinutes} >= 0 AND ${t.cancellationCutoffMinutes} >= 0 AND ${t.modificationCutoffMinutes} >= 0 AND ${t.holdDurationMinutes} > 0`
    ),
    check(
      "center_policy_staffing_mode_valid",
      sql`${t.staffingAssignmentMode} IN ('NAMED_SHIFT_REQUIRED', 'ROSTER_RATIO_WITH_OPTIONAL_NAMED')`
    ),
  ]
);

export interface CaregiverShiftBreak {
  start: string;
  end: string;
  reason?: string;
}

export const caregiverShifts = pgTable(
  "caregiver_shifts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    caregiverId: uuid("caregiver_id")
      .notNull()
      .references(() => caregivers.id, { onDelete: "cascade" }),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "cascade" }),
    shiftStart: timestamp("shift_start", { withTimezone: true }).notNull(),
    shiftEnd: timestamp("shift_end", { withTimezone: true }).notNull(),
    status: varchar("status", { length: 40 }).notNull().default("SCHEDULED"),
    supportedAgeGroups: jsonb("supported_age_groups")
      .$type<string[]>()
      .notNull()
      .default([]),
    maxConcurrentChildren: integer("max_concurrent_children").notNull(),
    breaks: jsonb("breaks")
      .$type<CaregiverShiftBreak[]>()
      .notNull()
      .default([]),
    notes: text("notes"),
    createdBy: uuid("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("caregiver_shifts_center_range_idx").on(
      t.centerId,
      t.shiftStart,
      t.shiftEnd
    ),
    index("caregiver_shifts_caregiver_range_idx").on(
      t.caregiverId,
      t.shiftStart,
      t.shiftEnd
    ),
    index("caregiver_shifts_status_idx").on(t.status),
    check("caregiver_shifts_valid_range", sql`${t.shiftEnd} > ${t.shiftStart}`),
    check(
      "caregiver_shifts_max_children_pos",
      sql`${t.maxConcurrentChildren} > 0`
    ),
    check(
      "caregiver_shifts_status_valid",
      sql`${t.status} IN ('SCHEDULED', 'ACTIVE', 'COMPLETED', 'CANCELLED', 'ABSENT')`
    ),
  ]
);

export const caregiverAssignments = pgTable(
  "caregiver_assignments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    bookingId: uuid("booking_id")
      .notNull()
      .references(() => bookings.id, { onDelete: "cascade" }),
    caregiverId: uuid("caregiver_id")
      .notNull()
      .references(() => caregivers.id, { onDelete: "restrict" }),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "cascade" }),
    shiftId: uuid("shift_id").references(() => caregiverShifts.id, {
      onDelete: "set null",
    }),
    ageGroup: varchar("age_group", { length: 60 }).notNull(),
    assignedStart: timestamp("assigned_start", { withTimezone: true }).notNull(),
    assignedEnd: timestamp("assigned_end", { withTimezone: true }).notNull(),
    status: varchar("status", { length: 40 }).notNull().default("ASSIGNED"),
    assignedBy: uuid("assigned_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("caregiver_assign_booking_idx").on(t.bookingId),
    index("caregiver_assign_caregiver_range_idx").on(
      t.caregiverId,
      t.assignedStart,
      t.assignedEnd
    ),
    index("caregiver_assign_center_range_idx").on(
      t.centerId,
      t.assignedStart,
      t.assignedEnd
    ),
    check(
      "caregiver_assign_valid_range",
      sql`${t.assignedEnd} > ${t.assignedStart}`
    ),
    check(
      "caregiver_assign_status_valid",
      sql`${t.status} IN ('ASSIGNED', 'ACTIVE', 'COMPLETED', 'RELEASED', 'REASSIGNMENT_REQUIRED')`
    ),
  ]
);

export const bookingAllocations = pgTable(
  "booking_allocations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    bookingId: uuid("booking_id")
      .notNull()
      .references(() => bookings.id, { onDelete: "cascade" }),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "cascade" }),
    ageGroup: varchar("age_group", { length: 60 }).notNull(),
    allocationStart: timestamp("allocation_start", {
      withTimezone: true,
    }).notNull(),
    allocationEnd: timestamp("allocation_end", {
      withTimezone: true,
    }).notNull(),
    capacityUnits: integer("capacity_units").notNull().default(1),
    status: varchar("status", { length: 40 }).notNull().default("CONFIRMED"),
    holdExpiresAt: timestamp("hold_expires_at", { withTimezone: true }),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    releaseReason: text("release_reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("booking_alloc_center_range_idx").on(
      t.centerId,
      t.allocationStart,
      t.allocationEnd
    ),
    index("booking_alloc_center_age_status_idx").on(
      t.centerId,
      t.ageGroup,
      t.status
    ),
    index("booking_alloc_booking_status_idx").on(t.bookingId, t.status),
    index("booking_alloc_hold_exp_idx").on(t.holdExpiresAt),
    check(
      "booking_alloc_valid_range",
      sql`${t.allocationEnd} > ${t.allocationStart}`
    ),
    check("booking_alloc_units_pos", sql`${t.capacityUnits} > 0`),
    check(
      "booking_alloc_status_valid",
      sql`${t.status} IN ('HELD', 'CONFIRMED', 'CHECKED_IN', 'RELEASED', 'EXPIRED', 'CANCELLED')`
    ),
  ]
);

export const authorizedPickups = pgTable(
  "authorized_pickups",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    childId: uuid("child_id")
      .notNull()
      .references(() => children.id, { onDelete: "restrict" }),
    parentId: uuid("parent_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    centerId: uuid("center_id").references(() => centers.id, {
      onDelete: "cascade",
    }),
    pickupPersonName: varchar("pickup_person_name", { length: 255 }).notNull(),
    relationship: varchar("relationship", { length: 100 }).notNull(),
    contactPhone: varchar("contact_phone", { length: 50 }),
    verificationMethod: varchar("verification_method", { length: 60 })
      .notNull()
      .default("GOVERNMENT_ID"),
    pinHash: varchar("pin_hash", { length: 255 }),
    authorizationStatus: varchar("authorization_status", { length: 40 })
      .notNull()
      .default("PENDING_GUARDIAN"),
    authorizationSource: varchar("authorization_source", { length: 60 })
      .notNull()
      .default("GUARDIAN_CHALLENGE_OTP"),
    guardianChallengeHash: varchar("guardian_challenge_hash", { length: 255 }),
    guardianChallengeExpiresAt: timestamp("guardian_challenge_expires_at", {
      withTimezone: true,
    }),
    challengeVersion: integer("challenge_version").notNull().default(1),
    guardianChallengeAttempts: integer("guardian_challenge_attempts")
      .notNull()
      .default(0),
    guardianChallengeMaxAttempts: integer("guardian_challenge_max_attempts")
      .notNull()
      .default(5),
    guardianChallengeLockedAt: timestamp("guardian_challenge_locked_at", {
      withTimezone: true,
    }),
    guardianChallengeLastSentAt: timestamp("guardian_challenge_last_sent_at", {
      withTimezone: true,
    }),
    guardianOtpDeliveryStatus: varchar("guardian_otp_delivery_status", {
      length: 40,
    })
      .notNull()
      .default("NONE"),
    guardianOtpDeliveryError: text("guardian_otp_delivery_error"),
    guardianConfirmedAt: timestamp("guardian_confirmed_at", {
      withTimezone: true,
    }),
    effectiveFrom: timestamp("effective_from", { withTimezone: true })
      .defaultNow()
      .notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: uuid("revoked_by").references(() => users.id, {
      onDelete: "set null",
    }),
    revokedReason: text("revoked_reason"),
    createdBy: uuid("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    updatedBy: uuid("updated_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("authorized_pickups_child_status_idx").on(
      t.childId,
      t.authorizationStatus
    ),
    index("authorized_pickups_parent_idx").on(t.parentId),
    index("authorized_pickups_center_idx").on(t.centerId),
    check(
      "authorized_pickups_status_valid",
      sql`${t.authorizationStatus} IN ('PENDING_GUARDIAN', 'ACTIVE', 'REVOKED', 'EXPIRED')`
    ),
    check(
      "authorized_pickups_method_valid",
      sql`${t.verificationMethod} IN ('GOVERNMENT_ID', 'GUARDIAN_PIN', 'AUTHORIZED_PICKUP_LIST')`
    ),
    check(
      "authorized_pickups_source_valid",
      sql`${t.authorizationSource} IN ('AUTHENTICATED_GUARDIAN', 'GUARDIAN_CHALLENGE_OTP')`
    ),
    check(
      "authorized_pickups_window_valid",
      sql`${t.expiresAt} IS NULL OR ${t.expiresAt} > ${t.effectiveFrom}`
    ),
    check(
      "authorized_pickups_otp_delivery_valid",
      sql`${t.guardianOtpDeliveryStatus} IN ('NONE', 'PENDING', 'SENT', 'FAILED', 'RETRY_SCHEDULED', 'BLOCKED_UNVERIFIED_EMAIL')`
    ),
    check(
      "authorized_pickups_challenge_counters_valid",
      sql`${t.challengeVersion} >= 1 AND ${t.guardianChallengeAttempts} >= 0 AND ${t.guardianChallengeMaxAttempts} >= 1`
    ),
  ]
);

export const guardianVerificationOutbox = pgTable(
  "guardian_verification_outbox",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    pickupId: uuid("pickup_id")
      .notNull()
      .references(() => authorizedPickups.id, { onDelete: "cascade" }),
    childId: uuid("child_id")
      .notNull()
      .references(() => children.id, { onDelete: "cascade" }),
    guardianUserId: uuid("guardian_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    recipientEmail: varchar("recipient_email", { length: 255 }).notNull(),
    challengeVersion: integer("challenge_version").notNull(),
    deliveryStatus: varchar("delivery_status", { length: 40 })
      .notNull()
      .default("PENDING"),
    attempts: integer("attempts").notNull().default(0),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    lastError: text("last_error"),
    requestedByUserId: uuid("requested_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("guardian_verif_outbox_pickup_ver_idx").on(
      t.pickupId,
      t.challengeVersion
    ),
    index("guardian_verif_outbox_status_idx").on(t.deliveryStatus, t.createdAt),
    index("guardian_verif_outbox_guardian_idx").on(
      t.guardianUserId,
      t.createdAt
    ),
    check(
      "guardian_verif_outbox_status_valid",
      sql`${t.deliveryStatus} IN ('PENDING', 'SENT', 'FAILED', 'SUPERSEDED', 'BLOCKED_UNVERIFIED_EMAIL')`
    ),
    check(
      "guardian_verif_outbox_version_pos",
      sql`${t.challengeVersion} >= 1 AND ${t.attempts} >= 0`
    ),
  ]
);

export const emergencyPickupApprovalRequests = pgTable(
  "emergency_pickup_approval_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    bookingId: uuid("booking_id")
      .notNull()
      .references(() => bookings.id, { onDelete: "cascade" }),
    childId: uuid("child_id")
      .notNull()
      .references(() => children.id, { onDelete: "restrict" }),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "cascade" }),
    requestingAdminId: uuid("requesting_admin_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    pickupPersonName: varchar("pickup_person_name", { length: 255 }).notNull(),
    pickupPersonRelationship: varchar("pickup_person_relationship", {
      length: 100,
    }).notNull(),
    verificationMethod: varchar("verification_method", { length: 80 })
      .notNull()
      .default("GOVERNMENT_ID"),
    identityDocumentVerified: boolean("identity_document_verified")
      .notNull()
      .default(false),
    identityVerificationNotes: text("identity_verification_notes").notNull(),
    reason: text("reason").notNull(),
    requestFingerprint: varchar("request_fingerprint", {
      length: 64,
    }).notNull(),
    status: varchar("status", { length: 40 })
      .notNull()
      .default("PENDING_SECOND_APPROVAL"),
    secondAdminId: uuid("second_admin_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    reviewDecision: varchar("review_decision", { length: 30 }),
    reviewNotes: text("review_notes"),
    secondAdminStepUpVerified: boolean("second_admin_step_up_verified")
      .notNull()
      .default(false),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    consumedByAdminId: uuid("consumed_by_admin_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("emerg_pickup_req_booking_status_idx").on(t.bookingId, t.status),
    index("emerg_pickup_req_center_status_idx").on(
      t.centerId,
      t.status,
      t.expiresAt
    ),
    index("emerg_pickup_req_child_idx").on(t.childId),
    check(
      "emerg_pickup_req_status_valid",
      sql`${t.status} IN ('PENDING_SECOND_APPROVAL', 'APPROVED', 'REJECTED', 'EXPIRED', 'CONSUMED', 'CANCELLED')`
    ),
    check(
      "emerg_pickup_req_decision_valid",
      sql`${t.reviewDecision} IS NULL OR ${t.reviewDecision} IN ('APPROVED', 'REJECTED')`
    ),
    check(
      "emerg_pickup_req_distinct_admins",
      sql`${t.secondAdminId} IS NULL OR ${t.secondAdminId} <> ${t.requestingAdminId}`
    ),
    check(
      "emerg_pickup_req_valid_window",
      sql`${t.expiresAt} > ${t.createdAt}`
    ),
  ]
);

export const bookingOperationIdempotency = pgTable(
  "booking_operation_idempotency",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    actorScope: varchar("actor_scope", { length: 40 })
      .notNull()
      .default("ADMIN"),
    providerId: uuid("provider_id").references(() => providers.id, {
      onDelete: "set null",
    }),
    centerId: uuid("center_id").references(() => centers.id, {
      onDelete: "set null",
    }),
    operation: varchar("operation", { length: 60 }).notNull(),
    targetResourceId: varchar("target_resource_id", { length: 128 }),
    idempotencyKey: varchar("idempotency_key", { length: 128 }).notNull(),
    requestFingerprint: varchar("request_fingerprint", {
      length: 64,
    }).notNull(),
    status: varchar("status", { length: 30 }).notNull().default("COMPLETED"),
    resultResourceId: uuid("result_resource_id"),
    responseStatusCode: integer("response_status_code"),
    responseSnapshot: jsonb("response_snapshot").$type<
      Record<string, unknown>
    >(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("booking_op_idemp_actor_key_idx").on(
      t.actorId,
      t.idempotencyKey
    ),
    index("booking_op_idemp_expires_idx").on(t.expiresAt),
    index("booking_op_idemp_resource_idx").on(t.operation, t.targetResourceId),
    index("booking_op_idemp_provider_center_idx").on(t.providerId, t.centerId),
    check(
      "booking_op_idemp_status_valid",
      sql`${t.status} IN ('IN_PROGRESS', 'COMPLETED', 'FAILED')`
    ),
  ]
);

export const attendanceEvents = pgTable(
  "attendance_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    bookingId: uuid("booking_id")
      .notNull()
      .references(() => bookings.id, { onDelete: "restrict" }),
    childId: uuid("child_id")
      .notNull()
      .references(() => children.id, { onDelete: "restrict" }),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "restrict" }),
    eventType: varchar("event_type", { length: 50 }).notNull(),
    eventTimestamp: timestamp("event_timestamp", {
      withTimezone: true,
    }).notNull(),
    performedBy: uuid("performed_by").references(() => users.id, {
      onDelete: "set null",
    }),
    performedByRole: varchar("performed_by_role", { length: 50 }).notNull(),
    authorizedPickupId: uuid("authorized_pickup_id").references(
      () => authorizedPickups.id,
      { onDelete: "set null" }
    ),
    authorizedGuardianName: varchar("authorized_guardian_name", {
      length: 255,
    }),
    authorizedGuardianRelationship: varchar("authorized_guardian_relationship", {
      length: 100,
    }),
    pickupVerificationMethod: varchar("pickup_verification_method", {
      length: 80,
    }),
    pickupVerified: boolean("pickup_verified").notNull().default(false),
    overrideApprovedBy: uuid("override_approved_by").references(
      () => users.id,
      { onDelete: "set null" }
    ),
    emergencyApprovalRequestId: uuid("emergency_approval_request_id").references(
      () => emergencyPickupApprovalRequests.id,
      { onDelete: "set null" }
    ),
    overrideReason: text("override_reason"),
    notes: text("notes"),
    correctsEventId: uuid("corrects_event_id"),
    correctionMetadata: jsonb("correction_metadata").$type<
      Record<string, unknown>
    >(),
    idempotencyKey: varchar("idempotency_key", { length: 128 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("attendance_events_booking_idx").on(t.bookingId, t.eventTimestamp),
    index("attendance_events_center_idx").on(t.centerId, t.eventTimestamp),
    index("attendance_events_child_idx").on(t.childId),
    uniqueIndex("attendance_events_idempotency_idx").on(t.idempotencyKey),
    uniqueIndex("attendance_events_emerg_req_unique_idx").on(
      t.emergencyApprovalRequestId
    ),
    check(
      "attendance_events_type_valid",
      sql`${t.eventType} IN ('CHECK_IN', 'CHECK_OUT', 'LATE_CHECK_IN', 'LATE_PICKUP', 'NO_SHOW', 'ATTENDANCE_CORRECTION')`
    ),
  ]
);

export const bookingNotificationOutbox = pgTable(
  "booking_notification_outbox",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    bookingId: uuid("booking_id")
      .notNull()
      .references(() => bookings.id, { onDelete: "cascade" }),
    recipientUserId: uuid("recipient_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    recipientEmail: varchar("recipient_email", { length: 255 }),
    eventType: varchar("event_type", { length: 80 }).notNull(),
    channel: varchar("channel", { length: 40 })
      .notNull()
      .default("IN_APP_AND_EMAIL"),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: varchar("status", { length: 30 }).notNull().default("PENDING"),
    inAppStatus: varchar("in_app_status", { length: 30 })
      .notNull()
      .default("PENDING"),
    inAppDeliveredAt: timestamp("in_app_delivered_at", { withTimezone: true }),
    emailStatus: varchar("email_status", { length: 30 })
      .notNull()
      .default("PENDING"),
    attempts: integer("attempts").notNull().default(0),
    emailAttempts: integer("email_attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    claimedByWorkerId: varchar("claimed_by_worker_id", { length: 120 }),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    lastError: text("last_error"),
    idempotencyKey: varchar("idempotency_key", { length: 160 }).notNull(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("booking_notif_outbox_idemp_idx").on(t.idempotencyKey),
    index("booking_notif_outbox_status_idx").on(t.status, t.createdAt),
    index("booking_notif_outbox_claim_idx").on(
      t.status,
      t.nextAttemptAt,
      t.leaseExpiresAt
    ),
    index("booking_notif_outbox_booking_idx").on(t.bookingId),
    check(
      "booking_notif_outbox_status_valid",
      sql`${t.status} IN ('PENDING', 'PROCESSING', 'DELIVERED', 'RETRY_SCHEDULED', 'FAILED', 'PERMANENTLY_FAILED')`
    ),
    check(
      "booking_notif_in_app_status_valid",
      sql`${t.inAppStatus} IN ('PENDING', 'DELIVERED', 'SKIPPED')`
    ),
    check(
      "booking_notif_email_status_valid",
      sql`${t.emailStatus} IN ('PENDING', 'SENT', 'SKIPPED_UNCONFIGURED', 'SKIPPED_NO_RECIPIENT', 'RETRY_SCHEDULED', 'PERMANENTLY_FAILED')`
    ),
    check("booking_notif_max_attempts_pos", sql`${t.maxAttempts} >= 1`),
  ]
);

// ==========================================
// 5. Platform Operations, Incidents & Audit
// ==========================================

export const safetyIncidents = pgTable(
  "safety_incidents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    incidentReference: varchar("incident_reference", { length: 40 })
      .notNull()
      .unique(),
    centerId: uuid("center_id")
      .notNull()
      .references(() => centers.id, { onDelete: "restrict" }),
    bookingId: uuid("booking_id").references(() => bookings.id, {
      onDelete: "set null",
    }),
    reportedByUserId: uuid("reported_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    assignedAdminId: uuid("assigned_admin_id").references(() => users.id, {
      onDelete: "set null",
    }),
    category: varchar("category", { length: 100 }).notNull(),
    severity: incidentSeverityEnum("severity").notNull().default("MEDIUM"),
    status: incidentStatusEnum("status").notNull().default("REPORTED"),
    title: varchar("title", { length: 255 }).notNull(),
    description: text("description").notNull(),
    resolutionOutcome: text("resolution_outcome"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("safety_incidents_ref_idx").on(t.incidentReference),
    index("safety_incidents_status_severity_idx").on(t.status, t.severity),
    index("safety_incidents_center_id_idx").on(t.centerId),
  ]
);

export const incidentActivity = pgTable(
  "incident_activity",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    incidentId: uuid("incident_id")
      .notNull()
      .references(() => safetyIncidents.id, { onDelete: "cascade" }),
    actorId: uuid("actor_id").references(() => users.id, {
      onDelete: "set null",
    }),
    actionType: varchar("action_type", { length: 80 }).notNull(),
    fromStatus: incidentStatusEnum("from_status"),
    toStatus: incidentStatusEnum("to_status"),
    note: text("note").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [index("incident_activity_incident_id_idx").on(t.incidentId)]
);

export const disputes = pgTable(
  "disputes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    disputeReference: varchar("dispute_reference", { length: 40 })
      .notNull()
      .unique(),
    bookingId: uuid("booking_id")
      .notNull()
      .references(() => bookings.id, { onDelete: "cascade" }),
    raisedByUserId: uuid("raised_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    reason: varchar("reason", { length: 255 }).notNull(),
    description: text("description").notNull(),
    status: varchar("status", { length: 50 }).notNull().default("OPEN"),
    resolutionNotes: text("resolution_notes"),
    resolvedByAdminId: uuid("resolved_by_admin_id").references(
      () => users.id,
      { onDelete: "set null" }
    ),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("disputes_booking_id_idx").on(t.bookingId),
    index("disputes_status_idx").on(t.status),
  ]
);

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    recipientUserId: uuid("recipient_user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    sourceOutboxId: uuid("source_outbox_id").references(
      () => bookingNotificationOutbox.id,
      { onDelete: "set null" }
    ),
    audienceRole: varchar("audience_role", { length: 50 })
      .notNull()
      .default("ADMIN"),
    type: varchar("type", { length: 80 }).notNull(),
    title: varchar("title", { length: 255 }).notNull(),
    message: text("message").notNull(),
    entityType: varchar("entity_type", { length: 80 }),
    entityId: uuid("entity_id"),
    isRead: boolean("is_read").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("notifications_recipient_idx").on(t.recipientUserId, t.isRead),
    index("notifications_audience_idx").on(t.audienceRole, t.createdAt),
    uniqueIndex("notifications_source_outbox_unique_idx").on(t.sourceOutboxId),
  ]
);

export const adminAuditLogs = pgTable(
  "admin_audit_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    adminUserId: uuid("admin_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    adminEmail: varchar("admin_email", { length: 255 }).notNull(),
    action: varchar("action", { length: 120 }).notNull(),
    entityType: varchar("entity_type", { length: 80 }).notNull(),
    entityId: varchar("entity_id", { length: 120 }),
    summary: text("summary").notNull(),
    previousState: jsonb("previous_state").$type<Record<string, unknown>>(),
    newState: jsonb("new_state").$type<Record<string, unknown>>(),
    ipAddress: varchar("ip_address", { length: 64 }),
    userAgent: text("user_agent"),
    eventDedupeKey: varchar("event_dedupe_key", { length: 180 }),
    integrityHash: varchar("integrity_hash", { length: 128 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("admin_audit_logs_admin_idx").on(t.adminUserId),
    index("admin_audit_logs_action_idx").on(t.action),
    index("admin_audit_logs_entity_idx").on(t.entityType, t.entityId),
    index("admin_audit_logs_created_at_idx").on(t.createdAt),
    uniqueIndex("admin_audit_logs_event_dedupe_key_unique_idx").on(
      t.eventDedupeKey
    ),
  ]
);

export const securityAuditOutbox = pgTable(
  "security_audit_outbox",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    eventId: varchar("event_id", { length: 120 }).notNull(),
    dedupeKey: varchar("dedupe_key", { length: 180 }).notNull(),
    action: varchar("action", { length: 120 }).notNull(),
    entityType: varchar("entity_type", { length: 80 }).notNull(),
    entityId: varchar("entity_id", { length: 120 }),
    actorUserId: uuid("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    actorEmail: varchar("actor_email", { length: 255 }).notNull(),
    actorType: varchar("actor_type", { length: 32 }).notNull().default("SYSTEM"),
    contextLabel: varchar("context_label", { length: 120 })
      .notNull()
      .default("security_audit"),
    safePayload: jsonb("safe_payload")
      .$type<Record<string, unknown>>()
      .notNull(),
    status: varchar("status", { length: 32 }).notNull().default("PENDING"),
    attemptCount: integer("attempt_count").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    claimedByWorkerId: varchar("claimed_by_worker_id", { length: 120 }),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    lastError: text("last_error"),
    alertedAt: timestamp("alerted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("security_audit_outbox_event_id_unique_idx").on(t.eventId),
    uniqueIndex("security_audit_outbox_dedupe_key_unique_idx").on(t.dedupeKey),
    index("security_audit_outbox_status_next_attempt_idx").on(
      t.status,
      t.nextAttemptAt,
      t.createdAt
    ),
    index("security_audit_outbox_processing_lease_idx").on(
      t.status,
      t.leaseExpiresAt
    ),
    index("security_audit_outbox_actor_idx").on(t.actorUserId, t.createdAt),
    check(
      "security_audit_outbox_status_valid",
      sql`${t.status} IN ('PENDING', 'PROCESSING', 'RETRY_SCHEDULED', 'DELIVERED', 'DEAD_LETTER')`
    ),
    check(
      "security_audit_outbox_actor_type_valid",
      sql`${t.actorType} IN ('ADMIN', 'PROVIDER', 'SYSTEM', 'ANONYMOUS')`
    ),
    check(
      "security_audit_outbox_attempts_non_negative",
      sql`${t.attemptCount} >= 0 AND ${t.maxAttempts} >= 1`
    ),
  ]
);

export const platformSettings = pgTable(
  "platform_settings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    settingKey: varchar("setting_key", { length: 120 }).notNull().unique(),
    settingValue: jsonb("setting_value").$type<unknown>().notNull(),
    category: varchar("category", { length: 80 }).notNull().default("GENERAL"),
    description: text("description"),
    updatedByAdminId: uuid("updated_by_admin_id").references(() => users.id, {
      onDelete: "set null",
    }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex("platform_settings_key_idx").on(t.settingKey),
    index("platform_settings_category_idx").on(t.category),
  ]
);

// ==========================================
// 6. Inferred Types
// ==========================================

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type AdminProfile = typeof adminProfiles.$inferSelect;
export type AdminOtpChallenge = typeof adminOtpChallenges.$inferSelect;
export type AdminSession = typeof adminSessions.$inferSelect;
export type Provider = typeof providers.$inferSelect;
export type ProviderOtpChallenge = typeof providerOtpChallenges.$inferSelect;
export type ProviderSession = typeof providerSessions.$inferSelect;
export type Center = typeof centers.$inferSelect;
export type Caregiver = typeof caregivers.$inferSelect;
export type VerificationDocument = typeof verificationDocuments.$inferSelect;
export type ProviderVerification = typeof providerVerifications.$inferSelect;
export type CenterVerification = typeof centerVerifications.$inferSelect;
export type CaregiverVerification = typeof caregiverVerifications.$inferSelect;
export type VerificationReviewHistoryItem =
  typeof verificationReviewHistory.$inferSelect;
export type Child = typeof children.$inferSelect;
export type Booking = typeof bookings.$inferSelect;
export type BookingStatusHistoryItem = typeof bookingStatusHistory.$inferSelect;
export type CapacityRule = typeof capacityRules.$inferSelect;
export type CenterAvailabilityRule =
  typeof centerAvailabilityRules.$inferSelect;
export type CenterAvailabilityException =
  typeof centerAvailabilityExceptions.$inferSelect;
export type CenterBookingPolicy = typeof centerBookingPolicies.$inferSelect;
export type CaregiverShift = typeof caregiverShifts.$inferSelect;
export type CaregiverAssignment = typeof caregiverAssignments.$inferSelect;
export type BookingAllocation = typeof bookingAllocations.$inferSelect;
export type AuthorizedPickup = typeof authorizedPickups.$inferSelect;
export type GuardianVerificationOutboxItem =
  typeof guardianVerificationOutbox.$inferSelect;
export type EmergencyPickupApprovalRequest =
  typeof emergencyPickupApprovalRequests.$inferSelect;
export type BookingOperationIdempotencyRecord =
  typeof bookingOperationIdempotency.$inferSelect;
export type AttendanceEvent = typeof attendanceEvents.$inferSelect;
export type BookingNotificationOutboxItem =
  typeof bookingNotificationOutbox.$inferSelect;
export type SafetyIncident = typeof safetyIncidents.$inferSelect;
export type IncidentActivityItem = typeof incidentActivity.$inferSelect;
export type Dispute = typeof disputes.$inferSelect;
export type NotificationItem = typeof notifications.$inferSelect;
export type AdminAuditLog = typeof adminAuditLogs.$inferSelect;
export type SecurityAuditOutboxItem = typeof securityAuditOutbox.$inferSelect;
export type PlatformSetting = typeof platformSettings.$inferSelect;
