import { and, eq, gt, lt } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import {
  type BookingPricingSnapshot,
  centerAvailabilityExceptions,
  centerAvailabilityRules,
  centerBookingPolicies,
  centers,
  providers,
} from "../../config/schema";
import type { CareType } from "../../lib/admin/types";
import { AdminAuthError } from "./admin-auth.service";
import { calculateBookingQuote } from "./booking-pricing.service";
import {
  evaluateIntervalCapacity,
  getCenterCapacityUtilization,
} from "./capacity.service";
import { evaluateCaregiverCoverageForInterval } from "./caregiver-scheduling.service";
import {
  type ChildAgeEligibilityEvaluation,
  evaluateChildAgeEligibility,
} from "./child-eligibility.service";
import {
  addCalendarDays,
  decomposeIntervalAcrossLocalDays,
  getLegacyDayKeys,
  isValidIanaTimeZone,
  localWallTimeToUtc,
  parseHhmmToMinutes,
  utcToZonedParts,
} from "./timezone.utils";

const MAX_SLOT_SEARCH_DAYS = 14;

export interface AvailabilityEvaluationInput {
  centerId: string;
  startTime: Date;
  endTime: Date;
  careType: CareType;
  ageGroup: string;
  childId?: string;
  childrenCount?: number;
  requiredCertifications?: string[];
  requestedCaregiverIds?: string[];
  excludeBookingId?: string;
  allowPastForCheckIn?: boolean;
  now?: Date;
}

export interface AvailabilityEvaluationResult {
  centerId: string;
  centerName: string;
  timezone: string | null;
  requestedInterval: {
    startTime: string;
    endTime: string;
    durationMinutes: number;
  };
  careType: CareType;
  ageGroup: string;
  childrenCount: number;
  available: boolean;
  remainingEligibleCapacity: number;
  centerCapacity: {
    approvedCapacity: number;
    effectiveCapacity: number;
    peakAllocated: number;
    remainingCapacity: number;
  };
  ageGroupCapacity: {
    maxCapacity: number | null;
    peakAllocated: number;
    remainingCapacity: number;
    caregiverRatio: string | null;
  };
  staffingCoverage: {
    sufficient: boolean;
    eligibleCaregiversOnDuty: number;
    requiredCaregivers: number;
    remainingSupervisionSlots: number;
  };
  restrictions: {
    overnightEnabled: boolean;
    overnightSafetyPolicyVerified: boolean;
    activeExceptions: Array<{
      exceptionType: string;
      startTime: string;
      endTime: string;
      reason: string;
    }>;
  };
  quotePreview: BookingPricingSnapshot | null;
  childAgeEligibility?: {
    eligible: boolean;
    reliableForConfirmation: boolean;
    calculatedAgeMonthsAtStart: number;
    calculatedAgeMonthsAtEnd: number;
    matchedAgeGroup: string | null;
    crossedAgeGroupThreshold: boolean;
    warnings: string[];
  } | null;
  unavailabilityReasons: string[];
  configurationWarnings: string[];
  transactionalRevalidationRequired: true;
  calculatedAt: string;
}

/**
 * Authoritative interval-based childcare availability evaluator.
 * Evaluates all 13 eligibility, timezone, schedule, exception, capacity,
 * age-group, caregiver ratio, shift coverage, and pricing policy constraints.
 *
 * Privacy guarantee: Never exposes private child details, medical notes,
 * or personal caregiver PII in the returned payload.
 */
