import { z } from "zod";
import {
  assignCaregiverSchema,
  createAvailabilityExceptionSchema,
  createCaregiverShiftSchema,
  updateCaregiverShiftSchema,
  upsertAvailabilityRulesSchema,
  upsertBookingPolicySchema,
} from "../admin/validation";

const uuidSchema = z.string().uuid("Invalid identifier format.");

export const providerRequestOtpSchema = z.object({
  email: z
    .string()
    .trim()
    .email("Please enter a valid provider email address.")
    .max(255),
});

export const providerVerifyOtpSchema = z.object({
  email: z
    .string()
    .trim()
    .email("Please enter a valid provider email address.")
    .max(255),
  otp: z
    .string()
    .trim()
    .regex(/^\d{6}$/, "Verification code must be a 6-digit number."),
});

export const providerRegisterSchema = z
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
  })
  .strict();

export const providerUpdateProfileSchema = z.object({
  contactEmail: z
    .string()
    .trim()
    .email("Contact email must be a valid email address.")
    .max(255)
    .optional(),
  contactPhone: z.string().trim().min(5).max(50).optional(),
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
  address: z.string().trim().min(5).max(500).optional(),
  city: z.string().trim().min(2).max(120).optional(),
  state: z.string().trim().min(2).max(120).optional(),
  postalCode: z.string().trim().min(3).max(30).optional(),
  yearsInOperation: z.number().int().min(0).max(200).optional(),
});

const dayScheduleSchema = z.object({
  open: z.string().regex(/^\d{2}:\d{2}$/, "Time must use HH:MM format."),
  close: z.string().regex(/^\d{2}:\d{2}$/, "Time must use HH:MM format."),
  is24Hours: z.boolean().optional(),
  closed: z.boolean().optional(),
});

export const providerUpdateCenterSchema = z.object({
  description: z.string().trim().max(2000).optional().nullable(),
  phone: z.string().trim().min(5).max(50).optional(),
  email: z.string().trim().email().max(255).optional(),
  operatingHours: z.record(z.string(), dayScheduleSchema).optional(),
  timezone: z.string().trim().min(3).max(100).optional(),
  is24x7: z.boolean().optional(),
  overnightEnabled: z.boolean().optional(),
  hourlyRate: z
    .union([z.number().nonnegative(), z.string().regex(/^\d+(?:\.\d{1,2})?$/)])
    .optional(),
  dailyRate: z
    .union([z.number().nonnegative(), z.string().regex(/^\d+(?:\.\d{1,2})?$/)])
    .optional(),
});

export const providerCreateCaregiverSchema = z.object({
  centerId: uuidSchema,
  fullName: z.string().trim().min(2).max(255),
  email: z.string().trim().email().max(255),
  phone: z.string().trim().min(5).max(50).optional().nullable(),
  roleTitle: z.string().trim().min(2).max(120).default("Caregiver"),
  certifications: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
  yearsExperience: z.number().int().min(0).max(60).default(1),
});

export const providerUpdateCaregiverSchema = z.object({
  fullName: z.string().trim().min(2).max(255).optional(),
  phone: z.string().trim().min(5).max(50).optional().nullable(),
  roleTitle: z.string().trim().min(2).max(120).optional(),
  certifications: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  yearsExperience: z.number().int().min(0).max(60).optional(),
  isActive: z.boolean().optional(),
});

export const providerConfirmBookingSchema = z.object({
  caregiverIds: z.array(uuidSchema).max(5).optional(),
  notes: z.string().trim().max(1000).optional(),
});

export const providerRejectBookingSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(5, "Rejection reason must be at least 5 characters.")
    .max(1000),
});

export const providerCancelBookingSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(5, "Cancellation reason must be at least 5 characters.")
    .max(1000),
});

