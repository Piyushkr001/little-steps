import { and, eq } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import {
  capacityRules,
  centers,
  children,
  users,
} from "../../config/schema";
import type { AuthenticatedAdmin } from "../../lib/admin/types";
import { AdminAuthError } from "./admin-auth.service";
import { recordAdminAuditLog } from "./audit.service";
import { isValidIanaTimeZone, utcToZonedParts } from "./timezone.utils";

export type AgeCalculationBasis =
  | "DATE_OF_BIRTH"
  | "VERIFIED_AGE_MONTHS"
  | "LEGACY_CREATED_AT_SNAPSHOT";

export type AgeVerificationClassification =
  | "VERIFIED_DATE_OF_BIRTH"
  | "VERIFIED_AGE_SNAPSHOT"
  | "LEGACY_HISTORICAL_SNAPSHOT"
  | "UNVERIFIED_AGE"
  | "INVALID_OR_CONFLICTING";

export interface ChildAgeEligibilityEvaluation {
  eligible: boolean;
  reliableForConfirmation: boolean;
  childId: string;
  centerId: string;
  calculatedAgeMonthsAtStart: number;
  calculatedAgeMonthsAtEnd: number;
  ageCalculationBasis: AgeCalculationBasis;
  ageVerificationStatus: string;
  ageVerificationClassification?: AgeVerificationClassification;
  storedAgeGroup: string;
  matchedAgeGroup: string | null;
  matchedRule: {
    id: string;
    ageGroup: string;
    minAgeMonths: number | null;
    maxAgeMonths: number | null;
    maxChildren: number;
    caregiverRatio: string;
  } | null;
  crossedAgeGroupThreshold: boolean;
  reasons: string[];
  warnings: string[];
}

