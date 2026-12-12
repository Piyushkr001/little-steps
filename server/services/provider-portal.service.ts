import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { db } from "../../config/db";
import {
  attendanceEvents,
  authorizedPickups,
  bookings,
  capacityRules,
  caregiverAssignments,
  caregivers,
  caregiverShifts,
  centers,
  children,
  notifications,
  providers,
  users,
  verificationDocuments,
} from "../../config/schema";
import type {
  BookingPaymentStatus,
  BookingStatus,
  CaregiverVerificationStatus,
  CenterListingStatus,
  VerificationStatus,
} from "../../lib/admin/types";
import type {
  AuthenticatedProvider,
  ProviderAvailabilityPreviewResult,
  ProviderBookingListItem,
  ProviderBookingsPaginationMeta,
  ProviderCaregiverRecord,
  ProviderCenterFutureAvailability,
  ProviderCenterSummary,
  ProviderDashboardData,
  ProviderNotificationRecord,
  ProviderProfileRecord,
} from "../../lib/provider/types";
import {
  checkInChild,
  checkOutChild,
  getBookingAttendanceHistory,
  getCenterAttendanceSummary,
} from "./attendance.service";
import { recordAdminAuditLog } from "./audit.service";
import { recordSecurityCriticalAuditWithRetry } from "./security-audit-reliability.service";
import {
  checkCenterAvailability,
  getCenterCapacityOverview,
} from "./availability.service";
import {
  cancelBooking,
  confirmBooking,
  getEnrichedBookingById,
  rejectBooking,
  rescheduleBooking,
} from "./booking.service";
import {
  createCenterAvailabilityException,
  getCenterAvailabilityRules,
  getCenterBookingPolicy,
  getCenterCapacityRules,
  listCenterAvailabilityExceptions,
  upsertCenterAvailabilityRules,
  upsertCenterBookingPolicy,
} from "./capacity.service";
import {
  assignCaregiverToBooking,
  cancelCaregiverShift,
  createCaregiverShift,
  evaluateCaregiverEligibility,
  getCenterCaregiverCoverage,
  listCaregiverShifts,
  updateCaregiverShift,
} from "./caregiver-scheduling.service";
import { sanitizeErrorForServerLog } from "../config/runtime-config";
import {
  type ProviderOperationActor,
  toProviderOperationActor,
} from "../security/operation-actor";
import { listChildAuthorizedPickups } from "./pickup-authorization.service";
import { ProviderAuthError } from "./provider-auth.service";
import {
  addCalendarDays,
  isValidIanaTimeZone,
  localWallTimeToUtc,
  utcToZonedParts,
} from "./timezone.utils";

export interface ProviderRequestContext {
  ipAddress?: string;
  userAgent?: string;
}

/**
 * Adapts an authenticated Provider Portal session into an explicit,
 * role-discriminated `ProviderOperationActor` (`actorType: "PROVIDER"`,
 * `role: "PROVIDER"`, `permissions: []`).
 *
 * SECURITY INVARIANT:
 * - NEVER assigns `role: "ADMIN"` or any administrative permission.
 * - Preserves `userId` (`users.id`) and `providerId` (`providers.id`) so shared
 *   services enforce provider-scoped authorization, idempotency, and audit attribution.
 */
export function toScopedProviderActor(
  provider: AuthenticatedProvider
): ProviderOperationActor {
  return toProviderOperationActor(provider);
}

async function auditCrossTenantDenial(
  provider: AuthenticatedProvider,
  resourceType: string,
  resourceId: string,
  ctx?: ProviderRequestContext
): Promise<void> {
  await recordSecurityCriticalAuditWithRetry({
    input: {
      adminUserId: provider.userId,
      adminEmail: provider.email,
      action: "UNAUTHORIZED_PROVIDER_ACCESS_ATTEMPT",
      entityType: resourceType,
      entityId: resourceId,
      summary: `Blocked cross-provider access attempt by ${provider.organizationName} (${provider.providerId}) on ${resourceType} ${resourceId}.`,
      outcome: "DENIED",
      newState: {
        actorType: "PROVIDER",
        actorRole: "PROVIDER",
        providerId: provider.providerId,
      },
      ipAddress: ctx?.ipAddress,
      userAgent: ctx?.userAgent,
    },
    contextLabel: "cross_tenant_denial",
  });
}

/**
 * Verifies server-side that `centerId` exists AND belongs strictly to `provider.providerId`.
 */
export async function assertProviderOwnsCenter(
  provider: AuthenticatedProvider,
  centerId: string,
  ctx?: ProviderRequestContext
): Promise<typeof centers.$inferSelect> {
  const [center] = await db
    .select()
    .from(centers)
    .where(eq(centers.id, centerId))
    .limit(1);

  if (!center) {
    throw new ProviderAuthError(
      "CENTER_NOT_FOUND",
      "Daycare centre not found.",
      404
    );
  }

  if (center.providerId !== provider.providerId) {
    await auditCrossTenantDenial(provider, "CENTER", centerId, ctx);
    throw new ProviderAuthError(
      "PROVIDER_RESOURCE_FORBIDDEN",
      "Access denied. This daycare centre does not belong to your provider organization.",
      403
    );
  }

  return center;
}

/**
 * Verifies server-side that `caregiverId` belongs to a centre owned by `provider.providerId`.
 */
export async function assertProviderOwnsCaregiver(
  provider: AuthenticatedProvider,
  caregiverId: string,
  ctx?: ProviderRequestContext
): Promise<{
  caregiver: typeof caregivers.$inferSelect;
  center: typeof centers.$inferSelect;
}> {
  const [cg] = await db
    .select()
    .from(caregivers)
    .where(eq(caregivers.id, caregiverId))
    .limit(1);

  if (!cg) {
    throw new ProviderAuthError(
      "CAREGIVER_NOT_FOUND",
      "Caregiver not found.",
      404
    );
  }

  const [center] = await db
    .select()
    .from(centers)
    .where(eq(centers.id, cg.centerId))
    .limit(1);

  if (!center || center.providerId !== provider.providerId) {
    await auditCrossTenantDenial(provider, "CAREGIVER", caregiverId, ctx);
    throw new ProviderAuthError(
      "PROVIDER_RESOURCE_FORBIDDEN",
      "Access denied. This caregiver does not belong to your provider organization.",
      403
    );
  }

  return { caregiver: cg, center };
}

/**
 * Verifies server-side that `shiftId` belongs to a centre owned by `provider.providerId`.
 */
export async function assertProviderOwnsShift(
  provider: AuthenticatedProvider,
  shiftId: string,
  ctx?: ProviderRequestContext
): Promise<{
  shift: typeof caregiverShifts.$inferSelect;
  center: typeof centers.$inferSelect;
}> {
  const [shift] = await db
    .select()
    .from(caregiverShifts)
    .where(eq(caregiverShifts.id, shiftId))
    .limit(1);

  if (!shift) {
    throw new ProviderAuthError("SHIFT_NOT_FOUND", "Caregiver shift not found.", 404);
  }

  const [center] = await db
    .select()
    .from(centers)
    .where(eq(centers.id, shift.centerId))
    .limit(1);

  if (!center || center.providerId !== provider.providerId) {
    await auditCrossTenantDenial(provider, "CAREGIVER_SHIFT", shiftId, ctx);
    throw new ProviderAuthError(
      "PROVIDER_RESOURCE_FORBIDDEN",
      "Access denied. This shift does not belong to your provider organization.",
      403
    );
  }

  return { shift, center };
}

/**
 * Verifies server-side that `bookingId` belongs strictly to `provider.providerId`
 * and an owned centre.
 */
export async function assertProviderOwnsBooking(
  provider: AuthenticatedProvider,
  bookingId: string,
  ctx?: ProviderRequestContext
): Promise<{
  booking: typeof bookings.$inferSelect;
  center: typeof centers.$inferSelect;
}> {
  const [booking] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, bookingId))
    .limit(1);

  if (!booking) {
    throw new ProviderAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
  }

  const [center] = await db
    .select()
    .from(centers)
    .where(eq(centers.id, booking.centerId))
    .limit(1);

  if (
    booking.providerId !== provider.providerId ||
    !center ||
    center.providerId !== provider.providerId
  ) {
    await auditCrossTenantDenial(provider, "BOOKING", bookingId, ctx);
    throw new ProviderAuthError(
      "PROVIDER_RESOURCE_FORBIDDEN",
      "Access denied. This booking does not belong to your provider organization.",
      403
    );
  }

  return { booking, center };
}