export const providerRescheduleBookingSchema = z
  .object({
    newStartTime: z.string().datetime({ offset: true }),
    newEndTime: z.string().datetime({ offset: true }),
    newCareType: z.enum(["HOURLY", "FULL_DAY", "OVERNIGHT"]).optional(),
    caregiverIds: z.array(uuidSchema).max(5).optional(),
    reason: z
      .string()
      .trim()
      .min(5, "Reschedule reason must be at least 5 characters.")
      .max(1000),
  })
  .refine(
    (val) => new Date(val.newEndTime).getTime() > new Date(val.newStartTime).getTime(),
    {
      message: "newEndTime must be strictly after newStartTime.",
      path: ["newEndTime"],
    }
  );

export const providerCheckInSchema = z.object({
  centerId: uuidSchema.optional(),
  childId: uuidSchema.optional(),
  actualTimestamp: z.string().datetime({ offset: true }).optional(),
  authorizedGuardianName: z.string().trim().min(2).max(255),
  authorizedGuardianRelationship: z.string().trim().min(2).max(100),
  notes: z.string().trim().max(1000).optional(),
});

/**
 * Provider checkout strictly permits guardian-verified release methods ONLY.
 * Emergency two-administrator overrides (`ADMIN_VERIFIED_OVERRIDE`) are prohibited
 * in the Provider Portal and must go through the Admin Safeguarding Portal.
 */
export const providerCheckOutSchema = z.object({
  centerId: uuidSchema.optional(),
  childId: uuidSchema.optional(),
  actualTimestamp: z.string().datetime({ offset: true }).optional(),
  authorizedGuardianName: z.string().trim().min(2).max(255),
  authorizedGuardianRelationship: z.string().trim().min(2).max(100),
  pickupVerificationMethod: z.enum([
    "GOVERNMENT_ID",
    "GUARDIAN_PIN",
    "AUTHORIZED_PICKUP_LIST",
  ]),
  pickupVerified: z.literal(true),
  authorizedPickupId: uuidSchema.optional().nullable(),
  guardianPin: z.string().trim().min(4).max(32).optional().nullable(),
  notes: z.string().trim().max(1000).optional(),
});

export const providerAvailabilityRulesSchema = upsertAvailabilityRulesSchema.extend({
  reason: z
    .string()
    .trim()
    .min(5)
    .max(500)
    .optional()
    .default("Provider updated centre weekly operating rules"),
});
export const providerAvailabilityExceptionSchema =
  createAvailabilityExceptionSchema.refine(
    (val) => new Date(val.endTime).getTime() > new Date(val.startTime).getTime(),
    {
      message: "endTime must be strictly after startTime.",
      path: ["endTime"],
    }
  );
export const providerBookingPolicySchema = upsertBookingPolicySchema
  .omit({ overnightSafetyPolicyVerified: true })
  .extend({
    reason: z
      .string()
      .trim()
      .min(5)
      .max(500)
      .optional()
      .default("Provider updated centre booking policy"),
  });
export const providerCreateShiftSchema = createCaregiverShiftSchema
  .extend({
    caregiverId: uuidSchema,
  })
  .refine(
    (val) => new Date(val.shiftEnd).getTime() > new Date(val.shiftStart).getTime(),
    {
      message: "shiftEnd must be strictly after shiftStart.",
      path: ["shiftEnd"],
    }
  );
export const providerUpdateShiftSchema = updateCaregiverShiftSchema.refine(
  (val) =>
    !val.shiftStart ||
    !val.shiftEnd ||
    new Date(val.shiftEnd).getTime() > new Date(val.shiftStart).getTime(),
  {
    message: "shiftEnd must be strictly after shiftStart.",
    path: ["shiftEnd"],
  }
);
export const providerCancelShiftSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(5, "Shift cancellation reason must be at least 5 characters.")
      .max(500),
  })
  .strict();
export const providerAssignCaregiverSchema = assignCaregiverSchema;

// ============================================================================
// Runtime Query-Parameter Validation Schemas (Phase 4.1)
// ============================================================================

