import crypto from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import {
  attendanceEvents,
  bookingAllocations,
  bookings,
  bookingStatusHistory,
  capacityRules,
  caregiverAssignments,
  caregivers,
  caregiverShifts,
  centerBookingPolicies,
  centers,
  children,
  disputes,
  providers,
  users,
} from "../../config/schema";
import type {
  AuthenticatedAdmin,
  BookingStatus,
  CareType,
} from "../../lib/admin/types";
import { ALLOWED_BOOKING_TRANSITIONS } from "../../lib/admin/validation";
import { AdminAuthError } from "./admin-auth.service";
import { recordAdminAuditLog } from "./audit.service";
import { checkCenterAvailability } from "./availability.service";
import {
  checkScopedIdempotencyInsideTx,
  formatActorScopedColumnKey,
  recordScopedIdempotencyCompletionInsideTx,
} from "./booking-idempotency.service";
import {
  enqueueBookingNotification,
  flushBookingNotificationOutbox,
} from "./booking-notifications.service";
import { calculateBookingQuote } from "./booking-pricing.service";
import {
  acquireCenterCapacityLocks,
  CAPACITY_CONSUMING_ALLOCATION_STATUSES,
  parseCaregiverRatio,
} from "./capacity.service";
import {
  ACTIVE_ASSIGNMENT_STATUSES,
  ACTIVE_SHIFT_STATUSES,
  computePeakCaregiverAssignments,
  evaluateCaregiverEligibility,
  shiftCoversIntervalWithoutBreakGap,
} from "./caregiver-scheduling.service";
import {
  assertChildAgeEligibleForBooking,
  evaluateChildAgeEligibility,
} from "./child-eligibility.service";
import { listBookingNotificationOutbox } from "./notification-outbox.worker";
import { listChildAuthorizedPickups } from "./pickup-authorization.service";

async function lockRowForUpdate<T>(queryBuilder: {
  for?: (strength: "update") => Promise<T[]>;
  then: PromiseLike<T[]>["then"];
}): Promise<T[]> {
  if (typeof queryBuilder.for === "function") {
    return queryBuilder.for("update");
  }
  return queryBuilder as unknown as Promise<T[]>;
}

function generateBookingReference(): string {
  const year = new Date().getUTCFullYear();
  const suffix = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `BK-LS-${year}-${suffix}`;
}

function normalizeCareType(raw: string): CareType {
  const upper = raw.trim().toUpperCase();
  if (upper === "HOURLY" || upper === "FULL_DAY" || upper === "OVERNIGHT") {
    return upper;
  }
  if (upper === "DAILY") return "FULL_DAY";
  throw new AdminAuthError(
    "UNSUPPORTED_CARE_TYPE",
    `Care type "${raw}" is not supported. Supported values: HOURLY, FULL_DAY, OVERNIGHT.`,
    400
  );
}

/**
 * Validates parent-child ownership and age-group eligibility before booking creation.
 * Reusable by both Admin Portal operations and future Parent/Provider Portals.
 */
export async function validateChildOwnershipAndEligibility(
  params: {
    parentId: string;
    childId: string;
    centerId: string;
    actingProviderId?: string | null;
    actingParentId?: string | null;
  },
  executor: DbClientOrTx = db
) {
  if (params.actingParentId && params.actingParentId !== params.parentId) {
    throw new AdminAuthError(
      "CROSS_PARENT_ACCESS_DENIED",
      "A parent cannot create or access bookings on behalf of another parent.",
      403
    );
  }

  const [parentRows, childRows, centerRows] = await Promise.all([
    executor
      .select()
      .from(users)
      .where(eq(users.id, params.parentId))
      .limit(1),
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
  ]);

  const parent = parentRows[0];
  if (!parent || parent.status !== "ACTIVE") {
    throw new AdminAuthError(
      "PARENT_INELIGIBLE",
      "Target parent account does not exist or is not active.",
      400
    );
  }

  const child = childRows[0];
  if (!child) {
    throw new AdminAuthError("CHILD_NOT_FOUND", "Child profile not found.", 404);
  }

  if (child.parentId !== parent.id) {
    throw new AdminAuthError(
      "CHILD_OWNERSHIP_MISMATCH",
      "Specified child does not belong to the specified parent account.",
      403
    );
  }

  const center = centerRows[0];
  if (!center) {
    throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
  }

  if (params.actingProviderId && center.providerId !== params.actingProviderId) {
    throw new AdminAuthError(
      "CROSS_PROVIDER_ACCESS_DENIED",
      "Providers cannot manage bookings for another provider's centre.",
      403
    );
  }

  return { parent, child, center };
}

/**
 * Authoritative transactional caregiver assignment enforcement (Section 4):
 * - Enforces centre `staffingAssignmentMode` (`NAMED_SHIFT_REQUIRED` vs `ROSTER_RATIO_WITH_OPTIONAL_NAMED`).
 * - NEVER inserts a `caregiver_assignments` row with `shiftId: null`!
 * - Verifies caregiver belongs to centre, is active, `VERIFIED`, non-expired, and not suspended.
 * - Verifies assigned shift covers `[startTime, endTime)` without scheduled break gaps and supports `ageGroup`.
 * - Prevents exceeding concurrent caregiver supervision limits (`Math.min(shift.maxConcurrentChildren, ratio.childrenPerStaff)`).
 */
async function attachCaregiversInsideTx(
  tx: DbClientOrTx,
  params: {
    bookingId: string;
    centerId: string;
    ageGroup: string;
    startTime: Date;
    endTime: Date;
    caregiverIds?: string[];
    actorId: string;
    now: Date;
  }
): Promise<void> {
  const [policyRows, ruleRows] = await Promise.all([
    tx
      .select()
      .from(centerBookingPolicies)
      .where(eq(centerBookingPolicies.centerId, params.centerId))
      .limit(1),
    tx
      .select()
      .from(capacityRules)
      .where(
        and(
          eq(capacityRules.centerId, params.centerId),
          eq(capacityRules.isActive, true)
        )
      ),
  ]);

  const policy = policyRows[0];
  const dedupedCaregiverIds = Array.from(
    new Set((params.caregiverIds ?? []).filter(Boolean))
  );

  if (dedupedCaregiverIds.length === 0) {
    if (policy?.staffingAssignmentMode === "NAMED_SHIFT_REQUIRED") {
      throw new AdminAuthError(
        "NAMED_CAREGIVER_ASSIGNMENT_REQUIRED",
        "Centre booking policy requires at least one named, shift-verified caregiver assignment before confirming a booking.",
        400
      );
    }
    return;
  }

  const matchedRule = ruleRows.find(
    (r) =>
      r.ageGroup.trim().toLowerCase() === params.ageGroup.trim().toLowerCase()
  );
  const parsedRatio = matchedRule ? parseCaregiverRatio(matchedRule) : null;

  const [centerCaregivers, activeShifts, existingAssignments] =
    await Promise.all([
      tx
        .select()
        .from(caregivers)
        .where(eq(caregivers.centerId, params.centerId)),
      tx
        .select()
        .from(caregiverShifts)
        .where(
          and(
            eq(caregiverShifts.centerId, params.centerId),
            inArray(caregiverShifts.status, [...ACTIVE_SHIFT_STATUSES])
          )
        ),
      tx
        .select()
        .from(caregiverAssignments)
        .where(
          and(
            eq(caregiverAssignments.centerId, params.centerId),
            inArray(caregiverAssignments.status, [...ACTIVE_ASSIGNMENT_STATUSES])
          )
        ),
    ]);

  const cgMap = new Map(centerCaregivers.map((c) => [c.id, c]));
  const normAgeGroup = params.ageGroup.trim().toLowerCase();

  for (const cgId of dedupedCaregiverIds) {
    const cg = cgMap.get(cgId);
    if (!cg) {
      throw new AdminAuthError(
        "CAREGIVER_NOT_FOUND",
        `Caregiver (${cgId}) does not belong to this centre.`,
        400
      );
    }

    const elig = evaluateCaregiverEligibility(
      cg,
      params.centerId,
      params.endTime
    );
    if (!elig.eligible) {
      throw new AdminAuthError(
        "CAREGIVER_INELIGIBLE",
        elig.reasons.join(" "),
        400
      );
    }

    const coveringShift = activeShifts.find(
      (s) =>
        s.caregiverId === cgId &&
        (s.supportedAgeGroups ?? []).some(
          (ag) => ag.trim().toLowerCase() === normAgeGroup
        ) &&
        shiftCoversIntervalWithoutBreakGap(s, params.startTime, params.endTime)
    );

    if (!coveringShift) {
      throw new AdminAuthError(
        "CAREGIVER_SHIFT_COVERAGE_MISSING",
        `Caregiver ${cg.fullName} does not have an active, uninterrupted shift supporting age group "${params.ageGroup}" across the entire booking interval.`,
        409
      );
    }

    const cgOverlappingAssignments = existingAssignments.filter(
      (a) => a.caregiverId === cgId
    );
    const peakAssigned = computePeakCaregiverAssignments(
      cgOverlappingAssignments,
      params.startTime,
      params.endTime,
      params.bookingId
    );
    const maxAllowed = parsedRatio
      ? Math.min(
          coveringShift.maxConcurrentChildren,
          parsedRatio.childrenPerStaff
        )
      : coveringShift.maxConcurrentChildren;

    if (peakAssigned >= maxAllowed) {
      throw new AdminAuthError(
        "CAREGIVER_SUPERVISION_CAPACITY_EXCEEDED",
        `Caregiver ${cg.fullName} has reached maximum concurrent child supervision capacity (${peakAssigned}/${maxAllowed}) during this interval.`,
        409
      );
    }

    await tx.insert(caregiverAssignments).values({
      bookingId: params.bookingId,
      caregiverId: cgId,
      centerId: params.centerId,
      shiftId: coveringShift.id,
      ageGroup: params.ageGroup,
      assignedStart: params.startTime,
      assignedEnd: params.endTime,
      status: "ASSIGNED",
      assignedBy: params.actorId,
      createdAt: params.now,
      updatedAt: params.now,
    });
  }
}