async function enrichProviderBookingRows(
  rows: Array<typeof bookings.$inferSelect>
): Promise<ProviderBookingListItem[]> {
  if (rows.length === 0) return [];

  const bookingIds = rows.map((r) => r.id);
  const centerIds = Array.from(new Set(rows.map((r) => r.centerId)));
  const childIds = Array.from(new Set(rows.map((r) => r.childId)));
  const parentIds = Array.from(new Set(rows.map((r) => r.parentId)));

  const [centerRows, childRows, parentRows, assignmentRows, pickupRows] =
    await Promise.all([
      db
        .select({
          id: centers.id,
          name: centers.name,
          timezone: centers.timezone,
        })
        .from(centers)
        .where(inArray(centers.id, centerIds)),
      db
        .select({
          id: children.id,
          firstName: children.firstName,
          ageMonths: children.ageMonths,
        })
        .from(children)
        .where(inArray(children.id, childIds)),
      db
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(inArray(users.id, parentIds)),
      db
        .select()
        .from(caregiverAssignments)
        .where(inArray(caregiverAssignments.bookingId, bookingIds)),
      db
        .select({
          childId: authorizedPickups.childId,
          centerId: authorizedPickups.centerId,
          authorizationStatus: authorizedPickups.authorizationStatus,
          revokedAt: authorizedPickups.revokedAt,
          expiresAt: authorizedPickups.expiresAt,
        })
        .from(authorizedPickups)
        .where(inArray(authorizedPickups.childId, childIds)),
    ]);

  const caregiverIds = Array.from(
    new Set(assignmentRows.map((a) => a.caregiverId))
  );
  const cgRows =
    caregiverIds.length > 0
      ? await db
          .select({ id: caregivers.id, fullName: caregivers.fullName })
          .from(caregivers)
          .where(inArray(caregivers.id, caregiverIds))
      : [];

  const centerMap = new Map(centerRows.map((c) => [c.id, c]));
  const childMap = new Map(childRows.map((c) => [c.id, c]));
  const parentMap = new Map(parentRows.map((p) => [p.id, p]));
  const cgNameMap = new Map(cgRows.map((c) => [c.id, c.fullName]));
  const nowMs = Date.now();

  return rows.map((b) => {
    const center = centerMap.get(b.centerId);
    const child = childMap.get(b.childId);
    const parent = parentMap.get(b.parentId);
    const bAssignments = assignmentRows
      .filter(
        (a) =>
          a.bookingId === b.id &&
          (a.status === "ASSIGNED" ||
            a.status === "ACTIVE" ||
            a.status === "REASSIGNMENT_REQUIRED")
      )
      .map((a) => ({
        assignmentId: a.id,
        caregiverId: a.caregiverId,
        caregiverName: cgNameMap.get(a.caregiverId) ?? "Assigned Caregiver",
        shiftId: a.shiftId,
        status: a.status,
      }));

    const childPickups = pickupRows.filter(
      (p) =>
        p.childId === b.childId &&
        (!p.centerId || p.centerId === b.centerId) &&
        !p.revokedAt &&
        (!p.expiresAt || p.expiresAt.getTime() > nowMs)
    );
    const activeDelegatesCount = childPickups.filter(
      (p) => p.authorizationStatus === "ACTIVE"
    ).length;
    const pendingGuardianCount = childPickups.filter(
      (p) => p.authorizationStatus === "PENDING_GUARDIAN"
    ).length;

    return {
      id: b.id,
      bookingReference: b.bookingReference,
      centerId: b.centerId,
      centerName: center?.name ?? "Daycare Centre",
      centerTimezone: center?.timezone ?? null,
      childId: b.childId,
      childFirstName: child?.firstName ?? "Child",
      childAgeMonths: child?.ageMonths ?? 0,
      parentName: parent?.name ?? "Registered Parent",
      careType: b.careType,
      ageGroup: b.ageGroup,
      status: b.status as BookingStatus,
      paymentStatus: b.paymentStatus as BookingPaymentStatus,
      startTime: b.startTime.toISOString(),
      endTime: b.endTime.toISOString(),
      checkedInAt: b.checkedInAt?.toISOString() ?? null,
      checkedOutAt: b.checkedOutAt?.toISOString() ?? null,
      totalAmount: b.totalAmount,
      currency: b.currency,
      staffingFlagged: b.staffingFlagged,
      staffingFlagReason: b.staffingFlagReason,
      notes: b.notes,
      assignedCaregivers: bAssignments,
      authorizedPickupsSummary: {
        activeDelegatesCount,
        pendingGuardianCount,
      },
      createdAt: b.createdAt.toISOString(),
    };
  });
}

function computeLocalDayBoundsUtc(
  now: Date,
  timeZone: string | null | undefined
): { startUtc: Date; endUtc: Date } {
  if (isValidIanaTimeZone(timeZone)) {
    try {
      const tz = timeZone!.trim();
      const parts = utcToZonedParts(now, tz);
      const startUtc = localWallTimeToUtc({
        year: parts.year,
        month: parts.month,
        day: parts.day,
        hour: 0,
        minute: 0,
        timeZone: tz,
      }).utcDate;
      const nextDay = addCalendarDays(parts.year, parts.month, parts.day, 1);
      const endUtc = localWallTimeToUtc({
        year: nextDay.year,
        month: nextDay.month,
        day: nextDay.day,
        hour: 0,
        minute: 0,
        timeZone: tz,
      }).utcDate;
      if (endUtc.getTime() > startUtc.getTime()) {
        return { startUtc, endUtc };
      }
    } catch {
      // Fallback safely to UTC day window on DST edge anomaly
    }
  }
  const startUtc = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0)
  );
  return {
    startUtc,
    endUtc: new Date(startUtc.getTime() + 24 * 60 * 60_000),
  };
}

function resolveDefaultFutureAvailabilityWindow(now: Date): {
  windowStart: Date;
  windowEnd: Date;
} {
  // Next full UTC hour for a clean 2-hour forward-looking bookability snapshot
  const nextHourMs = Math.ceil((now.getTime() + 60_000) / 3_600_000) * 3_600_000;
  const windowStart = new Date(nextHourMs);
  const windowEnd = new Date(nextHourMs + 2 * 3_600_000);
  return { windowStart, windowEnd };
}

const MAX_CONCURRENT_DASHBOARD_CENTER_EVALS = 4;

const SANITIZED_AVAILABILITY_DEGRADED_MESSAGE =
  "Future availability could not be verified due to an internal service error. Please retry shortly; live transactional checks remain enforced on all bookings.";

export interface ProviderDashboardAvailabilityHooks {
  getCenterCapacityOverview?: typeof getCenterCapacityOverview;
  checkCenterAvailability?: typeof checkCenterAvailability;
}

let testDashboardAvailabilityHooks: ProviderDashboardAvailabilityHooks | null =
  null;

export function setProviderDashboardAvailabilityHooksForTests(
  hooks: ProviderDashboardAvailabilityHooks | null
): void {
  if (process.env.NODE_ENV === "production" && hooks !== null) {
    throw new Error(
      "SECURITY_VIOLATION: Dashboard availability test hooks are prohibited in production."
    );
  }
  testDashboardAvailabilityHooks = hooks;
}

async function mapWithConcurrencyLimit<T, R>(
  items: T[],
  concurrencyLimit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;

  const runnerCount = Math.min(Math.max(1, concurrencyLimit), items.length);
  await Promise.all(
    Array.from({ length: runnerCount }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await worker(items[index]!, index);
      }
    })
  );

  return results;
}

async function computeAuthoritativeCenterFutureAvailability(params: {
  center: {
    id: string;
    name: string;
    approvedCapacity: number;
    timezone: string | null;
    verificationStatus: string;
    listingStatus: string;
  };
  activeAgeGroups: string[];
  windowStart: Date;
  windowEnd: Date;
  now: Date;
}): Promise<ProviderCenterFutureAvailability> {
  const { center, activeAgeGroups, windowStart, windowEnd, now } = params;
  const base = {
    windowStart: windowStart.toISOString(),
    windowEnd: windowEnd.toISOString(),
  };

  if (
    !isValidIanaTimeZone(center.timezone) ||
    activeAgeGroups.length === 0 ||
    center.verificationStatus !== "APPROVED" ||
    center.listingStatus !== "ACTIVE"
  ) {
    const reasons: string[] = [];
    if (center.verificationStatus !== "APPROVED") {
      reasons.push(`Centre verification status is ${center.verificationStatus}.`);
    }
    if (center.listingStatus !== "ACTIVE") {
      reasons.push(`Centre listing status is ${center.listingStatus}.`);
    }
    if (!isValidIanaTimeZone(center.timezone)) {
      reasons.push("Centre timezone is not configured.");
    }
    if (activeAgeGroups.length === 0) {
      reasons.push("No active age-group capacity rules configured.");
    }
    return {
      ...base,
      effectiveCenterCapacity: center.approvedCapacity,
      reservedOrHeldPlaces: 0,
      remainingReservedCapacity: 0,
      bookablePlaces: 0,
      staffingShortage: false,
      outcome: "SETUP_INCOMPLETE",
      status: "SETUP_INCOMPLETE",
      degraded: false,
      diagnosticCode: null,
      diagnosticMessage: null,
      reasons,
    };
  }

  const capacityOverviewFn =
    (process.env.NODE_ENV !== "production" &&
      testDashboardAvailabilityHooks?.getCenterCapacityOverview) ||
    getCenterCapacityOverview;
  const availabilityCheckFn =
    (process.env.NODE_ENV !== "production" &&
      testDashboardAvailabilityHooks?.checkCenterAvailability) ||
    checkCenterAvailability;

  let utilization: Awaited<ReturnType<typeof getCenterCapacityOverview>>;
  try {
    utilization = await capacityOverviewFn({
      centerId: center.id,
      startTime: windowStart,
      endTime: windowEnd,
    });
  } catch (err) {
    console.error("[ProviderDashboard] Capacity overview evaluation failed", {
      centerId: center.id,
      error: sanitizeErrorForServerLog(err),
    });
    return {
      ...base,
      effectiveCenterCapacity: center.approvedCapacity,
      reservedOrHeldPlaces: 0,
      remainingReservedCapacity: 0,
      bookablePlaces: 0,
      staffingShortage: false,
      outcome: "ERROR",
      status: "ERROR",
      degraded: true,
      diagnosticCode: "CAPACITY_OVERVIEW_FAILED",
      diagnosticMessage: SANITIZED_AVAILABILITY_DEGRADED_MESSAGE,
      reasons: [SANITIZED_AVAILABILITY_DEGRADED_MESSAGE],
    };
  }

  const settledGroupChecks = await Promise.allSettled(
    activeAgeGroups.map((ageGroup) =>
      availabilityCheckFn({
        centerId: center.id,
        startTime: windowStart,
        endTime: windowEnd,
        careType: "HOURLY",
        ageGroup,
        childrenCount: 1,
        now,
      })
    )
  );

  const failedGroups: string[] = [];
  const succeededChecks: Array<Awaited<ReturnType<typeof checkCenterAvailability>>> = [];

  settledGroupChecks.forEach((result, idx) => {
    const ageGroup = activeAgeGroups[idx] ?? `group-${idx}`;
    if (result.status === "fulfilled") {
      succeededChecks.push(result.value);
    } else {
      failedGroups.push(ageGroup);
      console.error("[ProviderDashboard] Availability evaluation failed", {
        centerId: center.id,
        ageGroup,
        error: sanitizeErrorForServerLog(result.reason),
      });
    }
  });

  if (failedGroups.length > 0) {
    return {
      ...base,
      effectiveCenterCapacity: utilization.effectiveCenterCapacity,
      reservedOrHeldPlaces: utilization.peakReservedUnits,
      remainingReservedCapacity: utilization.remainingReservedCapacity,
      bookablePlaces: 0,
      staffingShortage: false,
      outcome: "ERROR",
      status: "ERROR",
      degraded: true,
      diagnosticCode: "AVAILABILITY_EVALUATION_FAILED",
      diagnosticMessage: SANITIZED_AVAILABILITY_DEGRADED_MESSAGE,
      reasons: [SANITIZED_AVAILABILITY_DEGRADED_MESSAGE],
    };
  }

  let sumBookableAcrossGroups = 0;
  let anyStaffingShortage = false;
  let anyCapacityExhausted = false;
  let anyClosedOrHoursBlocked = false;
  const reasonSet = new Set<string>();

  for (const check of succeededChecks) {
    if (check.available) {
      sumBookableAcrossGroups += Math.max(0, check.remainingEligibleCapacity);
    } else {
      for (const r of check.unavailabilityReasons) {
        if (reasonSet.size < 3) reasonSet.add(r);
      }
      if (
        check.staffingCoverage &&
        !check.staffingCoverage.sufficient &&
        check.centerCapacity.remainingCapacity > 0 &&
        check.ageGroupCapacity.remainingCapacity > 0
      ) {
        anyStaffingShortage = true;
      }
      if (
        check.centerCapacity.remainingCapacity <= 0 ||
        check.ageGroupCapacity.remainingCapacity <= 0
      ) {
        anyCapacityExhausted = true;
      }
      if (
        check.unavailabilityReasons.some((r) =>
          /closed|operating hours|outside|blackout|closure|exception/i.test(r)
        )
      ) {
        anyClosedOrHoursBlocked = true;
      }
    }
  }

  const bookablePlaces = Math.min(
    Math.max(0, utilization.remainingReservedCapacity),
    sumBookableAcrossGroups
  );

  let status: ProviderCenterFutureAvailability["status"] = "AVAILABLE";
  if (bookablePlaces === 0) {
    if (utilization.remainingReservedCapacity <= 0 || anyCapacityExhausted) {
      status = "FULLY_BOOKED";
    } else if (anyStaffingShortage) {
      status = "STAFFING_LIMITED";
    } else if (anyClosedOrHoursBlocked) {
      status = "CLOSED";
    } else {
      status = "CLOSED";
    }
  }

  return {
    ...base,
    effectiveCenterCapacity: utilization.effectiveCenterCapacity,
    reservedOrHeldPlaces: utilization.peakReservedUnits,
    remainingReservedCapacity: utilization.remainingReservedCapacity,
    bookablePlaces,
    staffingShortage: anyStaffingShortage,
    outcome: status === "AVAILABLE" ? "AVAILABLE" : "UNAVAILABLE",
    status,
    degraded: false,
    diagnosticCode: null,
    diagnosticMessage: null,
    reasons: Array.from(reasonSet),
  };
}