export async function checkCenterAvailability(
  input: AvailabilityEvaluationInput,
  executor: DbClientOrTx = db
): Promise<AvailabilityEvaluationResult> {
  const now = input.now ?? new Date();
  const childrenCount = input.childrenCount ?? 1;

  if (
    Number.isNaN(input.startTime.getTime()) ||
    Number.isNaN(input.endTime.getTime()) ||
    input.endTime.getTime() <= input.startTime.getTime()
  ) {
    throw new AdminAuthError(
      "INVALID_TIME_INTERVAL",
      "Requested endTime must be strictly after startTime.",
      400
    );
  }

  const durationMinutes = Math.ceil(
    (input.endTime.getTime() - input.startTime.getTime()) / 60_000
  );

  // Strictly read-only availability query (expired HELD allocations are excluded via `now` without DB writes)
  const [centerRows, availRules, exceptions, policyRows] = await Promise.all([
    executor
      .select()
      .from(centers)
      .where(eq(centers.id, input.centerId))
      .limit(1),
    executor
      .select()
      .from(centerAvailabilityRules)
      .where(
        and(
          eq(centerAvailabilityRules.centerId, input.centerId),
          eq(centerAvailabilityRules.isActive, true)
        )
      ),
    executor
      .select()
      .from(centerAvailabilityExceptions)
      .where(
        and(
          eq(centerAvailabilityExceptions.centerId, input.centerId),
          eq(centerAvailabilityExceptions.isActive, true),
          lt(centerAvailabilityExceptions.startTime, input.endTime),
          gt(centerAvailabilityExceptions.endTime, input.startTime)
        )
      ),
    executor
      .select()
      .from(centerBookingPolicies)
      .where(eq(centerBookingPolicies.centerId, input.centerId))
      .limit(1),
  ]);

  const center = centerRows[0];
  if (!center) {
    throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
  }

  const [provider] = await executor
    .select()
    .from(providers)
    .where(eq(providers.id, center.providerId))
    .limit(1);

  const policy = policyRows[0] ?? null;
  const unavailabilityReasons: string[] = [];
  const configurationWarnings: string[] = [];

  // 1. Provider approval & active subscription
  if (
    !provider ||
    provider.verificationStatus !== "APPROVED" ||
    !provider.subscriptionActive
  ) {
    unavailabilityReasons.push(
      "Provider organization is not approved and active."
    );
  }

  // 2. Centre verification & listing status
  if (
    center.verificationStatus !== "APPROVED" ||
    center.listingStatus !== "ACTIVE"
  ) {
    unavailabilityReasons.push(
      `Centre is not eligible to accept bookings (verification=${center.verificationStatus}, listing=${center.listingStatus}).`
    );
  }
  if (center.verificationExpiresAt && center.verificationExpiresAt <= now) {
    unavailabilityReasons.push("Centre verification has expired.");
  }

  // 3. Past interval rejection
  if (!input.allowPastForCheckIn && input.startTime.getTime() < now.getTime()) {
    unavailabilityReasons.push(
      "Requested booking start time is in the past."
    );
  }

  // 4. Child-specific age eligibility (when childId provided) & centre age-group support
  let effectiveAgeGroup = input.ageGroup.trim();
  let childAgeEval: ChildAgeEligibilityEvaluation | null = null;
  if (input.childId) {
    childAgeEval = await evaluateChildAgeEligibility(
      {
        childId: input.childId,
        centerId: center.id,
        bookingStartTime: input.startTime,
        bookingEndTime: input.endTime,
        requestedAgeGroup: input.ageGroup,
        requireReliableForConfirmation: false,
      },
      executor
    );
    if (!childAgeEval.eligible) {
      unavailabilityReasons.push(...childAgeEval.reasons);
    } else if (childAgeEval.matchedAgeGroup) {
      effectiveAgeGroup = childAgeEval.matchedAgeGroup;
    }
  }

  const supportedAgeGroupsLower = (center.ageGroupsSupported ?? []).map((g) =>
    g.trim().toLowerCase()
  );
  if (
    supportedAgeGroupsLower.length > 0 &&
    !supportedAgeGroupsLower.includes(effectiveAgeGroup.toLowerCase())
  ) {
    unavailabilityReasons.push(
      `Age group "${effectiveAgeGroup}" is not supported by ${center.name}.`
    );
  }

  // 5. Explicit IANA timezone check (never silently defaulted!)
  const hasValidTz = isValidIanaTimeZone(center.timezone);
  if (!hasValidTz) {
    const tzWarn = `Centre "${center.name}" does not have a verified IANA timezone configured.`;
    configurationWarnings.push(tzWarn);
    unavailabilityReasons.push(tzWarn);
  }

  // 6. Explicit booking policy check
  if (!policy) {
    const polWarn = `Centre "${center.name}" does not have an approved booking & pricing policy configured.`;
    configurationWarnings.push(polWarn);
    unavailabilityReasons.push(polWarn);
  }

  // 7. Explicit overnight eligibility (NEVER inferred from 24x7 branding!)
  if (input.careType === "OVERNIGHT") {
    if (!center.overnightEnabled) {
      unavailabilityReasons.push(
        `${center.name} is not explicitly enabled for overnight childcare.`
      );
    }
    if (!policy?.overnightSafetyPolicyVerified) {
      const msg = `Overnight safety policy is not verified for ${center.name}.`;
      configurationWarnings.push(msg);
      unavailabilityReasons.push(msg);
    }
  }

  // 8. Blocking operational exceptions (closures, blackouts, emergency, overnight blocks)
  let specialHoursOverride: { openMin: number; closeMin: number } | null = null;
  for (const exc of exceptions) {
    if (
      exc.exceptionType === "CLOSURE" ||
      exc.exceptionType === "BLACKOUT" ||
      exc.exceptionType === "EMERGENCY"
    ) {
      unavailabilityReasons.push(
        `Centre unavailable due to ${exc.exceptionType}: ${exc.reason}`
      );
    } else if (exc.exceptionType === "STAFFING_SHORTAGE" && exc.reducedCapacity === 0) {
      unavailabilityReasons.push(
        `Centre temporarily unavailable due to staffing shortage: ${exc.reason}`
      );
    } else if (input.careType === "OVERNIGHT" && exc.blocksOvernight) {
      unavailabilityReasons.push(
        `Overnight care is blocked during this interval: ${exc.reason}`
      );
    } else if (
      exc.exceptionType === "SPECIAL_HOURS" &&
      exc.specialOpenTime &&
      exc.specialCloseTime
    ) {
      specialHoursOverride = {
        openMin: parseHhmmToMinutes(exc.specialOpenTime),
        closeMin: parseHhmmToMinutes(exc.specialCloseTime),
      };
    }
  }

  // 9. Local-timezone schedule, operating hours, duration, full-day, overnight, and cutoff rules
  if (hasValidTz) {
    const tz = center.timezone!.trim();
    const daySegments = decomposeIntervalAcrossLocalDays(
      input.startTime,
      input.endTime,
      tz
    );
    const ruleByDay = new Map(availRules.map((r) => [r.dayOfWeek, r]));

    // Validate advance booking & cutoff on start day's rule
    const startSegment = daySegments[0];
    if (startSegment) {
      const startRule = ruleByDay.get(startSegment.dayOfWeek);
      if (startRule) {
        const minutesUntilStart =
          (input.startTime.getTime() - now.getTime()) / 60_000;
        const requiredLead = Math.max(
          startRule.minAdvanceMinutes,
          startRule.bookingCutoffMinutes
        );
        if (!input.allowPastForCheckIn && minutesUntilStart < requiredLead) {
          unavailabilityReasons.push(
            `Booking violates the configured advance/cutoff lead time (${requiredLead} minutes required).`
          );
        }
        if (
          startRule.maxAdvanceDays !== null &&
          startRule.maxAdvanceDays !== undefined
        ) {
          const daysAhead = minutesUntilStart / (60 * 24);
          if (daysAhead > startRule.maxAdvanceDays) {
            unavailabilityReasons.push(
              `Booking exceeds maximum advance window of ${startRule.maxAdvanceDays} day(s).`
            );
          }
        }
        if (
          startRule.supportedCareTypes.length > 0 &&
          !startRule.supportedCareTypes.includes(input.careType)
        ) {
          unavailabilityReasons.push(
            `Care type ${input.careType} is not supported on this day of the week.`
          );
        }
        if (
          input.careType === "HOURLY" &&
          startRule.minDurationMinutes &&
          durationMinutes < startRule.minDurationMinutes
        ) {
          unavailabilityReasons.push(
            `Hourly booking duration (${durationMinutes} min) is below configured minimum (${startRule.minDurationMinutes} min).`
          );
        }
        if (
          input.careType === "HOURLY" &&
          startRule.maxDurationMinutes &&
          durationMinutes > startRule.maxDurationMinutes
        ) {
          unavailabilityReasons.push(
            `Hourly booking duration (${durationMinutes} min) exceeds configured maximum (${startRule.maxDurationMinutes} min).`
          );
        }
      }
    }

    // Validate FULL_DAY window against explicitly configured policy / rule
    if (input.careType === "FULL_DAY") {
      const startRule = startSegment
        ? ruleByDay.get(startSegment.dayOfWeek)
        : undefined;
      const fullStartStr =
        startRule?.fullDayStartTime ?? policy?.fullDayWindowStart ?? null;
      const fullEndStr =
        startRule?.fullDayEndTime ?? policy?.fullDayWindowEnd ?? null;

      if (!fullStartStr || !fullEndStr) {
        const msg = `Full-day operating window is not configured for ${center.name}.`;
        configurationWarnings.push(msg);
        unavailabilityReasons.push(msg);
      } else {
        const reqStartParts = utcToZonedParts(input.startTime, tz);
        const reqEndParts = utcToZonedParts(input.endTime, tz);
        const fullStartMin = parseHhmmToMinutes(fullStartStr);
        const fullEndMin = parseHhmmToMinutes(fullEndStr);

        if (reqStartParts.dateKey !== reqEndParts.dateKey) {
          unavailabilityReasons.push(
            "Full-day bookings must fall within a single local operating day; use OVERNIGHT for cross-midnight care."
          );
        } else if (
          reqStartParts.minutesSinceMidnight < fullStartMin ||
          reqEndParts.minutesSinceMidnight > fullEndMin
        ) {
          unavailabilityReasons.push(
            `Full-day booking must fall within the configured operating window (${fullStartStr}–${fullEndStr} ${tz}).`
          );
        }
      }
    }

    // Validate OVERNIGHT cross-midnight window & rule eligibility
    if (input.careType === "OVERNIGHT") {
      const startRule = startSegment
        ? ruleByDay.get(startSegment.dayOfWeek)
        : undefined;
      if (startRule && !startRule.supportsOvernight) {
        unavailabilityReasons.push(
          "Centre availability rule does not support overnight care starting on this weekday."
        );
      }
      const ovStartStr =
        startRule?.overnightStartTime ?? policy?.overnightWindowStart ?? null;
      const ovEndStr =
        startRule?.overnightEndTime ?? policy?.overnightWindowEnd ?? null;

      if (!ovStartStr || !ovEndStr) {
        const msg = `Overnight operating window is not configured for ${center.name}.`;
        configurationWarnings.push(msg);
        unavailabilityReasons.push(msg);
      } else if (daySegments.length < 2) {
        unavailabilityReasons.push(
          "Overnight bookings must span across midnight onto an eligible following local date."
        );
      } else {
        const reqStartParts = utcToZonedParts(input.startTime, tz);
        const reqEndParts = utcToZonedParts(input.endTime, tz);
        const ovStartMin = parseHhmmToMinutes(ovStartStr);
        const ovEndMin = parseHhmmToMinutes(ovEndStr);

        if (reqStartParts.minutesSinceMidnight < ovStartMin) {
          unavailabilityReasons.push(
            `Overnight care cannot start before configured overnight check-in window (${ovStartStr} ${tz}).`
          );
        }
        if (reqEndParts.minutesSinceMidnight > ovEndMin) {
          unavailabilityReasons.push(
            `Overnight care cannot end after configured overnight checkout cutoff (${ovEndStr} ${tz}).`
          );
        }
      }
    }

    // Check operating hours on EVERY spanned local calendar day
    for (let idx = 0; idx < daySegments.length; idx++) {
      const seg = daySegments[idx]!;
      const dayRule = ruleByDay.get(seg.dayOfWeek);

      if (dayRule) {
        if (dayRule.isClosed) {
          unavailabilityReasons.push(
            `${center.name} is closed on ${seg.dateKey}.`
          );
          continue;
        }
        if (
          input.careType === "OVERNIGHT" &&
          idx === 0 &&
          !dayRule.supportsOvernight
        ) {
          unavailabilityReasons.push(
            `${center.name} does not offer overnight care starting on ${seg.dateKey}.`
          );
          continue;
        }

        const ruleOpenMin = specialHoursOverride
          ? specialHoursOverride.openMin
          : parseHhmmToMinutes(dayRule.openTime);
        const ruleCloseMin = specialHoursOverride
          ? specialHoursOverride.closeMin
          : dayRule.closeTime === "23:59" &&
              (dayRule.supportsOvernight || center.is24x7)
            ? 1440
            : parseHhmmToMinutes(dayRule.closeTime);

        if (input.careType === "OVERNIGHT") {
          // For cross-midnight overnight bookings on overnight-enabled days,
          // check the configured overnight window rather than daytime-only open/close
          if (idx === 0) {
            const ovStartStr =
              dayRule.overnightStartTime ?? policy?.overnightWindowStart;
            const minStart = ovStartStr
              ? Math.min(ruleOpenMin, parseHhmmToMinutes(ovStartStr))
              : ruleOpenMin;
            if (seg.localStartMinutes < minStart) {
              unavailabilityReasons.push(
                `Requested start time on ${seg.dateKey} is outside operating hours.`
              );
            }
          } else if (idx === daySegments.length - 1) {
            const ovEndStr =
              dayRule.overnightEndTime ?? policy?.overnightWindowEnd;
            const maxEnd = ovEndStr
              ? Math.max(ruleCloseMin, parseHhmmToMinutes(ovEndStr))
              : ruleCloseMin;
            if (seg.localEndMinutes > maxEnd) {
              unavailabilityReasons.push(
                `Requested end time on ${seg.dateKey} is outside overnight checkout hours.`
              );
            }
          }
        } else {
          if (
            seg.localStartMinutes < ruleOpenMin ||
            seg.localEndMinutes > ruleCloseMin
          ) {
            unavailabilityReasons.push(
              `Requested interval on ${seg.dateKey} falls outside configured operating hours (${dayRule.openTime}–${dayRule.closeTime} ${tz}).`
            );
          }
        }
      } else {
        // Fallback to existing `centers.operatingHours` JSONB when no day-specific rule row exists
        const [shortKey, longKey] = getLegacyDayKeys(seg.dayOfWeek);
        const hoursMap = center.operatingHours ?? {};
        const entry = hoursMap[shortKey] ?? hoursMap[longKey];

        if (!entry) {
          const msg = `No operating hours or availability rule configured for ${center.name} on ${seg.dateKey}.`;
          configurationWarnings.push(msg);
          unavailabilityReasons.push(msg);
        } else if (entry.closed) {
          unavailabilityReasons.push(
            `${center.name} is closed on ${seg.dateKey}.`
          );
        } else if (!entry.is24Hours) {
          const openMin = specialHoursOverride
            ? specialHoursOverride.openMin
            : parseHhmmToMinutes(entry.open);
          const closeMin = specialHoursOverride
            ? specialHoursOverride.closeMin
            : parseHhmmToMinutes(entry.close);
          if (
            seg.localStartMinutes < openMin ||
            seg.localEndMinutes > closeMin
          ) {
            unavailabilityReasons.push(
              `Requested interval on ${seg.dateKey} falls outside declared operating hours (${entry.open}–${entry.close} ${tz}).`
            );
          }
        }
      }
    }
  }

  // 10. Centre-wide & age-group-specific capacity assessment across exact event subintervals
  const capacity = await evaluateIntervalCapacity(
    {
      centerId: center.id,
      ageGroup: effectiveAgeGroup,
      startTime: input.startTime,
      endTime: input.endTime,
      requestedUnits: childrenCount,
      excludeBookingId: input.excludeBookingId,
      now,
    },
    executor
  );
  unavailabilityReasons.push(...capacity.blockingReasons);

  // 11. Caregiver shift coverage & ratio enforcement across subintervals
  const staffing = await evaluateCaregiverCoverageForInterval(
    {
      centerId: center.id,
      ageGroup: effectiveAgeGroup,
      startTime: input.startTime,
      endTime: input.endTime,
      existingAgeGroupPeakChildren: capacity.ageGroupPeakAllocated,
      overlappingAllocations: capacity.overlappingAllocations,
      requestedChildrenCount: childrenCount,
      ratio: capacity.ratio,
      requiredCertifications: input.requiredCertifications,
      requestedCaregiverIds: input.requestedCaregiverIds,
      excludeBookingId: input.excludeBookingId,
      now,
    },
    executor
  );
  unavailabilityReasons.push(...staffing.blockingReasons);

  // 12. Itemized price quote preview (non-throwing if policy/rate missing so warnings surface cleanly)
  let quotePreview: BookingPricingSnapshot | null = null;
  if (policy) {
    try {
      quotePreview = await calculateBookingQuote(
        {
          centerId: center.id,
          careType: input.careType,
          startTime: input.startTime,
          endTime: input.endTime,
          childrenCount,
        },
        executor
      );
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : "Pricing policy incomplete for requested care type.";
      configurationWarnings.push(msg);
      unavailabilityReasons.push(msg);
    }
  }

  const dedupedReasons = Array.from(new Set(unavailabilityReasons));
  const dedupedWarnings = Array.from(new Set(configurationWarnings));

  const remainingEligibleCapacity =
    dedupedReasons.length === 0
      ? Math.min(
          capacity.effectiveRemainingCapacity,
          staffing.remainingSupervisionSlots
        )
      : 0;

  return {
    centerId: center.id,
    centerName: center.name,
    timezone: center.timezone,
    requestedInterval: {
      startTime: input.startTime.toISOString(),
      endTime: input.endTime.toISOString(),
      durationMinutes,
    },
    careType: input.careType,
    ageGroup: effectiveAgeGroup,
    childrenCount,
    available: dedupedReasons.length === 0 && remainingEligibleCapacity >= childrenCount,
    remainingEligibleCapacity,
    centerCapacity: {
      approvedCapacity: capacity.approvedCenterCapacity,
      effectiveCapacity: capacity.effectiveCenterCapacity,
      peakAllocated: capacity.centerPeakAllocated,
      remainingCapacity: capacity.centerRemainingCapacity,
    },
    ageGroupCapacity: {
      maxCapacity: capacity.ageGroupMaxCapacity,
      peakAllocated: capacity.ageGroupPeakAllocated,
      remainingCapacity: capacity.ageGroupRemainingCapacity,
      caregiverRatio: capacity.ratio?.formatted ?? null,
    },
    staffingCoverage: {
      sufficient: staffing.sufficient,
      eligibleCaregiversOnDuty: staffing.eligibleCaregiversOnDuty,
      requiredCaregivers: staffing.requiredCaregiversForDemand,
      remainingSupervisionSlots: staffing.remainingSupervisionSlots,
    },
    restrictions: {
      overnightEnabled: center.overnightEnabled,
      overnightSafetyPolicyVerified: Boolean(policy?.overnightSafetyPolicyVerified),
      activeExceptions: exceptions.map((e) => ({
        exceptionType: e.exceptionType,
        startTime: e.startTime.toISOString(),
        endTime: e.endTime.toISOString(),
        reason: e.reason,
      })),
    },
    quotePreview,
    childAgeEligibility: childAgeEval
      ? {
          eligible: childAgeEval.eligible,
          reliableForConfirmation: childAgeEval.reliableForConfirmation,
          calculatedAgeMonthsAtStart: childAgeEval.calculatedAgeMonthsAtStart,
          calculatedAgeMonthsAtEnd: childAgeEval.calculatedAgeMonthsAtEnd,
          matchedAgeGroup: childAgeEval.matchedAgeGroup,
          crossedAgeGroupThreshold: childAgeEval.crossedAgeGroupThreshold,
          warnings: childAgeEval.warnings,
        }
      : null,
    unavailabilityReasons: dedupedReasons,
    configurationWarnings: dedupedWarnings,
    transactionalRevalidationRequired: true,
    calculatedAt: now.toISOString(),
  };
}