/**
 * Creates a childcare booking (HOURLY, FULL_DAY, or OVERNIGHT) with:
 * - Idempotency key support (safe retries never duplicate bookings or capacity)
 * - Parent-child ownership verification
 * - Full interval availability & policy verification
 * - Decimal-safe itemized pricing snapshot locked to policy version
 * - Payment status strictly initialized to PENDING (never PAID!)
 * - Optional time-limited PostgreSQL capacity hold (`HELD`) or immediate transactional confirmation
 */
export async function createBooking(params: {
  parentId: string;
  childId: string;
  centerId: string;
  careType: CareType;
  startTime: Date;
  endTime: Date;
  notes?: string;
  idempotencyKey?: string;
  createTemporaryHold?: boolean;
  confirmImmediately?: boolean;
  caregiverIds?: string[];
  actingProviderId?: string | null;
  actingParentId?: string | null;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  if (
    Number.isNaN(params.startTime.getTime()) ||
    Number.isNaN(params.endTime.getTime()) ||
    params.endTime.getTime() <= params.startTime.getTime()
  ) {
    throw new AdminAuthError(
      "INVALID_BOOKING_INTERVAL",
      "Booking endTime must be strictly after startTime.",
      400
    );
  }

  const careType = normalizeCareType(params.careType);
  const sortedCaregiverIds = Array.from(
    new Set((params.caregiverIds ?? []).filter(Boolean))
  ).sort();
  const actorId =
    params.actingParentId || params.actingProviderId || params.admin.id;
  const actorScope = params.actingParentId
    ? "PARENT"
    : params.actingProviderId
      ? "PROVIDER"
      : "ADMIN";

  const txResult = await db.transaction(async (tx) => {
    const now = new Date();

    // 1. Outermost lock & scoped idempotency verification (actor + operation + target + payload fingerprint)
    const idemp = await checkScopedIdempotencyInsideTx(tx, {
      actorId,
      actorScope,
      operation: "CREATE_BOOKING",
      targetResourceId: params.centerId,
      idempotencyKey: params.idempotencyKey,
      payload: {
        parentId: params.parentId,
        childId: params.childId,
        centerId: params.centerId,
        careType,
        startTime: params.startTime.toISOString(),
        endTime: params.endTime.toISOString(),
        confirmImmediately: Boolean(params.confirmImmediately),
        createTemporaryHold: Boolean(params.createTemporaryHold),
        caregiverIds: sortedCaregiverIds,
      },
      now,
    });

    if (idemp.replay && idemp.existingRecord?.resultResourceId) {
      return {
        bookingId: idemp.existingRecord.resultResourceId,
        idempotentReplay: true,
        outboxIds: [] as string[],
      };
    }

    // 2. Lock centre capacity in deterministic order
    await acquireCenterCapacityLocks(tx, [params.centerId]);

    const { parent, child, center } = await validateChildOwnershipAndEligibility(
      {
        parentId: params.parentId,
        childId: params.childId,
        centerId: params.centerId,
        actingProviderId: params.actingProviderId,
        actingParentId: params.actingParentId,
      },
      tx
    );

    // 3. Authoritative child age & age-band validation at booking date (never trusts stale label)
    const ageEligibility = await assertChildAgeEligibleForBooking(
      {
        childId: child.id,
        centerId: center.id,
        bookingStartTime: params.startTime,
        bookingEndTime: params.endTime,
        requireReliableForConfirmation: Boolean(params.confirmImmediately),
      },
      tx
    );
    const matchedAgeGroup = ageEligibility.matchedAgeGroup;

    const availability = await checkCenterAvailability(
      {
        centerId: center.id,
        startTime: params.startTime,
        endTime: params.endTime,
        careType,
        ageGroup: matchedAgeGroup,
        childId: child.id,
        childrenCount: 1,
        requestedCaregiverIds: params.caregiverIds,
        now,
      },
      tx
    );

    if (!availability.available || !availability.quotePreview) {
      const hasEligibilityOrConfigBlocker =
        availability.configurationWarnings.length > 0 ||
        availability.unavailabilityReasons.some((r) =>
          /not eligible to accept bookings|not approved and active|expired|in the past|not supported|closed|outside .* supported age/i.test(
            r
          )
        );
      const hasCapacityOrStaffingConflict =
        !hasEligibilityOrConfigBlocker &&
        availability.unavailabilityReasons.some((r) =>
          /capacity limit reached|caregiver|supervision/i.test(r)
        );
      throw new AdminAuthError(
        hasCapacityOrStaffingConflict
          ? "BOOKING_AVAILABILITY_CONFLICT"
          : "BOOKING_UNAVAILABLE",
        availability.unavailabilityReasons.join(" ") ||
          "Requested childcare interval is unavailable.",
        hasCapacityOrStaffingConflict ? 409 : 400
      );
    }

    const quote = availability.quotePreview;
    const bookingReference = generateBookingReference();
    const initialStatus: BookingStatus = params.confirmImmediately
      ? "CONFIRMED"
      : "REQUESTED";

    const [created] = await tx
      .insert(bookings)
      .values({
        bookingReference,
        parentId: parent.id,
        childId: child.id,
        providerId: center.providerId,
        centerId: center.id,
        status: initialStatus,
        careType,
        ageGroup: matchedAgeGroup,
        startTime: params.startTime,
        endTime: params.endTime,
        totalAmount: quote.totalAmount,
        currency: quote.currency,
        pricingSnapshot: quote,
        // Payment MUST NEVER be automatically marked PAID by scheduling operations
        paymentStatus: "PENDING",
        idempotencyKey: formatActorScopedColumnKey(actorId, idemp.key),
        hasConflict: false,
        staffingFlagged: false,
        notes: params.notes ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    if (params.confirmImmediately) {
      await attachCaregiversInsideTx(tx, {
        bookingId: created.id,
        centerId: center.id,
        ageGroup: matchedAgeGroup,
        startTime: params.startTime,
        endTime: params.endTime,
        caregiverIds: params.caregiverIds,
        actorId: params.admin.id,
        now,
      });

      await tx.insert(bookingAllocations).values({
        bookingId: created.id,
        centerId: center.id,
        ageGroup: matchedAgeGroup,
        allocationStart: params.startTime,
        allocationEnd: params.endTime,
        capacityUnits: 1,
        status: "CONFIRMED",
        createdAt: now,
        updatedAt: now,
      });
    } else if (params.createTemporaryHold) {
      const [policy] = await tx
        .select()
        .from(centerBookingPolicies)
        .where(eq(centerBookingPolicies.centerId, center.id))
        .limit(1);
      const holdMinutes = policy?.holdDurationMinutes ?? 15;
      const holdExpiresAt = new Date(now.getTime() + holdMinutes * 60_000);

      await tx.insert(bookingAllocations).values({
        bookingId: created.id,
        centerId: center.id,
        ageGroup: matchedAgeGroup,
        allocationStart: params.startTime,
        allocationEnd: params.endTime,
        capacityUnits: 1,
        status: "HELD",
        holdExpiresAt,
        createdAt: now,
        updatedAt: now,
      });
    }

    await tx.insert(bookingStatusHistory).values({
      bookingId: created.id,
      fromStatus: null,
      toStatus: initialStatus,
      changedBy: params.admin.id,
      reason: params.confirmImmediately
        ? "Booking created and confirmed transactionally."
        : "Booking requested and quoted against verified centre policy.",
      createdAt: now,
    });

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: params.confirmImmediately
          ? "BOOKING_CREATED_AND_CONFIRMED"
          : "BOOKING_CREATED",
        entityType: "BOOKING",
        entityId: created.id,
        summary: `Created ${careType} booking ${bookingReference} (${initialStatus}) for ${center.name}`,
        newState: {
          bookingReference,
          centerId: center.id,
          careType,
          ageGroup: matchedAgeGroup,
          calculatedAgeMonthsAtStart: ageEligibility.calculatedAgeMonthsAtStart,
          status: initialStatus,
          totalAmount: quote.totalAmount,
          currency: quote.currency,
          paymentStatus: "PENDING",
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    const outboxIds: string[] = [];
    const outboxId = await enqueueBookingNotification(
      {
        bookingId: created.id,
        recipientUserId: parent.id,
        recipientEmail: parent.email,
        audienceRole: "PARENT",
        eventType: params.confirmImmediately
          ? "BOOKING_CONFIRMED"
          : "BOOKING_REQUESTED",
        title: params.confirmImmediately
          ? `Booking Confirmed (${bookingReference})`
          : `Booking Requested (${bookingReference})`,
        message: `Your ${careType.replace(/_/g, " ")} childcare booking at ${center.name} (${params.startTime.toISOString()} – ${params.endTime.toISOString()}) is ${initialStatus}.`,
        idempotencyKey: `${initialStatus}:${created.id}`,
      },
      tx
    );
    if (outboxId) outboxIds.push(outboxId);

    await recordScopedIdempotencyCompletionInsideTx(tx, {
      actorId,
      actorScope,
      operation: "CREATE_BOOKING",
      targetResourceId: params.centerId,
      key: idemp.key,
      fingerprint: idemp.fingerprint,
      resultResourceId: created.id,
      responseStatusCode: 201,
      responseSnapshot: { bookingId: created.id, status: initialStatus },
      now,
    });

    return {
      bookingId: created.id,
      idempotentReplay: false,
      outboxIds,
    };
  });

  if (!txResult.idempotentReplay) {
    await flushBookingNotificationOutbox(txResult.outboxIds);
  }

  return {
    booking: await getEnrichedBookingById(txResult.bookingId),
    idempotentReplay: txResult.idempotentReplay,
  };
}

/**
 * Authoritative transactional booking confirmation:
 * 1. Locks centre & booking row in deterministic order (PostgreSQL advisory lock + FOR UPDATE).
 * 2. Handles duplicate confirmation idempotently when already CONFIRMED with matching key (or 409 conflict).
 * 3. Revalidates ALL availability, operating hours, blackouts, centre capacity, age-group capacity,
 *    and verified caregiver shift/ratio requirements inside the transaction.
 * 4. Reserves `CONFIRMED` allocation (promoting any unexpired `HELD` allocation atomically).
 * 5. Locks immutable pricing snapshot (without changing paymentStatus to PAID).
 * 6. Writes status history, audit log, and notification outbox atomically; flushes outbox after commit.
 */
export async function confirmBooking(params: {
  bookingId: string;
  reason?: string;
  caregiverIds?: string[];
  idempotencyKey?: string;
  actingProviderId?: string | null;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  const sortedCaregiverIds = Array.from(
    new Set((params.caregiverIds ?? []).filter(Boolean))
  ).sort();
  const actorId = params.actingProviderId || params.admin.id;
  const actorScope = params.actingProviderId ? "PROVIDER" : "ADMIN";

  const txResult = await db.transaction(async (tx) => {
    const now = new Date();

    // 1. Outermost scoped idempotency check (actor + operation + bookingId + caregiverIds fingerprint)
    const idemp = await checkScopedIdempotencyInsideTx(tx, {
      actorId,
      actorScope,
      operation: "CONFIRM_BOOKING",
      targetResourceId: params.bookingId,
      idempotencyKey: params.idempotencyKey,
      payload: {
        bookingId: params.bookingId,
        caregiverIds: sortedCaregiverIds,
      },
      now,
    });

    const [preBooking] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, params.bookingId))
      .limit(1);

    if (!preBooking) {
      throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
    }

    if (
      params.actingProviderId &&
      preBooking.providerId !== params.actingProviderId
    ) {
      throw new AdminAuthError(
        "CROSS_PROVIDER_ACCESS_DENIED",
        "Providers cannot confirm bookings belonging to another provider.",
        403
      );
    }

    if (idemp.replay) {
      return {
        bookingId: preBooking.id,
        idempotentReplay: true,
        outboxIds: [] as string[],
      };
    }

    // Lock centre FIRST, then booking row in deterministic order across ALL booking write paths
    await acquireCenterCapacityLocks(tx, [preBooking.centerId]);

    const [booking] = await lockRowForUpdate(
      tx
        .select()
        .from(bookings)
        .where(eq(bookings.id, params.bookingId))
        .limit(1)
    );

    if (!booking) {
      throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
    }

    if (booking.status === "CONFIRMED") {
      throw new AdminAuthError(
        "BOOKING_ALREADY_CONFIRMED",
        `Booking ${booking.bookingReference} is already CONFIRMED.`,
        409
      );
    }

    const allowed = ALLOWED_BOOKING_TRANSITIONS[booking.status] ?? [];
    if (!allowed.includes("CONFIRMED")) {
      throw new AdminAuthError(
        "INVALID_BOOKING_STATE_TRANSITION",
        `Cannot confirm booking from status ${booking.status}.`,
        400
      );
    }

    const [childRows, parentRows, centerRows] = await Promise.all([
      tx
        .select()
        .from(children)
        .where(eq(children.id, booking.childId))
        .limit(1),
      tx
        .select()
        .from(users)
        .where(eq(users.id, booking.parentId))
        .limit(1),
      tx
        .select()
        .from(centers)
        .where(eq(centers.id, booking.centerId))
        .limit(1),
    ]);

    const child = childRows[0];
    const parent = parentRows[0];
    const center = centerRows[0];

    if (!child || child.parentId !== booking.parentId) {
      throw new AdminAuthError(
        "CHILD_OWNERSHIP_MISMATCH",
        "Child profile missing or does not belong to the booking parent.",
        403
      );
    }
    if (!center) {
      throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
    }

    // Revalidate child age eligibility & reliability at confirmation time
    const ageEligibility = await assertChildAgeEligibleForBooking(
      {
        childId: child.id,
        centerId: center.id,
        bookingStartTime: booking.startTime,
        bookingEndTime: booking.endTime,
        requestedAgeGroup: booking.ageGroup,
        requireReliableForConfirmation: true,
      },
      tx
    );
    const ageGroup = ageEligibility.matchedAgeGroup;
    const careType = normalizeCareType(booking.careType);

    // Transactional availability revalidation — excludes only THIS booking's existing HELD allocation
    const availability = await checkCenterAvailability(
      {
        centerId: booking.centerId,
        startTime: booking.startTime,
        endTime: booking.endTime,
        careType,
        ageGroup,
        childId: child.id,
        childrenCount: 1,
        requestedCaregiverIds: params.caregiverIds,
        excludeBookingId: booking.id,
        now,
      },
      tx
    );

    if (!availability.available) {
      const hasEligibilityOrConfigBlocker =
        availability.configurationWarnings.length > 0 ||
        availability.unavailabilityReasons.some(
          (r) =>
            /not eligible to accept bookings|not approved and active|expired|in the past|not supported|closed|outside .* supported age/i.test(
              r
            )
        );
      const isConflict =
        !hasEligibilityOrConfigBlocker &&
        availability.unavailabilityReasons.some((r) =>
          /capacity limit reached|caregiver|supervision/i.test(r)
        );
      throw new AdminAuthError(
        isConflict ? "CAPACITY_OR_STAFFING_CONFLICT" : "CENTER_UNAVAILABLE_FOR_BOOKING",
        availability.unavailabilityReasons.join(" "),
        isConflict ? 409 : 400
      );
    }

    // Lock pricing snapshot upon confirmation (preserving existing snapshot if already quoted)
    const finalQuote =
      booking.pricingSnapshot ??
      availability.quotePreview ??
      (await calculateBookingQuote(
        {
          centerId: booking.centerId,
          careType,
          startTime: booking.startTime,
          endTime: booking.endTime,
          childrenCount: 1,
        },
        tx
      ));

    // Validate & insert named caregiver assignments (or enforce NAMED_SHIFT_REQUIRED policy) BEFORE committing status
    await attachCaregiversInsideTx(tx, {
      bookingId: booking.id,
      centerId: booking.centerId,
      ageGroup,
      startTime: booking.startTime,
      endTime: booking.endTime,
      caregiverIds: params.caregiverIds,
      actorId: params.admin.id,
      now,
    });

    // Promote any existing HELD allocation for this booking, or insert one CONFIRMED allocation
    const existingActiveAllocs = await tx
      .select()
      .from(bookingAllocations)
      .where(
        and(
          eq(bookingAllocations.bookingId, booking.id),
          inArray(bookingAllocations.status, [
            ...CAPACITY_CONSUMING_ALLOCATION_STATUSES,
          ])
        )
      );

    if (existingActiveAllocs.length > 0) {
      const primary = existingActiveAllocs[0]!;
      await tx
        .update(bookingAllocations)
        .set({
          ageGroup,
          allocationStart: booking.startTime,
          allocationEnd: booking.endTime,
          status: "CONFIRMED",
          holdExpiresAt: null,
          updatedAt: now,
        })
        .where(eq(bookingAllocations.id, primary.id));

      for (const extra of existingActiveAllocs.slice(1)) {
        await tx
          .update(bookingAllocations)
          .set({
            status: "RELEASED",
            releasedAt: now,
            releaseReason: "Superseded by confirmed allocation",
            updatedAt: now,
          })
          .where(eq(bookingAllocations.id, extra.id));
      }
    } else {
      await tx.insert(bookingAllocations).values({
        bookingId: booking.id,
        centerId: booking.centerId,
        ageGroup,
        allocationStart: booking.startTime,
        allocationEnd: booking.endTime,
        capacityUnits: 1,
        status: "CONFIRMED",
        createdAt: now,
        updatedAt: now,
      });
    }

    const updatedRows = await tx
      .update(bookings)
      .set({
        status: "CONFIRMED",
        ageGroup,
        totalAmount: finalQuote.totalAmount,
        currency: finalQuote.currency,
        pricingSnapshot: finalQuote,
        hasConflict: false,
        updatedAt: now,
      })
      .where(and(eq(bookings.id, booking.id), eq(bookings.status, "REQUESTED")))
      .returning({ id: bookings.id });

    if (updatedRows.length === 0) {
      throw new AdminAuthError(
        "BOOKING_TRANSITION_CONFLICT",
        "Concurrent booking status transition detected.",
        409
      );
    }

    const reasonText =
      params.reason?.trim() ||
      "Confirmed transactionally after capacity, age eligibility, and caregiver verification.";

    await tx.insert(bookingStatusHistory).values({
      bookingId: booking.id,
      fromStatus: "REQUESTED",
      toStatus: "CONFIRMED",
      changedBy: params.admin.id,
      reason: reasonText,
      createdAt: now,
    });

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "BOOKING_CONFIRMED",
        entityType: "BOOKING",
        entityId: booking.id,
        summary: `Confirmed booking ${booking.bookingReference} at ${center.name}. Reason: ${reasonText}`,
        previousState: { status: "REQUESTED" },
        newState: {
          status: "CONFIRMED",
          ageGroup,
          calculatedAgeMonthsAtStart: ageEligibility.calculatedAgeMonthsAtStart,
          totalAmount: finalQuote.totalAmount,
          currency: finalQuote.currency,
          policyVersion: finalQuote.policyVersion,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    const outboxIds: string[] = [];
    const outboxId = await enqueueBookingNotification(
      {
        bookingId: booking.id,
        recipientUserId: parent?.id ?? null,
        recipientEmail: parent?.email ?? null,
        audienceRole: "PARENT",
        eventType: "BOOKING_CONFIRMED",
        title: `Booking Confirmed (${booking.bookingReference})`,
        message: `Your childcare reservation at ${center.name} from ${booking.startTime.toISOString()} to ${booking.endTime.toISOString()} is confirmed.`,
        idempotencyKey: `BOOKING_CONFIRMED:${booking.id}`,
      },
      tx
    );
    if (outboxId) outboxIds.push(outboxId);

    await recordScopedIdempotencyCompletionInsideTx(tx, {
      actorId,
      actorScope,
      operation: "CONFIRM_BOOKING",
      targetResourceId: booking.id,
      key: idemp.key,
      fingerprint: idemp.fingerprint,
      resultResourceId: booking.id,
      responseStatusCode: 200,
      responseSnapshot: { bookingId: booking.id, status: "CONFIRMED" },
      now,
    });

    return {
      bookingId: booking.id,
      idempotentReplay: false,
      outboxIds,
    };
  });

  if (!txResult.idempotentReplay) {
    await flushBookingNotificationOutbox(txResult.outboxIds);
  }

  return {
    booking: await getEnrichedBookingById(txResult.bookingId),
    idempotentReplay: txResult.idempotentReplay,
  };
}

/**
 * Releases active future capacity allocations and caregiver assignments inside a transaction.
 */
async function releaseBookingResourcesInsideTx(
  tx: DbClientOrTx,
  params: {
    bookingId: string;
    allocationTargetStatus: "CANCELLED" | "RELEASED" | "EXPIRED";
    reason: string;
    now: Date;
  }
): Promise<number> {
  const releasedAllocs = await tx
    .update(bookingAllocations)
    .set({
      status: params.allocationTargetStatus,
      releasedAt: params.now,
      releaseReason: params.reason,
      updatedAt: params.now,
    })
    .where(
      and(
        eq(bookingAllocations.bookingId, params.bookingId),
        inArray(bookingAllocations.status, [
          ...CAPACITY_CONSUMING_ALLOCATION_STATUSES,
        ])
      )
    )
    .returning({ id: bookingAllocations.id });

  await tx
    .update(caregiverAssignments)
    .set({
      status: "RELEASED",
      updatedAt: params.now,
    })
    .where(
      and(
        eq(caregiverAssignments.bookingId, params.bookingId),
        inArray(caregiverAssignments.status, [
          "ASSIGNED",
          "ACTIVE",
          "REASSIGNMENT_REQUIRED",
        ])
      )
    );

  return releasedAllocs.length;
}

/**
 * Rejects a REQUESTED booking, releasing any held allocation and preserving audit/history.
 */
export async function rejectBooking(params: {
  bookingId: string;
  reason: string;
  idempotencyKey?: string;
  actingProviderId?: string | null;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  const actorId = params.actingProviderId || params.admin.id;
  const actorScope = params.actingProviderId ? "PROVIDER" : "ADMIN";

  const txResult = await db.transaction(async (tx) => {
    const now = new Date();
    const idemp = await checkScopedIdempotencyInsideTx(tx, {
      actorId,
      actorScope,
      operation: "REJECT_BOOKING",
      targetResourceId: params.bookingId,
      idempotencyKey: params.idempotencyKey,
      payload: {
        bookingId: params.bookingId,
        reason: params.reason,
      },
      now,
    });

    const [preBooking] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, params.bookingId))
      .limit(1);
    if (!preBooking) {
      throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
    }
    if (
      params.actingProviderId &&
      preBooking.providerId !== params.actingProviderId
    ) {
      throw new AdminAuthError(
        "CROSS_PROVIDER_ACCESS_DENIED",
        "Providers cannot reject bookings for another provider's centre.",
        403
      );
    }

    if (idemp.replay) {
      return {
        bookingId: preBooking.id,
        idempotentReplay: true,
        outboxIds: [] as string[],
      };
    }

    await acquireCenterCapacityLocks(tx, [preBooking.centerId]);
    const [booking] = await lockRowForUpdate(
      tx
        .select()
        .from(bookings)
        .where(eq(bookings.id, params.bookingId))
        .limit(1)
    );
    if (!booking) {
      throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
    }

    const allowed = ALLOWED_BOOKING_TRANSITIONS[booking.status] ?? [];
    if (!allowed.includes("REJECTED")) {
      throw new AdminAuthError(
        "INVALID_BOOKING_STATE_TRANSITION",
        `Cannot reject booking in status ${booking.status}.`,
        400
      );
    }

    const releasedCount = await releaseBookingResourcesInsideTx(tx, {
      bookingId: booking.id,
      allocationTargetStatus: "RELEASED",
      reason: params.reason,
      now,
    });

    await tx
      .update(bookings)
      .set({
        status: "REJECTED",
        cancellationReason: params.reason,
        updatedAt: now,
      })
      .where(eq(bookings.id, booking.id));

    await tx.insert(bookingStatusHistory).values({
      bookingId: booking.id,
      fromStatus: booking.status,
      toStatus: "REJECTED",
      changedBy: params.admin.id,
      reason: params.reason,
      createdAt: now,
    });

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "BOOKING_REJECTED",
        entityType: "BOOKING",
        entityId: booking.id,
        summary: `Rejected booking ${booking.bookingReference}. Reason: ${params.reason}`,
        previousState: { status: booking.status },
        newState: { status: "REJECTED", reason: params.reason, releasedCount },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    const [parent] = await tx
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.id, booking.parentId))
      .limit(1);

    const outboxIds: string[] = [];
    const outboxId = await enqueueBookingNotification(
      {
        bookingId: booking.id,
        recipientUserId: parent?.id ?? null,
        recipientEmail: parent?.email ?? null,
        audienceRole: "PARENT",
        eventType: "BOOKING_REJECTED",
        title: `Booking Rejected (${booking.bookingReference})`,
        message: `Your childcare booking request ${booking.bookingReference} was rejected. Reason: ${params.reason}`,
        idempotencyKey: `BOOKING_REJECTED:${booking.id}`,
      },
      tx
    );
    if (outboxId) outboxIds.push(outboxId);

    await recordScopedIdempotencyCompletionInsideTx(tx, {
      actorId,
      actorScope,
      operation: "REJECT_BOOKING",
      targetResourceId: booking.id,
      key: idemp.key,
      fingerprint: idemp.fingerprint,
      resultResourceId: booking.id,
      responseStatusCode: 200,
      responseSnapshot: { bookingId: booking.id, status: "REJECTED" },
      now,
    });

    return { bookingId: booking.id, idempotentReplay: false, outboxIds };
  });

  if (!txResult.idempotentReplay) {
    await flushBookingNotificationOutbox(txResult.outboxIds);
  }
  return getEnrichedBookingById(txResult.bookingId);
}

/**
 * Cancels a REQUESTED or CONFIRMED booking, enforces cancellation cutoff policy
 * (unless explicitly overridden by authorized admin), atomically releases future
 * allocations & caregiver assignments, preserves full history & audit logs, and
 * NEVER auto-refunds or alters payment settlement state.
 */
export async function cancelBooking(params: {
  bookingId: string;
  reason: string;
  bypassCutoff?: boolean;
  idempotencyKey?: string;
  actingProviderId?: string | null;
  actingParentId?: string | null;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  const actorId =
    params.actingParentId || params.actingProviderId || params.admin.id;
  const actorScope = params.actingParentId
    ? "PARENT"
    : params.actingProviderId
      ? "PROVIDER"
      : "ADMIN";

  const txResult = await db.transaction(async (tx) => {
    const now = new Date();

    const idemp = await checkScopedIdempotencyInsideTx(tx, {
      actorId,
      actorScope,
      operation: "CANCEL_BOOKING",
      targetResourceId: params.bookingId,
      idempotencyKey: params.idempotencyKey,
      payload: {
        bookingId: params.bookingId,
        reason: params.reason,
        bypassCutoff: Boolean(params.bypassCutoff),
      },
      now,
    });

    const [preBooking] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, params.bookingId))
      .limit(1);
    if (!preBooking) {
      throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
    }
    if (
      params.actingProviderId &&
      preBooking.providerId !== params.actingProviderId
    ) {
      throw new AdminAuthError(
        "CROSS_PROVIDER_ACCESS_DENIED",
        "Providers cannot cancel bookings for another provider's centre.",
        403
      );
    }
    if (params.actingParentId && preBooking.parentId !== params.actingParentId) {
      throw new AdminAuthError(
        "CROSS_PARENT_ACCESS_DENIED",
        "Parents cannot cancel another parent's booking.",
        403
      );
    }

    if (idemp.replay) {
      return {
        bookingId: preBooking.id,
        idempotentReplay: true,
        outboxIds: [] as string[],
      };
    }

    await acquireCenterCapacityLocks(tx, [preBooking.centerId]);
    const [booking] = await lockRowForUpdate(
      tx
        .select()
        .from(bookings)
        .where(eq(bookings.id, params.bookingId))
        .limit(1)
    );
    if (!booking) {
      throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
    }

    if (booking.status === "CANCELLED") {
      throw new AdminAuthError(
        "BOOKING_ALREADY_CANCELLED",
        `Booking ${booking.bookingReference} is already CANCELLED.`,
        409
      );
    }

    const allowed = ALLOWED_BOOKING_TRANSITIONS[booking.status] ?? [];
    if (!allowed.includes("CANCELLED")) {
      throw new AdminAuthError(
        "INVALID_BOOKING_STATE_TRANSITION",
        `Booking in status ${booking.status} cannot be cancelled.`,
        400
      );
    }

    const [policy] = await tx
      .select()
      .from(centerBookingPolicies)
      .where(eq(centerBookingPolicies.centerId, booking.centerId))
      .limit(1);

    const minutesUntilStart =
      (booking.startTime.getTime() - now.getTime()) / 60_000;
    const cutoffMinutes = policy?.cancellationCutoffMinutes ?? 0;

    if (
      booking.status === "CONFIRMED" &&
      cutoffMinutes > 0 &&
      minutesUntilStart < cutoffMinutes &&
      !params.bypassCutoff
    ) {
      throw new AdminAuthError(
        "CANCELLATION_CUTOFF_PASSED",
        `Cancellation cutoff (${cutoffMinutes} minutes prior to start) has passed. Provide authorized bypassCutoff override if operationally approved.`,
        400
      );
    }

    const releasedCount = await releaseBookingResourcesInsideTx(tx, {
      bookingId: booking.id,
      allocationTargetStatus: "CANCELLED",
      reason: params.reason,
      now,
    });

    await tx
      .update(bookings)
      .set({
        status: "CANCELLED",
        cancellationReason: params.reason,
        cancelledAt: now,
        updatedAt: now,
      })
      .where(eq(bookings.id, booking.id));

    await tx.insert(bookingStatusHistory).values({
      bookingId: booking.id,
      fromStatus: booking.status,
      toStatus: "CANCELLED",
      changedBy: params.admin.id,
      reason: params.reason,
      createdAt: now,
    });

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "BOOKING_CANCELLED",
        entityType: "BOOKING",
        entityId: booking.id,
        summary: `Cancelled booking ${booking.bookingReference} (released ${releasedCount} allocation(s)). Reason: ${params.reason}`,
        previousState: {
          status: booking.status,
          paymentStatus: booking.paymentStatus,
        },
        newState: {
          status: "CANCELLED",
          paymentStatus: booking.paymentStatus,
          cancellationReason: params.reason,
          cancelledAt: now.toISOString(),
          policySnapshot: policy
            ? {
                policyVersion: policy.policyVersion,
                cancellationCutoffMinutes: policy.cancellationCutoffMinutes,
                cancellationPolicyText: policy.cancellationPolicyText,
                cutoffBypassed: Boolean(params.bypassCutoff),
              }
            : null,
          releasedAllocations: releasedCount,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    const [parent] = await tx
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.id, booking.parentId))
      .limit(1);

    const outboxIds: string[] = [];
    const outboxId = await enqueueBookingNotification(
      {
        bookingId: booking.id,
        recipientUserId: parent?.id ?? null,
        recipientEmail: parent?.email ?? null,
        audienceRole: "PARENT",
        eventType: "BOOKING_CANCELLED",
        title: `Booking Cancelled (${booking.bookingReference})`,
        message: `Booking ${booking.bookingReference} has been cancelled. Reason: ${params.reason}`,
        idempotencyKey: `BOOKING_CANCELLED:${booking.id}`,
      },
      tx
    );
    if (outboxId) outboxIds.push(outboxId);

    await recordScopedIdempotencyCompletionInsideTx(tx, {
      actorId,
      actorScope,
      operation: "CANCEL_BOOKING",
      targetResourceId: booking.id,
      key: idemp.key,
      fingerprint: idemp.fingerprint,
      resultResourceId: booking.id,
      responseStatusCode: 200,
      responseSnapshot: { bookingId: booking.id, status: "CANCELLED" },
      now,
    });

    return { bookingId: booking.id, idempotentReplay: false, outboxIds };
  });

  if (!txResult.idempotentReplay) {
    await flushBookingNotificationOutbox(txResult.outboxIds);
  }

  return {
    booking: await getEnrichedBookingById(txResult.bookingId),
    idempotentReplay: txResult.idempotentReplay,
  };
}