// ============================================================================
// 1. Provider Operational Dashboard (Scoped SQL Aggregations)
// ============================================================================

export async function getProviderDashboard(
  provider: AuthenticatedProvider,
  options?: {
    now?: Date;
    availabilityWindowStart?: Date;
    availabilityWindowEnd?: Date;
  }
): Promise<ProviderDashboardData> {
  const now = options?.now ?? new Date();
  const defaultWindow = resolveDefaultFutureAvailabilityWindow(now);
  const windowStart = options?.availabilityWindowStart ?? defaultWindow.windowStart;
  const windowEnd = options?.availabilityWindowEnd ?? defaultWindow.windowEnd;

  const [providerRowRows, ownedCenters] = await Promise.all([
    db
      .select()
      .from(providers)
      .where(eq(providers.id, provider.providerId))
      .limit(1),
    db
      .select({
        id: centers.id,
        name: centers.name,
        city: centers.city,
        listingStatus: centers.listingStatus,
        verificationStatus: centers.verificationStatus,
        approvedCapacity: centers.approvedCapacity,
        timezone: centers.timezone,
      })
      .from(centers)
      .where(eq(centers.providerId, provider.providerId))
      .orderBy(asc(centers.name)),
  ]);

  const prov = providerRowRows[0];
  const centerIds = ownedCenters.map((c) => c.id);

  // Build per-centre timezone-sensitive local-day attendance predicate
  const perCenterTodayPredicates = ownedCenters.map((c) => {
    const { startUtc, endUtc } = computeLocalDayBoundsUtc(now, c.timezone);
    return and(
      eq(attendanceEvents.centerId, c.id),
      gte(attendanceEvents.eventTimestamp, startUtc),
      lt(attendanceEvents.eventTimestamp, endUtc)
    );
  });

  // Scoped SQL aggregates — zero unbounded booking/attendance/notification table loads!
  const [
    bookingAggRows,
    occupancyByCenterRows,
    caregiverAggRows,
    todayEventAggRows,
    recentBookingRows,
    unreadNotificationAggRows,
    notificationRows,
    centerCapacityRuleRows,
  ] = await Promise.all([
    db
      .select({
        upcomingBookings: sql<number>`count(*) filter (where ${bookings.status} in ('REQUESTED', 'CONFIRMED') and ${bookings.endTime} >= ${now})::int`,
        pendingBookingConfirmations: sql<number>`count(*) filter (where ${bookings.status} = 'REQUESTED' and ${bookings.endTime} >= ${now})::int`,
        staffingFlaggedBookings: sql<number>`count(*) filter (where ${bookings.staffingFlagged} = true and ${bookings.status} in ('CONFIRMED', 'CHECKED_IN'))::int`,
        currentCheckedInTotal: sql<number>`count(*) filter (where ${bookings.status} = 'CHECKED_IN')::int`,
      })
      .from(bookings)
      .where(eq(bookings.providerId, provider.providerId)),
    centerIds.length > 0
      ? db
          .select({
            centerId: bookings.centerId,
            checkedInCount: sql<number>`count(*)::int`,
          })
          .from(bookings)
          .where(
            and(
              eq(bookings.providerId, provider.providerId),
              eq(bookings.status, "CHECKED_IN")
            )
          )
          .groupBy(bookings.centerId)
      : Promise.resolve([]),
    centerIds.length > 0
      ? db
          .select({
            activeCaregivers: sql<number>`count(*) filter (where ${caregivers.isActive} = true)::int`,
            verifiedCaregivers: sql<number>`count(*) filter (where ${caregivers.isActive} = true and ${caregivers.backgroundCheckStatus} = 'VERIFIED' and (${caregivers.verificationExpiresAt} is null or ${caregivers.verificationExpiresAt} > ${now}))::int`,
          })
          .from(caregivers)
          .where(inArray(caregivers.centerId, centerIds))
      : Promise.resolve([{ activeCaregivers: 0, verifiedCaregivers: 0 }]),
    perCenterTodayPredicates.length > 0
      ? db
          .select({
            todayCheckIns: sql<number>`count(*) filter (where ${attendanceEvents.eventType} in ('CHECK_IN', 'LATE_CHECK_IN'))::int`,
            todayCheckOuts: sql<number>`count(*) filter (where ${attendanceEvents.eventType} in ('CHECK_OUT', 'LATE_PICKUP'))::int`,
          })
          .from(attendanceEvents)
          .where(
            perCenterTodayPredicates.length === 1
              ? perCenterTodayPredicates[0]!
              : or(...perCenterTodayPredicates)
          )
      : Promise.resolve([{ todayCheckIns: 0, todayCheckOuts: 0 }]),
    db
      .select()
      .from(bookings)
      .where(eq(bookings.providerId, provider.providerId))
      .orderBy(desc(bookings.startTime))
      .limit(8),
    db
      .select({
        unreadCount: sql<number>`count(*)::int`,
      })
      .from(notifications)
      .where(
        and(
          eq(notifications.recipientUserId, provider.userId),
          eq(notifications.isRead, false)
        )
      ),
    db
      .select({
        id: notifications.id,
        type: notifications.type,
        title: notifications.title,
        message: notifications.message,
        entityType: notifications.entityType,
        entityId: notifications.entityId,
        isRead: notifications.isRead,
        createdAt: notifications.createdAt,
      })
      .from(notifications)
      .where(eq(notifications.recipientUserId, provider.userId))
      .orderBy(desc(notifications.createdAt))
      .limit(10),
    centerIds.length > 0
      ? db
          .select({
            centerId: capacityRules.centerId,
            ageGroup: capacityRules.ageGroup,
          })
          .from(capacityRules)
          .where(
            and(
              inArray(capacityRules.centerId, centerIds),
              eq(capacityRules.isActive, true)
            )
          )
      : Promise.resolve([]),
  ]);

  const bookingAgg = bookingAggRows[0];
  const upcomingBookings = Number(bookingAgg?.upcomingBookings ?? 0);
  const pendingBookingConfirmations = Number(
    bookingAgg?.pendingBookingConfirmations ?? 0
  );
  const staffingFlaggedBookings = Number(
    bookingAgg?.staffingFlaggedBookings ?? 0
  );

  const liveOccupancyByCenter = new Map<string, number>();
  for (const row of occupancyByCenterRows) {
    liveOccupancyByCenter.set(row.centerId, Number(row.checkedInCount ?? 0));
  }

  const todayCheckIns = Number(todayEventAggRows[0]?.todayCheckIns ?? 0);
  const todayCheckOuts = Number(todayEventAggRows[0]?.todayCheckOuts ?? 0);

  const activeCaregivers = Number(caregiverAggRows[0]?.activeCaregivers ?? 0);
  const verifiedCaregivers = Number(
    caregiverAggRows[0]?.verifiedCaregivers ?? 0
  );
  const unverifiedCaregivers = Math.max(0, activeCaregivers - verifiedCaregivers);

  const unreadNotifications = Number(
    unreadNotificationAggRows[0]?.unreadCount ?? 0
  );

  const ageGroupsByCenter = new Map<string, string[]>();
  for (const rule of centerCapacityRuleRows) {
    const existing = ageGroupsByCenter.get(rule.centerId) ?? [];
    if (!existing.includes(rule.ageGroup)) {
      existing.push(rule.ageGroup);
      ageGroupsByCenter.set(rule.centerId, existing);
    }
  }

  // Authoritative per-centre future availability via bounded concurrency
  const futureAvailabilities = await mapWithConcurrencyLimit(
    ownedCenters,
    MAX_CONCURRENT_DASHBOARD_CENTER_EVALS,
    (c) =>
      computeAuthoritativeCenterFutureAvailability({
        center: c,
        activeAgeGroups: ageGroupsByCenter.get(c.id) ?? [],
        windowStart,
        windowEnd,
        now,
      })
  );

  let totalApprovedCapacity = 0;
  let totalCurrentOccupancy = 0;
  let totalFutureBookableCapacity = 0;
  let centersWithStaffingShortage = 0;
  let fullyBookedCenters = 0;
  let degradedAvailabilityCenters = 0;
  let centersMissingTimezone = 0;

  const centersOverview = ownedCenters.map((c, idx) => {
    const liveOcc = liveOccupancyByCenter.get(c.id) ?? 0;
    const physicalFree = Math.max(0, c.approvedCapacity - liveOcc);
    const futureAvailability = futureAvailabilities[idx]!;
    totalApprovedCapacity += c.approvedCapacity;
    totalCurrentOccupancy += liveOcc;
    if (!futureAvailability.degraded) {
      totalFutureBookableCapacity += futureAvailability.bookablePlaces;
    }
    if (futureAvailability.staffingShortage) centersWithStaffingShortage++;
    if (futureAvailability.status === "FULLY_BOOKED") fullyBookedCenters++;
    if (futureAvailability.degraded || futureAvailability.status === "ERROR") {
      degradedAvailabilityCenters++;
    }
    if (!isValidIanaTimeZone(c.timezone)) {
      centersMissingTimezone++;
    }
    return {
      id: c.id,
      name: c.name,
      city: c.city,
      timezone: c.timezone,
      listingStatus: c.listingStatus as CenterListingStatus,
      verificationStatus: c.verificationStatus as VerificationStatus,
      approvedCapacity: c.approvedCapacity,
      livePhysicalOccupancy: liveOcc,
      physicalFreeSpaces: physicalFree,
      availableCapacity: futureAvailability.bookablePlaces,
      utilizationPercent:
        c.approvedCapacity > 0
          ? Math.round((liveOcc / c.approvedCapacity) * 100)
          : 0,
      futureAvailability,
    };
  });

  const pendingActions: ProviderDashboardData["pendingActions"] = [];
  if (degradedAvailabilityCenters > 0) {
    pendingActions.push({
      type: "AVAILABILITY_CHECK_DEGRADED",
      title: `Future availability unavailable for ${degradedAvailabilityCenters} centre(s)`,
      description:
        "Temporary service error prevented preview calculation. Refresh shortly; live booking confirmations continue to enforce transactional capacity checks.",
      href: "/provider/availability",
      severity: "warning",
    });
  }
  if (staffingFlaggedBookings > 0) {
    pendingActions.push({
      type: "STAFFING_REASSIGNMENT_REQUIRED",
      title: `${staffingFlaggedBookings} booking(s) need caregiver coverage`,
      description:
        "Assign a verified replacement caregiver to restore full safety ratio compliance.",
      href: "/provider/bookings?filter=flagged",
      severity: "critical",
    });
  }
  if (pendingBookingConfirmations > 0) {
    pendingActions.push({
      type: "PENDING_BOOKING_CONFIRMATION",
      title: `${pendingBookingConfirmations} booking request(s) awaiting confirmation`,
      description:
        "Review child eligibility, centre capacity, and caregiver shifts to confirm or decline.",
      href: "/provider/bookings?status=REQUESTED",
      severity: "warning",
    });
  }
  if (unverifiedCaregivers > 0) {
    pendingActions.push({
      type: "CAREGIVER_VERIFICATION_PENDING",
      title: `${unverifiedCaregivers} active caregiver(s) pending verification`,
      description:
        "Only verified, active caregivers can be scheduled for shifts or assigned to children.",
      href: "/provider/caregivers",
      severity: "info",
    });
  }
  if (centersMissingTimezone > 0) {
    pendingActions.push({
      type: "CENTER_SETUP_INCOMPLETE",
      title: `${centersMissingTimezone} centre(s) missing explicit IANA timezone`,
      description:
        "Configure an IANA timezone and operating rules so real-time availability stays accurate.",
      href: "/provider/centers",
      severity: "warning",
    });
  }

  const recentBookings = await enrichProviderBookingRows(recentBookingRows);

  return {
    provider: {
      id: provider.providerId,
      organizationName: prov?.organizationName ?? provider.organizationName,
      verificationStatus: (prov?.verificationStatus ??
        provider.verificationStatus) as VerificationStatus,
      subscriptionTier: prov?.subscriptionTier ?? provider.subscriptionTier,
      subscriptionActive: prov?.subscriptionActive ?? provider.subscriptionActive,
      isPublished: prov?.isPublished ?? provider.isPublished,
    },
    stats: {
      totalCenters: ownedCenters.length,
      activeCenters: ownedCenters.filter((c) => c.listingStatus === "ACTIVE")
        .length,
      activeCaregivers,
      verifiedCaregivers,
      upcomingBookings,
      todayCheckIns,
      todayCheckOuts,
      currentOccupancy: totalCurrentOccupancy,
      approvedCapacity: totalApprovedCapacity,
      physicalFreeSpaces: Math.max(
        0,
        totalApprovedCapacity - totalCurrentOccupancy
      ),
      futureBookableCapacity: totalFutureBookableCapacity,
      availableCapacity: totalFutureBookableCapacity,
      availabilityWindow: {
        startTime: windowStart.toISOString(),
        endTime: windowEnd.toISOString(),
      },
      centersWithStaffingShortage,
      fullyBookedCenters,
      degradedAvailabilityCenters,
      availabilityDegraded: degradedAvailabilityCenters > 0,
      pendingBookingConfirmations,
      staffingFlaggedBookings,
      unreadNotifications,
    },
    centersOverview,
    pendingActions,
    recentBookings,
    notifications: notificationRows.map((n) => ({
      id: n.id,
      type: n.type,
      title: n.title,
      message: n.message,
      entityType: n.entityType,
      entityId: n.entityId,
      isRead: n.isRead,
      createdAt: n.createdAt.toISOString(),
    })),
  };
}