/**
 * Generates bounded candidate availability slots for a centre in its configured IANA timezone.
 * Enforces a strict maximum search window (14 days) to prevent expensive unbounded scans.
 */
export async function getCenterAvailabilitySlots(params: {
  centerId: string;
  date: string; // YYYY-MM-DD in centre local calendar
  days?: number;
  careType: CareType;
  ageGroup: string;
  slotDurationMinutes?: number;
  childrenCount?: number;
}) {
  const dateMatch = params.date.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!dateMatch) {
    throw new AdminAuthError(
      "INVALID_DATE_PARAM",
      "Query parameter 'date' must use YYYY-MM-DD format.",
      400
    );
  }

  const days = Math.min(MAX_SLOT_SEARCH_DAYS, Math.max(1, params.days ?? 1));
  const [center] = await db
    .select()
    .from(centers)
    .where(eq(centers.id, params.centerId))
    .limit(1);

  if (!center) {
    throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
  }

  if (!isValidIanaTimeZone(center.timezone)) {
    throw new AdminAuthError(
      "CENTER_TIMEZONE_NOT_CONFIGURED",
      `Centre "${center.name}" must have a valid IANA timezone configured before listing availability slots.`,
      422
    );
  }

  const tz = center.timezone!.trim();
  const [availRules, policyRows] = await Promise.all([
    db
      .select()
      .from(centerAvailabilityRules)
      .where(
        and(
          eq(centerAvailabilityRules.centerId, center.id),
          eq(centerAvailabilityRules.isActive, true)
        )
      ),
    db
      .select()
      .from(centerBookingPolicies)
      .where(eq(centerBookingPolicies.centerId, center.id))
      .limit(1),
  ]);

  const ruleByDay = new Map(availRules.map((r) => [r.dayOfWeek, r]));
  const policy = policyRows[0] ?? null;

  const startYear = Number(dateMatch[1]);
  const startMonth = Number(dateMatch[2]);
  const startDay = Number(dateMatch[3]);
  const slotStepMinutes = Math.max(30, Math.min(240, params.slotDurationMinutes ?? 60));

  const slots: Array<{
    startTime: string;
    endTime: string;
    available: boolean;
    remainingEligibleCapacity: number;
    unavailabilityReasons: string[];
  }> = [];

  for (let dOffset = 0; dOffset < days; dOffset++) {
    const cal = addCalendarDays(startYear, startMonth, startDay, dOffset);
    const middayUtc = localWallTimeToUtc({
      year: cal.year,
      month: cal.month,
      day: cal.day,
      hour: 12,
      minute: 0,
      timeZone: tz,
    }).utcDate;
    const dayOfWeek = utcToZonedParts(middayUtc, tz).dayOfWeek;
    const rule = ruleByDay.get(dayOfWeek);

    if (params.careType === "FULL_DAY") {
      const startStr = rule?.fullDayStartTime ?? policy?.fullDayWindowStart;
      const endStr = rule?.fullDayEndTime ?? policy?.fullDayWindowEnd;
      if (!startStr || !endStr) continue;
      const sMin = parseHhmmToMinutes(startStr);
      const eMin = parseHhmmToMinutes(endStr);
      try {
        const sUtc = localWallTimeToUtc({
          year: cal.year,
          month: cal.month,
          day: cal.day,
          hour: Math.floor(sMin / 60),
          minute: sMin % 60,
          timeZone: tz,
        }).utcDate;
        const eUtc = localWallTimeToUtc({
          year: cal.year,
          month: cal.month,
          day: cal.day,
          hour: Math.floor(eMin / 60),
          minute: eMin % 60,
          timeZone: tz,
        }).utcDate;
        const res = await checkCenterAvailability({
          centerId: center.id,
          startTime: sUtc,
          endTime: eUtc,
          careType: "FULL_DAY",
          ageGroup: params.ageGroup,
          childrenCount: params.childrenCount,
        });
        slots.push({
          startTime: sUtc.toISOString(),
          endTime: eUtc.toISOString(),
          available: res.available,
          remainingEligibleCapacity: res.remainingEligibleCapacity,
          unavailabilityReasons: res.unavailabilityReasons,
        });
      } catch {
        // Skip DST nonexistent wall times
      }
    } else if (params.careType === "OVERNIGHT") {
      const startStr = rule?.overnightStartTime ?? policy?.overnightWindowStart;
      const endStr = rule?.overnightEndTime ?? policy?.overnightWindowEnd;
      if (!startStr || !endStr) continue;
      const sMin = parseHhmmToMinutes(startStr);
      const eMin = parseHhmmToMinutes(endStr);
      const nextCal = addCalendarDays(cal.year, cal.month, cal.day, 1);
      try {
        const sUtc = localWallTimeToUtc({
          year: cal.year,
          month: cal.month,
          day: cal.day,
          hour: Math.floor(sMin / 60),
          minute: sMin % 60,
          timeZone: tz,
        }).utcDate;
        const eUtc = localWallTimeToUtc({
          year: nextCal.year,
          month: nextCal.month,
          day: nextCal.day,
          hour: Math.floor(eMin / 60),
          minute: eMin % 60,
          timeZone: tz,
        }).utcDate;
        const res = await checkCenterAvailability({
          centerId: center.id,
          startTime: sUtc,
          endTime: eUtc,
          careType: "OVERNIGHT",
          ageGroup: params.ageGroup,
          childrenCount: params.childrenCount,
        });
        slots.push({
          startTime: sUtc.toISOString(),
          endTime: eUtc.toISOString(),
          available: res.available,
          remainingEligibleCapacity: res.remainingEligibleCapacity,
          unavailabilityReasons: res.unavailabilityReasons,
        });
      } catch {
        // Skip DST nonexistent wall times
      }
    } else {
      // HOURLY slots across configured day rule or legacy operatingHours
      const openStr = rule?.openTime ?? null;
      const closeStr = rule?.closeTime ?? null;
      if (!openStr || !closeStr || rule?.isClosed) continue;
      const openMin = parseHhmmToMinutes(openStr);
      const closeMin = parseHhmmToMinutes(closeStr);

      for (
        let curMin = openMin;
        curMin + slotStepMinutes <= closeMin;
        curMin += slotStepMinutes
      ) {
        try {
          const sUtc = localWallTimeToUtc({
            year: cal.year,
            month: cal.month,
            day: cal.day,
            hour: Math.floor(curMin / 60),
            minute: curMin % 60,
            timeZone: tz,
          }).utcDate;
          const eUtc = new Date(sUtc.getTime() + slotStepMinutes * 60_000);
          const res = await checkCenterAvailability({
            centerId: center.id,
            startTime: sUtc,
            endTime: eUtc,
            careType: "HOURLY",
            ageGroup: params.ageGroup,
            childrenCount: params.childrenCount,
          });
          slots.push({
            startTime: sUtc.toISOString(),
            endTime: eUtc.toISOString(),
            available: res.available,
            remainingEligibleCapacity: res.remainingEligibleCapacity,
            unavailabilityReasons: res.unavailabilityReasons,
          });
        } catch {
          // Skip DST gap times
        }
      }
    }
  }

  return {
    centerId: center.id,
    centerName: center.name,
    timezone: tz,
    careType: params.careType,
    ageGroup: params.ageGroup,
    date: params.date,
    days,
    slots,
    transactionalRevalidationRequired: true,
    calculatedAt: new Date().toISOString(),
  };
}

export async function getCenterCapacityOverview(params: {
  centerId: string;
  startTime: Date;
  endTime: Date;
}) {
  return getCenterCapacityUtilization(params);
}
