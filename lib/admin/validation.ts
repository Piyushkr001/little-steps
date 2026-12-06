import { z } from "zod";

export const ADMIN_EMAIL_KEYWORD = "admin";

export function hasAdminEmailKeyword(email: string): boolean {
  return email.trim().toLowerCase().includes(ADMIN_EMAIL_KEYWORD);
}

export const PROVIDER_REQUIRED_CHECKLIST_KEYS = [
  "licenseVerified",
  "organizationDetailsVerified",
] as const;

export const CENTER_REQUIRED_CHECKLIST_KEYS = [
  "operatingLicenseVerified",
  "facilitySafetyVerified",
  "caregiverQualificationVerified",
  "capacityVerified",
  "operatingHoursVerified",
  "ageGroupsVerified",
] as const;

export const CAREGIVER_REQUIRED_CHECKLIST_KEYS = [
  "backgroundScreeningVerified",
  "credentialsVerified",
] as const;

export const requestOtpSchema = z
  .object({
    email: z
      .string()
      .trim()
      .min(5, "Email address is required")
      .email("Please enter a valid email address")
      .transform((v) => v.toLowerCase()),
  })
  .strict();

export const verifyOtpSchema = z
  .object({
    email: z
      .string()
      .trim()
      .email("Please enter a valid email address")
      .transform((v) => v.toLowerCase()),
    otp: z
      .string()
      .trim()
      .regex(/^\d{6}$/, "OTP must be a 6-digit numerical code"),
  })
  .strict();

export const resendOtpSchema = z
  .object({
    email: z
      .string()
      .trim()
      .email("Please enter a valid email address")
      .transform((v) => v.toLowerCase()),
  })
  .strict();

export const updateUserStatusSchema = z
  .object({
    status: z.enum(["ACTIVE", "SUSPENDED", "DISABLED"]),
    reason: z
      .string()
      .trim()
      .min(5, "A reason of at least 5 characters is required for audit logging")
      .max(500),
  })
  .strict();

const providerChecklistSchema = z
  .object({
    licenseVerified: z.boolean(),
    organizationDetailsVerified: z.boolean(),
  })
  .strict();

export const approveVerificationSchema = z
  .object({
    reviewComments: z
      .string()
      .trim()
      .min(3, "Review comments are required when approving a provider")
      .max(1000),
    checklistState: providerChecklistSchema,
    expiresAt: z.string().datetime().optional(),
  })
  .strict();

export const rejectVerificationSchema = z
  .object({
    rejectionReason: z
      .string()
      .trim()
      .min(5, "A detailed rejection reason is required")
      .max(1000),
    reviewComments: z.string().trim().max(1000).optional(),
    suspendProvider: z.boolean().optional(),
  })
  .strict();

export const requestDocumentsSchema = z
  .object({
    requestedDocuments: z
      .array(z.string().trim().min(2))
      .min(1, "Specify at least one required document"),
    reviewComments: z
      .string()
      .trim()
      .min(5, "Explain what additional documentation is required")
      .max(1000),
  })
  .strict();

const centerChecklistSchema = z
  .object({
    operatingLicenseVerified: z.boolean(),
    facilitySafetyVerified: z.boolean(),
    caregiverQualificationVerified: z.boolean(),
    capacityVerified: z.boolean(),
    operatingHoursVerified: z.boolean(),
    ageGroupsVerified: z.boolean(),
  })
  .strict();

export const approveCenterVerificationSchema = z
  .object({
    reviewComments: z
      .string()
      .trim()
      .min(3, "Review comments are required when approving a daycare centre")
      .max(1000),
    checklistState: centerChecklistSchema,
    safetyComplianceNotes: z.string().trim().max(1000).optional(),
    activateListing: z.boolean().optional(),
    expiresAt: z.string().datetime().optional(),
  })
  .strict();

export const rejectCenterVerificationSchema = z
  .object({
    rejectionReason: z
      .string()
      .trim()
      .min(5, "A detailed rejection or suspension reason is required")
      .max(1000),
    reviewComments: z.string().trim().max(1000).optional(),
    suspendCenter: z.boolean().optional(),
  })
  .strict();

export const requestCenterDocumentsSchema = z
  .object({
    requestedDocuments: z
      .array(z.string().trim().min(2))
      .min(1, "Specify at least one required centre document"),
    reviewComments: z
      .string()
      .trim()
      .min(5, "Explain what additional centre documentation is required")
      .max(1000),
  })
  .strict();