// ============================================================================
// 2. Provider Organization Profile (Permitted Fields Only)
// ============================================================================

export async function getProviderProfile(
  provider: AuthenticatedProvider
): Promise<ProviderProfileRecord> {
  const [provRows, userRows, docRows] = await Promise.all([
    db
      .select()
      .from(providers)
      .where(eq(providers.id, provider.providerId))
      .limit(1),
    db
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        phone: users.phone,
      })
      .from(users)
      .where(eq(users.id, provider.userId))
      .limit(1),
    db
      .select({
        id: verificationDocuments.id,
        documentCategory: verificationDocuments.documentCategory,
        documentType: verificationDocuments.documentType,
        documentTitle: verificationDocuments.documentTitle,
        originalFileName: verificationDocuments.originalFileName,
        status: verificationDocuments.status,
        malwareScanStatus: verificationDocuments.malwareScanStatus,
        expiresAt: verificationDocuments.expiresAt,
        createdAt: verificationDocuments.createdAt,
      })
      .from(verificationDocuments)
      .where(eq(verificationDocuments.providerId, provider.providerId))
      .orderBy(desc(verificationDocuments.createdAt))
      .limit(50),
  ]);

  const prov = provRows[0];
  const owner = userRows[0];
  if (!prov || !owner) {
    throw new ProviderAuthError(
      "PROVIDER_NOT_FOUND",
      "Provider profile not found.",
      404
    );
  }

  return {
    id: prov.id,
    ownerUserId: owner.id,
    ownerName: owner.name,
    ownerEmail: owner.email,
    ownerPhone: owner.phone,
    organizationName: prov.organizationName,
    registrationNumber: prov.registrationNumber,
    contactEmail: prov.contactEmail,
    contactPhone: prov.contactPhone,
    website: prov.website,
    address: prov.address,
    city: prov.city,
    state: prov.state,
    postalCode: prov.postalCode,
    verificationStatus: prov.verificationStatus as VerificationStatus,
    subscriptionTier: prov.subscriptionTier,
    subscriptionActive: prov.subscriptionActive,
    isPublished: prov.isPublished,
    yearsInOperation: prov.yearsInOperation,
    createdAt: prov.createdAt.toISOString(),
    updatedAt: prov.updatedAt.toISOString(),
    documents: docRows.map((d) => ({
      id: d.id,
      scopeCategory: d.documentCategory,
      documentType: d.documentType,
      fileName: d.originalFileName ?? d.documentTitle,
      verificationStatus: d.status,
      malwareScanStatus: d.malwareScanStatus,
      expiresAt: d.expiresAt?.toISOString() ?? null,
      createdAt: d.createdAt.toISOString(),
    })),
  };
}