/**
 * Atomic booking rescheduling:
 * NEVER releases the existing confirmed allocation before verifying and inserting
 * the replacement allocation inside ONE PostgreSQL transaction.
 * If validation or any DB write fails, the entire transaction rolls back and the
 * original confirmed reservation + allocation remain completely intact.
 */
export async function rescheduleBooking(params: {
  bookingId: string;
  newStartTime: Date;
  newEndTime: Date;
  newCareType?: CareType;
  reason: string;
  caregiverIds?: string[];
  bypassCutoff?: boolean;
  idempotencyKey?: string;
  actingProviderId?: string | null;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  if (
    Number.isNaN(params.newStartTime.getTime()) ||
    Number.isNaN(params.newEndTime.getTime()) ||
    params.newEndTime.getTime() <= params.newStartTime.getTime()
  ) {
    throw new AdminAuthError(
      "INVALID_RESCHEDULE_INTERVAL",
      "Rescheduled newEndTime must be strictly after newStartTime.",
      400
    );
  }

  const sortedCaregiverIds = Array.from(
    new Set((params.caregiverIds ?? []).filter(Boolean))
  ).sort();
  const actorId = params.actingProviderId || params.admin.id;
  const actorScope = params.actingProviderId ? "PROVIDER" : "ADMIN";

  const txResult = await db.transaction(async (tx) => {
    const now = new Date();

    const idemp = await checkScopedIdempotencyInsideTx(tx, {
      actorId,
      actorScope,
      operation: "RESCHEDULE_BOOKING",
      targetResourceId: params.bookingId,
      idempotencyKey: params.idempotencyKey,
      payload: {
        bookingId: params.bookingId,
        newStartTime: params.newStartTime.toISOString(),
        newEndTime: params.newEndTime.toISOString(),
        newCareType: params.newCareType ?? null,
        caregiverIds: sortedCaregiverIds,
        bypassCutoff: Boolean(params.bypassCutoff),
      },
      now,
    });

    const [preBooking] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, params.bookingId))
      .limit(1);
    if (!preBooking) {
      throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
    }
    if (
      params.actingProviderId &&
      preBooking.providerId !== params.actingProviderId
    ) {
      throw new AdminAuthError(
        "CROSS_PROVIDER_ACCESS_DENIED",
        "Providers cannot reschedule bookings for another provider's centre.",
        403
      );
    }

    if (idemp.replay) {
      return {
        bookingId: preBooking.id,
        idempotentReplay: true,
        outboxIds: [] as string[],
      };
    }

    await acquireCenterCapacityLocks(tx, [preBooking.centerId]);
    const [booking] = await lockRowForUpdate(
      tx
        .select()
        .from(bookings)
        .where(eq(bookings.id, params.bookingId))
        .limit(1)
    );
    if (!booking) {
      throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
    }

    if (booking.status !== "REQUESTED" && booking.status !== "CONFIRMED") {
      throw new AdminAuthError(
        "BOOKING_NOT_RESCHEDULABLE",
        `Only REQUESTED or CONFIRMED bookings can be rescheduled (current status: ${booking.status}).`,
        400
      );
    }

    const [policy] = await tx
      .select()
      .from(centerBookingPolicies)
      .where(eq(centerBookingPolicies.centerId, booking.centerId))
      .limit(1);

    const modCutoff = policy?.modificationCutoffMinutes ?? 0;
    const minutesUntilOldStart =
      (booking.startTime.getTime() - now.getTime()) / 60_000;

    if (
      booking.status === "CONFIRMED" &&
      modCutoff > 0 &&
      minutesUntilOldStart < modCutoff &&
      !params.bypassCutoff
    ) {
      throw new AdminAuthError(
        "RESCHEDULE_CUTOFF_PASSED",
        `Booking modification cutoff (${modCutoff} minutes prior to original start) has passed.`,
        400
      );
    }

    // Revalidate child age eligibility on the NEW rescheduled dates (automatically handles child crossing into a new age band!)
    const ageEligibility = await assertChildAgeEligibleForBooking(
      {
        childId: booking.childId,
        centerId: booking.centerId,
        bookingStartTime: params.newStartTime,
        bookingEndTime: params.newEndTime,
        requireReliableForConfirmation: booking.status === "CONFIRMED",
      },
      tx
    );
    const ageGroup = ageEligibility.matchedAgeGroup;
    const careType = normalizeCareType(params.newCareType ?? booking.careType);

    // Evaluate replacement interval FIRST (excluding only this booking's existing allocation)
    const availability = await checkCenterAvailability(
      {
        centerId: booking.centerId,
        startTime: params.newStartTime,
        endTime: params.newEndTime,
        careType,
        ageGroup,
        childId: booking.childId,
        childrenCount: 1,
        requestedCaregiverIds: params.caregiverIds,
        excludeBookingId: booking.id,
        now,
      },
      tx
    );

    if (!availability.available || !availability.quotePreview) {
      const hasEligibilityOrConfigBlocker =
        availability.configurationWarnings.length > 0 ||
        availability.unavailabilityReasons.some((r) =>
          /not eligible to accept bookings|not approved and active|expired|in the past|not supported|closed|outside .* supported age/i.test(
            r
          )
        );
      const isConflict =
        !hasEligibilityOrConfigBlocker &&
        availability.unavailabilityReasons.some((r) =>
          /capacity limit reached|caregiver|supervision/i.test(r)
        );
      throw new AdminAuthError(
        isConflict ? "RESCHEDULE_CONFLICT" : "RESCHEDULE_UNAVAILABLE",
        `Cannot reschedule booking: ${availability.unavailabilityReasons.join(" ")}`,
        isConflict ? 409 : 400
      );
    }

    const newQuote = availability.quotePreview;

    // Atomically insert replacement allocation BEFORE releasing old allocations inside this TX
    const existingAllocs = await tx
      .select()
      .from(bookingAllocations)
      .where(
        and(
          eq(bookingAllocations.bookingId, booking.id),
          inArray(bookingAllocations.status, [
            ...CAPACITY_CONSUMING_ALLOCATION_STATUSES,
          ])
        )
      );

    if (booking.status === "CONFIRMED") {
      await tx.insert(bookingAllocations).values({
        bookingId: booking.id,
        centerId: booking.centerId,
        ageGroup,
        allocationStart: params.newStartTime,
        allocationEnd: params.newEndTime,
        capacityUnits: 1,
        status: "CONFIRMED",
        createdAt: now,
        updatedAt: now,
      });
    }

    // Release old allocations now that the replacement succeeded inside the same transaction
    for (const oldAlloc of existingAllocs) {
      await tx
        .update(bookingAllocations)
        .set({
          status: "RELEASED",
          releasedAt: now,
          releaseReason: `Rescheduled: ${params.reason}`,
          updatedAt: now,
        })
        .where(eq(bookingAllocations.id, oldAlloc.id));
    }

    // Release old caregiver assignments and bind/validate new ones if CONFIRMED
    await tx
      .update(caregiverAssignments)
      .set({ status: "RELEASED", updatedAt: now })
      .where(
        and(
          eq(caregiverAssignments.bookingId, booking.id),
          inArray(caregiverAssignments.status, [
            "ASSIGNED",
            "ACTIVE",
            "REASSIGNMENT_REQUIRED",
          ])
        )
      );

    if (booking.status === "CONFIRMED") {
      await attachCaregiversInsideTx(tx, {
        bookingId: booking.id,
        centerId: booking.centerId,
        ageGroup,
        startTime: params.newStartTime,
        endTime: params.newEndTime,
        caregiverIds: params.caregiverIds,
        actorId: params.admin.id,
        now,
      });
    }

    await tx
      .update(bookings)
      .set({
        careType,
        ageGroup,
        startTime: params.newStartTime,
        endTime: params.newEndTime,
        totalAmount: newQuote.totalAmount,
        currency: newQuote.currency,
        pricingSnapshot: newQuote,
        hasConflict: false,
        staffingFlagged: false,
        staffingFlagReason: null,
        updatedAt: now,
      })
      .where(eq(bookings.id, booking.id));

    await tx.insert(bookingStatusHistory).values({
      bookingId: booking.id,
      fromStatus: booking.status,
      toStatus: booking.status,
      changedBy: params.admin.id,
      reason: `Rescheduled from ${booking.startTime.toISOString()}–${booking.endTime.toISOString()} to ${params.newStartTime.toISOString()}–${params.newEndTime.toISOString()}. ${params.reason}`,
      createdAt: now,
    });

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "BOOKING_RESCHEDULED",
        entityType: "BOOKING",
        entityId: booking.id,
        summary: `Rescheduled booking ${booking.bookingReference}. Reason: ${params.reason}`,
        previousState: {
          startTime: booking.startTime.toISOString(),
          endTime: booking.endTime.toISOString(),
          careType: booking.careType,
          ageGroup: booking.ageGroup,
          totalAmount: booking.totalAmount,
        },
        newState: {
          startTime: params.newStartTime.toISOString(),
          endTime: params.newEndTime.toISOString(),
          careType,
          ageGroup,
          crossedAgeGroupThreshold: ageEligibility.crossedAgeGroupThreshold,
          totalAmount: newQuote.totalAmount,
          currency: newQuote.currency,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    const [parent] = await tx
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.id, booking.parentId))
      .limit(1);

    const outboxIds: string[] = [];
    const outboxId = await enqueueBookingNotification(
      {
        bookingId: booking.id,
        recipientUserId: parent?.id ?? null,
        recipientEmail: parent?.email ?? null,
        audienceRole: "PARENT",
        eventType: "BOOKING_RESCHEDULED",
        title: `Booking Rescheduled (${booking.bookingReference})`,
        message: `Booking ${booking.bookingReference} was rescheduled to ${params.newStartTime.toISOString()} – ${params.newEndTime.toISOString()}.`,
      },
      tx
    );
    if (outboxId) outboxIds.push(outboxId);

    await recordScopedIdempotencyCompletionInsideTx(tx, {
      actorId,
      actorScope,
      operation: "RESCHEDULE_BOOKING",
      targetResourceId: booking.id,
      key: idemp.key,
      fingerprint: idemp.fingerprint,
      resultResourceId: booking.id,
      responseStatusCode: 200,
      responseSnapshot: { bookingId: booking.id, status: booking.status },
      now,
    });

    return { bookingId: booking.id, idempotentReplay: false, outboxIds };
  });

  if (!txResult.idempotentReplay) {
    await flushBookingNotificationOutbox(txResult.outboxIds);
  }
  return getEnrichedBookingById(txResult.bookingId);
}