const caregiverChecklistSchema = z
  .object({
    backgroundScreeningVerified: z.boolean(),
    credentialsVerified: z.boolean(),
  })
  .strict();

export const approveCaregiverVerificationSchema = z
  .object({
    reviewComments: z
      .string()
      .trim()
      .min(3, "Review comments are required when approving caregiver screening")
      .max(1000),
    checklistState: caregiverChecklistSchema,
    expiresAt: z.string().datetime().optional(),
  })
  .strict();

export const rejectCaregiverVerificationSchema = z
  .object({
    rejectionReason: z
      .string()
      .trim()
      .min(5, "A detailed rejection or suspension reason is required")
      .max(1000),
    reviewComments: z.string().trim().max(1000).optional(),
    suspendCaregiver: z.boolean().optional(),
  })
  .strict();

export const approveVerificationDocumentSchema = z
  .object({
    reviewNotes: z
      .string()
      .trim()
      .min(3, "Review notes are required when verifying a document")
      .max(1000),
    evidenceReviewed: z.literal(true, {
      error: "Administrator must confirm document content was reviewed",
    }),
    reviewedChecksumSha256: z
      .string()
      .trim()
      .regex(/^[0-9a-fA-F]{64}$/, "Valid 64-character SHA-256 checksum required")
      .optional(),
    expiresAt: z.string().datetime().optional(),
  })
  .strict();

export const rejectVerificationDocumentSchema = z
  .object({
    rejectionReason: z
      .string()
      .trim()
      .min(5, "A rejection reason is required when rejecting a document")
      .max(1000),
    reviewNotes: z.string().trim().max(1000).optional(),
    requestReplacement: z.boolean().optional(),
  })
  .strict();

export const uploadVerificationDocumentSchema = z
  .object({
    providerId: z.string().uuid("Valid providerId is required"),
    centerId: z.string().uuid().optional().nullable(),
    caregiverId: z.string().uuid().optional().nullable(),
    documentCategory: z.enum(["PROVIDER", "CENTER", "CAREGIVER"]),
    documentType: z.string().trim().min(2).max(100),
    documentTitle: z.string().trim().min(2).max(255),
    fileName: z.string().trim().min(1).max(255),
    mimeType: z.enum(["application/pdf", "image/png", "image/jpeg"]).optional(),
    fileBase64: z.string().min(4, "File content is required"),
    expiresAt: z.string().datetime().optional().nullable(),
  })
  .strict();

export const updateCenterStatusSchema = z
  .object({
    listingStatus: z.enum(["ACTIVE", "SUSPENDED", "INACTIVE", "PENDING_APPROVAL"]),
    reason: z
      .string()
      .trim()
      .min(5, "A reason of at least 5 characters is required")
      .max(500),
  })
  .strict();

export const ALLOWED_BOOKING_TRANSITIONS: Record<string, string[]> = {
  REQUESTED: ["CONFIRMED", "REJECTED", "CANCELLED", "EXPIRED"],
  CONFIRMED: ["CHECKED_IN", "CANCELLED", "NO_SHOW"],
  CHECKED_IN: ["COMPLETED"],
  REJECTED: [],
  CANCELLED: [],
  COMPLETED: [],
  EXPIRED: [],
  NO_SHOW: [],
};

export const updateBookingStatusSchema = z
  .object({
    status: z.enum([
      "REQUESTED",
      "CONFIRMED",
      "REJECTED",
      "CANCELLED",
      "CHECKED_IN",
      "COMPLETED",
      "EXPIRED",
      "NO_SHOW",
    ]),
    reason: z
      .string()
      .trim()
      .min(5, "A recorded reason is required for booking state transitions")
      .max(500),
  })
  .strict();

export const updateIncidentStatusSchema = z
  .object({
    status: z.enum([
      "REPORTED",
      "UNDER_REVIEW",
      "INVESTIGATING",
      "RESOLVED",
      "CLOSED",
    ]),
    assignedAdminId: z.string().uuid().optional().nullable(),
    resolutionOutcome: z.string().trim().max(1000).optional(),
    note: z
      .string()
      .trim()
      .min(3, "An activity note is required when updating incident status")
      .max(1000),
  })
  .strict();