export async function updateProviderProfile(
  provider: AuthenticatedProvider,
  input: {
    contactEmail?: string;
    contactPhone?: string;
    website?: string | null;
    address?: string;
    city?: string;
    state?: string;
    postalCode?: string;
    yearsInOperation?: number;
  },
  ctx?: ProviderRequestContext
): Promise<ProviderProfileRecord> {
  const now = new Date();
  const patch: Partial<typeof providers.$inferInsert> = {
    updatedAt: now,
  };
  if (input.contactEmail !== undefined) patch.contactEmail = input.contactEmail;
  if (input.contactPhone !== undefined) patch.contactPhone = input.contactPhone;
  if (input.website !== undefined) patch.website = input.website || null;
  if (input.address !== undefined) patch.address = input.address;
  if (input.city !== undefined) patch.city = input.city;
  if (input.state !== undefined) patch.state = input.state;
  if (input.postalCode !== undefined) patch.postalCode = input.postalCode;
  if (input.yearsInOperation !== undefined) {
    patch.yearsInOperation = input.yearsInOperation;
  }

  await db
    .update(providers)
    .set(patch)
    .where(eq(providers.id, provider.providerId));

  await recordAdminAuditLog({
    adminUserId: provider.userId,
    adminEmail: provider.email,
    action: "PROVIDER_PROFILE_UPDATED",
    entityType: "PROVIDER",
    entityId: provider.providerId,
    summary: `Provider ${provider.organizationName} updated permitted contact/profile settings.`,
    newState: patch,
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  });

  return getProviderProfile(provider);
}

// ============================================================================
// 3. Owned Centre Management
// ============================================================================

export async function listProviderCenters(
  provider: AuthenticatedProvider
): Promise<ProviderCenterSummary[]> {
  const owned = await db
    .select()
    .from(centers)
    .where(eq(centers.providerId, provider.providerId))
    .orderBy(asc(centers.name));

  if (owned.length === 0) return [];
  const centerIds = owned.map((c) => c.id);
  const now = new Date();

  const [cgRows, bkRows] = await Promise.all([
    db
      .select({
        centerId: caregivers.centerId,
        isActive: caregivers.isActive,
        backgroundCheckStatus: caregivers.backgroundCheckStatus,
        verificationExpiresAt: caregivers.verificationExpiresAt,
      })
      .from(caregivers)
      .where(inArray(caregivers.centerId, centerIds)),
    db
      .select({
        centerId: bookings.centerId,
        status: bookings.status,
        endTime: bookings.endTime,
      })
      .from(bookings)
      .where(inArray(bookings.centerId, centerIds)),
  ]);

  return owned.map((c) => {
    const centerCgs = cgRows.filter((cg) => cg.centerId === c.id);
    const centerBks = bkRows.filter((bk) => bk.centerId === c.id);
    const liveOcc = centerBks.filter((bk) => bk.status === "CHECKED_IN").length;
    const upcomingCount = centerBks.filter(
      (bk) =>
        (bk.status === "REQUESTED" || bk.status === "CONFIRMED") &&
        bk.endTime >= now
    ).length;

    return {
      id: c.id,
      providerId: c.providerId,
      name: c.name,
      slug: c.slug,
      description: c.description,
      address: c.address,
      city: c.city,
      state: c.state,
      postalCode: c.postalCode,
      phone: c.phone,
      email: c.email,
      ageGroupsSupported: c.ageGroupsSupported ?? [],
      operatingHours: c.operatingHours ?? {},
      timezone: c.timezone,
      is24x7: c.is24x7,
      overnightEnabled: c.overnightEnabled,
      currency: c.currency,
      approvedCapacity: c.approvedCapacity,
      livePhysicalOccupancy: liveOcc,
      availableCapacity: Math.max(0, c.approvedCapacity - liveOcc),
      hourlyRate: c.hourlyRate,
      dailyRate: c.dailyRate,
      verificationStatus: c.verificationStatus as VerificationStatus,
      listingStatus: c.listingStatus as CenterListingStatus,
      verifiedAt: c.verifiedAt?.toISOString() ?? null,
      verificationExpiresAt: c.verificationExpiresAt?.toISOString() ?? null,
      activeCaregiversCount: centerCgs.filter((cg) => cg.isActive).length,
      verifiedCaregiversCount: centerCgs.filter(
        (cg) =>
          cg.isActive &&
          cg.backgroundCheckStatus === "VERIFIED" &&
          (!cg.verificationExpiresAt || cg.verificationExpiresAt > now)
      ).length,
      upcomingBookingsCount: upcomingCount,
      createdAt: c.createdAt.toISOString(),
      updatedAt: c.updatedAt.toISOString(),
    };
  });
}

export async function updateProviderCenter(
  provider: AuthenticatedProvider,
  centerId: string,
  input: {
    description?: string | null;
    phone?: string;
    email?: string;
    operatingHours?: Record<
      string,
      { open: string; close: string; is24Hours?: boolean; closed?: boolean }
    >;
    timezone?: string;
    is24x7?: boolean;
    overnightEnabled?: boolean;
    hourlyRate?: number | string;
    dailyRate?: number | string;
  },
  ctx?: ProviderRequestContext
): Promise<ProviderCenterSummary> {
  const existing = await assertProviderOwnsCenter(provider, centerId, ctx);

  if (input.timezone !== undefined && !isValidIanaTimeZone(input.timezone)) {
    throw new ProviderAuthError(
      "INVALID_TIMEZONE",
      "Please supply a valid IANA timezone identifier (e.g. America/New_York).",
      400
    );
  }

  // Providers CANNOT self-approve verificationStatus, listingStatus, or approvedCapacity.
  const now = new Date();
  const patch: Partial<typeof centers.$inferInsert> = {
    updatedAt: now,
  };
  if (input.description !== undefined) patch.description = input.description;
  if (input.phone !== undefined) patch.phone = input.phone;
  if (input.email !== undefined) patch.email = input.email;
  if (input.operatingHours !== undefined) {
    patch.operatingHours = input.operatingHours;
  }
  if (input.timezone !== undefined) patch.timezone = input.timezone;
  if (input.is24x7 !== undefined) patch.is24x7 = input.is24x7;
  if (input.overnightEnabled !== undefined) {
    patch.overnightEnabled = input.overnightEnabled;
  }
  if (input.hourlyRate !== undefined) {
    patch.hourlyRate = Number(input.hourlyRate).toFixed(2);
  }
  if (input.dailyRate !== undefined) {
    patch.dailyRate = Number(input.dailyRate).toFixed(2);
  }

  await db.update(centers).set(patch).where(eq(centers.id, existing.id));

  await recordAdminAuditLog({
    adminUserId: provider.userId,
    adminEmail: provider.email,
    action: "PROVIDER_CENTER_UPDATED",
    entityType: "CENTER",
    entityId: existing.id,
    summary: `Provider ${provider.organizationName} updated permitted operational details for centre ${existing.name}.`,
    newState: patch,
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  });

  const list = await listProviderCenters(provider);
  const updated = list.find((c) => c.id === existing.id);
  if (!updated) {
    throw new ProviderAuthError("CENTER_NOT_FOUND", "Centre not found.", 404);
  }
  return updated;
}

// ============================================================================
// 4. Owned Caregiver Management & Shift Scheduling
// ============================================================================

export async function listProviderCaregivers(
  provider: AuthenticatedProvider,
  filters?: { centerId?: string }
): Promise<ProviderCaregiverRecord[]> {
  const ownedCenters = await db
    .select({ id: centers.id, name: centers.name })
    .from(centers)
    .where(eq(centers.providerId, provider.providerId));

  if (ownedCenters.length === 0) return [];
  const centerMap = new Map(ownedCenters.map((c) => [c.id, c.name]));

  let targetCenterIds = ownedCenters.map((c) => c.id);
  if (filters?.centerId) {
    await assertProviderOwnsCenter(provider, filters.centerId);
    targetCenterIds = [filters.centerId];
  }

  const rows = await db
    .select()
    .from(caregivers)
    .where(inArray(caregivers.centerId, targetCenterIds))
    .orderBy(asc(caregivers.fullName));

  const now = new Date();
  return rows.map((cg) => {
    const elig = evaluateCaregiverEligibility(cg, cg.centerId, now);
    return {
      id: cg.id,
      centerId: cg.centerId,
      centerName: centerMap.get(cg.centerId) ?? "Daycare Centre",
      fullName: cg.fullName,
      email: cg.email,
      phone: cg.phone,
      roleTitle: cg.roleTitle,
      certifications: cg.certifications ?? [],
      backgroundCheckStatus:
        cg.backgroundCheckStatus as CaregiverVerificationStatus,
      yearsExperience: cg.yearsExperience,
      isActive: cg.isActive,
      verifiedAt: cg.verifiedAt?.toISOString() ?? null,
      verificationExpiresAt: cg.verificationExpiresAt?.toISOString() ?? null,
      eligibleForScheduling: elig.eligible,
      ineligibilityReasons: elig.reasons,
      createdAt: cg.createdAt.toISOString(),
      updatedAt: cg.updatedAt.toISOString(),
    };
  });
}

