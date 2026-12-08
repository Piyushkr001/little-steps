import { and, desc, eq, inArray } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import {
  attendanceEvents,
  bookingAllocations,
  bookings,
  bookingStatusHistory,
  caregiverAssignments,
  centerBookingPolicies,
  centers,
  children,
  providers,
  users,
} from "../../config/schema";
import type {
  AttendanceEventType,
  AuthenticatedAdmin,
} from "../../lib/admin/types";
import {
  assertAdminOperationActor,
  isProviderActor,
  type OperationalCaller,
  resolveOperationActorContext,
} from "../security/operation-actor";
import { AdminAuthError } from "./admin-auth.service";
import { recordAdminAuditLog } from "./audit.service";
import {
  checkScopedIdempotencyInsideTx,
  formatActorScopedColumnKey,
  recordScopedIdempotencyCompletionInsideTx,
  resolveAuthenticatedActorIdentity,
} from "./booking-idempotency.service";
import {
  enqueueBookingNotification,
  flushBookingNotificationOutbox,
} from "./booking-notifications.service";
import { getEnrichedBookingById } from "./booking.service";
import { acquireCenterCapacityLocks } from "./capacity.service";
import { verifyCheckoutPickupInsideTx } from "./pickup-authorization.service";

async function lockRowForUpdate<T>(queryBuilder: {
  for?: (strength: "update") => Promise<T[]>;
  then: PromiseLike<T[]>["then"];
}): Promise<T[]> {
  if (typeof queryBuilder.for === "function") {
    return queryBuilder.for("update");
  }
  return queryBuilder as unknown as Promise<T[]>;
}

/**
 * Recomputes physical active occupancy for a centre exclusively from currently
 * `CHECKED_IN` bookings (never automatically releasing occupancy when `endTime` passes!).
 */
async function syncCenterPhysicalOccupancyInsideTx(
  tx: DbClientOrTx,
  centerId: string,
  now: Date
): Promise<number> {
  const checkedInRows = await tx
    .select({ id: bookings.id })
    .from(bookings)
    .where(
      and(eq(bookings.centerId, centerId), eq(bookings.status, "CHECKED_IN"))
    );

  const physicalOccupancy = checkedInRows.length;
  await tx
    .update(centers)
    .set({
      currentOccupancy: physicalOccupancy,
      updatedAt: now,
    })
    .where(eq(centers.id, centerId));

  return physicalOccupancy;
}

/**
 * Authorized Child Check-In:
 * - Verifies booking exists, matches expected centre and child, and status is CONFIRMED
 * - Handles duplicate check-ins idempotently (via idempotencyKey) or returns 409 ALREADY_CHECKED_IN
 * - Rejects cancelled/rejected/expired/no-show/unconfirmed bookings
 * - Verifies centre & provider operational eligibility and arrival window (records LATE_CHECK_IN when past late grace)
 * - Enforces physical capacity safeguard (cannot exceed approvedCapacity)
 * - Updates booking to CHECKED_IN, marks allocation CHECKED_IN, recomputes physical occupancy,
 *   appends immutable attendance event, history, audit log, and post-commit notification.
 */
