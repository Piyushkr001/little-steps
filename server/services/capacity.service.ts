import crypto from "node:crypto";
import { and, desc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import {
  bookingAllocations,
  bookings,
  capacityRules,
  centerAvailabilityExceptions,
  centerAvailabilityRules,
  centerBookingPolicies,
  centers,
  children,
} from "../../config/schema";
import type {
  AuthenticatedAdmin,
  AvailabilityExceptionType,
  CareType,
} from "../../lib/admin/types";
import { AdminAuthError } from "./admin-auth.service";
import { recordAdminAuditLog } from "./audit.service";
import {
  assertValidCenterTimeZone,
  intervalsOverlap,
  isValidIanaTimeZone,
} from "./timezone.utils";

export const CAPACITY_CONSUMING_ALLOCATION_STATUSES = [
  "HELD",
  "CONFIRMED",
  "CHECKED_IN",
] as const;

export interface ParsedCaregiverRatio {
  staffCount: number;
  childrenPerStaff: number;
  formatted: string;
}

/**
 * Parses and validates a childcare caregiver ratio from structured numeric fields
 * (`staffCount`, `childrenPerStaff`) or the legacy validated `caregiverRatio` string (`"1:4"`).
 * Never falls back to an invented legal ratio when invalid or missing.
 */
export function parseCaregiverRatio(rule: {
  caregiverRatio?: string | null;
  staffCount?: number | null;
  childrenPerStaff?: number | null;
}): ParsedCaregiverRatio {
  if (
    typeof rule.staffCount === "number" &&
    typeof rule.childrenPerStaff === "number" &&
    Number.isInteger(rule.staffCount) &&
    Number.isInteger(rule.childrenPerStaff) &&
    rule.staffCount > 0 &&
    rule.childrenPerStaff > 0
  ) {
    return {
      staffCount: rule.staffCount,
      childrenPerStaff: rule.childrenPerStaff,
      formatted: `${rule.staffCount}:${rule.childrenPerStaff}`,
    };
  }

  const raw = rule.caregiverRatio?.trim() ?? "";
  const match = raw.match(/^([1-9]\d*):([1-9]\d*)$/);
  if (!match) {
    throw new AdminAuthError(
      "INVALID_CAREGIVER_RATIO_CONFIG",
      `Invalid caregiver ratio configuration "${raw}". Configure an explicit positive N:M ratio (e.g. 1:4).`,
      422
    );
  }

  const staffCount = Number(match[1]);
  const childrenPerStaff = Number(match[2]);
  return {
    staffCount,
    childrenPerStaff,
    formatted: `${staffCount}:${childrenPerStaff}`,
  };
}

/**
 * Derives two deterministic signed 32-bit integers from a resource key so
 * `pg_advisory_xact_lock(int4, int4)` serializes concurrent capacity mutations
 * across application instances without cross-centre blocking.
 */
function deriveAdvisoryLockPair(resourceKey: string): [number, number] {
  const digest = crypto.createHash("sha256").update(resourceKey).digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

/**
 * Acquires a deterministic transaction-scoped PostgreSQL advisory lock and a
 * `FOR UPDATE` row lock on the centre(s). Always locks centres in lexicographical
 * ID order to guarantee deadlock freedom across multi-centre operations.
 */
export async function acquireCenterCapacityLocks(
  tx: DbClientOrTx,
  centerIds: string[]
): Promise<void> {
  const uniqueSorted = Array.from(new Set(centerIds.filter(Boolean))).sort();

  for (const centerId of uniqueSorted) {
    const [k1, k2] = deriveAdvisoryLockPair(`little-steps:center-cap:${centerId}`);
    if (typeof tx.execute === "function") {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${k1}, ${k2})`);
    }

    const queryBuilder = tx
      .select({ id: centers.id })
      .from(centers)
      .where(eq(centers.id, centerId))
      .limit(1) as {
      for?: (strength: "update") => Promise<Array<{ id: string }>>;
      then: PromiseLike<Array<{ id: string }>>["then"];
    };

    if (typeof queryBuilder.for === "function") {
      await queryBuilder.for("update");
    } else {
      await queryBuilder;
    }
  }
}

export interface AllocationIntervalLike {
  bookingId: string;
  ageGroup: string;
  allocationStart: Date;
  allocationEnd: Date;
  capacityUnits: number;
  status: string;
  holdExpiresAt: Date | null;
}

/**
 * Exact sweep-line peak-concurrency algorithm over half-open intervals `[start, end)`.
 *
 * Adjacent intervals `[10:00, 12:00)` and `[12:00, 14:00)` process release (-units)
 * BEFORE acquisition (+units) at identical timestamps, ensuring back-to-back bookings
 * never double-count capacity while partial overlaps across midnight are counted accurately.
 */
export function computePeakAllocatedUnits(
  allocations: readonly AllocationIntervalLike[],
  queryStart: Date,
  queryEnd: Date,
  options?: {
    ageGroup?: string;
    excludeBookingId?: string;
    now?: Date;
  }
): number {
  const now = options?.now ?? new Date();
  const qStartMs = queryStart.getTime();
  const qEndMs = queryEnd.getTime();
  if (qEndMs <= qStartMs) return 0;

  const targetAgeGroup = options?.ageGroup?.trim().toLowerCase();
  const events: Array<{ timeMs: number; delta: number }> = [];

  for (const alloc of allocations) {
    if (options?.excludeBookingId && alloc.bookingId === options.excludeBookingId) {
      continue;
    }
    if (
      alloc.status !== "CONFIRMED" &&
      alloc.status !== "CHECKED_IN" &&
      alloc.status !== "HELD"
    ) {
      continue;
    }
    if (
      alloc.status === "HELD" &&
      (!alloc.holdExpiresAt || alloc.holdExpiresAt.getTime() <= now.getTime())
    ) {
      continue;
    }
    if (
      targetAgeGroup &&
      alloc.ageGroup.trim().toLowerCase() !== targetAgeGroup
    ) {
      continue;
    }

    const clippedStart = Math.max(qStartMs, alloc.allocationStart.getTime());
    const clippedEnd = Math.min(qEndMs, alloc.allocationEnd.getTime());
    if (clippedEnd <= clippedStart) continue;

    events.push({ timeMs: clippedStart, delta: alloc.capacityUnits });
    events.push({ timeMs: clippedEnd, delta: -alloc.capacityUnits });
  }

  if (events.length === 0) return 0;

  // Sort by timestamp ascending; on ties, process negative (end) events before positive (start)
  // so half-open intervals `[a, b)` and `[b, c)` never overlap at `b`.
  events.sort((a, b) => a.timeMs - b.timeMs || a.delta - b.delta);

  let running = 0;
  let peak = 0;
  for (const ev of events) {
    running += ev.delta;
    if (running > peak) {
      peak = running;
    }
  }
  return peak;
}

/**
 * Loads all capacity-consuming allocations overlapping `[startTime, endTime)` for a centre
 * using indexed time-range predicates (`allocationStart < endTime AND allocationEnd > startTime`).
 */
export async function queryOverlappingActiveAllocations(
  centerId: string,
  startTime: Date,
  endTime: Date,
  executor: DbClientOrTx = db
) {
  return executor
    .select()
    .from(bookingAllocations)
    .where(
      and(
        eq(bookingAllocations.centerId, centerId),
        inArray(bookingAllocations.status, [...CAPACITY_CONSUMING_ALLOCATION_STATUSES]),
        lt(bookingAllocations.allocationStart, endTime),
        gt(bookingAllocations.allocationEnd, startTime)
      )
    );
}

/**
 * Expires any stale PostgreSQL `HELD` allocations whose `holdExpiresAt <= now`.
 * DB-backed and safe across multiple serverless/container instances (no in-memory timers).
 */
export async function expireStaleBookingHolds(
  centerId?: string,
  executor: DbClientOrTx = db,
  now = new Date()
): Promise<number> {
  const condition = centerId
    ? and(
        eq(bookingAllocations.centerId, centerId),
        eq(bookingAllocations.status, "HELD"),
        lt(bookingAllocations.holdExpiresAt, now)
      )
    : and(
        eq(bookingAllocations.status, "HELD"),
        lt(bookingAllocations.holdExpiresAt, now)
      );

  const expired = await executor
    .update(bookingAllocations)
    .set({
      status: "EXPIRED",
      releasedAt: now,
      releaseReason: "Temporary reservation hold expired automatically.",
      updatedAt: now,
    })
    .where(condition)
    .returning({ id: bookingAllocations.id });

  return expired.length;
}

export interface IntervalCapacityAssessment {
  approvedCenterCapacity: number;
  effectiveCenterCapacity: number;
  reducedCapacityApplied: boolean;
  centerPeakAllocated: number;
  centerRemainingCapacity: number;
  ageGroupRuleFound: boolean;
  ageGroupMaxCapacity: number | null;
  ageGroupPeakAllocated: number;
  ageGroupRemainingCapacity: number;
  effectiveRemainingCapacity: number;
  ratio: ParsedCaregiverRatio | null;
  blockingReasons: string[];
}

/**
 * Evaluates centre-wide AND age-group-specific capacity limits for a requested interval.
 * The most restrictive applicable limit always controls availability.
 * Approved centre capacity is never silently modified.
 */
export async function evaluateIntervalCapacity(
  params: {
    centerId: string;
    ageGroup: string;
    startTime: Date;
    endTime: Date;
    requestedUnits?: number;
    excludeBookingId?: string;
    now?: Date;
  },
  executor: DbClientOrTx = db
): Promise<IntervalCapacityAssessment> {
  const now = params.now ?? new Date();
  const requestedUnits = params.requestedUnits ?? 1;

  const [centerRows, rulesRows, exceptionRows, overlappingAllocations] =
    await Promise.all([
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
      executor
        .select()
        .from(centerAvailabilityExceptions)
        .where(
          and(
            eq(centerAvailabilityExceptions.centerId, params.centerId),
            eq(centerAvailabilityExceptions.isActive, true),
            lt(centerAvailabilityExceptions.startTime, params.endTime),
            gt(centerAvailabilityExceptions.endTime, params.startTime)
          )
        ),
      queryOverlappingActiveAllocations(
        params.centerId,
        params.startTime,
        params.endTime,
        executor
      ),
    ]);

  const center = centerRows[0];
  if (!center) {
    throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
  }

  const blockingReasons: string[] = [];
  let effectiveCenterCapacity = center.approvedCapacity;
  let reducedCapacityApplied = false;

  for (const exc of exceptionRows) {
    if (
      exc.exceptionType === "REDUCED_CAPACITY" ||
      exc.exceptionType === "STAFFING_SHORTAGE"
    ) {
      if (exc.reducedCapacity !== null && exc.reducedCapacity !== undefined) {
        // Exception can NEVER raise capacity above independently approved limit
        const clamped = Math.min(center.approvedCapacity, Math.max(0, exc.reducedCapacity));
        if (clamped < effectiveCenterCapacity) {
          effectiveCenterCapacity = clamped;
          reducedCapacityApplied = true;
        }
      }
    }
  }

  const normalizedAgeGroup = params.ageGroup.trim().toLowerCase();
  const matchedRule = rulesRows.find(
    (r) => r.ageGroup.trim().toLowerCase() === normalizedAgeGroup
  );

  const centerPeakAllocated = computePeakAllocatedUnits(
    overlappingAllocations,
    params.startTime,
    params.endTime,
    { excludeBookingId: params.excludeBookingId, now }
  );

  const ageGroupPeakAllocated = computePeakAllocatedUnits(
    overlappingAllocations,
    params.startTime,
    params.endTime,
    {
      ageGroup: params.ageGroup,
      excludeBookingId: params.excludeBookingId,
      now,
    }
  );

  const centerRemainingCapacity = Math.max(
    0,
    effectiveCenterCapacity - centerPeakAllocated
  );

  let ratio: ParsedCaregiverRatio | null = null;
  let ageGroupMaxCapacity: number | null = null;
  let ageGroupRemainingCapacity = 0;

  if (!matchedRule) {
    blockingReasons.push(
      `No active capacity rule is configured for age group "${params.ageGroup}" at ${center.name}.`
    );
  } else {
    ageGroupMaxCapacity = Math.min(
      effectiveCenterCapacity,
      matchedRule.maxChildren
    );
    ageGroupRemainingCapacity = Math.max(
      0,
      ageGroupMaxCapacity - ageGroupPeakAllocated
    );
    try {
      ratio = parseCaregiverRatio(matchedRule);
    } catch (err) {
      blockingReasons.push(
        err instanceof Error
          ? err.message
          : `Invalid caregiver ratio configured for "${params.ageGroup}".`
      );
    }
  }

  const effectiveRemainingCapacity = matchedRule
    ? Math.min(centerRemainingCapacity, ageGroupRemainingCapacity)
    : 0;

  if (centerRemainingCapacity < requestedUnits) {
    blockingReasons.push(
      `Centre capacity limit reached for requested interval (${centerPeakAllocated}/${effectiveCenterCapacity} allocated).`
    );
  }
  if (matchedRule && ageGroupRemainingCapacity < requestedUnits) {
    blockingReasons.push(
      `Age-group "${params.ageGroup}" capacity limit reached for requested interval (${ageGroupPeakAllocated}/${ageGroupMaxCapacity} allocated).`
    );
  }

  return {
    approvedCenterCapacity: center.approvedCapacity,
    effectiveCenterCapacity,
    reducedCapacityApplied,
    centerPeakAllocated,
    centerRemainingCapacity,
    ageGroupRuleFound: Boolean(matchedRule),
    ageGroupMaxCapacity,
    ageGroupPeakAllocated,
    ageGroupRemainingCapacity,
    effectiveRemainingCapacity,
    ratio,
    blockingReasons,
  };
}

// ==========================================
// Capacity Rules, Exceptions & Policy Management
// ==========================================

export async function getCenterCapacityRules(centerId: string) {
  const [center] = await db
    .select()
    .from(centers)
    .where(eq(centers.id, centerId))
    .limit(1);

  if (!center) {
    throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
  }

  const rules = await db
    .select()
    .from(capacityRules)
    .where(eq(capacityRules.centerId, centerId));

  return {
    centerId: center.id,
    centerName: center.name,
    approvedCapacity: center.approvedCapacity,
    rules: rules.map((r) => {
      let parsedRatio: ParsedCaregiverRatio | null = null;
      try {
        parsedRatio = parseCaregiverRatio(r);
      } catch {
        parsedRatio = null;
      }
      return {
        id: r.id,
        centerId: r.centerId,
        ageGroup: r.ageGroup,
        maxChildren: r.maxChildren,
        caregiverRatio: r.caregiverRatio,
        staffCount: r.staffCount ?? parsedRatio?.staffCount ?? null,
        childrenPerStaff:
          r.childrenPerStaff ?? parsedRatio?.childrenPerStaff ?? null,
        minAgeMonths: r.minAgeMonths,
        maxAgeMonths: r.maxAgeMonths,
        isActive: r.isActive,
        updatedAt: r.updatedAt.toISOString(),
      };
    }),
  };
}

export async function upsertCenterCapacityRules(params: {
  centerId: string;
  rules: Array<{
    ageGroup: string;
    maxChildren: number;
    caregiverRatio: string;
    staffCount?: number;
    childrenPerStaff?: number;
    minAgeMonths?: number | null;
    maxAgeMonths?: number | null;
    isActive?: boolean;
  }>;
  reason: string;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  return db.transaction(async (tx) => {
    await acquireCenterCapacityLocks(tx, [params.centerId]);

    const [center] = await tx
      .select()
      .from(centers)
      .where(eq(centers.id, params.centerId))
      .limit(1);

    if (!center) {
      throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
    }

    const existingRules = await tx
      .select()
      .from(capacityRules)
      .where(eq(capacityRules.centerId, center.id));

    const existingByGroup = new Map(
      existingRules.map((r) => [r.ageGroup.trim().toLowerCase(), r])
    );

    const now = new Date();
    const results = [];

    for (const item of params.rules) {
      if (item.maxChildren > center.approvedCapacity) {
        throw new AdminAuthError(
          "AGE_GROUP_EXCEEDS_APPROVED_CAPACITY",
          `Age-group limit (${item.maxChildren}) for "${item.ageGroup}" cannot exceed the centre's independently approved capacity (${center.approvedCapacity}).`,
          400
        );
      }
      const parsedRatio = parseCaregiverRatio({
        caregiverRatio: item.caregiverRatio,
        staffCount: item.staffCount,
        childrenPerStaff: item.childrenPerStaff,
      });

      const key = item.ageGroup.trim().toLowerCase();
      const existing = existingByGroup.get(key);

      if (existing) {
        const [updated] = await tx
          .update(capacityRules)
          .set({
            maxChildren: item.maxChildren,
            caregiverRatio: parsedRatio.formatted,
            staffCount: parsedRatio.staffCount,
            childrenPerStaff: parsedRatio.childrenPerStaff,
            minAgeMonths: item.minAgeMonths ?? existing.minAgeMonths,
            maxAgeMonths: item.maxAgeMonths ?? existing.maxAgeMonths,
            isActive: item.isActive ?? true,
            updatedAt: now,
          })
          .where(eq(capacityRules.id, existing.id))
          .returning();
        results.push(updated);
      } else {
        const [created] = await tx
          .insert(capacityRules)
          .values({
            centerId: center.id,
            ageGroup: item.ageGroup.trim(),
            maxChildren: item.maxChildren,
            caregiverRatio: parsedRatio.formatted,
            staffCount: parsedRatio.staffCount,
            childrenPerStaff: parsedRatio.childrenPerStaff,
            minAgeMonths: item.minAgeMonths ?? null,
            maxAgeMonths: item.maxAgeMonths ?? null,
            isActive: item.isActive ?? true,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        results.push(created);
      }
    }

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "CENTER_CAPACITY_RULES_UPDATED",
        entityType: "CENTER",
        entityId: center.id,
        summary: `Updated ${results.length} age-group capacity rule(s) for ${center.name}. Reason: ${params.reason}`,
        newState: {
          reason: params.reason,
          rules: results.map((r) => ({
            ageGroup: r.ageGroup,
            maxChildren: r.maxChildren,
            caregiverRatio: r.caregiverRatio,
            isActive: r.isActive,
          })),
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return results;
  });
}

export async function getCenterCapacityUtilization(params: {
  centerId: string;
  startTime: Date;
  endTime: Date;
}) {
  const [center] = await db
    .select()
    .from(centers)
    .where(eq(centers.id, params.centerId))
    .limit(1);

  if (!center) {
    throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
  }

  await expireStaleBookingHolds(center.id);

  const [rules, allocations, checkedInBookings, exceptions] = await Promise.all([
    db
      .select()
      .from(capacityRules)
      .where(
        and(eq(capacityRules.centerId, center.id), eq(capacityRules.isActive, true))
      ),
    queryOverlappingActiveAllocations(center.id, params.startTime, params.endTime),
    db
      .select({ id: bookings.id })
      .from(bookings)
      .where(
        and(eq(bookings.centerId, center.id), eq(bookings.status, "CHECKED_IN"))
      ),
    db
      .select()
      .from(centerAvailabilityExceptions)
      .where(
        and(
          eq(centerAvailabilityExceptions.centerId, center.id),
          eq(centerAvailabilityExceptions.isActive, true),
          lt(centerAvailabilityExceptions.startTime, params.endTime),
          gt(centerAvailabilityExceptions.endTime, params.startTime)
        )
      ),
  ]);

  let effectiveCenterCapacity = center.approvedCapacity;
  for (const exc of exceptions) {
    if (
      (exc.exceptionType === "REDUCED_CAPACITY" ||
        exc.exceptionType === "STAFFING_SHORTAGE") &&
      exc.reducedCapacity !== null
    ) {
      effectiveCenterCapacity = Math.min(
        effectiveCenterCapacity,
        Math.max(0, exc.reducedCapacity)
      );
    }
  }

  const now = new Date();
  const centerPeakAllocated = computePeakAllocatedUnits(
    allocations,
    params.startTime,
    params.endTime,
    { now }
  );

  const ageGroupBreakdown = rules.map((r) => {
    const peak = computePeakAllocatedUnits(
      allocations,
      params.startTime,
      params.endTime,
      { ageGroup: r.ageGroup, now }
    );
    const effectiveLimit = Math.min(effectiveCenterCapacity, r.maxChildren);
    return {
      ageGroup: r.ageGroup,
      maxChildren: r.maxChildren,
      effectiveLimit,
      peakAllocated: peak,
      remainingCapacity: Math.max(0, effectiveLimit - peak),
      utilizationPercent:
        effectiveLimit > 0 ? Math.round((peak / effectiveLimit) * 100) : 100,
      caregiverRatio: r.caregiverRatio,
    };
  });

  return {
    centerId: center.id,
    centerName: center.name,
    timezone: center.timezone,
    interval: {
      startTime: params.startTime.toISOString(),
      endTime: params.endTime.toISOString(),
    },
    approvedCapacity: center.approvedCapacity,
    effectiveCenterCapacity,
    peakReservedUnits: centerPeakAllocated,
    remainingReservedCapacity: Math.max(
      0,
      effectiveCenterCapacity - centerPeakAllocated
    ),
    reservedUtilizationPercent:
      effectiveCenterCapacity > 0
        ? Math.round((centerPeakAllocated / effectiveCenterCapacity) * 100)
        : 100,
    physicallyPresentCount: checkedInBookings.length,
    activeExceptionsCount: exceptions.length,
    ageGroupBreakdown,
    calculatedAt: now.toISOString(),
  };
}

export async function listCenterAvailabilityExceptions(params: {
  centerId: string;
  startTime?: Date;
  endTime?: Date;
}) {
  const [center] = await db
    .select({ id: centers.id, name: centers.name })
    .from(centers)
    .where(eq(centers.id, params.centerId))
    .limit(1);

  if (!center) {
    throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
  }

  const conditions = [eq(centerAvailabilityExceptions.centerId, center.id)];
  if (params.startTime && params.endTime) {
    conditions.push(lt(centerAvailabilityExceptions.startTime, params.endTime));
    conditions.push(gt(centerAvailabilityExceptions.endTime, params.startTime));
  }

  const rows = await db
    .select()
    .from(centerAvailabilityExceptions)
    .where(and(...conditions))
    .orderBy(desc(centerAvailabilityExceptions.startTime));

  return rows.map((row) => ({
    id: row.id,
    centerId: row.centerId,
    startTime: row.startTime.toISOString(),
    endTime: row.endTime.toISOString(),
    exceptionType: row.exceptionType as AvailabilityExceptionType,
    reason: row.reason,
    reducedCapacity: row.reducedCapacity,
    specialOpenTime: row.specialOpenTime,
    specialCloseTime: row.specialCloseTime,
    blocksOvernight: row.blocksOvernight,
    overrideMetadata: row.overrideMetadata,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
  }));
}

export async function createCenterAvailabilityException(params: {
  centerId: string;
  startTime: Date;
  endTime: Date;
  exceptionType: AvailabilityExceptionType;
  reason: string;
  reducedCapacity?: number | null;
  specialOpenTime?: string | null;
  specialCloseTime?: string | null;
  blocksOvernight?: boolean;
  overrideMetadata?: Record<string, unknown>;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  if (params.endTime.getTime() <= params.startTime.getTime()) {
    throw new AdminAuthError(
      "INVALID_EXCEPTION_INTERVAL",
      "Exception endTime must be strictly after startTime.",
      400
    );
  }

  return db.transaction(async (tx) => {
    await acquireCenterCapacityLocks(tx, [params.centerId]);

    const [center] = await tx
      .select()
      .from(centers)
      .where(eq(centers.id, params.centerId))
      .limit(1);

    if (!center) {
      throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
    }

    // Critical safeguard: exception MUST NOT increase capacity above approved limit
    if (
      params.reducedCapacity !== undefined &&
      params.reducedCapacity !== null &&
      params.reducedCapacity > center.approvedCapacity
    ) {
      throw new AdminAuthError(
        "EXCEPTION_CAPACITY_EXCEEDS_APPROVED",
        `Reduced capacity (${params.reducedCapacity}) cannot exceed the centre's independently approved capacity (${center.approvedCapacity}).`,
        400
      );
    }

    if (
      params.exceptionType === "REDUCED_CAPACITY" &&
      (params.reducedCapacity === undefined || params.reducedCapacity === null)
    ) {
      throw new AdminAuthError(
        "REDUCED_CAPACITY_REQUIRED",
        "REDUCED_CAPACITY exceptions must specify reducedCapacity.",
        400
      );
    }

    const now = new Date();
    const [created] = await tx
      .insert(centerAvailabilityExceptions)
      .values({
        centerId: center.id,
        startTime: params.startTime,
        endTime: params.endTime,
        exceptionType: params.exceptionType,
        reason: params.reason.trim(),
        reducedCapacity: params.reducedCapacity ?? null,
        specialOpenTime: params.specialOpenTime ?? null,
        specialCloseTime: params.specialCloseTime ?? null,
        blocksOvernight:
          params.blocksOvernight ??
          (params.exceptionType === "CLOSURE" ||
            params.exceptionType === "BLACKOUT" ||
            params.exceptionType === "EMERGENCY"),
        overrideMetadata: params.overrideMetadata ?? {},
        createdBy: params.admin.id,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    // Flag any existing overlapping CONFIRMED/CHECKED_IN bookings for operational review
    // (NEVER silently cancel confirmed bookings!)
    const overlappingBookings = await tx
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.centerId, center.id),
          inArray(bookings.status, ["CONFIRMED", "CHECKED_IN"]),
          lt(bookings.startTime, params.endTime),
          gt(bookings.endTime, params.startTime)
        )
      );

    const affectedBookingIds: string[] = [];
    if (
      overlappingBookings.length > 0 &&
      (params.exceptionType === "CLOSURE" ||
        params.exceptionType === "BLACKOUT" ||
        params.exceptionType === "EMERGENCY" ||
        params.exceptionType === "STAFFING_SHORTAGE")
    ) {
      for (const bk of overlappingBookings) {
        affectedBookingIds.push(bk.id);
        await tx
          .update(bookings)
          .set({
            hasConflict: true,
            staffingFlagged: true,
            staffingFlagReason: `Operational exception (${params.exceptionType}): ${params.reason}`,
            updatedAt: now,
          })
          .where(eq(bookings.id, bk.id));
      }
    }

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "CENTER_AVAILABILITY_EXCEPTION_CREATED",
        entityType: "CENTER_AVAILABILITY_EXCEPTION",
        entityId: created.id,
        summary: `Created ${params.exceptionType} exception for ${center.name} (${params.startTime.toISOString()} – ${params.endTime.toISOString()}). Affected bookings flagged: ${affectedBookingIds.length}`,
        newState: {
          centerId: center.id,
          exceptionType: params.exceptionType,
          reducedCapacity: created.reducedCapacity,
          affectedBookingIds,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return {
      exception: {
        ...created,
        startTime: created.startTime.toISOString(),
        endTime: created.endTime.toISOString(),
        createdAt: created.createdAt.toISOString(),
        updatedAt: created.updatedAt.toISOString(),
      },
      affectedBookingIds,
    };
  });
}

export async function getCenterAvailabilityRules(centerId: string) {
  const [center] = await db
    .select()
    .from(centers)
    .where(eq(centers.id, centerId))
    .limit(1);

  if (!center) {
    throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
  }

  const rules = await db
    .select()
    .from(centerAvailabilityRules)
    .where(eq(centerAvailabilityRules.centerId, centerId));

  return {
    centerId: center.id,
    centerName: center.name,
    timezone: center.timezone,
    overnightEnabled: center.overnightEnabled,
    rules: rules
      .sort((a, b) => a.dayOfWeek - b.dayOfWeek)
      .map((r) => ({
        ...r,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      })),
  };
}

export async function upsertCenterAvailabilityRules(params: {
  centerId: string;
  timezone?: string;
  overnightEnabled?: boolean;
  rules: Array<{
    dayOfWeek: number;
    openTime: string;
    closeTime: string;
    isClosed?: boolean;
    supportsOvernight?: boolean;
    supportedCareTypes: CareType[];
    minDurationMinutes?: number | null;
    maxDurationMinutes?: number | null;
    fullDayStartTime?: string | null;
    fullDayEndTime?: string | null;
    overnightStartTime?: string | null;
    overnightEndTime?: string | null;
    minAdvanceMinutes?: number;
    maxAdvanceDays?: number | null;
    bookingCutoffMinutes?: number;
    isActive?: boolean;
  }>;
  reason: string;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  if (params.timezone !== undefined && !isValidIanaTimeZone(params.timezone)) {
    throw new AdminAuthError(
      "INVALID_IANA_TIMEZONE",
      `Timezone "${params.timezone}" is not a valid IANA timezone identifier.`,
      400
    );
  }

  return db.transaction(async (tx) => {
    await acquireCenterCapacityLocks(tx, [params.centerId]);

    const [center] = await tx
      .select()
      .from(centers)
      .where(eq(centers.id, params.centerId))
      .limit(1);

    if (!center) {
      throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
    }

    const now = new Date();
    if (params.timezone !== undefined || params.overnightEnabled !== undefined) {
      await tx
        .update(centers)
        .set({
          timezone: params.timezone ? params.timezone.trim() : center.timezone,
          overnightEnabled: params.overnightEnabled ?? center.overnightEnabled,
          updatedAt: now,
        })
        .where(eq(centers.id, center.id));
    }

    const existing = await tx
      .select()
      .from(centerAvailabilityRules)
      .where(eq(centerAvailabilityRules.centerId, center.id));
    const existingByDay = new Map(existing.map((r) => [r.dayOfWeek, r]));

    const saved = [];
    for (const rule of params.rules) {
      const prev = existingByDay.get(rule.dayOfWeek);
      if (prev) {
        const [updated] = await tx
          .update(centerAvailabilityRules)
          .set({
            openTime: rule.openTime,
            closeTime: rule.closeTime,
            isClosed: rule.isClosed ?? false,
            supportsOvernight: rule.supportsOvernight ?? false,
            supportedCareTypes: rule.supportedCareTypes,
            minDurationMinutes: rule.minDurationMinutes ?? null,
            maxDurationMinutes: rule.maxDurationMinutes ?? null,
            fullDayStartTime: rule.fullDayStartTime ?? null,
            fullDayEndTime: rule.fullDayEndTime ?? null,
            overnightStartTime: rule.overnightStartTime ?? null,
            overnightEndTime: rule.overnightEndTime ?? null,
            minAdvanceMinutes: rule.minAdvanceMinutes ?? 0,
            maxAdvanceDays: rule.maxAdvanceDays ?? null,
            bookingCutoffMinutes: rule.bookingCutoffMinutes ?? 0,
            isActive: rule.isActive ?? true,
            updatedAt: now,
          })
          .where(eq(centerAvailabilityRules.id, prev.id))
          .returning();
        saved.push(updated);
      } else {
        const [created] = await tx
          .insert(centerAvailabilityRules)
          .values({
            centerId: center.id,
            dayOfWeek: rule.dayOfWeek,
            openTime: rule.openTime,
            closeTime: rule.closeTime,
            isClosed: rule.isClosed ?? false,
            supportsOvernight: rule.supportsOvernight ?? false,
            supportedCareTypes: rule.supportedCareTypes,
            minDurationMinutes: rule.minDurationMinutes ?? null,
            maxDurationMinutes: rule.maxDurationMinutes ?? null,
            fullDayStartTime: rule.fullDayStartTime ?? null,
            fullDayEndTime: rule.fullDayEndTime ?? null,
            overnightStartTime: rule.overnightStartTime ?? null,
            overnightEndTime: rule.overnightEndTime ?? null,
            minAdvanceMinutes: rule.minAdvanceMinutes ?? 0,
            maxAdvanceDays: rule.maxAdvanceDays ?? null,
            bookingCutoffMinutes: rule.bookingCutoffMinutes ?? 0,
            isActive: rule.isActive ?? true,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        saved.push(created);
      }
    }

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "CENTER_AVAILABILITY_RULES_UPDATED",
        entityType: "CENTER",
        entityId: center.id,
        summary: `Updated ${saved.length} availability rule(s) for ${center.name}. Reason: ${params.reason}`,
        newState: {
          timezone: params.timezone ?? center.timezone,
          overnightEnabled: params.overnightEnabled ?? center.overnightEnabled,
          daysUpdated: saved.map((s) => s.dayOfWeek),
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return saved;
  });
}

export async function getCenterBookingPolicy(centerId: string) {
  const [center] = await db
    .select({
      id: centers.id,
      name: centers.name,
      timezone: centers.timezone,
      overnightEnabled: centers.overnightEnabled,
      currency: centers.currency,
    })
    .from(centers)
    .where(eq(centers.id, centerId))
    .limit(1);

  if (!center) {
    throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
  }

  const [policy] = await db
    .select()
    .from(centerBookingPolicies)
    .where(eq(centerBookingPolicies.centerId, centerId))
    .limit(1);

  return {
    center,
    policy: policy
      ? {
          ...policy,
          createdAt: policy.createdAt.toISOString(),
          updatedAt: policy.updatedAt.toISOString(),
        }
      : null,
  };
}

export async function upsertCenterBookingPolicy(params: {
  centerId: string;
  currency: string;
  hourlyRate?: string | null;
  fullDayRate?: string | null;
  overnightRate?: string | null;
  minimumCharge?: string;
  roundingIncrementMinutes?: number;
  fullDayWindowStart?: string | null;
  fullDayWindowEnd?: string | null;
  overnightWindowStart?: string | null;
  overnightWindowEnd?: string | null;
  checkInEarlyGraceMinutes?: number;
  checkInLateGraceMinutes?: number;
  checkOutGraceMinutes?: number;
  noShowCutoffMinutes?: number;
  cancellationCutoffMinutes?: number;
  modificationCutoffMinutes?: number;
  holdDurationMinutes?: number;
  overnightSafetyPolicyVerified?: boolean;
  cancellationPolicyText?: string | null;
  reason: string;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  return db.transaction(async (tx) => {
    await acquireCenterCapacityLocks(tx, [params.centerId]);

    const [center] = await tx
      .select()
      .from(centers)
      .where(eq(centers.id, params.centerId))
      .limit(1);

    if (!center) {
      throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
    }

    const [existing] = await tx
      .select()
      .from(centerBookingPolicies)
      .where(eq(centerBookingPolicies.centerId, center.id))
      .limit(1);

    const now = new Date();
    const currency = params.currency.trim().toUpperCase();
    let saved;

    if (existing) {
      const [updated] = await tx
        .update(centerBookingPolicies)
        .set({
          policyVersion: existing.policyVersion + 1,
          currency,
          hourlyRate: params.hourlyRate ?? null,
          fullDayRate: params.fullDayRate ?? null,
          overnightRate: params.overnightRate ?? null,
          minimumCharge: params.minimumCharge ?? "0.00",
          roundingIncrementMinutes: params.roundingIncrementMinutes ?? 15,
          fullDayWindowStart: params.fullDayWindowStart ?? null,
          fullDayWindowEnd: params.fullDayWindowEnd ?? null,
          overnightWindowStart: params.overnightWindowStart ?? null,
          overnightWindowEnd: params.overnightWindowEnd ?? null,
          checkInEarlyGraceMinutes: params.checkInEarlyGraceMinutes ?? 15,
          checkInLateGraceMinutes: params.checkInLateGraceMinutes ?? 30,
          checkOutGraceMinutes: params.checkOutGraceMinutes ?? 15,
          noShowCutoffMinutes: params.noShowCutoffMinutes ?? 60,
          cancellationCutoffMinutes: params.cancellationCutoffMinutes ?? 120,
          modificationCutoffMinutes: params.modificationCutoffMinutes ?? 120,
          holdDurationMinutes: params.holdDurationMinutes ?? 15,
          overnightSafetyPolicyVerified:
            params.overnightSafetyPolicyVerified ?? false,
          cancellationPolicyText: params.cancellationPolicyText ?? null,
          updatedBy: params.admin.id,
          updatedAt: now,
        })
        .where(eq(centerBookingPolicies.id, existing.id))
        .returning();
      saved = updated;
    } else {
      const [created] = await tx
        .insert(centerBookingPolicies)
        .values({
          centerId: center.id,
          policyVersion: 1,
          currency,
          hourlyRate: params.hourlyRate ?? null,
          fullDayRate: params.fullDayRate ?? null,
          overnightRate: params.overnightRate ?? null,
          minimumCharge: params.minimumCharge ?? "0.00",
          roundingIncrementMinutes: params.roundingIncrementMinutes ?? 15,
          fullDayWindowStart: params.fullDayWindowStart ?? null,
          fullDayWindowEnd: params.fullDayWindowEnd ?? null,
          overnightWindowStart: params.overnightWindowStart ?? null,
          overnightWindowEnd: params.overnightWindowEnd ?? null,
          checkInEarlyGraceMinutes: params.checkInEarlyGraceMinutes ?? 15,
          checkInLateGraceMinutes: params.checkInLateGraceMinutes ?? 30,
          checkOutGraceMinutes: params.checkOutGraceMinutes ?? 15,
          noShowCutoffMinutes: params.noShowCutoffMinutes ?? 60,
          cancellationCutoffMinutes: params.cancellationCutoffMinutes ?? 120,
          modificationCutoffMinutes: params.modificationCutoffMinutes ?? 120,
          holdDurationMinutes: params.holdDurationMinutes ?? 15,
          overnightSafetyPolicyVerified:
            params.overnightSafetyPolicyVerified ?? false,
          cancellationPolicyText: params.cancellationPolicyText ?? null,
          updatedBy: params.admin.id,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      saved = created;
    }

    await tx
      .update(centers)
      .set({ currency, updatedAt: now })
      .where(eq(centers.id, center.id));

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "CENTER_BOOKING_POLICY_UPDATED",
        entityType: "CENTER_BOOKING_POLICY",
        entityId: saved.id,
        summary: `Updated booking & pricing policy v${saved.policyVersion} (${currency}) for ${center.name}. Reason: ${params.reason}`,
        newState: {
          centerId: center.id,
          policyVersion: saved.policyVersion,
          currency,
          overnightSafetyPolicyVerified: saved.overnightSafetyPolicyVerified,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return saved;
  });
}

// ==========================================
// Phase 3 Read-Only Historical Migration Impact & Safe Backfill
// ==========================================

export async function inspectPhase3HistoricalBookingImpact(now = new Date()) {
  const [allCenters, allBookings, allChildren, allAllocations, allPolicies, allRules] =
    await Promise.all([
      db.select().from(centers),
      db.select().from(bookings),
      db.select().from(children),
      db.select().from(bookingAllocations),
      db.select().from(centerBookingPolicies),
      db.select().from(capacityRules),
    ]);

  const centerMap = new Map(allCenters.map((c) => [c.id, c]));
  const childMap = new Map(allChildren.map((ch) => [ch.id, ch]));
  const policyCenterIds = new Set(allPolicies.map((p) => p.centerId));
  const allocationsByBooking = new Map<string, number>();
  for (const alloc of allAllocations) {
    if (["HELD", "CONFIRMED", "CHECKED_IN"].includes(alloc.status)) {
      allocationsByBooking.set(
        alloc.bookingId,
        (allocationsByBooking.get(alloc.bookingId) ?? 0) + 1
      );
    }
  }

  const centersMissingTimezone = allCenters
    .filter((c) => !isValidIanaTimeZone(c.timezone))
    .map((c) => ({ centerId: c.id, name: c.name }));

  const centersMissingBookingPolicy = allCenters
    .filter((c) => !policyCenterIds.has(c.id))
    .map((c) => ({ centerId: c.id, name: c.name }));

  const futureActiveUnallocated = allBookings.filter(
    (b) =>
      (b.status === "CONFIRMED" || b.status === "CHECKED_IN") &&
      b.endTime > now &&
      (allocationsByBooking.get(b.id) ?? 0) === 0
  );

  const safeToBackfill: Array<{
    bookingId: string;
    bookingReference: string;
    centerId: string;
    ageGroup: string;
    startTime: string;
    endTime: string;
  }> = [];

  const conflictingOrInvalid: Array<{
    bookingId: string;
    bookingReference: string;
    centerId: string;
    reasons: string[];
  }> = [];

  for (const bk of futureActiveUnallocated) {
    const reasons: string[] = [];
    const center = centerMap.get(bk.centerId);
    const child = childMap.get(bk.childId);
    const resolvedAgeGroup = bk.ageGroup || child?.ageGroup || null;

    if (!center) reasons.push("Associated centre record missing.");
    if (bk.endTime <= bk.startTime) reasons.push("Invalid booking time range.");
    if (!resolvedAgeGroup) {
      reasons.push("Missing child age group for capacity rule mapping.");
    } else if (center) {
      const rule = allRules.find(
        (r) =>
          r.centerId === center.id &&
          r.isActive &&
          r.ageGroup.trim().toLowerCase() === resolvedAgeGroup.trim().toLowerCase()
      );
      if (!rule) {
        reasons.push(
          `No active capacity rule for age group "${resolvedAgeGroup}" at ${center.name}.`
        );
      } else {
        const overlappingSameCenter = futureActiveUnallocated.filter(
          (other) =>
            other.centerId === bk.centerId &&
            intervalsOverlap(bk.startTime, bk.endTime, other.startTime, other.endTime)
        );
        if (overlappingSameCenter.length > center.approvedCapacity) {
          reasons.push(
            `Overlapping future bookings (${overlappingSameCenter.length}) exceed approved centre capacity (${center.approvedCapacity}).`
          );
        }
      }
    }

    if (reasons.length > 0) {
      conflictingOrInvalid.push({
        bookingId: bk.id,
        bookingReference: bk.bookingReference,
        centerId: bk.centerId,
        reasons,
      });
    } else if (resolvedAgeGroup) {
      safeToBackfill.push({
        bookingId: bk.id,
        bookingReference: bk.bookingReference,
        centerId: bk.centerId,
        ageGroup: resolvedAgeGroup,
        startTime: bk.startTime.toISOString(),
        endTime: bk.endTime.toISOString(),
      });
    }
  }

  return {
    generatedAt: now.toISOString(),
    readOnly: true,
    totalExistingBookings: allBookings.length,
    historicalBookingsPreservedWithoutFabricatedAllocations: allBookings.filter(
      (b) => b.endTime <= now
    ).length,
    centersMissingTimezoneCount: centersMissingTimezone.length,
    centersMissingTimezone,
    centersMissingBookingPolicyCount: centersMissingBookingPolicy.length,
    centersMissingBookingPolicy,
    futureActiveBookingsMissingAllocationCount: futureActiveUnallocated.length,
    safeToBackfillCount: safeToBackfill.length,
    safeToBackfill,
    conflictingOrInvalidCount: conflictingOrInvalid.length,
    conflictingOrInvalid,
    remediationGuidance: [
      "Configure explicit IANA timezones and approved booking policies on each centre before activating Phase 3 booking confirmation.",
      "Do NOT fabricate capacity allocations for historical/past bookings.",
      "Resolve any conflicting future bookings manually before running controlled allocation backfill.",
    ],
  };
}

export { assertValidCenterTimeZone };