export async function createProviderCaregiver(
  provider: AuthenticatedProvider,
  input: {
    centerId: string;
    fullName: string;
    email: string;
    phone?: string | null;
    roleTitle: string;
    certifications: string[];
    yearsExperience: number;
  },
  ctx?: ProviderRequestContext
): Promise<ProviderCaregiverRecord> {
  const center = await assertProviderOwnsCenter(provider, input.centerId, ctx);
  const now = new Date();

  // SECURITY: Newly added caregivers ALWAYS start as NOT_VERIFIED; only Admin Portal
  // verification workflows may mark a caregiver VERIFIED.
  const [created] = await db
    .insert(caregivers)
    .values({
      centerId: center.id,
      fullName: input.fullName.trim(),
      email: input.email.trim().toLowerCase(),
      phone: input.phone ?? null,
      roleTitle: input.roleTitle.trim(),
      certifications: input.certifications,
      backgroundCheckStatus: "NOT_VERIFIED",
      yearsExperience: input.yearsExperience,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  await recordAdminAuditLog({
    adminUserId: provider.userId,
    adminEmail: provider.email,
    action: "PROVIDER_CAREGIVER_REGISTERED",
    entityType: "CAREGIVER",
    entityId: created!.id,
    summary: `Provider ${provider.organizationName} registered caregiver ${created!.fullName} at ${center.name} (backgroundCheckStatus=NOT_VERIFIED pending Admin verification).`,
    newState: {
      centerId: center.id,
      roleTitle: created!.roleTitle,
      backgroundCheckStatus: "NOT_VERIFIED",
    },
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  });

  const elig = evaluateCaregiverEligibility(created!, center.id, now);
  return {
    id: created!.id,
    centerId: created!.centerId,
    centerName: center.name,
    fullName: created!.fullName,
    email: created!.email,
    phone: created!.phone,
    roleTitle: created!.roleTitle,
    certifications: created!.certifications ?? [],
    backgroundCheckStatus:
      created!.backgroundCheckStatus as CaregiverVerificationStatus,
    yearsExperience: created!.yearsExperience,
    isActive: created!.isActive,
    verifiedAt: null,
    verificationExpiresAt: null,
    eligibleForScheduling: elig.eligible,
    ineligibilityReasons: elig.reasons,
    createdAt: created!.createdAt.toISOString(),
    updatedAt: created!.updatedAt.toISOString(),
  };
}

export async function updateProviderCaregiver(
  provider: AuthenticatedProvider,
  caregiverId: string,
  input: {
    fullName?: string;
    phone?: string | null;
    roleTitle?: string;
    certifications?: string[];
    yearsExperience?: number;
    isActive?: boolean;
  },
  ctx?: ProviderRequestContext
): Promise<ProviderCaregiverRecord> {
  const { caregiver, center } = await assertProviderOwnsCaregiver(
    provider,
    caregiverId,
    ctx
  );

  const now = new Date();
  const patch: Partial<typeof caregivers.$inferInsert> = {
    updatedAt: now,
  };
  if (input.fullName !== undefined) patch.fullName = input.fullName.trim();
  if (input.phone !== undefined) patch.phone = input.phone ?? null;
  if (input.roleTitle !== undefined) patch.roleTitle = input.roleTitle.trim();
  if (input.certifications !== undefined) {
    patch.certifications = input.certifications;
  }
  if (input.yearsExperience !== undefined) {
    patch.yearsExperience = input.yearsExperience;
  }
  if (input.isActive !== undefined) patch.isActive = input.isActive;

  const [updated] = await db
    .update(caregivers)
    .set(patch)
    .where(eq(caregivers.id, caregiver.id))
    .returning();

  await recordAdminAuditLog({
    adminUserId: provider.userId,
    adminEmail: provider.email,
    action: "PROVIDER_CAREGIVER_UPDATED",
    entityType: "CAREGIVER",
    entityId: caregiver.id,
    summary: `Provider ${provider.organizationName} updated caregiver ${updated!.fullName}.`,
    newState: patch,
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  });

  const elig = evaluateCaregiverEligibility(updated!, center.id, now);
  return {
    id: updated!.id,
    centerId: updated!.centerId,
    centerName: center.name,
    fullName: updated!.fullName,
    email: updated!.email,
    phone: updated!.phone,
    roleTitle: updated!.roleTitle,
    certifications: updated!.certifications ?? [],
    backgroundCheckStatus:
      updated!.backgroundCheckStatus as CaregiverVerificationStatus,
    yearsExperience: updated!.yearsExperience,
    isActive: updated!.isActive,
    verifiedAt: updated!.verifiedAt?.toISOString() ?? null,
    verificationExpiresAt: updated!.verificationExpiresAt?.toISOString() ?? null,
    eligibleForScheduling: elig.eligible,
    ineligibilityReasons: elig.reasons,
    createdAt: updated!.createdAt.toISOString(),
    updatedAt: updated!.updatedAt.toISOString(),
  };
}

export async function listProviderCaregiverShifts(
  provider: AuthenticatedProvider,
  params: { centerId: string; caregiverId?: string; from?: Date; to?: Date },
  ctx?: ProviderRequestContext
) {
  await assertProviderOwnsCenter(provider, params.centerId, ctx);
  if (params.caregiverId) {
    await assertProviderOwnsCaregiver(provider, params.caregiverId, ctx);
    return listCaregiverShifts({
      caregiverId: params.caregiverId,
      startTime: params.from,
      endTime: params.to,
    });
  }

  const conditions = [eq(caregiverShifts.centerId, params.centerId)];
  if (params.from) {
    conditions.push(gt(caregiverShifts.shiftEnd, params.from));
  }
  if (params.to) {
    conditions.push(lt(caregiverShifts.shiftStart, params.to));
  }

  const [shiftRows, cgRows] = await Promise.all([
    db
      .select()
      .from(caregiverShifts)
      .where(and(...conditions))
      .orderBy(desc(caregiverShifts.shiftStart))
      .limit(200),
    db
      .select({
        id: caregivers.id,
        fullName: caregivers.fullName,
        backgroundCheckStatus: caregivers.backgroundCheckStatus,
      })
      .from(caregivers)
      .where(eq(caregivers.centerId, params.centerId)),
  ]);

  const cgById = new Map(cgRows.map((c) => [c.id, c]));
  return shiftRows.map((s) => ({
    id: s.id,
    caregiverId: s.caregiverId,
    caregiverName: cgById.get(s.caregiverId)?.fullName ?? "Caregiver",
    centerId: s.centerId,
    shiftStart: s.shiftStart.toISOString(),
    shiftEnd: s.shiftEnd.toISOString(),
    status: s.status,
    supportedAgeGroups: s.supportedAgeGroups,
    maxConcurrentChildren: s.maxConcurrentChildren,
    breaks: s.breaks,
    notes: s.notes,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  }));
}

export async function createProviderCaregiverShift(
  provider: AuthenticatedProvider,
  params: {
    caregiverId: string;
    centerId?: string;
    shiftStart: Date;
    shiftEnd: Date;
    supportedAgeGroups: string[];
    maxConcurrentChildren: number;
    breaks?: Array<{ start: string; end: string; reason?: string }>;
    notes?: string;
  },
  ctx?: ProviderRequestContext
) {
  const { center } = await assertProviderOwnsCaregiver(
    provider,
    params.caregiverId,
    ctx
  );
  if (params.centerId && params.centerId !== center.id) {
    await assertProviderOwnsCenter(provider, params.centerId, ctx);
  }
  return createCaregiverShift({
    ...params,
    centerId: params.centerId ?? center.id,
    admin: toScopedProviderActor(provider),
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  });
}

export async function updateProviderCaregiverShift(
  provider: AuthenticatedProvider,
  shiftId: string,
  params: {
    shiftStart?: Date;
    shiftEnd?: Date;
    status?: "SCHEDULED" | "ACTIVE" | "COMPLETED" | "CANCELLED" | "ABSENT";
    supportedAgeGroups?: string[];
    maxConcurrentChildren?: number;
    breaks?: Array<{ start: string; end: string; reason?: string }>;
    notes?: string;
    reason?: string;
  },
  ctx?: ProviderRequestContext
) {
  await assertProviderOwnsShift(provider, shiftId, ctx);
  return updateCaregiverShift({
    shiftId,
    ...params,
    admin: toScopedProviderActor(provider),
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  });
}

export async function cancelProviderCaregiverShift(
  provider: AuthenticatedProvider,
  shiftId: string,
  reason: string,
  ctx?: ProviderRequestContext
) {
  await assertProviderOwnsShift(provider, shiftId, ctx);
  return cancelCaregiverShift({
    shiftId,
    reason,
    admin: toScopedProviderActor(provider),
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  });
}

export async function getProviderCenterCoverage(
  provider: AuthenticatedProvider,
  params: { centerId: string; startTime: Date; endTime: Date },
  ctx?: ProviderRequestContext
) {
  await assertProviderOwnsCenter(provider, params.centerId, ctx);
  return getCenterCaregiverCoverage(params);
}

// ============================================================================
// 5. Owned Centre Availability, Capacity Rules & Booking Policies
// ============================================================================

export async function getProviderCenterAvailabilityBundle(
  provider: AuthenticatedProvider,
  centerId: string,
  ctx?: ProviderRequestContext
) {
  const center = await assertProviderOwnsCenter(provider, centerId, ctx);
  const now = new Date();
  const nextDay = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const [availabilityRules, exceptions, capacityRules, policyBundle, overview] =
    await Promise.all([
      getCenterAvailabilityRules(center.id),
      listCenterAvailabilityExceptions({ centerId: center.id }),
      getCenterCapacityRules(center.id),
      getCenterBookingPolicy(center.id),
      getCenterCapacityOverview({
        centerId: center.id,
        startTime: now,
        endTime: nextDay,
      }),
    ]);

  return {
    center: {
      id: center.id,
      name: center.name,
      timezone: center.timezone,
      approvedCapacity: center.approvedCapacity,
      overnightEnabled: center.overnightEnabled,
      is24x7: center.is24x7,
      verificationStatus: center.verificationStatus,
      listingStatus: center.listingStatus,
    },
    availabilityRules,
    exceptions,
    capacityRules,
    policy: policyBundle.policy,
    overview,
  };
}

export async function updateProviderCenterAvailabilityRules(
  provider: AuthenticatedProvider,
  centerId: string,
  input: {
    timezone?: string;
    overnightEnabled?: boolean;
    rules: Parameters<typeof upsertCenterAvailabilityRules>[0]["rules"];
    reason?: string;
  },
  ctx?: ProviderRequestContext
) {
  await assertProviderOwnsCenter(provider, centerId, ctx);
  return upsertCenterAvailabilityRules({
    centerId,
    timezone: input.timezone,
    overnightEnabled: input.overnightEnabled,
    rules: input.rules,
    reason: input.reason ?? "Provider updated centre weekly operating rules",
    admin: toScopedProviderActor(provider),
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  });
}

export async function addProviderCenterAvailabilityException(
  provider: AuthenticatedProvider,
  centerId: string,
  input: Omit<
    Parameters<typeof createCenterAvailabilityException>[0],
    "centerId" | "admin" | "ipAddress" | "userAgent"
  >,
  ctx?: ProviderRequestContext
) {
  await assertProviderOwnsCenter(provider, centerId, ctx);
  return createCenterAvailabilityException({
    ...input,
    centerId,
    admin: toScopedProviderActor(provider),
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  });
}

export async function updateProviderCenterBookingPolicy(
  provider: AuthenticatedProvider,
  centerId: string,
  input: Omit<
    Parameters<typeof upsertCenterBookingPolicy>[0],
    "centerId" | "admin" | "ipAddress" | "userAgent" | "overnightSafetyPolicyVerified"
  >,
  ctx?: ProviderRequestContext
) {
  await assertProviderOwnsCenter(provider, centerId, ctx);
  const existingPolicyBundle = await getCenterBookingPolicy(centerId);
  // Providers cannot self-certify overnightSafetyPolicyVerified — preserve Admin-verified flag!
  return upsertCenterBookingPolicy({
    ...input,
    centerId,
    overnightSafetyPolicyVerified:
      existingPolicyBundle.policy?.overnightSafetyPolicyVerified ?? false,
    admin: toScopedProviderActor(provider),
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  });
}

export async function previewProviderCenterAvailability(
  provider: AuthenticatedProvider,
  params: Parameters<typeof checkCenterAvailability>[0],
  ctx?: ProviderRequestContext
): Promise<ProviderAvailabilityPreviewResult> {
  await assertProviderOwnsCenter(provider, params.centerId, ctx);
  return checkCenterAvailability(params);
}

// ============================================================================
// 6. Scoped Booking Operations (Reusing Authoritative Booking Engine)
// ============================================================================

function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export interface ProviderBookingsFilterInput {
  centerId?: string;
  status?: string;
  search?: string;
  from?: Date;
  to?: Date;
  upcomingOnly?: boolean;
  flaggedOnly?: boolean;
  limit?: number;
  page?: number;
  offset?: number;
}

/**
 * Provider-scoped SQL search, filtering, and deterministic pagination for bookings.
 *
 * All ownership, status, centre, date-range, and text-search filters are applied
 * in PostgreSQL BEFORE `LIMIT`/`OFFSET` so matches beyond page 1 are never dropped
 * and cross-provider bookings can never leak.
 */
export async function listProviderBookingsPaginated(
  provider: AuthenticatedProvider,
  filters?: ProviderBookingsFilterInput,
  ctx?: ProviderRequestContext
): Promise<{
  items: ProviderBookingListItem[];
  pagination: ProviderBookingsPaginationMeta;
}> {
  if (filters?.centerId) {
    await assertProviderOwnsCenter(provider, filters.centerId, ctx);
  }

  const limit = Math.min(100, Math.max(1, filters?.limit ?? 50));
  const offset =
    filters?.offset !== undefined
      ? Math.max(0, filters.offset)
      : filters?.page !== undefined
        ? (Math.max(1, filters.page) - 1) * limit
        : 0;
  const page = Math.floor(offset / limit) + 1;

  const conditions = [eq(bookings.providerId, provider.providerId)];

  if (filters?.centerId) {
    conditions.push(eq(bookings.centerId, filters.centerId));
  }
  if (filters?.status && filters.status !== "ALL") {
    conditions.push(eq(bookings.status, filters.status as BookingStatus));
  }
  if (filters?.from) {
    conditions.push(gte(bookings.startTime, filters.from));
  }
  if (filters?.to) {
    conditions.push(lte(bookings.startTime, filters.to));
  }
  if (filters?.upcomingOnly) {
    conditions.push(gte(bookings.endTime, new Date()));
  }
  if (filters?.flaggedOnly) {
    conditions.push(eq(bookings.staffingFlagged, true));
  }

  const trimmedSearch = filters?.search?.trim() ?? "";
  if (trimmedSearch.length > 0) {
    const pattern = `%${escapeSqlLikePattern(trimmedSearch)}%`;
    const [matchingCenters, matchingChildren, matchingParents] =
      await Promise.all([
        db
          .select({ id: centers.id })
          .from(centers)
          .where(
            and(
              eq(centers.providerId, provider.providerId),
              ilike(centers.name, pattern)
            )
          ),
        db
          .select({ id: children.id })
          .from(children)
          .where(ilike(children.firstName, pattern)),
        db
          .select({ id: users.id })
          .from(users)
          .where(ilike(users.name, pattern)),
      ]);

    const searchClauses = [
      ilike(bookings.bookingReference, pattern),
      ilike(bookings.notes, pattern),
    ];
    const centerIds = matchingCenters.map((c) => c.id);
    if (centerIds.length > 0) {
      searchClauses.push(inArray(bookings.centerId, centerIds));
    }
    const childIds = matchingChildren.map((c) => c.id);
    if (childIds.length > 0) {
      searchClauses.push(inArray(bookings.childId, childIds));
    }
    const parentIds = matchingParents.map((p) => p.id);
    if (parentIds.length > 0) {
      searchClauses.push(inArray(bookings.parentId, parentIds));
    }

    conditions.push(or(...searchClauses)!);
  }

  const whereExpr = and(...conditions);

  const [countRows, rows] = await Promise.all([
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(bookings)
      .where(whereExpr),
    db
      .select()
      .from(bookings)
      .where(whereExpr)
      .orderBy(desc(bookings.startTime), desc(bookings.id))
      .limit(limit)
      .offset(offset),
  ]);

  const total = Number(countRows[0]?.total ?? 0);
  const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
  const items = await enrichProviderBookingRows(rows);

  return {
    items,
    pagination: {
      total,
      page,
      limit,
      offset,
      totalPages,
      hasMore: offset + rows.length < total,
    },
  };
}

export async function listProviderBookings(
  provider: AuthenticatedProvider,
  filters?: ProviderBookingsFilterInput,
  ctx?: ProviderRequestContext
): Promise<ProviderBookingListItem[]> {
  const result = await listProviderBookingsPaginated(provider, filters, ctx);
  return result.items;
}

export async function getProviderBookingDetail(
  provider: AuthenticatedProvider,
  bookingId: string,
  ctx?: ProviderRequestContext
) {
  const { booking } = await assertProviderOwnsBooking(provider, bookingId, ctx);
  const [enriched, attendanceHistory, allPickups] = await Promise.all([
    getEnrichedBookingById(booking.id),
    getBookingAttendanceHistory(booking.id),
    listChildAuthorizedPickups({ childId: booking.childId }),
  ]);

  const pickups = allPickups.pickups.filter(
    (p) => !p.centerId || p.centerId === booking.centerId
  );

  return {
    booking: enriched,
    attendanceHistory,
    authorizedPickups: pickups,
  };
}

export async function providerConfirmBooking(
  provider: AuthenticatedProvider,
  bookingId: string,
  input: {
    caregiverIds?: string[];
    notes?: string;
    idempotencyKey?: string;
  },
  ctx?: ProviderRequestContext
) {
  await assertProviderOwnsBooking(provider, bookingId, ctx);
  if (input.caregiverIds) {
    for (const cgId of input.caregiverIds) {
      await assertProviderOwnsCaregiver(provider, cgId, ctx);
    }
  }

  return confirmBooking({
    bookingId,
    caregiverIds: input.caregiverIds,
    reason: input.notes,
    idempotencyKey: input.idempotencyKey,
    actingProviderId: provider.providerId,
    admin: toScopedProviderActor(provider),
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  });
}

export async function providerRejectBooking(
  provider: AuthenticatedProvider,
  bookingId: string,
  input: { reason: string; idempotencyKey?: string },
  ctx?: ProviderRequestContext
) {
  await assertProviderOwnsBooking(provider, bookingId, ctx);
  return rejectBooking({
    bookingId,
    reason: input.reason,
    idempotencyKey: input.idempotencyKey,
    actingProviderId: provider.providerId,
    admin: toScopedProviderActor(provider),
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  });
}

export async function providerCancelBooking(
  provider: AuthenticatedProvider,
  bookingId: string,
  input: { reason: string; idempotencyKey?: string },
  ctx?: ProviderRequestContext
) {
  await assertProviderOwnsBooking(provider, bookingId, ctx);
  // Providers CANNOT bypass centre cancellation cutoffs (`bypassCutoff: false`)
  return cancelBooking({
    bookingId,
    reason: input.reason,
    bypassCutoff: false,
    idempotencyKey: input.idempotencyKey,
    actingProviderId: provider.providerId,
    admin: toScopedProviderActor(provider),
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  });
}

export async function providerRescheduleBooking(
  provider: AuthenticatedProvider,
  bookingId: string,
  input: {
    newStartTime: Date;
    newEndTime: Date;
    newCareType?: "HOURLY" | "FULL_DAY" | "OVERNIGHT";
    caregiverIds?: string[];
    reason: string;
    idempotencyKey?: string;
  },
  ctx?: ProviderRequestContext
) {
  await assertProviderOwnsBooking(provider, bookingId, ctx);
  if (input.caregiverIds) {
    for (const cgId of input.caregiverIds) {
      await assertProviderOwnsCaregiver(provider, cgId, ctx);
    }
  }
  return rescheduleBooking({
    bookingId,
    newStartTime: input.newStartTime,
    newEndTime: input.newEndTime,
    newCareType: input.newCareType,
    caregiverIds: input.caregiverIds,
    reason: input.reason,
    bypassCutoff: false,
    idempotencyKey: input.idempotencyKey,
    actingProviderId: provider.providerId,
    admin: toScopedProviderActor(provider),
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  });
}

export async function providerAssignCaregiverToBooking(
  provider: AuthenticatedProvider,
  bookingId: string,
  input: { caregiverId: string; shiftId?: string; reason?: string },
  ctx?: ProviderRequestContext
) {
  await assertProviderOwnsBooking(provider, bookingId, ctx);
  await assertProviderOwnsCaregiver(provider, input.caregiverId, ctx);
  if (input.shiftId) {
    await assertProviderOwnsShift(provider, input.shiftId, ctx);
  }
  return assignCaregiverToBooking({
    bookingId,
    caregiverId: input.caregiverId,
    shiftId: input.shiftId,
    reason: input.reason,
    admin: toScopedProviderActor(provider),
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  });
}

// ============================================================================
// 7. Scoped Attendance & Child Safeguarding Enforcement
// ============================================================================

export async function getProviderAttendanceOverview(
  provider: AuthenticatedProvider,
  params?: { centerId?: string; now?: Date },
  ctx?: ProviderRequestContext
) {
  const ownedCenters = await db
    .select({ id: centers.id, name: centers.name })
    .from(centers)
    .where(eq(centers.providerId, provider.providerId))
    .orderBy(asc(centers.name));

  if (ownedCenters.length === 0) {
    return {
      centers: [],
      selectedCenterSummary: null,
      activeBookings: [] as ProviderBookingListItem[],
    };
  }

  let selectedCenterId = ownedCenters[0]!.id;
  if (params?.centerId) {
    await assertProviderOwnsCenter(provider, params.centerId, ctx);
    selectedCenterId = params.centerId;
  }

  const now = params?.now ?? new Date();
  const windowStart = new Date(now.getTime() - 24 * 60 * 60_000);
  const windowEnd = new Date(now.getTime() + 24 * 60 * 60_000);

  const [summary, activeRows] = await Promise.all([
    getCenterAttendanceSummary({ centerId: selectedCenterId, now }),
    db
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.providerId, provider.providerId),
          eq(bookings.centerId, selectedCenterId),
          or(
            eq(bookings.status, "CHECKED_IN"),
            and(
              inArray(bookings.status, ["CONFIRMED", "COMPLETED"]),
              gte(bookings.endTime, windowStart),
              lt(bookings.startTime, windowEnd)
            )
          )
        )
      )
      .orderBy(asc(bookings.startTime))
      .limit(50),
  ]);

  const activeBookings = await enrichProviderBookingRows(activeRows);
  return {
    centers: ownedCenters,
    selectedCenterSummary: summary,
    activeBookings,
  };
}