export async function checkInChild(params: {
  bookingId: string;
  centerId?: string;
  childId?: string;
  actualTimestamp?: Date;
  authorizedGuardianName: string;
  authorizedGuardianRelationship: string;
  notes?: string;
  idempotencyKey?: string;
  actingProviderId?: string | null;
  admin: OperationalCaller;
  ipAddress?: string;
  userAgent?: string;
}) {
  const actorCtx = resolveOperationActorContext(
    params.admin,
    params.actingProviderId
  );
  const {
    actorUserId: actorId,
    actorScope,
    providerId: scopedProviderId,
  } = resolveAuthenticatedActorIdentity({
    authenticatedUserId: actorCtx.userId,
    actingProviderId: actorCtx.providerId,
  });

  const txResult = await db.transaction(async (tx) => {
    const [preBooking] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, params.bookingId))
      .limit(1);

    if (!preBooking) {
      throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
    }

    const effectiveCenterId = params.centerId ?? preBooking.centerId;
    const effectiveProviderId = scopedProviderId ?? preBooking.providerId;

    const idemp = await checkScopedIdempotencyInsideTx(tx, {
      actorId,
      actorScope,
      providerId: effectiveProviderId,
      centerId: effectiveCenterId,
      operation: "CHECK_IN",
      targetResourceId: params.bookingId,
      idempotencyKey: params.idempotencyKey,
      payload: {
        bookingId: params.bookingId,
        centerId: effectiveCenterId,
        childId: params.childId ?? preBooking.childId,
        authorizedGuardianName: params.authorizedGuardianName,
        authorizedGuardianRelationship: params.authorizedGuardianRelationship,
      },
    });

    if (params.centerId && preBooking.centerId !== params.centerId) {
      throw new AdminAuthError(
        "BOOKING_CENTER_MISMATCH",
        "Check-in rejected: booking does not belong to the specified daycare centre.",
        403
      );
    }

    if (params.childId && preBooking.childId !== params.childId) {
      throw new AdminAuthError(
        "BOOKING_CHILD_MISMATCH",
        "Check-in rejected: child identifier does not match the booking record.",
        403
      );
    }

    if (
      params.actingProviderId &&
      preBooking.providerId !== params.actingProviderId
    ) {
      throw new AdminAuthError(
        "CROSS_PROVIDER_ACCESS_DENIED",
        "Providers cannot check in children for another provider's centre.",
        403
      );
    }

    if (idemp.replay && idemp.existingRecord?.resultResourceId) {
      const snap = (idemp.existingRecord.responseSnapshot ?? {}) as {
        eventType?: AttendanceEventType;
      };
      return {
        bookingId: preBooking.id,
        eventId: idemp.existingRecord.resultResourceId,
        eventType: snap.eventType ?? ("CHECK_IN" as AttendanceEventType),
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

    if (booking.status === "CHECKED_IN") {
      throw new AdminAuthError(
        "ALREADY_CHECKED_IN",
        `Child for booking ${booking.bookingReference} is already checked in.`,
        409
      );
    }

    if (booking.status !== "CONFIRMED") {
      throw new AdminAuthError(
        "BOOKING_NOT_CONFIRMED_FOR_CHECK_IN",
        `Cannot check in booking in status ${booking.status}. Only CONFIRMED bookings may be checked in.`,
        400
      );
    }

    const [centerRows, policyRows, parentRows] = await Promise.all([
      tx
        .select()
        .from(centers)
        .where(eq(centers.id, booking.centerId))
        .limit(1),
      tx
        .select()
        .from(centerBookingPolicies)
        .where(eq(centerBookingPolicies.centerId, booking.centerId))
        .limit(1),
      tx
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(eq(users.id, booking.parentId))
        .limit(1),
    ]);

    const center = centerRows[0];
    const policy = policyRows[0] ?? null;
    const parent = parentRows[0] ?? null;

    if (
      !center ||
      center.verificationStatus !== "APPROVED" ||
      center.listingStatus !== "ACTIVE"
    ) {
      throw new AdminAuthError(
        "CENTER_NOT_OPERATIONALLY_ELIGIBLE",
        "Check-in blocked: daycare centre is not currently approved and active.",
        400
      );
    }

    const [provider] = await tx
      .select()
      .from(providers)
      .where(eq(providers.id, center.providerId))
      .limit(1);

    if (
      !provider ||
      provider.verificationStatus !== "APPROVED" ||
      !provider.subscriptionActive
    ) {
      throw new AdminAuthError(
        "PROVIDER_NOT_OPERATIONALLY_ELIGIBLE",
        "Check-in blocked: parent provider organization is not approved and active.",
        400
      );
    }

    // Physical occupancy safeguard: never admit another child if physically present count >= approvedCapacity
    const currentlyCheckedIn = await tx
      .select({ id: bookings.id })
      .from(bookings)
      .where(
        and(eq(bookings.centerId, center.id), eq(bookings.status, "CHECKED_IN"))
      );

    if (currentlyCheckedIn.length >= center.approvedCapacity) {
      throw new AdminAuthError(
        "PHYSICAL_CAPACITY_EXCEEDED",
        `Check-in blocked: ${center.name} is already at full physical occupancy (${currentlyCheckedIn.length}/${center.approvedCapacity}).`,
        409
      );
    }

    const now = params.actualTimestamp ?? new Date();
    const earlyGraceMin = policy?.checkInEarlyGraceMinutes ?? 15;
    const lateGraceMin = policy?.checkInLateGraceMinutes ?? 30;

    const earliestAllowedMs =
      booking.startTime.getTime() - earlyGraceMin * 60_000;
    if (now.getTime() < earliestAllowedMs) {
      throw new AdminAuthError(
        "CHECK_IN_TOO_EARLY",
        `Check-in is outside the configured arrival window (earliest allowed: ${earlyGraceMin} minutes before scheduled start).`,
        400
      );
    }

    const isLateArrival =
      now.getTime() > booking.startTime.getTime() + lateGraceMin * 60_000;
    const eventType: AttendanceEventType = isLateArrival
      ? "LATE_CHECK_IN"
      : "CHECK_IN";

    const updated = await tx
      .update(bookings)
      .set({
        status: "CHECKED_IN",
        checkedInAt: now,
        updatedAt: now,
      })
      .where(and(eq(bookings.id, booking.id), eq(bookings.status, "CONFIRMED")))
      .returning({ id: bookings.id });

    if (updated.length === 0) {
      throw new AdminAuthError(
        "CHECK_IN_CONFLICT",
        "Concurrent booking status update detected during check-in.",
        409
      );
    }

    await tx
      .update(bookingAllocations)
      .set({ status: "CHECKED_IN", updatedAt: now })
      .where(
        and(
          eq(bookingAllocations.bookingId, booking.id),
          inArray(bookingAllocations.status, ["HELD", "CONFIRMED"])
        )
      );

    await tx
      .update(caregiverAssignments)
      .set({ status: "ACTIVE", updatedAt: now })
      .where(
        and(
          eq(caregiverAssignments.bookingId, booking.id),
          eq(caregiverAssignments.status, "ASSIGNED")
        )
      );

    const newPhysicalOccupancy = await syncCenterPhysicalOccupancyInsideTx(
      tx,
      center.id,
      now
    );

    const [createdEvent] = await tx
      .insert(attendanceEvents)
      .values({
        bookingId: booking.id,
        childId: booking.childId,
        centerId: booking.centerId,
        eventType,
        eventTimestamp: now,
        performedBy: actorCtx.userId,
        performedByRole: actorCtx.actorRole,
        authorizedGuardianName: params.authorizedGuardianName.trim(),
        authorizedGuardianRelationship:
          params.authorizedGuardianRelationship.trim(),
        pickupVerified: false,
        notes: params.notes ?? null,
        idempotencyKey: formatActorScopedColumnKey(actorId, idemp.key),
        createdAt: new Date(),
      })
      .returning();

    await tx.insert(bookingStatusHistory).values({
      bookingId: booking.id,
      fromStatus: "CONFIRMED",
      toStatus: "CHECKED_IN",
      changedBy: params.admin.id,
      reason: isLateArrival
        ? `Child checked in (late arrival) by ${params.authorizedGuardianName} (${params.authorizedGuardianRelationship}).`
        : `Child checked in by ${params.authorizedGuardianName} (${params.authorizedGuardianRelationship}).`,
      createdAt: now,
    });

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "CHILD_CHECKED_IN",
        entityType: "BOOKING",
        entityId: booking.id,
        summary: `Checked in child for booking ${booking.bookingReference} (${eventType}); physical occupancy now ${newPhysicalOccupancy}/${center.approvedCapacity}`,
        previousState: { status: "CONFIRMED" },
        newState: {
          ...actorCtx.auditFields,
          status: "CHECKED_IN",
          eventType,
          attendanceEventId: createdEvent.id,
          physicalOccupancy: newPhysicalOccupancy,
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
        eventType: "CHECK_IN_COMPLETED",
        title: `Child Checked In (${booking.bookingReference})`,
        message: `Check-in completed at ${center.name} at ${now.toISOString()}.`,
        idempotencyKey: `CHECK_IN:${booking.id}`,
      },
      tx
    );
    if (outboxId) outboxIds.push(outboxId);

    await recordScopedIdempotencyCompletionInsideTx(tx, {
      actorId,
      actorScope,
      providerId: effectiveProviderId,
      centerId: booking.centerId,
      operation: "CHECK_IN",
      targetResourceId: booking.id,
      key: idemp.key,
      fingerprint: idemp.fingerprint,
      resultResourceId: createdEvent.id,
      responseStatusCode: 200,
      responseSnapshot: { bookingId: booking.id, eventType },
      now,
    });

    return {
      bookingId: booking.id,
      eventId: createdEvent.id,
      eventType,
      idempotentReplay: false,
      outboxIds,
    };
  });

  if (!txResult.idempotentReplay) {
    await flushBookingNotificationOutbox(txResult.outboxIds);
  }

  return {
    booking: await getEnrichedBookingById(txResult.bookingId),
    eventId: txResult.eventId,
    eventType: txResult.eventType,
    idempotentReplay: txResult.idempotentReplay,
  };
}

