import { and, asc, desc, eq, gt, gte, inArray, lt, or } from "drizzle-orm";
import { db } from "../../config/db";
import {
  attendanceEvents,
  authorizedPickups,
  bookings,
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
  AuthenticatedAdmin,
  BookingPaymentStatus,
  BookingStatus,
  CaregiverVerificationStatus,
  CenterListingStatus,
  VerificationStatus,
} from "../../lib/admin/types";
import type {
  AuthenticatedProvider,
  ProviderBookingListItem,
  ProviderCaregiverRecord,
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
import { listChildAuthorizedPickups } from "./pickup-authorization.service";
import { ProviderAuthError } from "./provider-auth.service";
import { isValidIanaTimeZone } from "./timezone.utils";

export interface ProviderRequestContext {
  ipAddress?: string;
  userAgent?: string;
}

/**
 * Adapts an authenticated Provider Portal session into the scoped actor context
 * accepted by existing Phase 3 / 3.2 booking, scheduling, and attendance engines.
 *
 * SECURITY INVARIANT:
 * - Grants ZERO admin permissions (`permissions: []`).
 * - Always paired with `actingProviderId: provider.providerId` so idempotency records
 *   persist `actorId = provider.userId`, `providerId = provider.providerId`, and
 *   `attendance_events.performedByRole = "PROVIDER"`.
 */
function toScopedProviderActor(
  provider: AuthenticatedProvider
): AuthenticatedAdmin {
  return {
    id: provider.userId,
    email: provider.email,
    name: provider.name,
    role: "ADMIN",
    status: provider.status,
    department: "Provider Operations",
    title: provider.organizationName,
    permissions: [],
    lastLoginAt: provider.lastLoginAt,
    sessionId: provider.sessionId,
    csrfToken: provider.csrfToken,
    sessionExpiresAt: provider.sessionExpiresAt,
  };
}

async function auditCrossTenantDenial(
  provider: AuthenticatedProvider,
  resourceType: string,
  resourceId: string,
  ctx?: ProviderRequestContext
): Promise<void> {
  await recordAdminAuditLog({
    adminUserId: provider.userId,
    adminEmail: provider.email,
    action: "UNAUTHORIZED_PROVIDER_ACCESS_ATTEMPT",
    entityType: resourceType,
    entityId: resourceId,
    summary: `Blocked cross-provider access attempt by ${provider.organizationName} (${provider.providerId}) on ${resourceType} ${resourceId}.`,
    outcome: "DENIED",
    ipAddress: ctx?.ipAddress,
    userAgent: ctx?.userAgent,
  }).catch(() => null);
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

// ============================================================================
// 1. Provider Operational Dashboard (Scoped SQL Aggregations)
// ============================================================================

export async function getProviderDashboard(
  provider: AuthenticatedProvider,
  options?: { now?: Date }
): Promise<ProviderDashboardData> {
  const now = options?.now ?? new Date();
  const startOfTodayUtc = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0)
  );
  const endOfTodayUtc = new Date(startOfTodayUtc.getTime() + 24 * 60 * 60_000);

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

  // Scoped SQL aggregates across owned centres & bookings
  const [
    caregiverRows,
    providerBookings,
    todayEvents,
    recentBookingRows,
    notificationRows,
  ] = await Promise.all([
    centerIds.length > 0
      ? db
          .select({
            id: caregivers.id,
            centerId: caregivers.centerId,
            isActive: caregivers.isActive,
            backgroundCheckStatus: caregivers.backgroundCheckStatus,
            verificationExpiresAt: caregivers.verificationExpiresAt,
          })
          .from(caregivers)
          .where(inArray(caregivers.centerId, centerIds))
      : Promise.resolve([]),
    db
      .select({
        id: bookings.id,
        centerId: bookings.centerId,
        status: bookings.status,
        startTime: bookings.startTime,
        endTime: bookings.endTime,
        staffingFlagged: bookings.staffingFlagged,
      })
      .from(bookings)
      .where(eq(bookings.providerId, provider.providerId)),
    centerIds.length > 0
      ? db
          .select({
            eventType: attendanceEvents.eventType,
          })
          .from(attendanceEvents)
          .where(
            and(
              inArray(attendanceEvents.centerId, centerIds),
              gte(attendanceEvents.eventTimestamp, startOfTodayUtc),
              lt(attendanceEvents.eventTimestamp, endOfTodayUtc)
            )
          )
      : Promise.resolve([]),
    db
      .select()
      .from(bookings)
      .where(eq(bookings.providerId, provider.providerId))
      .orderBy(desc(bookings.startTime))
      .limit(8),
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
  ]);

  // Live physical occupancy per centre strictly from CHECKED_IN bookings
  const liveOccupancyByCenter = new Map<string, number>();
  let upcomingBookings = 0;
  let pendingBookingConfirmations = 0;
  let staffingFlaggedBookings = 0;

  for (const b of providerBookings) {
    if (b.status === "CHECKED_IN") {
      liveOccupancyByCenter.set(
        b.centerId,
        (liveOccupancyByCenter.get(b.centerId) ?? 0) + 1
      );
    }
    if (
      (b.status === "REQUESTED" || b.status === "CONFIRMED") &&
      b.endTime >= now
    ) {
      upcomingBookings++;
    }
    if (b.status === "REQUESTED" && b.endTime >= now) {
      pendingBookingConfirmations++;
    }
    if (
      b.staffingFlagged &&
      (b.status === "CONFIRMED" || b.status === "CHECKED_IN")
    ) {
      staffingFlaggedBookings++;
    }
  }

  let todayCheckIns = 0;
  let todayCheckOuts = 0;
  for (const ev of todayEvents) {
    if (ev.eventType === "CHECK_IN" || ev.eventType === "LATE_CHECK_IN") {
      todayCheckIns++;
    } else if (ev.eventType === "CHECK_OUT" || ev.eventType === "LATE_PICKUP") {
      todayCheckOuts++;
    }
  }

  let activeCaregivers = 0;
  let verifiedCaregivers = 0;
  let unverifiedCaregivers = 0;
  for (const cg of caregiverRows) {
    if (cg.isActive) activeCaregivers++;
    const isVerified =
      cg.isActive &&
      cg.backgroundCheckStatus === "VERIFIED" &&
      (!cg.verificationExpiresAt || cg.verificationExpiresAt > now);
    if (isVerified) verifiedCaregivers++;
    else if (cg.isActive) unverifiedCaregivers++;
  }

  let totalApprovedCapacity = 0;
  let totalCurrentOccupancy = 0;
  let centersMissingTimezone = 0;

  const centersOverview = ownedCenters.map((c) => {
    const liveOcc = liveOccupancyByCenter.get(c.id) ?? 0;
    totalApprovedCapacity += c.approvedCapacity;
    totalCurrentOccupancy += liveOcc;
    if (!isValidIanaTimeZone(c.timezone)) {
      centersMissingTimezone++;
    }
    return {
      id: c.id,
      name: c.name,
      city: c.city,
      listingStatus: c.listingStatus as CenterListingStatus,
      verificationStatus: c.verificationStatus as VerificationStatus,
      approvedCapacity: c.approvedCapacity,
      livePhysicalOccupancy: liveOcc,
      availableCapacity: Math.max(0, c.approvedCapacity - liveOcc),
      utilizationPercent:
        c.approvedCapacity > 0
          ? Math.round((liveOcc / c.approvedCapacity) * 100)
          : 0,
    };
  });

  const pendingActions: ProviderDashboardData["pendingActions"] = [];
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
  const unreadNotifications = notificationRows.filter((n) => !n.isRead).length;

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
      availableCapacity: Math.max(
        0,
        totalApprovedCapacity - totalCurrentOccupancy
      ),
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
) {
  await assertProviderOwnsCenter(provider, params.centerId, ctx);
  return checkCenterAvailability(params);
}