const strictPositiveIntQuery = (min: number, max: number, label: string) =>
  z
    .string()
    .trim()
    .regex(/^\d+$/, `${label} must be a positive whole integer.`)
    .transform((v) => Number.parseInt(v, 10))
    .refine((n) => Number.isSafeInteger(n) && n >= min && n <= max, {
      message: `${label} must be an integer between ${min} and ${max}.`,
    });

const strictBooleanQuery = (label: string) =>
  z
    .enum(["true", "false"], {
      message: `${label} must be 'true' or 'false'.`,
    })
    .transform((v) => v === "true");

const isoDateTimeQuery = (label: string) =>
  z
    .string()
    .trim()
    .datetime({
      offset: true,
      message: `${label} must be a valid ISO-8601 timestamp with timezone offset (e.g. Z).`,
    });

export const providerDashboardQuerySchema = z
  .object({
    windowStart: isoDateTimeQuery("windowStart").optional(),
    windowEnd: isoDateTimeQuery("windowEnd").optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if ((val.windowStart && !val.windowEnd) || (!val.windowStart && val.windowEnd)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["windowEnd"],
        message: "Both windowStart and windowEnd must be provided together.",
      });
      return;
    }
    if (val.windowStart && val.windowEnd) {
      const startMs = new Date(val.windowStart).getTime();
      const endMs = new Date(val.windowEnd).getTime();
      if (endMs <= startMs) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["windowEnd"],
          message: "windowEnd must be strictly after windowStart.",
        });
      } else if (endMs - startMs > 14 * 24 * 60 * 60_000) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["windowEnd"],
          message: "Dashboard availability window cannot exceed 14 days.",
        });
      }
    }
  });

export const providerAvailabilityPreviewQuerySchema = z
  .object({
    startTime: isoDateTimeQuery("startTime"),
    endTime: isoDateTimeQuery("endTime"),
    careType: z
      .enum(["HOURLY", "FULL_DAY", "OVERNIGHT"], {
        message: "careType must be HOURLY, FULL_DAY, or OVERNIGHT.",
      })
      .optional()
      .default("HOURLY"),
    ageGroup: z
      .string()
      .trim()
      .min(2, "ageGroup is required (min 2 characters).")
      .max(60, "ageGroup cannot exceed 60 characters."),
    childrenCount: strictPositiveIntQuery(1, 50, "childrenCount")
      .optional()
      .default(1),
  })
  .strict()
  .refine(
    (val) => new Date(val.endTime).getTime() > new Date(val.startTime).getTime(),
    {
      message: "endTime must be strictly after startTime.",
      path: ["endTime"],
    }
  );

export const providerCoverageQuerySchema = z
  .object({
    startTime: isoDateTimeQuery("startTime").optional(),
    endTime: isoDateTimeQuery("endTime").optional(),
  })
  .strict()
  .refine(
    (val) =>
      !val.startTime ||
      !val.endTime ||
      new Date(val.endTime).getTime() > new Date(val.startTime).getTime(),
    {
      message: "endTime must be strictly after startTime.",
      path: ["endTime"],
    }
  );

export const providerListCaregiversQuerySchema = z
  .object({
    centerId: uuidSchema.optional(),
  })
  .strict();

export const providerListShiftsQuerySchema = z
  .object({
    centerId: uuidSchema,
    caregiverId: uuidSchema.optional(),
    from: isoDateTimeQuery("from").optional(),
    to: isoDateTimeQuery("to").optional(),
  })
  .strict()
  .refine(
    (val) =>
      !val.from ||
      !val.to ||
      new Date(val.to).getTime() > new Date(val.from).getTime(),
    {
      message: "'to' timestamp must be strictly after 'from' timestamp.",
      path: ["to"],
    }
  );