function parseIsoCalendarDate(
  rawDate: string
): { year: number; month: number; day: number } | null {
  const match = rawDate.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

function getCalendarTripletAtInstant(
  instant: Date,
  timeZone?: string | null
): { year: number; month: number; day: number } {
  if (timeZone && isValidIanaTimeZone(timeZone)) {
    const p = utcToZonedParts(instant, timeZone);
    return { year: p.year, month: p.month, day: p.day };
  }
  return {
    year: instant.getUTCFullYear(),
    month: instant.getUTCMonth() + 1,
    day: instant.getUTCDate(),
  };
}

/**
 * Computes exact completed calendar months between two `(year, month, day)` dates.
 * Returns negative if `target` precedes `origin`.
 */
export function completedMonthsBetween(
  origin: { year: number; month: number; day: number },
  target: { year: number; month: number; day: number }
): number {
  let months = (target.year - origin.year) * 12 + (target.month - origin.month);
  if (target.day < origin.day) {
    months -= 1;
  }
  return months;
}

function ruleMatchesAgeMonths(
  rule: { minAgeMonths: number | null; maxAgeMonths: number | null },
  ageMonths: number
): boolean {
  if (rule.minAgeMonths !== null && ageMonths < rule.minAgeMonths) {
    return false;
  }
  if (rule.maxAgeMonths !== null && ageMonths > rule.maxAgeMonths) {
    return false;
  }
  return true;
}

/**
 * Authoritative, reusable child age & centre age-band eligibility evaluator.
 *
 * Safety & Integrity Guarantees:
 * 1. Never fabricates birth dates or silently mutates `children.ageGroup` / `children.ageMonths`.
 * 2. Computes actual child age at BOTH `bookingStartTime` and `bookingEndTime` in the centre's timezone.
 * 3. Validates against configured `capacity_rules` (`minAgeMonths`, `maxAgeMonths`) and `centers.ageGroupsSupported`.
 * 4. Prevents outdated or spoofed `ageGroup` labels from bypassing age-range limits.
 * 5. Recalculates age category cleanly when rescheduling to a later date where the child crossed a threshold.
 * 6. Detects missing, negative, future-DOB, unverified, or contradictory age data and blocks confirmation when
 *    age at the booking date cannot be reliably established.
 */
export async function evaluateChildAgeEligibility(
  params: {
    childId: string;
    centerId: string;
    bookingStartTime: Date;
    bookingEndTime: Date;
    requestedAgeGroup?: string | null;
    requireReliableForConfirmation?: boolean;
  },
  executor: DbClientOrTx = db
): Promise<ChildAgeEligibilityEvaluation> {
  const [childRows, centerRows, activeRules] = await Promise.all([
    executor
      .select()
      .from(children)
      .where(eq(children.id, params.childId))
      .limit(1),
    executor
      .select()
      .from(centers)
      .where(eq(centers.id, params.centerId))
      .limit(1),
    executor
      .select()
      .from(capacityRules)
      .where(
        and(
          eq(capacityRules.centerId, params.centerId),
          eq(capacityRules.isActive, true)
        )
      ),
  ]);

  const child = childRows[0];
  if (!child) {
    throw new AdminAuthError("CHILD_NOT_FOUND", "Child profile not found.", 404);
  }

  const center = centerRows[0];
  if (!center) {
    throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
  }

  const reasons: string[] = [];
  const warnings: string[] = [];

  if (
    typeof child.ageMonths !== "number" ||
    !Number.isInteger(child.ageMonths) ||
    child.ageMonths < 0 ||
    child.ageMonths > 240
  ) {
    reasons.push("Child age record is missing or outside valid bounds (0–240 months).");
  }

  const startCal = getCalendarTripletAtInstant(
    params.bookingStartTime,
    center.timezone
  );
  const endCal = getCalendarTripletAtInstant(
    params.bookingEndTime,
    center.timezone
  );

  let calculatedAgeMonthsAtStart = child.ageMonths;
  let calculatedAgeMonthsAtEnd = child.ageMonths;
  let ageCalculationBasis: AgeCalculationBasis = "LEGACY_CREATED_AT_SNAPSHOT";
  let ageVerificationClassification: AgeVerificationClassification =
    "LEGACY_HISTORICAL_SNAPSHOT";
  let reliableForConfirmation = true;
  let hasInvalidOrConflictingAgeData = false;
  let elapsedMonthsFromSnapshot = 0;

  const isIndependentlyVerifiedSource =
    child.ageVerificationSource === "DOCUMENT_VERIFIED" ||
    child.ageVerificationSource === "ADMIN_VERIFIED";

  if (child.ageVerificationSource === "UNVERIFIED") {
    reliableForConfirmation = false;
    ageVerificationClassification = "UNVERIFIED_AGE";
    warnings.push(
      "Child age record is explicitly marked UNVERIFIED; verify child date of birth before confirming."
    );
  } else if (
    (child.ageVerificationSource === "GUARDIAN_ATTESTED" ||
      child.ageVerificationSource === "PARENT_DECLARED") &&
    !child.dateOfBirth
  ) {
    // Do NOT treat a recently updated guardian-declared age snapshot as independently verified
    reliableForConfirmation = false;
    ageVerificationClassification = "UNVERIFIED_AGE";
    warnings.push(
      "Child age snapshot is guardian-attested without an independently verified date of birth or administrator verification."
    );
  }

  if (child.dateOfBirth) {
    const dobCal = parseIsoCalendarDate(child.dateOfBirth);
    if (!dobCal) {
      reasons.push("Stored child date of birth is malformed; expected YYYY-MM-DD.");
      reliableForConfirmation = false;
      hasInvalidOrConflictingAgeData = true;
      ageVerificationClassification = "INVALID_OR_CONFLICTING";
    } else {
      ageCalculationBasis = "DATE_OF_BIRTH";
      if (isIndependentlyVerifiedSource || child.ageVerificationSource === null) {
        ageVerificationClassification = "VERIFIED_DATE_OF_BIRTH";
      } else if (ageVerificationClassification !== "UNVERIFIED_AGE") {
        ageVerificationClassification = "VERIFIED_DATE_OF_BIRTH";
      }
      calculatedAgeMonthsAtStart = completedMonthsBetween(dobCal, startCal);
      calculatedAgeMonthsAtEnd = completedMonthsBetween(dobCal, endCal);

      if (calculatedAgeMonthsAtStart < 0) {
        reasons.push(
          "Booking start date precedes the child's recorded date of birth."
        );
        reliableForConfirmation = false;
        hasInvalidOrConflictingAgeData = true;
        ageVerificationClassification = "INVALID_OR_CONFLICTING";
      }

      // Detect gross contradiction between stored ageMonths at verification/creation and DOB (> 2 months drift at reference time)
      const refInstant = child.ageVerifiedAt ?? child.createdAt;
      const refCal = getCalendarTripletAtInstant(refInstant, center.timezone);
      const dobAgeAtRef = completedMonthsBetween(dobCal, refCal);
      if (dobAgeAtRef >= 0 && Math.abs(dobAgeAtRef - child.ageMonths) > 2) {
        warnings.push(
          `Stored ageMonths snapshot (${child.ageMonths}m) differed from date-of-birth age at record time (${dobAgeAtRef}m); authoritative date of birth was used.`
        );
      }
    }
  } else {
    const referenceDate =
      isIndependentlyVerifiedSource && child.ageVerifiedAt
        ? child.ageVerifiedAt
        : child.createdAt;
    ageCalculationBasis =
      isIndependentlyVerifiedSource && child.ageVerifiedAt
        ? "VERIFIED_AGE_MONTHS"
        : "LEGACY_CREATED_AT_SNAPSHOT";

    if (
      isIndependentlyVerifiedSource &&
      child.ageVerifiedAt &&
      ageVerificationClassification !== "UNVERIFIED_AGE"
    ) {
      ageVerificationClassification = "VERIFIED_AGE_SNAPSHOT";
    }

    const refCal = getCalendarTripletAtInstant(referenceDate, center.timezone);
    const rawElapsedStart = completedMonthsBetween(refCal, startCal);
    const rawElapsedEnd = completedMonthsBetween(refCal, endCal);

    if (
      params.bookingStartTime.getTime() <
      referenceDate.getTime() - 31 * 86_400_000
    ) {
      reliableForConfirmation = false;
      reasons.push(
        "Cannot reliably establish child age for a booking date more than 1 month before the child's age snapshot without a verified date of birth."
      );
    }

    elapsedMonthsFromSnapshot = Math.max(0, rawElapsedStart);
    calculatedAgeMonthsAtStart = child.ageMonths + Math.max(0, rawElapsedStart);
    calculatedAgeMonthsAtEnd = child.ageMonths + Math.max(0, rawElapsedEnd);

    // Without DOB, an unverified snapshot > 18 months old cannot reliably establish exact age
    if (elapsedMonthsFromSnapshot > 18) {
      reliableForConfirmation = false;
      ageVerificationClassification = "UNVERIFIED_AGE";
      warnings.push(
        `Child age snapshot is ${elapsedMonthsFromSnapshot} months old without a date of birth; verify child age before confirming.`
      );
    }
  }

  const supportedGroupsLower = new Set(
    (center.ageGroupsSupported ?? []).map((g) => g.trim().toLowerCase())
  );

  // Filter active centre rules that are also supported by the centre (if centre specifies ageGroupsSupported)
  const candidateRules = activeRules.filter(
    (r) =>
      supportedGroupsLower.size === 0 ||
      supportedGroupsLower.has(r.ageGroup.trim().toLowerCase())
  );

  const hasNumericAgeBounds = candidateRules.some(
    (r) => r.minAgeMonths !== null || r.maxAgeMonths !== null
  );

  const storedGroupTrimmed = (child.ageGroup || "").trim();
  const requestedGroupTrimmed = params.requestedAgeGroup?.trim() || null;

  let matchedRule: (typeof candidateRules)[number] | null = null;
  let crossedAgeGroupThreshold = false;

  if (candidateRules.length === 0) {
    reasons.push(
      `No active age-group capacity rules are configured for ${center.name}.`
    );
  } else if (hasNumericAgeBounds) {
    // Match rules whose numeric [minAgeMonths, maxAgeMonths] cover BOTH start and end of the booking
    const boundedRules = candidateRules.filter(
      (r) => r.minAgeMonths !== null || r.maxAgeMonths !== null
    );
    const matchingBounded = boundedRules.filter(
      (r) =>
        ruleMatchesAgeMonths(r, calculatedAgeMonthsAtStart) &&
        ruleMatchesAgeMonths(r, calculatedAgeMonthsAtEnd)
    );

    // Check if caller explicitly requested an age group that does NOT match the child's actual age!
    if (requestedGroupTrimmed) {
      const explicitRule = candidateRules.find(
        (r) =>
          r.ageGroup.trim().toLowerCase() === requestedGroupTrimmed.toLowerCase()
      );
      if (!explicitRule) {
        reasons.push(
          `Requested age group "${requestedGroupTrimmed}" is not configured or supported at ${center.name}.`
        );
      } else if (
        (explicitRule.minAgeMonths !== null ||
          explicitRule.maxAgeMonths !== null) &&
        (!ruleMatchesAgeMonths(explicitRule, calculatedAgeMonthsAtStart) ||
          !ruleMatchesAgeMonths(explicitRule, calculatedAgeMonthsAtEnd))
      ) {
        reasons.push(
          `Child age (${calculatedAgeMonthsAtStart} months at booking date) is incompatible with age group "${explicitRule.ageGroup}" (requires ${explicitRule.minAgeMonths ?? 0}–${explicitRule.maxAgeMonths ?? "max"} months).`
        );
      }
    }

    // Detect contradictory baseline child record when elapsedMonths === 0 and no DOB:
    // e.g. child stored as ageMonths=36 & ageGroup="Infant" (0–11m) at registration time!
    const storedRule = candidateRules.find(
      (r) => r.ageGroup.trim().toLowerCase() === storedGroupTrimmed.toLowerCase()
    );
    if (
      !child.dateOfBirth &&
      elapsedMonthsFromSnapshot === 0 &&
      storedRule &&
      (storedRule.minAgeMonths !== null || storedRule.maxAgeMonths !== null) &&
      !ruleMatchesAgeMonths(storedRule, child.ageMonths)
    ) {
      reasons.push(
        `Child profile has contradictory age data: recorded age (${child.ageMonths} months) conflicts with stored age group "${child.ageGroup}" (${storedRule.minAgeMonths ?? 0}–${storedRule.maxAgeMonths ?? "max"} months). Verify child age before booking.`
      );
      reliableForConfirmation = false;
      hasInvalidOrConflictingAgeData = true;
      ageVerificationClassification = "INVALID_OR_CONFLICTING";
    }

    if (matchingBounded.length === 0) {
      // Conservative Phase 3.2 policy: if a child crosses an age-band boundary DURING the
      // booking interval (e.g., birthday during an overnight or multi-day stay), NEVER silently
      // allocate the entire booking under the final age group. Reject with explicit guidance!
      const startMatch = boundedRules.find((r) =>
        ruleMatchesAgeMonths(r, calculatedAgeMonthsAtStart)
      );
      const endMatch = boundedRules.find((r) =>
        ruleMatchesAgeMonths(r, calculatedAgeMonthsAtEnd)
      );
      if (startMatch && endMatch && startMatch.id !== endMatch.id) {
        matchedRule = null;
        crossedAgeGroupThreshold = true;
        reasons.push(
          `Child crosses an age-band boundary during this booking interval (transitions from "${startMatch.ageGroup}" at ${calculatedAgeMonthsAtStart} months on start to "${endMatch.ageGroup}" at ${calculatedAgeMonthsAtEnd} months on end in ${center.timezone}). Split into separate bookings per age category so capacity and caregiver ratios remain accurate across both bands.`
        );
      } else {
        const minSupported = Math.min(
          ...boundedRules.map((r) => r.minAgeMonths ?? 0)
        );
        const maxSupported = Math.max(
          ...boundedRules.map((r) => r.maxAgeMonths ?? 240)
        );
        const offendingAge = !startMatch
          ? calculatedAgeMonthsAtStart
          : calculatedAgeMonthsAtEnd;
        reasons.push(
          `Child age (${offendingAge} months during booking interval) is outside ${center.name}'s supported age ranges (${minSupported}–${maxSupported} months).`
        );
      }
    } else {
      // Prefer requestedAgeGroup or storedAgeGroup if among valid matches; otherwise select tightest matching age band
      matchedRule =
        matchingBounded.find(
          (r) =>
            requestedGroupTrimmed &&
            r.ageGroup.trim().toLowerCase() === requestedGroupTrimmed.toLowerCase()
        ) ??
        matchingBounded.find(
          (r) =>
            r.ageGroup.trim().toLowerCase() === storedGroupTrimmed.toLowerCase()
        ) ??
        matchingBounded.sort((a, b) => {
          const spanA = (a.maxAgeMonths ?? 240) - (a.minAgeMonths ?? 0);
          const spanB = (b.maxAgeMonths ?? 240) - (b.minAgeMonths ?? 0);
          return spanA - spanB;
        })[0]!;

      if (
        matchedRule.ageGroup.trim().toLowerCase() !==
        storedGroupTrimmed.toLowerCase()
      ) {
        crossedAgeGroupThreshold = true;
      }

      // Boundary uncertainty guard when dateOfBirth is absent and time has elapsed:
      // Because integer `ageMonths` has a 1-month rounding window, if `projectedAge === maxAgeMonths`
      // after `elapsedMonthsFromSnapshot >= 1`, the child may already exceed `maxAgeMonths` unless a higher band also covers `projectedAge + 1`.
      if (
        !child.dateOfBirth &&
        elapsedMonthsFromSnapshot >= 1 &&
        matchedRule.maxAgeMonths !== null &&
        calculatedAgeMonthsAtEnd === matchedRule.maxAgeMonths
      ) {
        const nextMonthAlsoSupported = boundedRules.some((r) =>
          ruleMatchesAgeMonths(r, calculatedAgeMonthsAtEnd + 1)
        );
        if (!nextMonthAlsoSupported) {
          reliableForConfirmation = false;
          warnings.push(
            `Child age (${calculatedAgeMonthsAtEnd}m projected from snapshot) is at ${center.name}'s upper age boundary (${matchedRule.maxAgeMonths}m) without a verified date of birth.`
          );
        }
      }
    }
  } else {
    // Legacy centre rules without numeric minAgeMonths/maxAgeMonths: match by stored child.ageGroup
    // and prevent caller from substituting a different arbitrary ageGroup label!
    if (!storedGroupTrimmed) {
      reasons.push("Child profile is missing a valid age group.");
      reliableForConfirmation = false;
    } else if (
      requestedGroupTrimmed &&
      requestedGroupTrimmed.toLowerCase() !== storedGroupTrimmed.toLowerCase()
    ) {
      reasons.push(
        `Requested age group "${requestedGroupTrimmed}" does not match child's registered age category "${storedGroupTrimmed}".`
      );
    } else {
      matchedRule =
        candidateRules.find(
          (r) =>
            r.ageGroup.trim().toLowerCase() === storedGroupTrimmed.toLowerCase()
        ) ?? null;
      if (!matchedRule) {
        reasons.push(
          `Age group "${storedGroupTrimmed}" is not supported by ${center.name}.`
        );
      }
    }
  }

  if (params.requireReliableForConfirmation && !reliableForConfirmation) {
    reasons.push(
      warnings[0] ||
        "Child age at the booking date cannot be reliably verified; update child date of birth or age verification before confirming."
    );
  }

  return {
    eligible: reasons.length === 0 && matchedRule !== null,
    reliableForConfirmation,
    childId: child.id,
    centerId: center.id,
    calculatedAgeMonthsAtStart,
    calculatedAgeMonthsAtEnd,
    ageCalculationBasis,
    ageVerificationStatus:
      child.ageVerificationSource ??
      (child.dateOfBirth ? "DATE_OF_BIRTH_RECORDED" : "SNAPSHOT_ONLY"),
    ageVerificationClassification: hasInvalidOrConflictingAgeData
      ? "INVALID_OR_CONFLICTING"
      : ageVerificationClassification,
    storedAgeGroup: child.ageGroup,
    matchedAgeGroup: matchedRule?.ageGroup ?? null,
    matchedRule: matchedRule
      ? {
          id: matchedRule.id,
          ageGroup: matchedRule.ageGroup,
          minAgeMonths: matchedRule.minAgeMonths,
          maxAgeMonths: matchedRule.maxAgeMonths,
          maxChildren: matchedRule.maxChildren,
          caregiverRatio: matchedRule.caregiverRatio,
        }
      : null,
    crossedAgeGroupThreshold,
    reasons: Array.from(new Set(reasons)),
    warnings: Array.from(new Set(warnings)),
  };
}

/**
 * Throws a structured `AdminAuthError` when child age eligibility fails on booking write paths,
 * or returns the authoritative matched `ageGroup` for capacity and staffing allocation.
 */
export async function assertChildAgeEligibleForBooking(
  params: {
    childId: string;
    centerId: string;
    bookingStartTime: Date;
    bookingEndTime: Date;
    requestedAgeGroup?: string | null;
    requireReliableForConfirmation: boolean;
  },
  executor: DbClientOrTx = db
): Promise<ChildAgeEligibilityEvaluation & { matchedAgeGroup: string }> {
  const evaluation = await evaluateChildAgeEligibility(
    {
      childId: params.childId,
      centerId: params.centerId,
      bookingStartTime: params.bookingStartTime,
      bookingEndTime: params.bookingEndTime,
      requestedAgeGroup: params.requestedAgeGroup,
      requireReliableForConfirmation: params.requireReliableForConfirmation,
    },
    executor
  );

  if (!evaluation.eligible || !evaluation.matchedAgeGroup) {
    const code = !evaluation.reliableForConfirmation
      ? "CHILD_AGE_VERIFICATION_REQUIRED"
      : evaluation.reasons.some((r) => /incompatible|does not match|contradictory/i.test(r))
        ? "CHILD_AGE_GROUP_MISMATCH"
        : "CHILD_AGE_INELIGIBLE";

    throw new AdminAuthError(
      code,
      evaluation.reasons.join(" ") ||
        "Child is not eligible for the selected centre's configured age range on the requested date.",
      400
    );
  }

  return evaluation as ChildAgeEligibilityEvaluation & {
    matchedAgeGroup: string;
  };
}

/**
 * Controlled administrative update for child age verification metadata (`dateOfBirth` / `ageMonths`).
 * Never fabricates birth dates; requires explicit operator reason and records an immutable audit event.
 */
export async function updateChildAgeVerification(params: {
  childId: string;
  dateOfBirth?: string | null;
  ageMonths?: number;
  ageGroup?: string;
  verificationSource: "ADMIN_VERIFIED" | "DOCUMENT_VERIFIED" | "GUARDIAN_ATTESTED";
  reason: string;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  if (params.dateOfBirth !== undefined && params.dateOfBirth !== null) {
    const parsed = parseIsoCalendarDate(params.dateOfBirth);
    if (!parsed) {
      throw new AdminAuthError(
        "INVALID_DATE_OF_BIRTH",
        "dateOfBirth must be a valid calendar date formatted as YYYY-MM-DD.",
        400
      );
    }
    const nowCal = getCalendarTripletAtInstant(new Date(), "UTC");
    if (completedMonthsBetween(parsed, nowCal) < 0) {
      throw new AdminAuthError(
        "FUTURE_DATE_OF_BIRTH",
        "dateOfBirth cannot be in the future.",
        400
      );
    }
  }

  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(children)
      .where(eq(children.id, params.childId))
      .limit(1);

    if (!existing) {
      throw new AdminAuthError("CHILD_NOT_FOUND", "Child profile not found.", 404);
    }

    const [parent] = await tx
      .select({ id: users.id, status: users.status })
      .from(users)
      .where(eq(users.id, existing.parentId))
      .limit(1);

    if (!parent) {
      throw new AdminAuthError("PARENT_NOT_FOUND", "Parent account not found.", 404);
    }

    const now = new Date();
    const nextDob =
      params.dateOfBirth !== undefined ? params.dateOfBirth : existing.dateOfBirth;
    let nextAgeMonths = params.ageMonths ?? existing.ageMonths;

    if (nextDob) {
      const dobCal = parseIsoCalendarDate(nextDob)!;
      const nowCal = getCalendarTripletAtInstant(now, "UTC");
      nextAgeMonths = Math.max(0, completedMonthsBetween(dobCal, nowCal));
    }

    const [updated] = await tx
      .update(children)
      .set({
        dateOfBirth: nextDob,
        ageMonths: nextAgeMonths,
        ageGroup: params.ageGroup?.trim() || existing.ageGroup,
        ageVerifiedAt: now,
        ageVerificationSource: params.verificationSource,
      })
      .where(eq(children.id, existing.id))
      .returning();

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "CHILD_AGE_VERIFICATION_UPDATED",
        entityType: "CHILD",
        entityId: existing.id,
        summary: `Updated child age verification (${params.verificationSource}) for child ${existing.firstName.charAt(0)}. Reason: ${params.reason}`,
        previousState: {
          ageMonths: existing.ageMonths,
          ageGroup: existing.ageGroup,
          ageVerificationSource: existing.ageVerificationSource,
          hasDateOfBirth: Boolean(existing.dateOfBirth),
        },
        newState: {
          ageMonths: updated.ageMonths,
          ageGroup: updated.ageGroup,
          ageVerificationSource: updated.ageVerificationSource,
          hasDateOfBirth: Boolean(updated.dateOfBirth),
          reason: params.reason,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return {
      childId: updated.id,
      displayInitial: `${updated.firstName.charAt(0)}.`,
      hasDateOfBirth: Boolean(updated.dateOfBirth),
      ageMonths: updated.ageMonths,
      ageGroup: updated.ageGroup,
      ageVerifiedAt: updated.ageVerifiedAt?.toISOString() ?? null,
      ageVerificationSource: updated.ageVerificationSource,
    };
  });
}