/**
 * Transitions a REQUESTED booking to EXPIRED or a CONFIRMED booking to NO_SHOW,
 * atomically releasing future capacity allocations and recording attendance/audit history.
 */
export async function expireOrNoShowBooking(params: {
  bookingId: string;
  toStatus: "EXPIRED" | "NO_SHOW";
  reason: string;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  return db.transaction(async (tx) => {
    const [preBooking] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, params.bookingId))
      .limit(1);
    if (!preBooking) {
      throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
    }

    await acquireCenterCapacityLocks(tx, [preBooking.centerId]);
    const [booking] = await lockRowForUpdate(
      tx
        .select()
        .from(bookings)
        .where(eq(bookings.id, params.bookingId))
        .limit(1)
    );
    if (!booking) {
      throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
    }

    const allowed = ALLOWED_BOOKING_TRANSITIONS[booking.status] ?? [];
    if (!allowed.includes(params.toStatus)) {
      throw new AdminAuthError(
        "INVALID_BOOKING_STATE_TRANSITION",
        `Cannot transition booking from ${booking.status} to ${params.toStatus}.`,
        400
      );
    }

    const now = new Date();
    const releasedCount = await releaseBookingResourcesInsideTx(tx, {
      bookingId: booking.id,
      allocationTargetStatus:
        params.toStatus === "EXPIRED" ? "EXPIRED" : "RELEASED",
      reason: params.reason,
      now,
    });

    await tx
      .update(bookings)
      .set({
        status: params.toStatus,
        expiredAt: params.toStatus === "EXPIRED" ? now : booking.expiredAt,
        updatedAt: now,
      })
      .where(eq(bookings.id, booking.id));

    if (params.toStatus === "NO_SHOW") {
      await tx.insert(attendanceEvents).values({
        bookingId: booking.id,
        childId: booking.childId,
        centerId: booking.centerId,
        eventType: "NO_SHOW",
        eventTimestamp: now,
        performedBy: params.admin.id,
        performedByRole: params.admin.role,
        pickupVerified: false,
        notes: params.reason,
        createdAt: now,
      });
    }

    await tx.insert(bookingStatusHistory).values({
      bookingId: booking.id,
      fromStatus: booking.status,
      toStatus: params.toStatus,
      changedBy: params.admin.id,
      reason: params.reason,
      createdAt: now,
    });

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action:
          params.toStatus === "EXPIRED"
            ? "BOOKING_EXPIRED"
            : "BOOKING_MARKED_NO_SHOW",
        entityType: "BOOKING",
        entityId: booking.id,
        summary: `Transitioned booking ${booking.bookingReference} to ${params.toStatus} (released ${releasedCount} allocation(s)). Reason: ${params.reason}`,
        previousState: { status: booking.status },
        newState: { status: params.toStatus, releasedCount },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return booking.id;
  }).then((id) => getEnrichedBookingById(id));
}