export const providerListBookingsQuerySchema = z
  .object({
    centerId: uuidSchema.optional(),
    status: z
      .enum([
        "ALL",
        "REQUESTED",
        "CONFIRMED",
        "CHECKED_IN",
        "COMPLETED",
        "CANCELLED",
        "REJECTED",
        "EXPIRED",
        "NO_SHOW",
      ])
      .optional(),
    search: z.string().trim().max(120).optional(),
    from: isoDateTimeQuery("from").optional(),
    to: isoDateTimeQuery("to").optional(),
    upcomingOnly: strictBooleanQuery("upcomingOnly").optional().default(false),
    flaggedOnly: strictBooleanQuery("flaggedOnly").optional().default(false),
    limit: strictPositiveIntQuery(1, 100, "limit").optional().default(50),
    page: strictPositiveIntQuery(1, 10_000, "page").optional(),
    offset: strictPositiveIntQuery(0, 1_000_000, "offset").optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (
      val.from &&
      val.to &&
      new Date(val.to).getTime() <= new Date(val.from).getTime()
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["to"],
        message: "'to' timestamp must be strictly after 'from' timestamp.",
      });
    }
    if (val.page !== undefined && val.offset !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["offset"],
        message: "Provide either 'page' or 'offset', not both.",
      });
    }
  });

export const providerAttendanceQuerySchema = z
  .object({
    centerId: uuidSchema.optional(),
  })
  .strict();

export const providerListNotificationsQuerySchema = z
  .object({
    limit: strictPositiveIntQuery(1, 100, "limit").optional().default(30),
  })
  .strict();

// ============================================================================
// Shared Provider Settings Form Validation (Matches Backend Zod Bounds Exactly)
// ============================================================================

export const PROVIDER_POLICY_LIMITS = {
  holdDurationMinutes: { min: 1, max: 120 },
  cancellationCutoffMinutes: { min: 0, max: 43_200 },
  modificationCutoffMinutes: { min: 0, max: 43_200 },
} as const;

export type ProviderSettingsField =
  | "currency"
  | "hourlyRate"
  | "fullDayRate"
  | "overnightRate"
  | "holdDurationMinutes"
  | "cancellationCutoffMinutes"
  | "modificationCutoffMinutes"
  | "staffingAssignmentMode";

export interface ProviderSettingsFormRawInput {
  currency: string;
  hourlyRate: string;
  fullDayRate: string;
  overnightRate: string;
  holdDurationMinutes: string;
  cancellationCutoffMinutes: string;
  modificationCutoffMinutes: string;
  staffingAssignmentMode: string;
}

export interface ProviderSettingsValidatedPayload {
  currency: string;
  hourlyRate: string;
  fullDayRate: string;
  overnightRate: string;
  holdDurationMinutes: number;
  cancellationCutoffMinutes: number;
  modificationCutoffMinutes: number;
  staffingAssignmentMode:
    | "ROSTER_RATIO_WITH_OPTIONAL_NAMED"
    | "NAMED_SHIFT_REQUIRED";
}

function parseStrictBoundedInteger(
  raw: string,
  min: number,
  max: number,
  label: string
): { ok: true; value: number } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, message: `${label} is required.` };
  }
  if (!/^-?\d+$/.test(trimmed)) {
    return {
      ok: false,
      message: `${label} must be a whole integer between ${min} and ${max}.`,
    };
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    return {
      ok: false,
      message: `${label} must be between ${min} and ${max} minutes.`,
    };
  }
  return { ok: true, value: n };
}

/**
 * Validates Provider Settings form inputs explicitly against the exact backend
 * `providerBookingPolicySchema` bounds. Never silently replaces invalid or empty
 * inputs with default values.
 */