/**
 * Authorized Child Checkout (Phase 3.1 Hardened):
 * - Verifies booking is CHECKED_IN (handles duplicate checkout via scoped idempotency or 409)
 * - NEVER trusts client `pickupVerified: true` alone: requires verified registered parent,
 *   ACTIVE guardian-confirmed `authorized_pickups` delegate (+ HMAC PIN when GUARDIAN_PIN),
 *   or controlled dual-admin emergency override (`attendance:override_pickup`)
 * - Detects late pickup (past `endTime + checkOutGraceMinutes`) and supports overnight checkout
 * - Transitions booking to COMPLETED, releases allocation, updates physical occupancy ONLY now
 * - Appends immutable CHECK_OUT / LATE_PICKUP attendance event + audit + parent alert.
 */
export async function checkOutChild(params: {
  bookingId: string;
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
  guardianPin?: string;
  emergencyOverride?: {
    emergencyRequestId?: string;
    reason?: string;
    secondApproverAdminId?: string;
    identityDocumentVerified?: boolean;
    identityVerificationNotes?: string;
  };
  notes?: string;
  idempotencyKey?: string;
  actingProviderId?: string | null;
  admin: OperationalCaller;
  ipAddress?: string;
  userAgent?: string;
}) {
  const actorCtx = resolveOperationActorContext(
    params.admin,
    params.actingProviderId
  );
  if (
    isProviderActor(params.admin) &&
    (params.pickupVerificationMethod === "ADMIN_VERIFIED_OVERRIDE" ||
      params.emergencyOverride !== undefined)
  ) {
    throw new AdminAuthError(
      "PROVIDER_EMERGENCY_OVERRIDE_FORBIDDEN",
      "Providers cannot approve or execute emergency pickup overrides. Contact Little Steps Safeguarding Operations.",
      403
    );
  }
  if (!params.pickupVerified) {
    throw new AdminAuthError(
      "UNAUTHORIZED_PICKUP",
      "Checkout blocked: pickup guardian identity and authorization must be explicitly verified before releasing a child.",
      403
    );
  }

  const {
    actorUserId: actorId,
    actorScope,
    providerId: scopedProviderId,
  } = resolveAuthenticatedActorIdentity({
    authenticatedUserId: actorCtx.userId,
    actingProviderId: actorCtx.providerId,
  });

  const txResult = await db.transaction(async (tx) => {
    const [preBooking] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, params.bookingId))
      .limit(1);

    if (!preBooking) {
      throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
    }

    const effectiveCenterId = params.centerId ?? preBooking.centerId;
    const effectiveProviderId = scopedProviderId ?? preBooking.providerId;

    const idemp = await checkScopedIdempotencyInsideTx(tx, {
      actorId,
      actorScope,
      providerId: effectiveProviderId,
      centerId: effectiveCenterId,
      operation: "CHECK_OUT",
      targetResourceId: params.bookingId,
      idempotencyKey: params.idempotencyKey,
      payload: {
        bookingId: params.bookingId,
        centerId: effectiveCenterId,
        childId: params.childId ?? preBooking.childId,
        authorizedGuardianName: params.authorizedGuardianName,
        authorizedGuardianRelationship: params.authorizedGuardianRelationship,
        pickupVerificationMethod: params.pickupVerificationMethod,
        authorizedPickupId: params.authorizedPickupId ?? null,
        emergencyRequestId: params.emergencyOverride?.emergencyRequestId ?? null,
      },
    });

    if (params.centerId && preBooking.centerId !== params.centerId) {
      throw new AdminAuthError(
        "BOOKING_CENTER_MISMATCH",
        "Checkout rejected: booking does not belong to the specified daycare centre.",
        403
      );
    }

    if (params.childId && preBooking.childId !== params.childId) {
      throw new AdminAuthError(
        "BOOKING_CHILD_MISMATCH",
        "Checkout rejected: child identifier does not match the booking record.",
        403
      );
    }

    if (
      params.actingProviderId &&
      preBooking.providerId !== params.actingProviderId
    ) {
      throw new AdminAuthError(
        "CROSS_PROVIDER_ACCESS_DENIED",
        "Providers cannot check out children for another provider's centre.",
        403
      );
    }

    if (idemp.replay && idemp.existingRecord?.resultResourceId) {
      const snap = (idemp.existingRecord.responseSnapshot ?? {}) as {
        latePickup?: boolean;
        lateMinutes?: number;
      };
      return {
        bookingId: preBooking.id,
        eventId: idemp.existingRecord.resultResourceId,
        latePickup: Boolean(snap.latePickup),
        lateMinutes: snap.lateMinutes ?? 0,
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

    if (booking.status === "COMPLETED") {
      throw new AdminAuthError(
        "ALREADY_CHECKED_OUT",
        `Child for booking ${booking.bookingReference} has already been checked out.`,
        409
      );
    }

    if (booking.status !== "CHECKED_IN") {
      throw new AdminAuthError(
        "BOOKING_NOT_CHECKED_IN",
        `Cannot check out booking in status ${booking.status}. Booking must be CHECKED_IN first.`,
        400
      );
    }

    const now = params.actualTimestamp ?? new Date();
    if (booking.checkedInAt && now.getTime() < booking.checkedInAt.getTime()) {
      throw new AdminAuthError(
        "INVALID_CHECKOUT_TIMESTAMP",
        "Checkout timestamp cannot precede the recorded check-in timestamp.",
        400
      );
    }

    const [policyRows, centerRows, parentRows] = await Promise.all([
      tx
        .select()
        .from(centerBookingPolicies)
        .where(eq(centerBookingPolicies.centerId, booking.centerId))
        .limit(1),
      tx
        .select({
          id: centers.id,
          name: centers.name,
          approvedCapacity: centers.approvedCapacity,
        })
        .from(centers)
        .where(eq(centers.id, booking.centerId))
        .limit(1),
      tx
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(eq(users.id, booking.parentId))
        .limit(1),
    ]);

    const policy = policyRows[0] ?? null;
    const center = centerRows[0];
    const parent = parentRows[0] ?? null;

    // Authoritative Phase 3.1 server-side pickup verification (blocks spoofed client pickupVerified: true)
    const pickupResult = await verifyCheckoutPickupInsideTx(tx, {
      bookingId: booking.id,
      bookingReference: booking.bookingReference,
      childId: booking.childId,
      parentId: booking.parentId,
      centerId: booking.centerId,
      centerName: center?.name ?? "Daycare Centre",
      checkoutTimestamp: now,
      authorizedGuardianName: params.authorizedGuardianName,
      authorizedGuardianRelationship: params.authorizedGuardianRelationship,
      pickupVerificationMethod: params.pickupVerificationMethod,
      pickupVerified: params.pickupVerified,
      authorizedPickupId: params.authorizedPickupId,
      guardianPin: params.guardianPin,
      emergencyOverride: params.emergencyOverride,
      admin: params.admin,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    });

    const checkoutGraceMin = policy?.checkOutGraceMinutes ?? 15;
    const latePickup =
      now.getTime() > booking.endTime.getTime() + checkoutGraceMin * 60_000;
    const lateMinutes = latePickup
      ? Math.ceil((now.getTime() - booking.endTime.getTime()) / 60_000)
      : 0;

    const updated = await tx
      .update(bookings)
      .set({
        status: "COMPLETED",
        checkedOutAt: now,
        updatedAt: now,
      })
      .where(and(eq(bookings.id, booking.id), eq(bookings.status, "CHECKED_IN")))
      .returning({ id: bookings.id });

    if (updated.length === 0) {
      throw new AdminAuthError(
        "CHECK_OUT_CONFLICT",
        "Concurrent booking status update detected during checkout.",
        409
      );
    }

    await tx
      .update(bookingAllocations)
      .set({
        status: "RELEASED",
        releasedAt: now,
        releaseReason: latePickup
          ? `Completed with late pickup (+${lateMinutes} min)`
          : "Completed upon authorized checkout",
        updatedAt: now,
      })
      .where(
        and(
          eq(bookingAllocations.bookingId, booking.id),
          inArray(bookingAllocations.status, ["HELD", "CONFIRMED", "CHECKED_IN"])
        )
      );

    await tx
      .update(caregiverAssignments)
      .set({ status: "COMPLETED", updatedAt: now })
      .where(
        and(
          eq(caregiverAssignments.bookingId, booking.id),
          inArray(caregiverAssignments.status, ["ASSIGNED", "ACTIVE"])
        )
      );

    const newPhysicalOccupancy = await syncCenterPhysicalOccupancyInsideTx(
      tx,
      booking.centerId,
      now
    );

    const eventType: AttendanceEventType = latePickup
      ? "LATE_PICKUP"
      : "CHECK_OUT";

    const [createdEvent] = await tx
      .insert(attendanceEvents)
      .values({
        bookingId: booking.id,
        childId: booking.childId,
        centerId: booking.centerId,
        eventType,
        eventTimestamp: now,
        performedBy: actorCtx.userId,
        performedByRole: actorCtx.actorRole,
        authorizedGuardianName: pickupResult.verifiedPersonName,
        authorizedGuardianRelationship: pickupResult.verifiedRelationship,
        pickupVerificationMethod: params.pickupVerificationMethod,
        pickupVerified: true,
        authorizedPickupId: pickupResult.authorizedPickupId,
        overrideApprovedBy: pickupResult.overrideApprovedBy,
        emergencyApprovalRequestId: pickupResult.emergencyApprovalRequestId,
        overrideReason: pickupResult.overrideReason,
        notes: latePickup
          ? `${params.notes ? `${params.notes} ` : ""}(Late pickup: ${lateMinutes} min past scheduled end)`
          : params.notes ?? null,
        idempotencyKey: formatActorScopedColumnKey(actorId, idemp.key),
        createdAt: new Date(),
      })
      .returning();

    await tx.insert(bookingStatusHistory).values({
      bookingId: booking.id,
      fromStatus: "CHECKED_IN",
      toStatus: "COMPLETED",
      changedBy: params.admin.id,
      reason: latePickup
        ? `Authorized late pickup (+${lateMinutes} min) by ${pickupResult.verifiedPersonName} via ${params.pickupVerificationMethod} (${pickupResult.authorizationBasis}).`
        : `Authorized checkout by ${pickupResult.verifiedPersonName} via ${params.pickupVerificationMethod} (${pickupResult.authorizationBasis}).`,
      createdAt: now,
    });

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: latePickup ? "CHILD_LATE_PICKUP_CHECKED_OUT" : "CHILD_CHECKED_OUT",
        entityType: "BOOKING",
        entityId: booking.id,
        summary: `Checked out child for booking ${booking.bookingReference} (${eventType}, basis=${pickupResult.authorizationBasis}); physical occupancy now ${newPhysicalOccupancy}/${center?.approvedCapacity ?? 0}`,
        previousState: { status: "CHECKED_IN" },
        newState: {
          ...actorCtx.auditFields,
          status: "COMPLETED",
          eventType,
          lateMinutes,
          pickupVerificationMethod: params.pickupVerificationMethod,
          authorizationBasis: pickupResult.authorizationBasis,
          authorizedPickupId: pickupResult.authorizedPickupId,
          overrideApprovedBy: pickupResult.overrideApprovedBy,
          emergencyApprovalRequestId: pickupResult.emergencyApprovalRequestId,
          attendanceEventId: createdEvent.id,
          physicalOccupancy: newPhysicalOccupancy,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    const outboxIds: string[] = [...pickupResult.outboxIds];
    const outboxId = await enqueueBookingNotification(
      {
        bookingId: booking.id,
        recipientUserId: parent?.id ?? null,
        recipientEmail: parent?.email ?? null,
        audienceRole: "PARENT",
        eventType: "CHECK_OUT_COMPLETED",
        title: `Child Checked Out (${booking.bookingReference})`,
        message: `Authorized checkout completed at ${center?.name ?? "centre"} at ${now.toISOString()} (${pickupResult.verifiedPersonName}).`,
        idempotencyKey: `CHECK_OUT:${booking.id}`,
      },
      tx
    );
    if (outboxId) outboxIds.push(outboxId);

    await recordScopedIdempotencyCompletionInsideTx(tx, {
      actorId,
      actorScope,
      providerId: effectiveProviderId,
      centerId: booking.centerId,
      operation: "CHECK_OUT",
      targetResourceId: booking.id,
      key: idemp.key,
      fingerprint: idemp.fingerprint,
      resultResourceId: createdEvent.id,
      responseStatusCode: 200,
      responseSnapshot: { bookingId: booking.id, eventType, latePickup, lateMinutes },
      now,
    });

    return {
      bookingId: booking.id,
      eventId: createdEvent.id,
      latePickup,
      lateMinutes,
      authorizationBasis: pickupResult.authorizationBasis,
      idempotentReplay: false,
      outboxIds,
    };
  });

  if (!txResult.idempotentReplay) {
    await flushBookingNotificationOutbox(txResult.outboxIds);
  }

  return {
    booking: await getEnrichedBookingById(txResult.bookingId),
    eventId: txResult.eventId,
    latePickup: txResult.latePickup,
    lateMinutes: txResult.lateMinutes ?? 0,
    idempotentReplay: txResult.idempotentReplay,
  };
}

/**
 * Append-only audited attendance correction.
 * NEVER overwrites or deletes historical `attendance_events` rows.
 */
export async function recordAttendanceCorrection(params: {
  bookingId: string;
  correctsEventId?: string | null;
  correctedEventType:
    | "CHECK_IN"
    | "CHECK_OUT"
    | "LATE_CHECK_IN"
    | "LATE_PICKUP"
    | "NO_SHOW";
  correctedTimestamp: Date;
  reason: string;
  authorizedGuardianName?: string;
  notes?: string;
  idempotencyKey?: string;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  assertAdminOperationActor(
    params.admin,
    "Only authenticated administrators can record attendance corrections."
  );
  return db.transaction(async (tx) => {
    const now = new Date();
    const idemp = await checkScopedIdempotencyInsideTx(tx, {
      actorId: params.admin.id,
      actorScope: "ADMIN",
      operation: "ATTENDANCE_CORRECTION",
      targetResourceId: params.bookingId,
      idempotencyKey: params.idempotencyKey,
      payload: {
        bookingId: params.bookingId,
        correctsEventId: params.correctsEventId ?? null,
        correctedEventType: params.correctedEventType,
        correctedTimestamp: params.correctedTimestamp.toISOString(),
        reason: params.reason,
      },
      now,
    });

    if (idemp.replay && idemp.existingRecord?.resultResourceId) {
      const [existingRow] = await tx
        .select()
        .from(attendanceEvents)
        .where(eq(attendanceEvents.id, idemp.existingRecord.resultResourceId))
        .limit(1);
      if (existingRow) {
        return {
          ...existingRow,
          eventTimestamp: existingRow.eventTimestamp.toISOString(),
          createdAt: existingRow.createdAt.toISOString(),
        };
      }
    }

    const [booking] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, params.bookingId))
      .limit(1);

    if (!booking) {
      throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
    }

    let originalEventTimestamp: string | null = null;
    if (params.correctsEventId) {
      const [orig] = await tx
        .select()
        .from(attendanceEvents)
        .where(
          and(
            eq(attendanceEvents.id, params.correctsEventId),
            eq(attendanceEvents.bookingId, booking.id)
          )
        )
        .limit(1);

      if (!orig) {
        throw new AdminAuthError(
          "ATTENDANCE_EVENT_NOT_FOUND",
          "Target attendance event to correct does not belong to this booking.",
          404
        );
      }
      originalEventTimestamp = orig.eventTimestamp.toISOString();
    }

    const [created] = await tx
      .insert(attendanceEvents)
      .values({
        bookingId: booking.id,
        childId: booking.childId,
        centerId: booking.centerId,
        eventType: "ATTENDANCE_CORRECTION",
        eventTimestamp: params.correctedTimestamp,
        performedBy: params.admin.id,
        performedByRole: params.admin.role,
        authorizedGuardianName: params.authorizedGuardianName?.trim() ?? null,
        pickupVerified: false,
        notes: params.notes ?? params.reason,
        correctsEventId: params.correctsEventId ?? null,
        correctionMetadata: {
          correctedEventType: params.correctedEventType,
          originalEventTimestamp,
          correctedTimestamp: params.correctedTimestamp.toISOString(),
          reason: params.reason,
          correctedByAdminEmail: params.admin.email,
        },
        createdAt: new Date(),
      })
      .returning();

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "ATTENDANCE_CORRECTION_RECORDED",
        entityType: "ATTENDANCE_EVENT",
        entityId: created.id,
        summary: `Appended audited attendance correction for booking ${booking.bookingReference} (${params.correctedEventType}). Reason: ${params.reason}`,
        previousState: {
          correctsEventId: params.correctsEventId ?? null,
          originalEventTimestamp,
        },
        newState: {
          correctionEventId: created.id,
          correctedEventType: params.correctedEventType,
          correctedTimestamp: params.correctedTimestamp.toISOString(),
          reason: params.reason,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    await recordScopedIdempotencyCompletionInsideTx(tx, {
      actorId: params.admin.id,
      actorScope: "ADMIN",
      operation: "ATTENDANCE_CORRECTION",
      targetResourceId: booking.id,
      key: idemp.key,
      fingerprint: idemp.fingerprint,
      resultResourceId: created.id,
      responseStatusCode: 201,
      responseSnapshot: { correctionEventId: created.id },
      now,
    });

    return {
      ...created,
      eventTimestamp: created.eventTimestamp.toISOString(),
      createdAt: created.createdAt.toISOString(),
    };
  });
}

export async function getBookingAttendanceHistory(bookingId: string) {
  const [booking] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, bookingId))
    .limit(1);

  if (!booking) {
    throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
  }

  const events = await db
    .select()
    .from(attendanceEvents)
    .where(eq(attendanceEvents.bookingId, booking.id))
    .orderBy(desc(attendanceEvents.eventTimestamp));

  const now = new Date();
  const overdueCheckout =
    booking.status === "CHECKED_IN" && booking.endTime.getTime() < now.getTime();

  return {
    bookingId: booking.id,
    bookingReference: booking.bookingReference,
    centerId: booking.centerId,
    status: booking.status,
    scheduledStart: booking.startTime.toISOString(),
    scheduledEnd: booking.endTime.toISOString(),
    checkedInAt: booking.checkedInAt?.toISOString() ?? null,
    checkedOutAt: booking.checkedOutAt?.toISOString() ?? null,
    physicallyPresent: booking.status === "CHECKED_IN",
    overdueCheckout,
    events: events.map((ev) => ({
      ...ev,
      eventTimestamp: ev.eventTimestamp.toISOString(),
      createdAt: ev.createdAt.toISOString(),
    })),
  };
}