/**
 * Authoritative single booking state transition router used by `PATCH /bookings/:id/status`
 * so there are zero competing state-machine implementations.
 */
export async function transitionBookingStatusUnified(params: {
  bookingId: string;
  toStatus: BookingStatus;
  reason: string;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  if (params.toStatus === "CONFIRMED") {
    const res = await confirmBooking({
      bookingId: params.bookingId,
      reason: params.reason,
      admin: params.admin,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    });
    return res.booking;
  }

  if (params.toStatus === "REJECTED") {
    return rejectBooking({
      bookingId: params.bookingId,
      reason: params.reason,
      admin: params.admin,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    });
  }

  if (params.toStatus === "CANCELLED") {
    const res = await cancelBooking({
      bookingId: params.bookingId,
      reason: params.reason,
      bypassCutoff: true,
      admin: params.admin,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    });
    return res.booking;
  }

  if (params.toStatus === "EXPIRED" || params.toStatus === "NO_SHOW") {
    return expireOrNoShowBooking({
      bookingId: params.bookingId,
      toStatus: params.toStatus,
      reason: params.reason,
      admin: params.admin,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    });
  }

  // CHECKED_IN and COMPLETED must flow through dedicated attendance endpoints with guardian verification
  if (params.toStatus === "CHECKED_IN" || params.toStatus === "COMPLETED") {
    throw new AdminAuthError(
      "USE_ATTENDANCE_ENDPOINT",
      `Transitioning a booking to ${params.toStatus} requires authorized attendance verification via POST /bookings/:id/${params.toStatus === "CHECKED_IN" ? "check-in" : "check-out"}.`,
      400
    );
  }

  throw new AdminAuthError(
    "INVALID_BOOKING_STATE_TRANSITION",
    `Transition to ${params.toStatus} is not permitted.`,
    400
  );
}

// ==========================================
// Booking Inspection, Allocations & Quotes
// ==========================================

export async function listBookingAllocations(bookingId: string) {
  const [booking] = await db
    .select({ id: bookings.id, bookingReference: bookings.bookingReference })
    .from(bookings)
    .where(eq(bookings.id, bookingId))
    .limit(1);

  if (!booking) {
    throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
  }

  const rows = await db
    .select()
    .from(bookingAllocations)
    .where(eq(bookingAllocations.bookingId, booking.id))
    .orderBy(desc(bookingAllocations.createdAt));

  return {
    bookingId: booking.id,
    bookingReference: booking.bookingReference,
    allocations: rows.map((a) => ({
      ...a,
      allocationStart: a.allocationStart.toISOString(),
      allocationEnd: a.allocationEnd.toISOString(),
      holdExpiresAt: a.holdExpiresAt?.toISOString() ?? null,
      releasedAt: a.releasedAt?.toISOString() ?? null,
      createdAt: a.createdAt.toISOString(),
      updatedAt: a.updatedAt.toISOString(),
    })),
  };
}

/**
 * Returns the preserved immutable pricing snapshot for confirmed/completed bookings
 * (never recalculating historical bookings using mutated future rates), or calculates
 * a fresh itemized quote for unquoted REQUESTED bookings.
 */
export async function getBookingQuote(bookingId: string) {
  const [booking] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, bookingId))
    .limit(1);

  if (!booking) {
    throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
  }

  if (booking.pricingSnapshot) {
    return {
      bookingId: booking.id,
      bookingReference: booking.bookingReference,
      lockedSnapshot: true,
      quote: booking.pricingSnapshot,
    };
  }

  if (
    booking.status === "CONFIRMED" ||
    booking.status === "CHECKED_IN" ||
    booking.status === "COMPLETED"
  ) {
    // Never recalculate confirmed historical bookings using current rates
    return {
      bookingId: booking.id,
      bookingReference: booking.bookingReference,
      lockedSnapshot: true,
      quote: {
        policyVersion: 0,
        currency: booking.currency ?? "UNSPECIFIED",
        careType: normalizeCareType(booking.careType),
        billableMinutes: Math.ceil(
          (booking.endTime.getTime() - booking.startTime.getTime()) / 60_000
        ),
        billedUnits: 1,
        unitLabel: "legacy booking",
        unitRate: booking.totalAmount,
        subtotal: booking.totalAmount,
        minimumCharge: "0.00",
        minimumChargeApplied: false,
        totalAmount: booking.totalAmount,
        lineItems: [
          {
            code: "HISTORICAL_LOCKED_AMOUNT",
            label: "Preserved historical booking amount",
            quantity: 1,
            unitPrice: booking.totalAmount,
            amount: booking.totalAmount,
          },
        ],
        quotedAt: booking.createdAt.toISOString(),
      },
    };
  }

  const fresh = await calculateBookingQuote({
    centerId: booking.centerId,
    careType: normalizeCareType(booking.careType),
    startTime: booking.startTime,
    endTime: booking.endTime,
    childrenCount: 1,
  });

  return {
    bookingId: booking.id,
    bookingReference: booking.bookingReference,
    lockedSnapshot: false,
    quote: fresh,
  };
}

