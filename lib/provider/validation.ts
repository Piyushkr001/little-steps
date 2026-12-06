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

export const providerRescheduleBookingSchema = z.object({
  newStartTime: z.string().datetime({ offset: true }),
  newEndTime: z.string().datetime({ offset: true }),
  newCareType: z.enum(["HOURLY", "FULL_DAY", "OVERNIGHT"]).optional(),
  caregiverIds: z.array(uuidSchema).max(5).optional(),
  reason: z
    .string()
    .trim()
    .min(5, "Reschedule reason must be at least 5 characters.")
    .max(1000),
});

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
  createAvailabilityExceptionSchema;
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
export const providerCreateShiftSchema = createCaregiverShiftSchema.extend({
  caregiverId: uuidSchema,
});
export const providerUpdateShiftSchema = updateCaregiverShiftSchema;
export const providerAssignCaregiverSchema = assignCaregiverSchema;