async function assertAttendanceIdentifiersMatchBooking(
  provider: AuthenticatedProvider,
  booking: typeof bookings.$inferSelect,
  input: { centerId?: string; childId?: string },
  ctx?: ProviderRequestContext
): Promise<void> {
  if (input.centerId && input.centerId !== booking.centerId) {
    const [suppliedCenter] = await db
      .select({ id: centers.id, providerId: centers.providerId })
      .from(centers)
      .where(eq(centers.id, input.centerId))
      .limit(1);

    if (suppliedCenter && suppliedCenter.providerId !== provider.providerId) {
      await auditCrossTenantDenial(provider, "CENTER", input.centerId, ctx);
      throw new ProviderAuthError(
        "PROVIDER_RESOURCE_FORBIDDEN",
        "Access denied. The supplied daycare centre does not belong to your provider organization.",
        403
      );
    }

    throw new ProviderAuthError(
      "BOOKING_CENTER_MISMATCH",
      "The supplied centre ID does not match the daycare centre for this booking.",
      400
    );
  }

  if (input.childId && input.childId !== booking.childId) {
    throw new ProviderAuthError(
      "BOOKING_CHILD_MISMATCH",
      "The supplied child ID does not match the child assigned to this booking.",
      400
    );
  }
}

export async function providerCheckInChild(
  provider: AuthenticatedProvider,
  bookingId: string,
  input: {
    centerId?: string;
    childId?: string;
    actualTimestamp?: Date;
    authorizedGuardianName: string;
    authorizedGuardianRelationship: string;
    notes?: string;
    idempotencyKey?: string;
  },
  ctx?: ProviderRequestContext
) {
  const { booking } = await assertProviderOwnsBooking(provider, bookingId, ctx);
  await assertAttendanceIdentifiersMatchBooking(provider, booking, input, ctx);

  return checkInChild({
    bookingId: booking.id,
    centerId: booking.centerId,
    childId: booking.childId,
    actualTimestamp: input.actualTimestamp,
    authorizedGuardianName: input.authorizedGuardianName,
    authorizedGuardianRelationship: input.authorizedGuardianRelationship,
    notes: input.notes,
    idempotencyKey: input.idempotencyKey,
    actingProviderId: provider.providerId,
    admin: toScopedProviderActor(provider),
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  });
}