// ============================================================================
// 6. Scoped Booking Operations (Reusing Authoritative Booking Engine)
// ============================================================================

export async function listProviderBookings(
  provider: AuthenticatedProvider,
  filters?: {
    centerId?: string;
    status?: string;
    search?: string;
    upcomingOnly?: boolean;
    flaggedOnly?: boolean;
    limit?: number;
  },
  ctx?: ProviderRequestContext
): Promise<ProviderBookingListItem[]> {
  if (filters?.centerId) {
    await assertProviderOwnsCenter(provider, filters.centerId, ctx);
  }

  const limit = Math.min(100, Math.max(1, filters?.limit ?? 50));
  const conditions = [eq(bookings.providerId, provider.providerId)];

  if (filters?.centerId) {
    conditions.push(eq(bookings.centerId, filters.centerId));
  }
  if (filters?.status && filters.status !== "ALL") {
    conditions.push(eq(bookings.status, filters.status as BookingStatus));
  }
  if (filters?.upcomingOnly) {
    conditions.push(gte(bookings.endTime, new Date()));
  }
  if (filters?.flaggedOnly) {
    conditions.push(eq(bookings.staffingFlagged, true));
  }

  const rows = await db
    .select()
    .from(bookings)
    .where(and(...conditions))
    .orderBy(desc(bookings.startTime))
    .limit(limit);

  const enriched = await enrichProviderBookingRows(rows);
  if (!filters?.search?.trim()) {
    return enriched;
  }

  const q = filters.search.trim().toLowerCase();
  return enriched.filter(
    (b) =>
      b.bookingReference.toLowerCase().includes(q) ||
      b.childFirstName.toLowerCase().includes(q) ||
      b.parentName.toLowerCase().includes(q) ||
      b.centerName.toLowerCase().includes(q)
  );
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
  if (input.centerId && input.centerId !== booking.centerId) {
    await assertProviderOwnsCenter(provider, input.centerId, ctx);
  }
  return checkInChild({
    bookingId: booking.id,
    centerId: booking.centerId,
    childId: input.childId ?? booking.childId,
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
      ipAddress: ctx?.ipAddress,
      userAgent: ctx?.userAgent,
    });
    throw new ProviderAuthError(
      "PROVIDER_EMERGENCY_OVERRIDE_FORBIDDEN",
      "Providers cannot approve or execute emergency pickup overrides. Contact Little Steps Safeguarding Operations for two-administrator emergency release approval.",
      403
    );
  }

  return checkOutChild({
    bookingId: booking.id,
    centerId: booking.centerId,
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