export const addIncidentNoteSchema = z
  .object({
    note: z
      .string()
      .trim()
      .min(3, "Investigation note must be at least 3 characters")
      .max(2000),
    assignedAdminId: z.string().uuid().optional(),
  })
  .strict();

export const updatePlatformSettingsSchema = z
  .object({
    settings: z
      .array(
        z
          .object({
            settingKey: z.string().trim().min(2).max(120),
            settingValue: z.unknown(),
            category: z
              .enum([
                "GENERAL",
                "SECURITY",
                "VERIFICATION",
                "BOOKINGS",
                "NOTIFICATIONS",
              ])
              .optional(),
            description: z.string().trim().max(500).optional(),
          })
          .strict()
      )
      .min(1, "At least one setting update is required"),
  })
  .strict();

// ==========================================
// Phase 3: Availability, Booking, Scheduling & Attendance Schemas
// ==========================================

const hhmmRegex = /^([01]\d|2[0-3]):[0-5]\d$/;

export const careTypeSchema = z.enum(["HOURLY", "FULL_DAY", "OVERNIGHT"]);

export const availabilityQuerySchema = z
  .object({
    startTime: z.string().datetime("Valid ISO startTime is required"),
    endTime: z.string().datetime("Valid ISO endTime is required"),
    careType: careTypeSchema,
    ageGroup: z.string().trim().min(2).max(60),
    childId: z.string().uuid().optional(),
    childrenCount: z.coerce.number().int().min(1).max(20).optional().default(1),
    requiredCertifications: z.array(z.string().trim().min(1).max(80)).optional(),
  })
  .strict();

export const createBookingSchema = z
  .object({
    parentId: z.string().uuid("Valid parentId is required"),
    childId: z.string().uuid("Valid childId is required"),
    centerId: z.string().uuid("Valid centerId is required"),
    careType: careTypeSchema,
    startTime: z.string().datetime("Valid ISO startTime is required"),
    endTime: z.string().datetime("Valid ISO endTime is required"),
    notes: z.string().trim().max(1000).optional(),
    idempotencyKey: z.string().trim().min(4).max(128).optional(),
    createTemporaryHold: z.boolean().optional(),
    confirmImmediately: z.boolean().optional(),
    caregiverIds: z.array(z.string().uuid()).max(5).optional(),
  })
  .strict();

export const confirmBookingSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(3, "Confirmation reason is required")
      .max(500)
      .optional(),
    caregiverIds: z.array(z.string().uuid()).max(5).optional(),
    idempotencyKey: z.string().trim().min(4).max(128).optional(),
  })
  .strict();

export const rejectBookingSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(5, "A detailed rejection reason is required")
      .max(500),
    idempotencyKey: z.string().trim().min(4).max(128).optional(),
  })
  .strict();

export const cancelBookingSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(5, "A cancellation reason is required")
      .max(500),
    bypassCutoff: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(4).max(128).optional(),
  })
  .strict();

export const rescheduleBookingSchema = z
  .object({
    newStartTime: z.string().datetime("Valid ISO newStartTime is required"),
    newEndTime: z.string().datetime("Valid ISO newEndTime is required"),
    newCareType: careTypeSchema.optional(),
    reason: z
      .string()
      .trim()
      .min(5, "A rescheduling reason is required")
      .max(500),
    caregiverIds: z.array(z.string().uuid()).max(5).optional(),
    bypassCutoff: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(4).max(128).optional(),
  })
  .strict();

const caregiverShiftBreakSchema = z
  .object({
    start: z.string().datetime("Valid ISO break start timestamp required"),
    end: z.string().datetime("Valid ISO break end timestamp required"),
    reason: z.string().trim().max(200).optional(),
  })
  .strict();

export const createCaregiverShiftSchema = z
  .object({
    centerId: z.string().uuid().optional(),
    shiftStart: z.string().datetime("Valid ISO shiftStart is required"),
    shiftEnd: z.string().datetime("Valid ISO shiftEnd is required"),
    supportedAgeGroups: z
      .array(z.string().trim().min(2).max(60))
      .min(1, "Specify at least one supported age group"),
    maxConcurrentChildren: z.number().int().min(1).max(30),
    breaks: z.array(caregiverShiftBreakSchema).optional().default([]),
    notes: z.string().trim().max(500).optional(),
  })
  .strict();