/**
 * Provider-scoped child checkout.
 *
 * CHILD SAFEGUARDING INVARIANT:
 * Providers can ONLY release a child to the child's registered active parent or a
 * guardian-confirmed `ACTIVE` authorized pickup delegate (`GOVERNMENT_ID`,
 * `GUARDIAN_PIN`, or `AUTHORIZED_PICKUP_LIST`).
 *
 * Providers can NEVER invoke `ADMIN_VERIFIED_OVERRIDE` or supply `emergencyOverride`
 * — exceptional releases require the two-administrator Admin Safeguarding workflow.
 */
export async function providerCheckOutChild(
  provider: AuthenticatedProvider,
  bookingId: string,
  input: {
    centerId?: string;
    childId?: string;
    actualTimestamp?: Date;
    authorizedGuardianName: string;
    authorizedGuardianRelationship: string;
    pickupVerificationMethod:
      | "GOVERNMENT_ID"
      | "GUARDIAN_PIN"
      | "AUTHORIZED_PICKUP_LIST"
      | "ADMIN_VERIFIED_OVERRIDE";
    pickupVerified: boolean;
    authorizedPickupId?: string | null;
    guardianPin?: string | null;
    emergencyOverride?: unknown;
    notes?: string;
    idempotencyKey?: string;
  },
  ctx?: ProviderRequestContext
) {
  const { booking } = await assertProviderOwnsBooking(provider, bookingId, ctx);

  if (
    input.pickupVerificationMethod === "ADMIN_VERIFIED_OVERRIDE" ||
    input.emergencyOverride !== undefined
  ) {
    await recordAdminAuditLog({
      adminUserId: provider.userId,
      adminEmail: provider.email,
      action: "UNAUTHORIZED_PROVIDER_EMERGENCY_OVERRIDE_ATTEMPT",
      entityType: "BOOKING",
      entityId: booking.id,
      summary: `Blocked attempt by provider ${provider.organizationName} to invoke an administrative emergency pickup override on booking ${booking.bookingReference}.`,
      outcome: "DENIED",
      newState: {
        actorType: "PROVIDER",
        actorRole: "PROVIDER",
        providerId: provider.providerId,
      },
      ipAddress: ctx?.ipAddress,
      userAgent: ctx?.userAgent,
    });
    throw new ProviderAuthError(
      "PROVIDER_EMERGENCY_OVERRIDE_FORBIDDEN",
      "Providers cannot approve or execute emergency pickup overrides. Contact Little Steps Safeguarding Operations for two-administrator emergency release approval.",
      403
    );
  }

  await assertAttendanceIdentifiersMatchBooking(provider, booking, input, ctx);

  return checkOutChild({
    bookingId: booking.id,
    centerId: booking.centerId,
    childId: booking.childId,
    actualTimestamp: input.actualTimestamp,
    authorizedGuardianName: input.authorizedGuardianName,
    authorizedGuardianRelationship: input.authorizedGuardianRelationship,
    pickupVerificationMethod: input.pickupVerificationMethod,
    pickupVerified: input.pickupVerified,
    authorizedPickupId: input.authorizedPickupId,
    guardianPin: input.guardianPin ?? undefined,
    notes: input.notes,
    idempotencyKey: input.idempotencyKey,
    actingProviderId: provider.providerId,
    admin: toScopedProviderActor(provider),
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  });
}

// ============================================================================
// 8. Scoped Provider Notifications
// ============================================================================

export async function listProviderNotifications(
  provider: AuthenticatedProvider,
  limit = 30
): Promise<ProviderNotificationRecord[]> {
  const rows = await db
    .select({
      id: notifications.id,
      type: notifications.type,
      title: notifications.title,
      message: notifications.message,
      entityType: notifications.entityType,
      entityId: notifications.entityId,
      isRead: notifications.isRead,
      createdAt: notifications.createdAt,
    })
    .from(notifications)
    .where(eq(notifications.recipientUserId, provider.userId))
    .orderBy(desc(notifications.createdAt))
    .limit(Math.min(100, Math.max(1, limit)));

  return rows.map((n) => ({
    id: n.id,
    type: n.type,
    title: n.title,
    message: n.message,
    entityType: n.entityType,
    entityId: n.entityId,
    isRead: n.isRead,
    createdAt: n.createdAt.toISOString(),
  }));
}

export async function markProviderNotificationRead(
  provider: AuthenticatedProvider,
  notificationId: string
): Promise<{ id: string; isRead: boolean }> {
  const [existing] = await db
    .select({
      id: notifications.id,
      recipientUserId: notifications.recipientUserId,
    })
    .from(notifications)
    .where(eq(notifications.id, notificationId))
    .limit(1);

  if (!existing) {
    throw new ProviderAuthError(
      "NOTIFICATION_NOT_FOUND",
      "Notification not found.",
      404
    );
  }

  if (existing.recipientUserId !== provider.userId) {
    throw new ProviderAuthError(
      "PROVIDER_RESOURCE_FORBIDDEN",
      "Access denied. This notification does not belong to your account.",
      403
    );
  }

  await db
    .update(notifications)
    .set({ isRead: true })
    .where(eq(notifications.id, existing.id));

  return { id: existing.id, isRead: true };
}