export async function getEnrichedBookingById(bookingId: string) {
  const [booking] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, bookingId))
    .limit(1);

  if (!booking) {
    throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
  }

  const [
    historyRows,
    disputeRows,
    allocRows,
    assignRows,
    attendanceRows,
    centerRows,
    providerRows,
    childRows,
    parentRows,
  ] = await Promise.all([
    db
      .select()
      .from(bookingStatusHistory)
      .where(eq(bookingStatusHistory.bookingId, booking.id))
      .orderBy(desc(bookingStatusHistory.createdAt)),
    db.select().from(disputes).where(eq(disputes.bookingId, booking.id)),
    db
      .select()
      .from(bookingAllocations)
      .where(eq(bookingAllocations.bookingId, booking.id))
      .orderBy(desc(bookingAllocations.createdAt)),
    db
      .select()
      .from(caregiverAssignments)
      .where(eq(caregiverAssignments.bookingId, booking.id)),
    db
      .select()
      .from(attendanceEvents)
      .where(eq(attendanceEvents.bookingId, booking.id))
      .orderBy(desc(attendanceEvents.eventTimestamp)),
    db
      .select()
      .from(centers)
      .where(eq(centers.id, booking.centerId))
      .limit(1),
    db
      .select()
      .from(providers)
      .where(eq(providers.id, booking.providerId))
      .limit(1),
    db
      .select()
      .from(children)
      .where(eq(children.id, booking.childId))
      .limit(1),
    db
      .select()
      .from(users)
      .where(eq(users.id, booking.parentId))
      .limit(1),
  ]);

  // Fetch only actor/caregiver names referenced by history/assignments/attendance (avoid full-table scans)
  const actorIds = Array.from(
    new Set(
      [
        ...historyRows.map((h) => h.changedBy),
        ...attendanceRows.map((e) => e.performedBy),
      ].filter((id): id is string => Boolean(id))
    )
  );
  const assignedCaregiverIds = Array.from(
    new Set(assignRows.map((a) => a.caregiverId))
  );

  const [actorRows, caregiverRows] = await Promise.all([
    actorIds.length > 0
      ? db
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(inArray(users.id, actorIds))
      : Promise.resolve([]),
    assignedCaregiverIds.length > 0
      ? db
          .select({
            id: caregivers.id,
            fullName: caregivers.fullName,
            roleTitle: caregivers.roleTitle,
            backgroundCheckStatus: caregivers.backgroundCheckStatus,
          })
          .from(caregivers)
          .where(inArray(caregivers.id, assignedCaregiverIds))
      : Promise.resolve([]),
  ]);

  const actorMap = new Map(actorRows.map((u) => [u.id, u.name]));
  const caregiverMap = new Map(caregiverRows.map((c) => [c.id, c]));
  const center = centerRows[0] ?? null;
  const provider = providerRows[0] ?? null;
  const child = childRows[0] ?? null;
  const parent = parentRows[0] ?? null;

  const [ageEligibility, pickupRegistry, outboxNotifications] =
    await Promise.all([
      child && center
        ? evaluateChildAgeEligibility({
            childId: child.id,
            centerId: center.id,
            bookingStartTime: booking.startTime,
            bookingEndTime: booking.endTime,
            requestedAgeGroup: booking.ageGroup,
            requireReliableForConfirmation: false,
          }).catch(() => null)
        : Promise.resolve(null),
      child
        ? listChildAuthorizedPickups({ childId: child.id }).catch(() => null)
        : Promise.resolve(null),
      listBookingNotificationOutbox({ bookingId: booking.id, limit: 20 }).catch(
        () => []
      ),
    ]);

  return {
    id: booking.id,
    bookingReference: booking.bookingReference,
    status: booking.status,
    careType: booking.careType,
    ageGroup: booking.ageGroup ?? child?.ageGroup ?? null,
    startTime: booking.startTime.toISOString(),
    endTime: booking.endTime.toISOString(),
    totalAmount: booking.totalAmount,
    currency: booking.currency ?? center?.currency ?? null,
    pricingSnapshot: booking.pricingSnapshot ?? null,
    paymentStatus: booking.paymentStatus,
    hasConflict: booking.hasConflict,
    staffingFlagged: booking.staffingFlagged,
    staffingFlagReason: booking.staffingFlagReason,
    cancellationReason: booking.cancellationReason,
    cancelledAt: booking.cancelledAt?.toISOString() ?? null,
    expiredAt: booking.expiredAt?.toISOString() ?? null,
    checkedInAt: booking.checkedInAt?.toISOString() ?? null,
    checkedOutAt: booking.checkedOutAt?.toISOString() ?? null,
    notes: booking.notes,
    createdAt: booking.createdAt.toISOString(),
    updatedAt: booking.updatedAt.toISOString(),
    allowedTransitions: ALLOWED_BOOKING_TRANSITIONS[booking.status] ?? [],
    parent: parent
      ? {
          id: parent.id,
          name: parent.name,
          email: parent.email,
          phone: parent.phone,
        }
      : null,
    childSummary: child
      ? {
          id: child.id,
          displayInitial: `${child.firstName.charAt(0)}.`,
          ageGroup: child.ageGroup,
          ageMonths: child.ageMonths,
          hasDateOfBirth: Boolean(child.dateOfBirth),
          ageVerificationSource: child.ageVerificationSource ?? null,
        }
      : null,
    ageEligibility: ageEligibility
      ? {
          eligible: ageEligibility.eligible,
          reliableForConfirmation: ageEligibility.reliableForConfirmation,
          calculatedAgeMonthsAtStart: ageEligibility.calculatedAgeMonthsAtStart,
          calculatedAgeMonthsAtEnd: ageEligibility.calculatedAgeMonthsAtEnd,
          ageCalculationBasis: ageEligibility.ageCalculationBasis,
          matchedAgeGroup: ageEligibility.matchedAgeGroup,
          crossedAgeGroupThreshold: ageEligibility.crossedAgeGroupThreshold,
          reasons: ageEligibility.reasons,
          warnings: ageEligibility.warnings,
        }
      : null,
    authorizedPickups: pickupRegistry?.pickups ?? [],
    notifications: outboxNotifications,
    center: center
      ? {
          id: center.id,
          name: center.name,
          city: center.city,
          timezone: center.timezone,
          approvedCapacity: center.approvedCapacity,
          currentOccupancy: center.currentOccupancy,
        }
      : null,
    provider: provider
      ? { id: provider.id, organizationName: provider.organizationName }
      : null,
    allocations: allocRows.map((a) => ({
      id: a.id,
      ageGroup: a.ageGroup,
      allocationStart: a.allocationStart.toISOString(),
      allocationEnd: a.allocationEnd.toISOString(),
      capacityUnits: a.capacityUnits,
      status: a.status,
      holdExpiresAt: a.holdExpiresAt?.toISOString() ?? null,
      releasedAt: a.releasedAt?.toISOString() ?? null,
      releaseReason: a.releaseReason,
    })),
    assignedCaregivers: assignRows.map((a) => {
      const cg = caregiverMap.get(a.caregiverId);
      return {
        assignmentId: a.id,
        caregiverId: a.caregiverId,
        shiftId: a.shiftId ?? null,
        fullName: cg?.fullName ?? "Assigned Caregiver",
        roleTitle: cg?.roleTitle ?? "Caregiver",
        verificationStatus: cg?.backgroundCheckStatus ?? "UNKNOWN",
        assignedStart: a.assignedStart.toISOString(),
        assignedEnd: a.assignedEnd.toISOString(),
        status: a.status,
      };
    }),
    attendanceEvents: attendanceRows.map((ev) => ({
      id: ev.id,
      eventType: ev.eventType,
      eventTimestamp: ev.eventTimestamp.toISOString(),
      performedByName: ev.performedBy
        ? actorMap.get(ev.performedBy) ?? "Authorized Staff"
        : "System",
      performedByRole: ev.performedByRole,
      authorizedGuardianName: ev.authorizedGuardianName,
      authorizedGuardianRelationship: ev.authorizedGuardianRelationship,
      pickupVerificationMethod: ev.pickupVerificationMethod,
      pickupVerified: ev.pickupVerified,
      notes: ev.notes,
      correctsEventId: ev.correctsEventId,
      correctionMetadata: ev.correctionMetadata,
      createdAt: ev.createdAt.toISOString(),
    })),
    history: historyRows.map((h) => ({
      id: h.id,
      fromStatus: h.fromStatus,
      toStatus: h.toStatus,
      changedByName: h.changedBy ? actorMap.get(h.changedBy) ?? "System" : "System",
      reason: h.reason,
      createdAt: h.createdAt.toISOString(),
    })),
    disputes: disputeRows.map((d) => ({
      id: d.id,
      disputeReference: d.disputeReference,
      reason: d.reason,
      description: d.description,
      status: d.status,
      resolutionNotes: d.resolutionNotes,
      createdAt: d.createdAt.toISOString(),
    })),
  };
}