export const updateCaregiverShiftSchema = z
  .object({
    shiftStart: z.string().datetime().optional(),
    shiftEnd: z.string().datetime().optional(),
    status: z
      .enum(["SCHEDULED", "ACTIVE", "COMPLETED", "CANCELLED", "ABSENT"])
      .optional(),
    supportedAgeGroups: z.array(z.string().trim().min(2).max(60)).min(1).optional(),
    maxConcurrentChildren: z.number().int().min(1).max(30).optional(),
    breaks: z.array(caregiverShiftBreakSchema).optional(),
    notes: z.string().trim().max(500).optional(),
    reason: z.string().trim().min(3).max(500).optional(),
  })
  .strict();

export const assignCaregiverSchema = z
  .object({
    caregiverId: z.string().uuid("Valid caregiverId is required"),
    shiftId: z.string().uuid().optional(),
    reason: z.string().trim().min(3).max(500).optional(),
  })
  .strict();

export const upsertCapacityRulesSchema = z
  .object({
    rules: z
      .array(
        z
          .object({
            ageGroup: z.string().trim().min(2).max(60),
            maxChildren: z.number().int().min(1).max(500),
            caregiverRatio: z
              .string()
              .trim()
              .regex(/^[1-9]\d*:[1-9]\d*$/, "Caregiver ratio must use N:M format (e.g. 1:4)"),
            staffCount: z.number().int().min(1).max(20).optional(),
            childrenPerStaff: z.number().int().min(1).max(50).optional(),
            minAgeMonths: z.number().int().min(0).max(240).optional().nullable(),
            maxAgeMonths: z.number().int().min(0).max(240).optional().nullable(),
            isActive: z.boolean().optional().default(true),
          })
          .strict()
      )
      .min(1, "At least one capacity rule is required"),
    reason: z.string().trim().min(5, "Audit reason required for capacity rule updates").max(500),
  })
  .strict();

export const upsertAvailabilityRulesSchema = z
  .object({
    timezone: z.string().trim().min(3).max(100).optional(),
    overnightEnabled: z.boolean().optional(),
    rules: z
      .array(
        z
          .object({
            dayOfWeek: z.number().int().min(0).max(6),
            openTime: z.string().regex(hhmmRegex, "openTime must be HH:MM"),
            closeTime: z.string().regex(hhmmRegex, "closeTime must be HH:MM"),
            isClosed: z.boolean().optional().default(false),
            supportsOvernight: z.boolean().optional().default(false),
            supportedCareTypes: z.array(careTypeSchema).min(1),
            minDurationMinutes: z.number().int().min(15).max(1440).optional().nullable(),
            maxDurationMinutes: z.number().int().min(15).max(10080).optional().nullable(),
            fullDayStartTime: z.string().regex(hhmmRegex).optional().nullable(),
            fullDayEndTime: z.string().regex(hhmmRegex).optional().nullable(),
            overnightStartTime: z.string().regex(hhmmRegex).optional().nullable(),
            overnightEndTime: z.string().regex(hhmmRegex).optional().nullable(),
            minAdvanceMinutes: z.number().int().min(0).max(525600).optional().default(0),
            maxAdvanceDays: z.number().int().min(1).max(365).optional().nullable(),
            bookingCutoffMinutes: z.number().int().min(0).max(43200).optional().default(0),
            isActive: z.boolean().optional().default(true),
          })
          .strict()
      )
      .min(1),
    reason: z.string().trim().min(5).max(500),
  })
  .strict();