export function validateProviderSettingsForm(
  raw: ProviderSettingsFormRawInput
):
  | { ok: true; payload: ProviderSettingsValidatedPayload }
  | {
      ok: false;
      fieldErrors: Partial<Record<ProviderSettingsField, string>>;
    } {
  const fieldErrors: Partial<Record<ProviderSettingsField, string>> = {};

  const currency = raw.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    fieldErrors.currency =
      "Currency must be a 3-letter ISO-4217 code (e.g. USD, INR, EUR).";
  }

  const decimalPattern = /^\d+(?:\.\d{1,2})?$/;
  const hourlyRate = raw.hourlyRate.trim();
  if (!decimalPattern.test(hourlyRate)) {
    fieldErrors.hourlyRate =
      "Hourly rate must be a non-negative amount with up to 2 decimal places.";
  }

  const fullDayRate = raw.fullDayRate.trim();
  if (!decimalPattern.test(fullDayRate)) {
    fieldErrors.fullDayRate =
      "Full-day rate must be a non-negative amount with up to 2 decimal places.";
  }

  const overnightRate = raw.overnightRate.trim();
  if (!decimalPattern.test(overnightRate)) {
    fieldErrors.overnightRate =
      "Overnight rate must be a non-negative amount with up to 2 decimal places.";
  }

  const holdRes = parseStrictBoundedInteger(
    raw.holdDurationMinutes,
    PROVIDER_POLICY_LIMITS.holdDurationMinutes.min,
    PROVIDER_POLICY_LIMITS.holdDurationMinutes.max,
    "Hold duration"
  );
  if (!holdRes.ok) {
    fieldErrors.holdDurationMinutes = holdRes.message;
  }

  const cancelRes = parseStrictBoundedInteger(
    raw.cancellationCutoffMinutes,
    PROVIDER_POLICY_LIMITS.cancellationCutoffMinutes.min,
    PROVIDER_POLICY_LIMITS.cancellationCutoffMinutes.max,
    "Cancellation cutoff"
  );
  if (!cancelRes.ok) {
    fieldErrors.cancellationCutoffMinutes = cancelRes.message;
  }

  const modRes = parseStrictBoundedInteger(
    raw.modificationCutoffMinutes,
    PROVIDER_POLICY_LIMITS.modificationCutoffMinutes.min,
    PROVIDER_POLICY_LIMITS.modificationCutoffMinutes.max,
    "Reschedule cutoff"
  );
  if (!modRes.ok) {
    fieldErrors.modificationCutoffMinutes = modRes.message;
  }

  const mode = raw.staffingAssignmentMode.trim();
  if (
    mode !== "ROSTER_RATIO_WITH_OPTIONAL_NAMED" &&
    mode !== "NAMED_SHIFT_REQUIRED"
  ) {
    fieldErrors.staffingAssignmentMode =
      "Select a supported staffing assignment mode.";
  }

  if (Object.keys(fieldErrors).length > 0) {
    return { ok: false, fieldErrors };
  }

  const candidate: ProviderSettingsValidatedPayload = {
    currency,
    hourlyRate,
    fullDayRate,
    overnightRate,
    holdDurationMinutes: (holdRes as { ok: true; value: number }).value,
    cancellationCutoffMinutes: (cancelRes as { ok: true; value: number }).value,
    modificationCutoffMinutes: (modRes as { ok: true; value: number }).value,
    staffingAssignmentMode: mode as
      | "ROSTER_RATIO_WITH_OPTIONAL_NAMED"
      | "NAMED_SHIFT_REQUIRED",
  };

  // Final authoritative check against backend Zod schema
  const schemaCheck = providerBookingPolicySchema.safeParse(candidate);
  if (!schemaCheck.success) {
    for (const issue of schemaCheck.error.issues) {
      const key = issue.path[0] as ProviderSettingsField | undefined;
      if (key && !fieldErrors[key]) {
        fieldErrors[key] = issue.message;
      }
    }
    if (Object.keys(fieldErrors).length === 0) {
      fieldErrors.currency = schemaCheck.error.issues[0]?.message ?? "Invalid booking policy.";
    }
    return { ok: false, fieldErrors };
  }

  return { ok: true, payload: candidate };
}