/**
 * Returns real-time centre attendance & physical occupancy dashboard summary.
 * Crucially separates **physically present children (`CHECKED_IN`, including overdue checkouts)**
 * from future reservation capacity.
 */
export async function getCenterAttendanceSummary(params: {
  centerId: string;
  now?: Date;
}) {
  const now = params.now ?? new Date();
  const [center] = await db
    .select()
    .from(centers)
    .where(eq(centers.id, params.centerId))
    .limit(1);

  if (!center) {
    throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
  }

  const [centerBookings, centerEvents, centerPolicyRows] = await Promise.all([
    db
      .select()
      .from(bookings)
      .where(eq(bookings.centerId, center.id))
      .orderBy(desc(bookings.startTime)),
    db
      .select()
      .from(attendanceEvents)
      .where(eq(attendanceEvents.centerId, center.id))
      .orderBy(desc(attendanceEvents.eventTimestamp)),
    db
      .select()
      .from(centerBookingPolicies)
      .where(eq(centerBookingPolicies.centerId, center.id))
      .limit(1),
  ]);

  const childIds = Array.from(new Set(centerBookings.map((b) => b.childId)));
  const parentIds = Array.from(new Set(centerBookings.map((b) => b.parentId)));

  const [childRows, parentRows] = await Promise.all([
    childIds.length > 0
      ? db.select().from(children).where(inArray(children.id, childIds))
      : Promise.resolve([]),
    parentIds.length > 0
      ? db
          .select({ id: users.id, name: users.name, phone: users.phone })
          .from(users)
          .where(inArray(users.id, parentIds))
      : Promise.resolve([]),
  ]);

  const childMap = new Map(childRows.map((c) => [c.id, c]));
  const parentMap = new Map(parentRows.map((u) => [u.id, u]));
  const policy = centerPolicyRows[0] ?? null;
  const noShowCutoffMs = (policy?.noShowCutoffMinutes ?? 60) * 60_000;

  const mapItem = (b: typeof centerBookings[number]) => {
    const ch = childMap.get(b.childId);
    const pr = parentMap.get(b.parentId);
    return {
      bookingId: b.id,
      bookingReference: b.bookingReference,
      status: b.status,
      careType: b.careType,
      ageGroup: b.ageGroup ?? ch?.ageGroup ?? "General",
      childInitial: ch ? `${ch.firstName.charAt(0)}.` : "N/A",
      parentName: pr?.name ?? "Registered Parent",
      startTime: b.startTime.toISOString(),
      endTime: b.endTime.toISOString(),
      checkedInAt: b.checkedInAt?.toISOString() ?? null,
      checkedOutAt: b.checkedOutAt?.toISOString() ?? null,
      overdueCheckout:
        b.status === "CHECKED_IN" && b.endTime.getTime() < now.getTime(),
      noShowEligible:
        b.status === "CONFIRMED" &&
        now.getTime() > b.startTime.getTime() + noShowCutoffMs,
    };
  };

  const checkedIn = centerBookings
    .filter((b) => b.status === "CHECKED_IN")
    .map(mapItem);
  const expectedArrivals = centerBookings
    .filter((b) => b.status === "CONFIRMED")
    .map(mapItem);
  const completedCheckouts = centerBookings
    .filter((b) => b.status === "COMPLETED")
    .slice(0, 50)
    .map(mapItem);
  const noShows = centerBookings
    .filter((b) => b.status === "NO_SHOW")
    .slice(0, 50)
    .map(mapItem);

  const overdueCheckouts = checkedIn.filter((item) => item.overdueCheckout);
  const latePickups = centerEvents
    .filter((e) => e.eventType === "LATE_PICKUP")
    .slice(0, 30)
    .map((e) => ({
      id: e.id,
      bookingId: e.bookingId,
      eventTimestamp: e.eventTimestamp.toISOString(),
      authorizedGuardianName: e.authorizedGuardianName,
      notes: e.notes,
    }));
  const corrections = centerEvents
    .filter((e) => e.eventType === "ATTENDANCE_CORRECTION")
    .slice(0, 30)
    .map((e) => ({
      id: e.id,
      bookingId: e.bookingId,
      eventTimestamp: e.eventTimestamp.toISOString(),
      correctsEventId: e.correctsEventId,
      correctionMetadata: e.correctionMetadata,
      notes: e.notes,
    }));

  return {
    centerId: center.id,
    centerName: center.name,
    timezone: center.timezone,
    approvedCapacity: center.approvedCapacity,
    physicalOccupancy: checkedIn.length,
    overdueCheckoutsCount: overdueCheckouts.length,
    expectedArrivalsCount: expectedArrivals.length,
    expectedArrivals,
    checkedIn,
    overdueCheckouts,
    completedCheckouts,
    noShows,
    latePickups,
    corrections,
    calculatedAt: now.toISOString(),
  };
}