export const createAvailabilityExceptionSchema = z
  .object({
    startTime: z.string().datetime("Valid ISO startTime is required"),
    endTime: z.string().datetime("Valid ISO endTime is required"),
    exceptionType: z.enum([
      "CLOSURE",
      "BLACKOUT",
      "REDUCED_CAPACITY",
      "SPECIAL_HOURS",
      "STAFFING_SHORTAGE",
      "EMERGENCY",
    ]),
    reason: z.string().trim().min(5, "A clear operational reason is required").max(500),
    reducedCapacity: z.number().int().min(0).max(500).optional().nullable(),
    specialOpenTime: z.string().regex(hhmmRegex).optional().nullable(),
    specialCloseTime: z.string().regex(hhmmRegex).optional().nullable(),
    blocksOvernight: z.boolean().optional().default(false),
    overrideMetadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const upsertBookingPolicySchema = z
  .object({
    currency: z
      .string()
      .trim()
      .regex(/^[A-Z]{3}$/, "Currency must be a 3-letter ISO-4217 code"),
    hourlyRate: z
      .string()
      .trim()
      .regex(/^\d+(\.\d{1,2})?$/, "Invalid hourlyRate decimal format")
      .optional()
      .nullable(),
    fullDayRate: z
      .string()
      .trim()
      .regex(/^\d+(\.\d{1,2})?$/, "Invalid fullDayRate decimal format")
      .optional()
      .nullable(),
    overnightRate: z
      .string()
      .trim()
      .regex(/^\d+(\.\d{1,2})?$/, "Invalid overnightRate decimal format")
      .optional()
      .nullable(),
    minimumCharge: z
      .string()
      .trim()
      .regex(/^\d+(\.\d{1,2})?$/, "Invalid minimumCharge decimal format")
      .optional()
      .default("0.00"),
    roundingIncrementMinutes: z.number().int().min(1).max(240).optional().default(15),
    fullDayWindowStart: z.string().regex(hhmmRegex).optional().nullable(),
    fullDayWindowEnd: z.string().regex(hhmmRegex).optional().nullable(),
    overnightWindowStart: z.string().regex(hhmmRegex).optional().nullable(),
    overnightWindowEnd: z.string().regex(hhmmRegex).optional().nullable(),
    checkInEarlyGraceMinutes: z.number().int().min(0).max(240).optional().default(15),
    checkInLateGraceMinutes: z.number().int().min(0).max(240).optional().default(30),
    checkOutGraceMinutes: z.number().int().min(0).max(240).optional().default(15),
    noShowCutoffMinutes: z.number().int().min(0).max(720).optional().default(60),
    cancellationCutoffMinutes: z.number().int().min(0).max(43200).optional().default(120),
    modificationCutoffMinutes: z.number().int().min(0).max(43200).optional().default(120),
    holdDurationMinutes: z.number().int().min(1).max(120).optional().default(15),
    staffingAssignmentMode: z
      .enum(["NAMED_SHIFT_REQUIRED", "ROSTER_RATIO_WITH_OPTIONAL_NAMED"])
      .optional(),
    overnightSafetyPolicyVerified: z.boolean().optional().default(false),
    cancellationPolicyText: z.string().trim().max(2000).optional().nullable(),
    reason: z.string().trim().min(5).max(500),
  })
  .strict();

export const checkInChildSchema = z
  .object({
    centerId: z.string().uuid().optional(),
    childId: z.string().uuid().optional(),
    actualTimestamp: z.string().datetime().optional(),
    authorizedGuardianName: z.string().trim().min(2).max(255),
    authorizedGuardianRelationship: z.string().trim().min(2).max(100),
    notes: z.string().trim().max(1000).optional(),
    idempotencyKey: z.string().trim().min(4).max(128).optional(),
  })
  .strict();

export const emergencyPickupOverrideSchema = z
  .object({
    emergencyRequestId: z
      .string()
      .uuid("Valid approved emergencyRequestId is required")
      .optional(),
    reason: z
      .string()
      .trim()
      .min(15, "Emergency override reason must be at least 15 characters")
      .max(1000)
      .optional(),
    secondApproverAdminId: z
      .string()
      .uuid("Valid secondApproverAdminId is required")
      .optional(),
    identityDocumentVerified: z.boolean().optional(),
    identityVerificationNotes: z
      .string()
      .trim()
      .min(5, "Identity verification notes are required")
      .max(1000)
      .optional(),
  })
  .strict();

export const checkOutChildSchema = z
  .object({
    centerId: z.string().uuid().optional(),
    childId: z.string().uuid().optional(),
    actualTimestamp: z.string().datetime().optional(),
    authorizedGuardianName: z.string().trim().min(2).max(255),
    authorizedGuardianRelationship: z.string().trim().min(2).max(100),
    pickupVerificationMethod: z.enum([
      "GOVERNMENT_ID",
      "GUARDIAN_PIN",
      "AUTHORIZED_PICKUP_LIST",
      "ADMIN_VERIFIED_OVERRIDE",
    ]),
    pickupVerified: z.boolean(),
    authorizedPickupId: z.string().uuid().optional().nullable(),
    guardianPin: z.string().trim().min(4).max(16).optional(),
    emergencyOverride: emergencyPickupOverrideSchema.optional(),
    notes: z.string().trim().max(1000).optional(),
    idempotencyKey: z.string().trim().min(4).max(128).optional(),
  })
  .strict();

export const attendanceCorrectionSchema = z
  .object({
    correctsEventId: z.string().uuid().optional().nullable(),
    correctedEventType: z.enum([
      "CHECK_IN",
      "CHECK_OUT",
      "LATE_CHECK_IN",
      "LATE_PICKUP",
      "NO_SHOW",
    ]),
    correctedTimestamp: z.string().datetime("Valid ISO correctedTimestamp is required"),
    reason: z
      .string()
      .trim()
      .min(5, "A detailed audit reason is required for attendance corrections")
      .max(1000),
    authorizedGuardianName: z.string().trim().max(255).optional(),
    notes: z.string().trim().max(1000).optional(),
    idempotencyKey: z.string().trim().min(4).max(128).optional(),
  })
  .strict();

// ==========================================
// Phase 3.1: Child Age Eligibility, Pickup Authorization, Outbox & Reconciliation Schemas
// ==========================================

export const updateChildAgeVerificationSchema = z
  .object({
    dateOfBirth: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "dateOfBirth must use YYYY-MM-DD format")
      .optional()
      .nullable(),
    ageMonths: z.number().int().min(0).max(240).optional(),
    ageGroup: z.string().trim().min(2).max(60).optional(),
    verificationSource: z
      .enum(["DOCUMENT_VERIFIED", "ADMIN_VERIFIED", "GUARDIAN_ATTESTED"])
      .optional(),
    ageVerificationSource: z
      .enum([
        "DOCUMENT_VERIFIED",
        "ADMIN_VERIFIED",
        "GUARDIAN_ATTESTED",
        "PARENT_DECLARED",
      ])
      .optional(),
    reason: z
      .string()
      .trim()
      .min(5, "A verification audit reason of at least 5 characters is required")
      .max(500),
  })
  .strict();

export const createAuthorizedPickupSchema = z
  .object({
    centerId: z.string().uuid().optional().nullable(),
    pickupPersonName: z.string().trim().min(2).max(255).optional(),
    fullName: z.string().trim().min(2).max(255).optional(),
    relationship: z.string().trim().min(2).max(100),
    contactPhone: z.string().trim().min(7).max(40).optional().nullable(),
    phone: z.string().trim().min(7).max(40).optional().nullable(),
    verificationMethod: z
      .enum(["GOVERNMENT_ID", "GUARDIAN_PIN", "AUTHORIZED_PICKUP_LIST"])
      .optional(),
    guardianPin: z
      .string()
      .trim()
      .regex(/^\d{4,8}$/, "Guardian PIN must be 4 to 8 digits")
      .optional()
      .nullable(),
    effectiveFrom: z.string().datetime().optional(),
    expiresAt: z.string().datetime().optional().nullable(),
  })
  .strict()
  .refine((v) => Boolean(v.pickupPersonName || v.fullName), {
    message: "pickupPersonName is required",
    path: ["pickupPersonName"],
  });

export const confirmGuardianPickupSchema = z
  .object({
    guardianVerificationCode: z
      .string()
      .trim()
      .regex(/^\d{6}$/, "Guardian verification code must be 6 digits"),
    guardianConfirmationToken: z
      .string()
      .trim()
      .min(20, "Valid guardian confirmation token is required")
      .max(2048)
      .optional(),
  })
  .strict();

export const resendGuardianPickupChallengeSchema = z.object({}).strict();

export const guardianPublicConfirmSchema = z
  .object({
    token: z.string().trim().min(20, "Verification link token is required").max(2048),
    otpCode: z
      .string()
      .trim()
      .regex(/^\d{6}$/, "Guardian verification code must be 6 digits"),
  })
  .strict();

export const guardianPublicResendSchema = z
  .object({
    token: z.string().trim().min(20, "Verification link token is required").max(2048),
  })
  .strict();

export const createEmergencyPickupRequestSchema = z
  .object({
    centerId: z.string().uuid().optional(),
    childId: z.string().uuid().optional(),
    pickupPersonName: z.string().trim().min(2).max(255),
    pickupPersonRelationship: z.string().trim().min(2).max(100),
    verificationMethod: z
      .string()
      .trim()
      .min(2)
      .max(80)
      .optional()
      .default("GOVERNMENT_ID"),
    identityDocumentVerified: z.boolean(),
    identityVerificationNotes: z
      .string()
      .trim()
      .min(5, "Physical identity verification notes must be at least 5 characters")
      .max(1000),
    reason: z
      .string()
      .trim()
      .min(15, "Emergency pickup reason must be at least 15 characters")
      .max(1000),
    expiresInMinutes: z.number().int().min(5).max(120).optional(),
  })
  .strict();

export const reviewEmergencyPickupRequestSchema = z
  .object({
    decision: z.enum(["APPROVED", "REJECTED"]),
    reviewNotes: z
      .string()
      .trim()
      .min(5, "Review notes of at least 5 characters are required")
      .max(1000),
    stepUpOtp: z
      .string()
      .trim()
      .regex(/^\d{6}$/, "Step-up OTP must be 6 digits")
      .optional(),
  })
  .strict();

export const runMaintenanceCycleSchema = z
  .object({
    outboxBatchSize: z.number().int().min(1).max(100).optional(),
    holdBatchSize: z.number().int().min(1).max(500).optional(),
  })
  .strict();

export const revokeAuthorizedPickupSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(5, "Revocation reason of at least 5 characters is required")
      .max(500),
  })
  .strict();

