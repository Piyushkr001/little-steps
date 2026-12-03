import crypto from "node:crypto";
import { and, desc, eq, gt } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import {
  adminOtpChallenges,
  adminProfiles,
  bookings,
  centers,
  children,
  emergencyPickupApprovalRequests,
  userRoles,
  users,
} from "../../config/schema";
import type {
  AdminRole,
  AuthenticatedAdmin,
  EmergencyPickupRequestStatus,
} from "../../lib/admin/types";
import { verifyOtpHash } from "../security/crypto";
import {
  hasAdminPermission,
  resolveEffectiveAdminPermissions,
} from "../security/permissions";
import { AdminAuthError } from "./admin-auth.service";
import { recordAdminAuditLog } from "./audit.service";
import { enqueueBookingNotification } from "./booking-notifications.service";

const DEFAULT_EMERGENCY_APPROVAL_TTL_MINUTES = 30;

function normalizeField(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function safeCompareHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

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
 * Computes a deterministic SHA-256 fingerprint binding an emergency pickup
 * approval request to the exact booking, child, centre, pickup person name,
 * relationship, and physical identity verification assertion.
 * Any subsequent alteration invalidates the approval at checkout.
 */
export function computeEmergencyPickupFingerprint(params: {
  bookingId: string;
  childId: string;
  centerId: string;
  pickupPersonName: string;
  pickupPersonRelationship: string;
  identityDocumentVerified: boolean;
}): string {
  const canonical = JSON.stringify({
    v: 1,
    bookingId: params.bookingId,
    childId: params.childId,
    centerId: params.centerId,
    pickupPersonName: normalizeField(params.pickupPersonName),
    pickupPersonRelationship: normalizeField(params.pickupPersonRelationship),
    identityDocumentVerified: Boolean(params.identityDocumentVerified),
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

export interface SanitizedEmergencyPickupRequest {
  id: string;
  bookingId: string;
  bookingReference?: string;
  childId: string;
  childDisplayInitial?: string;
  centerId: string;
  centerName?: string;
  requestingAdminId: string;
  requestingAdminName?: string;
  requestingAdminEmail?: string;
  pickupPersonName: string;
  pickupPersonRelationship: string;
  verificationMethod: string;
  identityDocumentVerified: boolean;
  identityVerificationNotes: string;
  reason: string;
  status: EmergencyPickupRequestStatus;
  effectiveStatus: EmergencyPickupRequestStatus;
  secondAdminId: string | null;
  secondAdminName?: string | null;
  secondAdminEmail?: string | null;
  reviewDecision: "APPROVED" | "REJECTED" | null;
  reviewNotes: string | null;
  secondAdminStepUpVerified: boolean;
  reviewedAt: string | null;
  expiresAt: string;
  isExpired: boolean;
  consumedAt: string | null;
  consumedByAdminId: string | null;
  createdAt: string;
  updatedAt: string;
}

export function serializeEmergencyPickupRequest(
  row: typeof emergencyPickupApprovalRequests.$inferSelect,
  enrichment?: {
    bookingReference?: string;
    childDisplayInitial?: string;
    centerName?: string;
    requestingAdminName?: string;
    requestingAdminEmail?: string;
    secondAdminName?: string | null;
    secondAdminEmail?: string | null;
  },
  now = new Date()
): SanitizedEmergencyPickupRequest {
  const isExpired =
    (row.status === "PENDING_SECOND_APPROVAL" || row.status === "APPROVED") &&
    row.expiresAt.getTime() <= now.getTime();

  const effectiveStatus: EmergencyPickupRequestStatus = isExpired
    ? "EXPIRED"
    : (row.status as EmergencyPickupRequestStatus);

  return {
    id: row.id,
    bookingId: row.bookingId,
    bookingReference: enrichment?.bookingReference,
    childId: row.childId,
    childDisplayInitial: enrichment?.childDisplayInitial,
    centerId: row.centerId,
    centerName: enrichment?.centerName,
    requestingAdminId: row.requestingAdminId,
    requestingAdminName: enrichment?.requestingAdminName,
    requestingAdminEmail: enrichment?.requestingAdminEmail,
    pickupPersonName: row.pickupPersonName,
    pickupPersonRelationship: row.pickupPersonRelationship,
    verificationMethod: row.verificationMethod,
    identityDocumentVerified: row.identityDocumentVerified,
    identityVerificationNotes: row.identityVerificationNotes,
    reason: row.reason,
    status: row.status as EmergencyPickupRequestStatus,
    effectiveStatus,
    secondAdminId: row.secondAdminId,
    secondAdminName: enrichment?.secondAdminName ?? null,
    secondAdminEmail: enrichment?.secondAdminEmail ?? null,
    reviewDecision: (row.reviewDecision as "APPROVED" | "REJECTED" | null) ?? null,
    reviewNotes: row.reviewNotes,
    secondAdminStepUpVerified: row.secondAdminStepUpVerified,
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt.toISOString(),
    isExpired,
    consumedAt: row.consumedAt?.toISOString() ?? null,
    consumedByAdminId: row.consumedByAdminId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function enrichEmergencyRequests(
  rows: Array<typeof emergencyPickupApprovalRequests.$inferSelect>,
  executor: DbClientOrTx = db,
  now = new Date()
): Promise<SanitizedEmergencyPickupRequest[]> {
  if (rows.length === 0) return [];

  const [allBookings, allChildren, allCenters, allUsers] = await Promise.all([
    executor
      .select({ id: bookings.id, bookingReference: bookings.bookingReference })
      .from(bookings),
    executor
      .select({ id: children.id, firstName: children.firstName })
      .from(children),
    executor.select({ id: centers.id, name: centers.name }).from(centers),
    executor
      .select({ id: users.id, name: users.name, email: users.email })
      .from(users),
  ]);

  const bookingMap = new Map(allBookings.map((b) => [b.id, b.bookingReference]));
  const childMap = new Map(
    allChildren.map((c) => [
      c.id,
      c.firstName ? `${c.firstName.charAt(0).toUpperCase()}.` : "Child",
    ])
  );
  const centerMap = new Map(allCenters.map((c) => [c.id, c.name]));
  const userMap = new Map(allUsers.map((u) => [u.id, u]));

  return rows.map((row) => {
    const reqAdmin = userMap.get(row.requestingAdminId);
    const secAdmin = row.secondAdminId ? userMap.get(row.secondAdminId) : null;
    return serializeEmergencyPickupRequest(
      row,
      {
        bookingReference: bookingMap.get(row.bookingId),
        childDisplayInitial: childMap.get(row.childId),
        centerName: centerMap.get(row.centerId),
        requestingAdminName: reqAdmin?.name,
        requestingAdminEmail: reqAdmin?.email,
        secondAdminName: secAdmin?.name ?? null,
        secondAdminEmail: secAdmin?.email ?? null,
      },
      now
    );
  });
}

/**
 * Stage A — First Administrator Requests an Emergency Pickup Override.
 *
 * Requirements:
 * - First administrator must hold `attendance:override_pickup`.
 * - Child must currently be `CHECKED_IN` for the target booking.
 * - Physical government ID inspection must be attested with minimal notes.
 * - Creates a `PENDING_SECOND_APPROVAL` record with a bounded expiry window
 *   (default 30 minutes). Does NOT check out or release the child.
 */
export async function createEmergencyPickupRequest(params: {
  bookingId: string;
  centerId?: string;
  childId?: string;
  pickupPersonName: string;
  pickupPersonRelationship: string;
  verificationMethod?: string;
  identityDocumentVerified: boolean;
  identityVerificationNotes: string;
  reason: string;
  expiresInMinutes?: number;
  now?: Date;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}): Promise<SanitizedEmergencyPickupRequest> {
  if (!hasAdminPermission(params.admin, "attendance:override_pickup")) {
    throw new AdminAuthError(
      "EMERGENCY_PICKUP_OVERRIDE_FORBIDDEN",
      "Initiating an emergency pickup request requires 'attendance:override_pickup' permission.",
      403
    );
  }

  if (!params.identityDocumentVerified) {
    throw new AdminAuthError(
      "IDENTITY_VERIFICATION_REQUIRED",
      "Physical government photo ID inspection must be verified before requesting an emergency pickup override.",
      400
    );
  }

  if (params.reason.trim().length < 15) {
    throw new AdminAuthError(
      "INSUFFICIENT_EMERGENCY_REASON",
      "Emergency pickup reason must be at least 15 characters.",
      400
    );
  }

  if (params.identityVerificationNotes.trim().length < 5) {
    throw new AdminAuthError(
      "INSUFFICIENT_IDENTITY_NOTES",
      "Minimal physical identity verification notes (at least 5 characters) are required.",
      400
    );
  }

  const now = params.now ?? new Date();
  const ttlMin = Math.min(
    120,
    Math.max(5, params.expiresInMinutes ?? DEFAULT_EMERGENCY_APPROVAL_TTL_MINUTES)
  );
  const expiresAt = new Date(now.getTime() + ttlMin * 60_000);

  const createdRow = await db.transaction(async (tx) => {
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

    if (params.centerId && booking.centerId !== params.centerId) {
      throw new AdminAuthError(
        "BOOKING_CENTER_MISMATCH",
        "Booking does not belong to the specified daycare centre.",
        403
      );
    }

    if (params.childId && booking.childId !== params.childId) {
      throw new AdminAuthError(
        "BOOKING_CHILD_MISMATCH",
        "Child identifier does not match the booking record.",
        403
      );
    }

    if (booking.status !== "CHECKED_IN") {
      throw new AdminAuthError(
        "BOOKING_NOT_CHECKED_IN",
        `Emergency pickup requests can only be created while the child is CHECKED_IN (current status: ${booking.status}).`,
        400
      );
    }

    // Expire any stale pending requests on this booking first
    const existingForBooking = await tx
      .select()
      .from(emergencyPickupApprovalRequests)
      .where(eq(emergencyPickupApprovalRequests.bookingId, booking.id));

    for (const prev of existingForBooking) {
      if (
        (prev.status === "PENDING_SECOND_APPROVAL" ||
          prev.status === "APPROVED") &&
        prev.expiresAt.getTime() <= now.getTime()
      ) {
        await tx
          .update(emergencyPickupApprovalRequests)
          .set({ status: "EXPIRED", updatedAt: now })
          .where(eq(emergencyPickupApprovalRequests.id, prev.id));
      }
    }

    const requestFingerprint = computeEmergencyPickupFingerprint({
      bookingId: booking.id,
      childId: booking.childId,
      centerId: booking.centerId,
      pickupPersonName: params.pickupPersonName,
      pickupPersonRelationship: params.pickupPersonRelationship,
      identityDocumentVerified: true,
    });

    const [inserted] = await tx
      .insert(emergencyPickupApprovalRequests)
      .values({
        bookingId: booking.id,
        childId: booking.childId,
        centerId: booking.centerId,
        requestingAdminId: params.admin.id,
        pickupPersonName: params.pickupPersonName.trim(),
        pickupPersonRelationship: params.pickupPersonRelationship.trim(),
        verificationMethod: (params.verificationMethod ?? "GOVERNMENT_ID").trim(),
        identityDocumentVerified: true,
        identityVerificationNotes: params.identityVerificationNotes.trim(),
        reason: params.reason.trim(),
        requestFingerprint,
        status: "PENDING_SECOND_APPROVAL",
        expiresAt,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "EMERGENCY_PICKUP_OVERRIDE_REQUESTED",
        entityType: "EMERGENCY_PICKUP_REQUEST",
        entityId: inserted.id,
        summary: `Requested two-person emergency pickup approval for booking ${booking.bookingReference} (${inserted.pickupPersonName}, ${inserted.pickupPersonRelationship}). Awaiting independent second administrator.`,
        newState: {
          bookingId: booking.id,
          childId: booking.childId,
          centerId: booking.centerId,
          pickupPersonName: inserted.pickupPersonName,
          pickupPersonRelationship: inserted.pickupPersonRelationship,
          status: "PENDING_SECOND_APPROVAL",
          expiresAt: expiresAt.toISOString(),
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return inserted;
  });

  const [enriched] = await enrichEmergencyRequests([createdRow], db, now);
  return enriched!;
}

/**
 * Lists emergency pickup requests for a specific booking or across centres.
 */
export async function listEmergencyPickupRequests(params?: {
  bookingId?: string;
  centerId?: string;
  status?: string;
  limit?: number;
  now?: Date;
}): Promise<SanitizedEmergencyPickupRequest[]> {
  const now = params?.now ?? new Date();
  const rows = await db
    .select()
    .from(emergencyPickupApprovalRequests)
    .orderBy(desc(emergencyPickupApprovalRequests.createdAt));

  const filtered = rows.filter((r) => {
    if (params?.bookingId && r.bookingId !== params.bookingId) return false;
    if (params?.centerId && r.centerId !== params.centerId) return false;
    if (params?.status) {
      const effective =
        (r.status === "PENDING_SECOND_APPROVAL" || r.status === "APPROVED") &&
        r.expiresAt.getTime() <= now.getTime()
          ? "EXPIRED"
          : r.status;
      if (effective !== params.status) return false;
    }
    return true;
  });

  const limited = filtered.slice(0, Math.min(200, params?.limit ?? 50));
  return enrichEmergencyRequests(limited, db, now);
}

export async function getEmergencyPickupRequestById(
  requestId: string,
  now = new Date()
): Promise<SanitizedEmergencyPickupRequest> {
  const [row] = await db
    .select()
    .from(emergencyPickupApprovalRequests)
    .where(eq(emergencyPickupApprovalRequests.id, requestId))
    .limit(1);

  if (!row) {
    throw new AdminAuthError(
      "EMERGENCY_PICKUP_REQUEST_NOT_FOUND",
      "Emergency pickup request not found.",
      404
    );
  }

  const [enriched] = await enrichEmergencyRequests([row], db, now);
  return enriched!;
}

async function verifyActiveApprovedSecondAdminInsideTx(
  tx: DbClientOrTx,
  adminUserId: string
): Promise<{
  user: typeof users.$inferSelect;
  effectivePermissions: string[];
}> {
  const [userRows, profileRows, roleRows] = await Promise.all([
    tx.select().from(users).where(eq(users.id, adminUserId)).limit(1),
    tx
      .select()
      .from(adminProfiles)
      .where(eq(adminProfiles.userId, adminUserId))
      .limit(1),
    tx
      .select()
      .from(userRoles)
      .where(and(eq(userRoles.userId, adminUserId), eq(userRoles.isActive, true))),
  ]);

  const user = userRows[0];
  const profile = profileRows[0];
  if (!user || user.status !== "ACTIVE" || !profile || !profile.isApproved) {
    throw new AdminAuthError(
      "SECOND_APPROVER_INELIGIBLE",
      "Second approver must have an active, approved administrator account.",
      403
    );
  }

  const resolvedRole: AdminRole | null = roleRows.some(
    (r) => r.role === "SUPER_ADMIN"
  )
    ? "SUPER_ADMIN"
    : roleRows.some((r) => r.role === "ADMIN")
      ? "ADMIN"
      : user.role === "SUPER_ADMIN" || user.role === "ADMIN"
        ? (user.role as AdminRole)
        : null;

  if (!resolvedRole) {
    throw new AdminAuthError(
      "SECOND_APPROVER_ROLE_INVALID",
      "Second approver does not hold an active administrator role.",
      403
    );
  }

  const effectivePermissions = resolveEffectiveAdminPermissions(
    resolvedRole,
    profile.permissions ?? []
  );

  if (!effectivePermissions.includes("attendance:approve_emergency_pickup")) {
    throw new AdminAuthError(
      "EMERGENCY_PICKUP_APPROVAL_FORBIDDEN",
      "Independent emergency pickup approval requires explicit 'attendance:approve_emergency_pickup' permission.",
      403
    );
  }

  return { user, effectivePermissions };
}

/**
 * Stage B — Independent Second Administrator Reviews (Approve or Reject).
 *
 * Security invariants:
 * 1. Second administrator identity is derived STRICTLY from `params.secondAdmin`
 *    (their own authenticated session). Never accepted from a request body field!
 * 2. Second administrator MUST hold `attendance:approve_emergency_pickup` (re-verified
 *    live against DB `users`, `user_roles`, and `admin_profiles` inside the TX).
 * 3. `secondAdmin.id` MUST differ from `requestingAdminId` (anti-self-approval).
 * 4. Request must be `PENDING_SECOND_APPROVAL`, unexpired, and booking must still be `CHECKED_IN`.
 * 5. Supports optional fresh step-up OTP verification (`stepUpOtp`) against `admin_otp_challenges`.
 */
export async function reviewEmergencyPickupRequest(params: {
  requestId: string;
  decision: "APPROVED" | "REJECTED";
  reviewNotes: string;
  stepUpOtp?: string;
  now?: Date;
  secondAdmin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}): Promise<SanitizedEmergencyPickupRequest> {
  if (!hasAdminPermission(params.secondAdmin, "attendance:approve_emergency_pickup")) {
    throw new AdminAuthError(
      "EMERGENCY_PICKUP_APPROVAL_FORBIDDEN",
      "Approving or rejecting emergency pickup requests requires explicit 'attendance:approve_emergency_pickup' permission.",
      403
    );
  }

  if (params.reviewNotes.trim().length < 5) {
    throw new AdminAuthError(
      "INSUFFICIENT_REVIEW_NOTES",
      "Review notes of at least 5 characters are required for emergency pickup decisions.",
      400
    );
  }

  const now = params.now ?? new Date();

  const txOutcome = await db.transaction(async (tx) => {
    const [reqRow] = await lockRowForUpdate(
      tx
        .select()
        .from(emergencyPickupApprovalRequests)
        .where(eq(emergencyPickupApprovalRequests.id, params.requestId))
        .limit(1)
    );

    if (!reqRow) {
      return {
        ok: false as const,
        error: new AdminAuthError(
          "EMERGENCY_PICKUP_REQUEST_NOT_FOUND",
          "Emergency pickup request not found.",
          404
        ),
      };
    }

    if (reqRow.requestingAdminId === params.secondAdmin.id) {
      await recordAdminAuditLog(
        {
          adminUserId: params.secondAdmin.id,
          adminEmail: params.secondAdmin.email,
          action: "EMERGENCY_PICKUP_SELF_APPROVAL_DENIED",
          entityType: "EMERGENCY_PICKUP_REQUEST",
          entityId: reqRow.id,
          summary: `Blocked self-approval attempt on emergency pickup request ${reqRow.id} by requesting administrator ${params.secondAdmin.email}.`,
          outcome: "DENIED",
          ipAddress: params.ipAddress,
          userAgent: params.userAgent,
        },
        tx
      );
      return {
        ok: false as const,
        error: new AdminAuthError(
          "EMERGENCY_PICKUP_SELF_APPROVAL_FORBIDDEN",
          "Requesting administrator cannot approve or review their own emergency pickup request.",
          403
        ),
      };
    }

    // Re-verify live DB account status & explicit permission for the second admin
    await verifyActiveApprovedSecondAdminInsideTx(tx, params.secondAdmin.id);

    if (reqRow.status !== "PENDING_SECOND_APPROVAL") {
      return {
        ok: false as const,
        error: new AdminAuthError(
          "EMERGENCY_PICKUP_ALREADY_REVIEWED",
          `Emergency pickup request cannot be reviewed because its status is ${reqRow.status}.`,
          409
        ),
      };
    }

    if (reqRow.expiresAt.getTime() <= now.getTime()) {
      await tx
        .update(emergencyPickupApprovalRequests)
        .set({ status: "EXPIRED", updatedAt: now })
        .where(eq(emergencyPickupApprovalRequests.id, reqRow.id));

      await recordAdminAuditLog(
        {
          adminUserId: params.secondAdmin.id,
          adminEmail: params.secondAdmin.email,
          action: "EMERGENCY_PICKUP_REQUEST_EXPIRED",
          entityType: "EMERGENCY_PICKUP_REQUEST",
          entityId: reqRow.id,
          summary: `Emergency pickup request ${reqRow.id} expired prior to second-administrator review.`,
          outcome: "DENIED",
          ipAddress: params.ipAddress,
          userAgent: params.userAgent,
        },
        tx
      );
      return {
        ok: false as const,
        error: new AdminAuthError(
          "EMERGENCY_PICKUP_REQUEST_EXPIRED",
          "Emergency pickup request has expired. Create a new emergency request if still needed.",
          400
        ),
      };
    }

    const [booking] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, reqRow.bookingId))
      .limit(1);

    if (!booking || booking.status !== "CHECKED_IN") {
      await tx
        .update(emergencyPickupApprovalRequests)
        .set({ status: "CANCELLED", updatedAt: now })
        .where(eq(emergencyPickupApprovalRequests.id, reqRow.id));

      return {
        ok: false as const,
        error: new AdminAuthError(
          "BOOKING_NO_LONGER_CHECKED_IN",
          "Cannot approve emergency pickup: booking is no longer in CHECKED_IN state.",
          409
        ),
      };
    }

    let stepUpVerified = false;
    if (params.stepUpOtp && params.stepUpOtp.trim().length > 0) {
      const challenges = await tx
        .select()
        .from(adminOtpChallenges)
        .where(eq(adminOtpChallenges.userId, params.secondAdmin.id))
        .orderBy(desc(adminOtpChallenges.createdAt))
        .limit(5);

      const activeChallenge = challenges.find(
        (c) =>
          !c.consumedAt &&
          c.expiresAt.getTime() > now.getTime() &&
          c.attempts < c.maxAttempts
      );

      if (
        !activeChallenge ||
        !verifyOtpHash(
          params.secondAdmin.email,
          params.stepUpOtp.trim(),
          activeChallenge.otpHash
        )
      ) {
        return {
          ok: false as const,
          error: new AdminAuthError(
            "INVALID_STEP_UP_OTP",
            "Step-up OTP verification failed for emergency pickup approval.",
            403
          ),
        };
      }

      await tx
        .update(adminOtpChallenges)
        .set({ consumedAt: now })
        .where(eq(adminOtpChallenges.id, activeChallenge.id));
      stepUpVerified = true;
    }

    const nextStatus: EmergencyPickupRequestStatus =
      params.decision === "APPROVED" ? "APPROVED" : "REJECTED";

    const updatedRows = await tx
      .update(emergencyPickupApprovalRequests)
      .set({
        status: nextStatus,
        secondAdminId: params.secondAdmin.id,
        reviewDecision: params.decision,
        reviewNotes: params.reviewNotes.trim(),
        secondAdminStepUpVerified: stepUpVerified,
        reviewedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(emergencyPickupApprovalRequests.id, reqRow.id),
          eq(emergencyPickupApprovalRequests.status, "PENDING_SECOND_APPROVAL"),
          gt(emergencyPickupApprovalRequests.expiresAt, now)
        )
      )
      .returning();

    if (updatedRows.length === 0) {
      return {
        ok: false as const,
        error: new AdminAuthError(
          "EMERGENCY_PICKUP_REVIEW_CONFLICT",
          "Concurrent review or expiration detected for emergency pickup request.",
          409
        ),
      };
    }

    const updated = updatedRows[0]!;

    await recordAdminAuditLog(
      {
        adminUserId: params.secondAdmin.id,
        adminEmail: params.secondAdmin.email,
        action:
          params.decision === "APPROVED"
            ? "EMERGENCY_PICKUP_OVERRIDE_APPROVED"
            : "EMERGENCY_PICKUP_OVERRIDE_REJECTED",
        entityType: "EMERGENCY_PICKUP_REQUEST",
        entityId: updated.id,
        summary: `Independent second administrator ${params.secondAdmin.email} ${params.decision} emergency pickup request ${updated.id} for booking ${booking.bookingReference}.`,
        previousState: { status: "PENDING_SECOND_APPROVAL" },
        newState: {
          status: nextStatus,
          reviewDecision: params.decision,
          secondAdminId: params.secondAdmin.id,
          secondAdminStepUpVerified: stepUpVerified,
          reviewedAt: now.toISOString(),
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return { ok: true as const, updated };
  });

  if (!txOutcome.ok) {
    throw txOutcome.error;
  }

  const [enriched] = await enrichEmergencyRequests([txOutcome.updated], db, now);
  return enriched!;
}

/**
 * Stage C — Atomically validates and consumes an independently approved
 * `emergency_pickup_approval_requests` record inside the checkout transaction.
 *
 * Supplying `secondApproverAdminId` without a valid approved `emergencyRequestId`
 * ALWAYS fails closed with 403.
 */
export async function consumeApprovedEmergencyPickupInsideTx(
  tx: DbClientOrTx,
  params: {
    emergencyRequestId?: string | null;
    bookingId: string;
    bookingReference: string;
    childId: string;
    centerId: string;
    centerName: string;
    parent: { id: string; email: string } | null;
    checkoutTimestamp: Date;
    authorizedGuardianName: string;
    authorizedGuardianRelationship: string;
    identityDocumentVerified?: boolean;
    actingAdmin: AuthenticatedAdmin;
    ipAddress?: string;
    userAgent?: string;
  }
): Promise<{
  emergencyApprovalRequestId: string;
  secondApproverAdminId: string;
  verifiedPersonName: string;
  verifiedRelationship: string;
  overrideReason: string;
  outboxIds: string[];
}> {
  if (!hasAdminPermission(params.actingAdmin, "attendance:override_pickup")) {
    throw new AdminAuthError(
      "EMERGENCY_PICKUP_OVERRIDE_FORBIDDEN",
      "Executing an emergency pickup override requires dedicated 'attendance:override_pickup' permission.",
      403
    );
  }

  if (!params.emergencyRequestId) {
    throw new AdminAuthError(
      "INDEPENDENT_SECOND_APPROVAL_REQUIRED",
      "Emergency child release requires a pre-approved emergencyRequestId reviewed by an independent second administrator. Supplying secondApproverAdminId alone is forbidden.",
      403
    );
  }

  if (params.identityDocumentVerified === false) {
    throw new AdminAuthError(
      "IDENTITY_VERIFICATION_REQUIRED",
      "Physical government photo ID inspection must be confirmed before releasing the child.",
      403
    );
  }

  // Always validate emergency approval expiration against authoritative server wall-clock
  // time so a caller cannot bypass expiration by supplying a backdated `actualTimestamp`.
  const now = new Date();

  const [reqRow] = await lockRowForUpdate(
    tx
      .select()
      .from(emergencyPickupApprovalRequests)
      .where(eq(emergencyPickupApprovalRequests.id, params.emergencyRequestId))
      .limit(1)
  );

  if (!reqRow) {
    throw new AdminAuthError(
      "EMERGENCY_PICKUP_REQUEST_NOT_FOUND",
      "Referenced emergency pickup approval request does not exist.",
      403
    );
  }

  if (reqRow.bookingId !== params.bookingId) {
    throw new AdminAuthError(
      "EMERGENCY_PICKUP_BOOKING_MISMATCH",
      "Emergency pickup approval belongs to a different booking.",
      403
    );
  }

  if (reqRow.childId !== params.childId) {
    throw new AdminAuthError(
      "EMERGENCY_PICKUP_CHILD_MISMATCH",
      "Emergency pickup approval belongs to a different child.",
      403
    );
  }

  if (reqRow.centerId !== params.centerId) {
    throw new AdminAuthError(
      "EMERGENCY_PICKUP_CENTER_MISMATCH",
      "Emergency pickup approval belongs to a different daycare centre.",
      403
    );
  }

  if (reqRow.status === "CONSUMED" || reqRow.consumedAt) {
    throw new AdminAuthError(
      "EMERGENCY_PICKUP_APPROVAL_ALREADY_USED",
      "Emergency pickup approval has already been consumed and cannot be reused.",
      409
    );
  }

  if (reqRow.status === "EXPIRED") {
    throw new AdminAuthError(
      "EMERGENCY_PICKUP_APPROVAL_EXPIRED",
      "Emergency pickup approval has expired. Request a new two-person emergency approval.",
      403
    );
  }

  if (
    reqRow.status !== "APPROVED" ||
    reqRow.reviewDecision !== "APPROVED" ||
    !reqRow.secondAdminId ||
    !reqRow.reviewedAt
  ) {
    throw new AdminAuthError(
      "EMERGENCY_PICKUP_NOT_APPROVED",
      `Emergency pickup request is in status ${reqRow.status} and does not have an active second-administrator approval.`,
      403
    );
  }

  if (reqRow.expiresAt.getTime() <= now.getTime()) {
    throw new AdminAuthError(
      "EMERGENCY_PICKUP_APPROVAL_EXPIRED",
      "Emergency pickup approval has expired. Request a new two-person emergency approval.",
      403
    );
  }

  if (reqRow.secondAdminId === reqRow.requestingAdminId) {
    throw new AdminAuthError(
      "SECOND_PERSON_AUTHORIZATION_REQUIRED",
      "Self-approved emergency pickup requests are invalid.",
      403
    );
  }

  // Re-verify at checkout execution time that the second approver remains active, approved, and authorized
  const { user: secondUser } = await verifyActiveApprovedSecondAdminInsideTx(
    tx,
    reqRow.secondAdminId
  );

  // Verify exact identity & details match the approved request fingerprint
  const currentFingerprint = computeEmergencyPickupFingerprint({
    bookingId: params.bookingId,
    childId: params.childId,
    centerId: params.centerId,
    pickupPersonName: params.authorizedGuardianName,
    pickupPersonRelationship: params.authorizedGuardianRelationship,
    identityDocumentVerified: true,
  });

  if (
    !safeCompareHex(currentFingerprint, reqRow.requestFingerprint) ||
    normalizeField(reqRow.pickupPersonName) !==
      normalizeField(params.authorizedGuardianName) ||
    normalizeField(reqRow.pickupPersonRelationship) !==
      normalizeField(params.authorizedGuardianRelationship) ||
    !reqRow.identityDocumentVerified
  ) {
    throw new AdminAuthError(
      "EMERGENCY_PICKUP_DETAILS_MODIFIED",
      "Checkout blocked: pickup person name, relationship, or context differs from the approved emergency pickup request.",
      403
    );
  }

  const consumed = await tx
    .update(emergencyPickupApprovalRequests)
    .set({
      status: "CONSUMED",
      consumedAt: now,
      consumedByAdminId: params.actingAdmin.id,
      updatedAt: now,
    })
    .where(
      and(
        eq(emergencyPickupApprovalRequests.id, reqRow.id),
        eq(emergencyPickupApprovalRequests.status, "APPROVED"),
        gt(emergencyPickupApprovalRequests.expiresAt, now)
      )
    )
    .returning();

  if (consumed.length === 0) {
    throw new AdminAuthError(
      "EMERGENCY_PICKUP_APPROVAL_ALREADY_USED",
      "Emergency pickup approval could not be consumed (already used or expired concurrently).",
      409
    );
  }

  await recordAdminAuditLog(
    {
      adminUserId: params.actingAdmin.id,
      adminEmail: params.actingAdmin.email,
      action: "EXCEPTIONAL_PICKUP_OVERRIDE_EXECUTED",
      entityType: "BOOKING",
      entityId: params.bookingId,
      summary: `Executed two-person approved emergency child release for booking ${params.bookingReference} using request ${reqRow.id}. Requested by ${reqRow.requestingAdminId}, independently approved by ${secondUser.email}.`,
      previousState: { emergencyRequestStatus: "APPROVED" },
      newState: {
        emergencyApprovalRequestId: reqRow.id,
        emergencyRequestStatus: "CONSUMED",
        bookingId: params.bookingId,
        childId: params.childId,
        centerId: params.centerId,
        requestingAdminId: reqRow.requestingAdminId,
        secondApproverAdminId: secondUser.id,
        secondApproverEmail: secondUser.email,
        overrideReason: reqRow.reason,
      },
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    },
    tx
  );

  const outboxIds: string[] = [];
  const alertId = await enqueueBookingNotification(
    {
      bookingId: params.bookingId,
      recipientUserId: params.parent?.id ?? null,
      recipientEmail: params.parent?.email ?? null,
      audienceRole: "PARENT",
      eventType: "CHECK_OUT_COMPLETED",
      title: `Emergency Two-Person Verified Pickup (${params.bookingReference})`,
      message: `An emergency two-administrator verified child release was completed for booking ${params.bookingReference} at ${params.centerName}.`,
      idempotencyKey: `EMERGENCY_PICKUP_OVERRIDE:${reqRow.id}`,
    },
    tx
  );
  if (alertId) outboxIds.push(alertId);

  return {
    emergencyApprovalRequestId: reqRow.id,
    secondApproverAdminId: secondUser.id,
    verifiedPersonName: reqRow.pickupPersonName,
    verifiedRelationship: reqRow.pickupPersonRelationship,
    overrideReason: reqRow.reason,
    outboxIds,
  };
}