export const processOutboxBatchSchema = z
  .object({
    batchSize: z.number().int().min(1).max(100).optional(),
    workerId: z.string().trim().min(3).max(120).optional(),
  })
  .strict();

export const retryOutboxItemSchema = z
  .object({
    reason: z.string().trim().min(3).max(500).optional(),
  })
  .strict();

export const cleanupExpiredHoldsSchema = z
  .object({
    centerId: z.string().uuid().optional(),
    batchSize: z.number().int().min(1).max(1000).optional(),
    batchLimit: z.number().int().min(1).max(1000).optional(),
    dryRun: z.boolean().optional(),
  })
  .strict();

export const executeBookingReconciliationSchema = z
  .object({
    dryRun: z.boolean().optional().default(true),
    confirmOperatorAuthorization: z.boolean().optional().default(false),
    reason: z
      .string()
      .trim()
      .min(5, "Operator reconciliation reason is required")
      .max(500),
  })
  .strict();

export const adminCreateProviderSchema = z
  .object({
    ownerName: z
      .string()
      .trim()
      .min(2, "Owner full name must be at least 2 characters.")
      .max(255),
    email: z
      .string()
      .trim()
      .email("Please enter a valid email address (e.g. yourname@gmail.com).")
      .max(255),
    contactEmail: z
      .union([
        z.literal(""),
        z
          .string()
          .trim()
          .email("Contact email must be a valid email address.")
          .max(255),
      ])
      .optional(),
    contactPhone: z
      .string()
      .trim()
      .min(5, "Contact phone must be at least 5 characters.")
      .max(50),
    organizationName: z
      .string()
      .trim()
      .min(2, "Organization name must be at least 2 characters.")
      .max(255),
    registrationNumber: z
      .string()
      .trim()
      .min(3, "Registration or license number must be at least 3 characters.")
      .max(100),
    taxId: z.string().trim().max(100).optional().nullable(),
    website: z
      .union([
        z.literal(""),
        z
          .string()
          .trim()
          .url("Website must be a valid http:// or https:// URL.")
          .max(255),
      ])
      .optional()
      .nullable(),
    address: z
      .string()
      .trim()
      .min(5, "Street address must be at least 5 characters.")
      .max(500),
    city: z.string().trim().min(2, "City is required.").max(120),
    state: z.string().trim().min(2, "State/Province is required.").max(120),
    postalCode: z.string().trim().min(3, "Postal code is required.").max(30),
    yearsInOperation: z.number().int().min(0).max(200).optional().default(1),
    subscriptionTier: z
      .enum(["STANDARD", "PRO_CARE", "ENTERPRISE_24X7"])
      .optional()
      .default("STANDARD"),
    initialVerificationStatus: z
      .enum(["PENDING", "APPROVED"])
      .optional()
      .default("PENDING"),
    approvalReason: z.string().trim().max(500).optional(),
    isPublished: z.boolean().optional().default(false),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (
      val.initialVerificationStatus === "APPROVED" &&
      (!val.approvalReason || val.approvalReason.trim().length < 5)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["approvalReason"],
        message:
          "An audit reason of at least 5 characters is required when provisioning a provider as APPROVED.",
      });
    }
  });
