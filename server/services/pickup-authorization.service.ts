import crypto from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import {
  adminProfiles,
  authorizedPickups,
  centers,
  children,
  users,
} from "../../config/schema";
import type {
  AuthenticatedAdmin,
  PickupAuthorizationStatus,
} from "../../lib/admin/types";
import { getAdminSessionSecretKey } from "../security/crypto";
import { hasAdminPermission } from "../security/permissions";
import { AdminAuthError } from "./admin-auth.service";
import { recordAdminAuditLog } from "./audit.service";
import {
  enqueueBookingNotification,
  flushBookingNotificationOutbox,
} from "./booking-notifications.service";

const GUARDIAN_CHALLENGE_TTL_MS = 15 * 60_000;

function computePickupHmac(purpose: string, scopeId: string, secretValue: string): string {
  let key: Buffer | string;
  try {
    key = getAdminSessionSecretKey();
  } catch (err) {
    if (process.env.NODE_ENV === "test") {
      key = "test-only-pickup-hmac-ephemeral-key-32b!!";
    } else {
      throw err;
    }
  }
  return crypto
    .createHmac("sha256", key)
    .update(`little-steps:pickup:${purpose}:${scopeId}:${secretValue.trim()}`)
    .digest("hex");
}

function safeCompareHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizePersonName(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

function maskPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, "");
  if (digits.length <= 4) return "****";
  return `***-***-${digits.slice(-4)}`;
}

export type GuardianPickupChallengeInterceptor = (payload: {
  pickupId: string;
  childId: string;
  parentEmail: string;
  pickupPersonName: string;
  verificationCode: string;
}) => void | Promise<void>;

let testPickupChallengeInterceptor: GuardianPickupChallengeInterceptor | null =
  null;

export function setPickupChallengeInterceptorForTests(
  fn: GuardianPickupChallengeInterceptor | null
): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Pickup challenge test interceptor is prohibited in production.");
  }
  testPickupChallengeInterceptor = fn;
}

export interface SanitizedAuthorizedPickup {
  id: string;
  childId: string;
  parentId: string;
  centerId: string | null;
  pickupPersonName: string;
  relationship: string;
  maskedContactPhone: string | null;
  verificationMethod: string;
  hasGuardianPin: boolean;
  authorizationStatus: PickupAuthorizationStatus;
  effectiveStatus: PickupAuthorizationStatus;
  authorizationSource: string;
  guardianConfirmedAt: string | null;
  effectiveFrom: string;
  expiresAt: string | null;
  isExpired: boolean;
  revokedAt: string | null;
  revokedReason: string | null;
  createdAt: string;
}

export function serializeAuthorizedPickup(
  row: typeof authorizedPickups.$inferSelect,
  now = new Date()
): SanitizedAuthorizedPickup {
  const isRevoked =
    row.authorizationStatus === "REVOKED" || Boolean(row.revokedAt);
  const isExpired =
    !isRevoked &&
    Boolean(row.expiresAt && row.expiresAt.getTime() <= now.getTime());

  let effectiveStatus = row.authorizationStatus as PickupAuthorizationStatus;
  if (isRevoked) {
    effectiveStatus = "REVOKED";
  } else if (isExpired) {
    effectiveStatus = "EXPIRED";
  }

  return {
    id: row.id,
    childId: row.childId,
    parentId: row.parentId,
    centerId: row.centerId,
    pickupPersonName: row.pickupPersonName,
    relationship: row.relationship,
    maskedContactPhone: maskPhone(row.contactPhone),
    verificationMethod: row.verificationMethod,
    hasGuardianPin: Boolean(row.pinHash),
    authorizationStatus: row.authorizationStatus as PickupAuthorizationStatus,
    effectiveStatus,
    authorizationSource: row.authorizationSource,
    guardianConfirmedAt: row.guardianConfirmedAt?.toISOString() ?? null,
    effectiveFrom: row.effectiveFrom.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    isExpired,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    revokedReason: row.revokedReason,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Lists authorized pickup records for a child without exposing PIN hashes,
 * challenge hashes, or full unmasked contact phone numbers.
 */
export async function listChildAuthorizedPickups(
  params: { childId: string; now?: Date },
  executor: DbClientOrTx = db
): Promise<{
  childId: string;
  registeredParent: { id: string; name: string; status: string } | null;
  pickups: SanitizedAuthorizedPickup[];
}> {
  const now = params.now ?? new Date();
  const [child] = await executor
    .select()
    .from(children)
    .where(eq(children.id, params.childId))
    .limit(1);

  if (!child) {
    throw new AdminAuthError("CHILD_NOT_FOUND", "Child profile not found.", 404);
  }

  const [parentRows, rows] = await Promise.all([
    executor
      .select({ id: users.id, name: users.name, status: users.status })
      .from(users)
      .where(eq(users.id, child.parentId))
      .limit(1),
    executor
      .select()
      .from(authorizedPickups)
      .where(eq(authorizedPickups.childId, child.id))
      .orderBy(desc(authorizedPickups.createdAt)),
  ]);

  return {
    childId: child.id,
    registeredParent: parentRows[0] ?? null,
    pickups: rows.map((r) => serializeAuthorizedPickup(r, now)),
  };
}

/**
 * Registers a pickup person for a child.
 *
 * CRITICAL SAFEGUARD:
 * - An administrator or provider CANNOT unilaterally create an immediately `ACTIVE`
 *   third-party pickup person! Admin-created records always start in `PENDING_GUARDIAN`
 *   and issue a cryptographic 6-digit guardian challenge bound to `child.parentId`.
 * - Only an authenticated parent (`actingParentId === child.parentId`) or subsequent
 *   verified guardian challenge confirmation (`confirmPickupAuthorizationByGuardian`)
 *   can transition a delegate pickup authorization to `ACTIVE`.
 */
export async function createChildPickupAuthorization(params: {
  childId: string;
  centerId?: string | null;
  pickupPersonName: string;
  relationship: string;
  contactPhone?: string | null;
  verificationMethod?: "GOVERNMENT_ID" | "GUARDIAN_PIN" | "AUTHORIZED_PICKUP_LIST";
  guardianPin?: string | null;
  effectiveFrom?: Date;
  expiresAt?: Date | null;
  actingParentId?: string | null;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  const method = params.verificationMethod ?? "GOVERNMENT_ID";
  if (method === "GUARDIAN_PIN" && (!params.guardianPin || params.guardianPin.trim().length < 4)) {
    throw new AdminAuthError(
      "PICKUP_PIN_REQUIRED",
      "A guardian PIN of at least 4 characters is required when verificationMethod is GUARDIAN_PIN.",
      400
    );
  }

  const now = new Date();
  const effectiveFrom = params.effectiveFrom ?? now;
  if (params.expiresAt && params.expiresAt.getTime() <= effectiveFrom.getTime()) {
    throw new AdminAuthError(
      "INVALID_PICKUP_EXPIRATION",
      "Pickup authorization expiresAt must be strictly after effectiveFrom.",
      400
    );
  }

  const txOut = await db.transaction(async (tx) => {
    const [child] = await tx
      .select()
      .from(children)
      .where(eq(children.id, params.childId))
      .limit(1);
    if (!child) {
      throw new AdminAuthError("CHILD_NOT_FOUND", "Child profile not found.", 404);
    }

    const [parent] = await tx
      .select()
      .from(users)
      .where(eq(users.id, child.parentId))
      .limit(1);
    if (!parent || parent.status !== "ACTIVE") {
      throw new AdminAuthError(
        "PARENT_INELIGIBLE",
        "Child's registered parent account is missing or inactive.",
        400
      );
    }

    if (params.actingParentId && params.actingParentId !== child.parentId) {
      throw new AdminAuthError(
        "CROSS_PARENT_ACCESS_DENIED",
        "Cannot register a pickup person for another parent's child.",
        403
      );
    }

    if (params.centerId) {
      const [center] = await tx
        .select({ id: centers.id })
        .from(centers)
        .where(eq(centers.id, params.centerId))
        .limit(1);
      if (!center) {
        throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
      }
    }

    const isDirectAuthenticatedGuardian =
      Boolean(params.actingParentId) && params.actingParentId === child.parentId;

    const pickupId = crypto.randomUUID();
    const rawChallengeCode = isDirectAuthenticatedGuardian
      ? null
      : String(crypto.randomInt(100000, 1000000));

    const guardianChallengeHash = rawChallengeCode
      ? computePickupHmac("challenge", pickupId, rawChallengeCode)
      : null;
    const guardianChallengeExpiresAt = rawChallengeCode
      ? new Date(now.getTime() + GUARDIAN_CHALLENGE_TTL_MS)
      : null;

    const pinHash = params.guardianPin
      ? computePickupHmac("pin", pickupId, params.guardianPin)
      : null;

    const initialStatus: PickupAuthorizationStatus = isDirectAuthenticatedGuardian
      ? "ACTIVE"
      : "PENDING_GUARDIAN";

    const [created] = await tx
      .insert(authorizedPickups)
      .values({
        id: pickupId,
        childId: child.id,
        parentId: parent.id,
        centerId: params.centerId ?? null,
        pickupPersonName: params.pickupPersonName.trim(),
        relationship: params.relationship.trim(),
        contactPhone: params.contactPhone?.trim() ?? null,
        verificationMethod: method,
        pinHash,
        authorizationStatus: initialStatus,
        authorizationSource: isDirectAuthenticatedGuardian
          ? "AUTHENTICATED_GUARDIAN"
          : "GUARDIAN_CHALLENGE_OTP",
        guardianChallengeHash,
        guardianChallengeExpiresAt,
        guardianConfirmedAt: isDirectAuthenticatedGuardian ? now : null,
        effectiveFrom,
        expiresAt: params.expiresAt ?? null,
        createdBy: params.admin.id,
        updatedBy: params.admin.id,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: isDirectAuthenticatedGuardian
          ? "PICKUP_AUTHORIZATION_CREATED_BY_GUARDIAN"
          : "PICKUP_AUTHORIZATION_PENDING_GUARDIAN",
        entityType: "AUTHORIZED_PICKUP",
        entityId: created.id,
        summary: `Registered pickup authorization (${initialStatus}) for ${created.pickupPersonName} (${created.relationship}) on child ${child.firstName.charAt(0)}.`,
        newState: {
          childId: child.id,
          parentId: parent.id,
          centerId: created.centerId,
          relationship: created.relationship,
          verificationMethod: created.verificationMethod,
          authorizationStatus: initialStatus,
          expiresAt: created.expiresAt?.toISOString() ?? null,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return {
      created,
      parentEmail: parent.email,
      rawChallengeCode,
    };
  });

  if (
    txOut.rawChallengeCode &&
    testPickupChallengeInterceptor &&
    process.env.NODE_ENV !== "production"
  ) {
    await testPickupChallengeInterceptor({
      pickupId: txOut.created.id,
      childId: txOut.created.childId,
      parentEmail: txOut.parentEmail,
      pickupPersonName: txOut.created.pickupPersonName,
      verificationCode: txOut.rawChallengeCode,
    });
  }

  return {
    pickup: serializeAuthorizedPickup(txOut.created, now),
    guardianConfirmationRequired:
      txOut.created.authorizationStatus === "PENDING_GUARDIAN",
    challengeExpiresInSeconds: txOut.rawChallengeCode
      ? Math.floor(GUARDIAN_CHALLENGE_TTL_MS / 1000)
      : null,
  };
}

/**
 * Confirms a `PENDING_GUARDIAN` pickup authorization using the cryptographic
 * verification code issued to the child's legitimate parent/guardian.
 */
export async function confirmPickupAuthorizationByGuardian(params: {
  pickupId: string;
  guardianVerificationCode: string;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}): Promise<SanitizedAuthorizedPickup> {
  const now = new Date();

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(authorizedPickups)
      .where(eq(authorizedPickups.id, params.pickupId))
      .limit(1);

    if (!row) {
      throw new AdminAuthError(
        "PICKUP_AUTHORIZATION_NOT_FOUND",
        "Pickup authorization record not found.",
        404
      );
    }

    if (row.authorizationStatus === "REVOKED" || row.revokedAt) {
      throw new AdminAuthError(
        "PICKUP_AUTHORIZATION_REVOKED",
        "Revoked pickup authorization cannot be activated.",
        400
      );
    }

    if (row.authorizationStatus === "ACTIVE") {
      return serializeAuthorizedPickup(row, now);
    }

    if (
      !row.guardianChallengeHash ||
      !row.guardianChallengeExpiresAt ||
      row.guardianChallengeExpiresAt.getTime() <= now.getTime()
    ) {
      throw new AdminAuthError(
        "GUARDIAN_CHALLENGE_EXPIRED",
        "Guardian confirmation code has expired or is missing. Issue a fresh pickup authorization request.",
        400
      );
    }

    const expectedHash = computePickupHmac(
      "challenge",
      row.id,
      params.guardianVerificationCode
    );
    if (!safeCompareHex(expectedHash, row.guardianChallengeHash)) {
      throw new AdminAuthError(
        "INVALID_GUARDIAN_VERIFICATION_CODE",
        "Invalid guardian verification code. Pickup person remains unauthorized.",
        403
      );
    }

    const [updated] = await tx
      .update(authorizedPickups)
      .set({
        authorizationStatus: "ACTIVE",
        guardianConfirmedAt: now,
        guardianChallengeHash: null,
        guardianChallengeExpiresAt: null,
        updatedBy: params.admin.id,
        updatedAt: now,
      })
      .where(eq(authorizedPickups.id, row.id))
      .returning();

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "PICKUP_AUTHORIZATION_CONFIRMED_BY_GUARDIAN",
        entityType: "AUTHORIZED_PICKUP",
        entityId: updated.id,
        summary: `Activated guardian-confirmed pickup authorization for ${updated.pickupPersonName} (${updated.relationship}).`,
        previousState: { authorizationStatus: row.authorizationStatus },
        newState: {
          authorizationStatus: "ACTIVE",
          guardianConfirmedAt: now.toISOString(),
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return serializeAuthorizedPickup(updated, now);
  });
}

/**
 * Immediately revokes an authorized pickup record. Once revoked, any checkout
 * attempt referencing this person or record is rejected with 403.
 */
export async function revokePickupAuthorization(params: {
  pickupId: string;
  reason: string;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}): Promise<SanitizedAuthorizedPickup> {
  const now = new Date();

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(authorizedPickups)
      .where(eq(authorizedPickups.id, params.pickupId))
      .limit(1);

    if (!row) {
      throw new AdminAuthError(
        "PICKUP_AUTHORIZATION_NOT_FOUND",
        "Pickup authorization record not found.",
        404
      );
    }

    if (row.authorizationStatus === "REVOKED" && row.revokedAt) {
      return serializeAuthorizedPickup(row, now);
    }

    const [updated] = await tx
      .update(authorizedPickups)
      .set({
        authorizationStatus: "REVOKED",
        revokedAt: now,
        revokedBy: params.admin.id,
        revokedReason: params.reason.trim(),
        updatedBy: params.admin.id,
        updatedAt: now,
      })
      .where(eq(authorizedPickups.id, row.id))
      .returning();

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "PICKUP_AUTHORIZATION_REVOKED",
        entityType: "AUTHORIZED_PICKUP",
        entityId: updated.id,
        summary: `Revoked pickup authorization for ${updated.pickupPersonName} (${updated.relationship}). Reason: ${params.reason}`,
        previousState: { authorizationStatus: row.authorizationStatus },
        newState: {
          authorizationStatus: "REVOKED",
          revokedAt: now.toISOString(),
          revokedReason: params.reason.trim(),
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return serializeAuthorizedPickup(updated, now);
  });
}

export interface VerifiedCheckoutPickupDecision {
  authorizedPickupId: string | null;
  verifiedPersonName: string;
  verifiedRelationship: string;
  verificationMethod:
    | "GOVERNMENT_ID"
    | "GUARDIAN_PIN"
    | "AUTHORIZED_PICKUP_LIST"
    | "ADMIN_VERIFIED_OVERRIDE";
  authorizationBasis:
    | "REGISTERED_PARENT"
    | "PRE_AUTHORIZED_DELEGATE"
    | "EMERGENCY_DUAL_ADMIN_OVERRIDE";
  overrideApprovedBy: string | null;
  overrideReason: string | null;
  outboxIds: string[];
}

/**
 * Authoritative Checkout Pickup Verification Engine (Section 5).
 *
 * Enforces:
 * 1. Client-supplied `pickupVerified: true` is NEVER sufficient by itself!
 * 2. Matches pickup person against either:
 *    a) Active registered parent (`users.id === booking.parentId`, provided no REVOKED block exists), OR
 *    b) An `ACTIVE`, non-revoked, non-expired `authorized_pickups` record scoped to `booking.childId`
 *       (and `booking.centerId` if centre-scoped), verifying HMAC `guardianPin` if configured, OR
 *    c) Controlled emergency dual-admin override requiring `attendance:override_pickup` permission,
 *       a distinct active approved `secondApproverAdminId !== actingAdmin.id`, `identityDocumentVerified: true`,
 *       `identityVerificationNotes`, and a >=15-char `emergencyOverrideReason`.
 */
export async function verifyCheckoutPickupInsideTx(
  tx: DbClientOrTx,
  params: {
    bookingId: string;
    bookingReference: string;
    childId: string;
    parentId: string;
    centerId: string;
    centerName: string;
    checkoutTimestamp: Date;
    authorizedPickupId?: string | null;
    authorizedGuardianName: string;
    authorizedGuardianRelationship: string;
    pickupVerificationMethod:
      | "GOVERNMENT_ID"
      | "GUARDIAN_PIN"
      | "AUTHORIZED_PICKUP_LIST"
      | "ADMIN_VERIFIED_OVERRIDE";
    pickupVerified: boolean;
    guardianPin?: string | null;
    emergencyOverride?: {
      reason: string;
      secondApproverAdminId: string;
      identityDocumentVerified: boolean;
      identityVerificationNotes: string;
    } | null;
    admin: AuthenticatedAdmin;
    ipAddress?: string;
    userAgent?: string;
  }
): Promise<VerifiedCheckoutPickupDecision> {
  if (!params.pickupVerified) {
    throw new AdminAuthError(
      "UNAUTHORIZED_PICKUP",
      "Checkout blocked: physical identity and pickup authorization must be explicitly verified before releasing a child.",
      403
    );
  }

  const [parentRows, childPickupRows] = await Promise.all([
    tx
      .select()
      .from(users)
      .where(eq(users.id, params.parentId))
      .limit(1),
    tx
      .select()
      .from(authorizedPickups)
      .where(eq(authorizedPickups.childId, params.childId)),
  ]);

  const parent = parentRows[0];
  const candidateNameNorm = normalizePersonName(params.authorizedGuardianName);
  const now = params.checkoutTimestamp;

  // Path C: Controlled Emergency Dual-Admin Override
  if (params.pickupVerificationMethod === "ADMIN_VERIFIED_OVERRIDE") {
    if (!hasAdminPermission(params.admin, "attendance:override_pickup")) {
      throw new AdminAuthError(
        "EMERGENCY_PICKUP_OVERRIDE_FORBIDDEN",
        "Emergency administrative pickup override requires dedicated 'attendance:override_pickup' permission.",
        403
      );
    }

    const ov = params.emergencyOverride;
    if (
      !ov ||
      !ov.identityDocumentVerified ||
      ov.reason.trim().length < 15 ||
      ov.identityVerificationNotes.trim().length < 5 ||
      !ov.secondApproverAdminId
    ) {
      throw new AdminAuthError(
        "EMERGENCY_PICKUP_OVERRIDE_INCOMPLETE",
        "Emergency pickup override requires secondApproverAdminId, identityDocumentVerified=true, identityVerificationNotes, and a detailed reason (>=15 chars). Ordinary pickupVerified=true cannot bypass guardian authorization.",
        403
      );
    }

    if (ov.secondApproverAdminId === params.admin.id) {
      throw new AdminAuthError(
        "SECOND_PERSON_AUTHORIZATION_REQUIRED",
        "Emergency pickup override requires independent second-person authorization from a different administrator.",
        403
      );
    }

    const [secondUserRows, secondProfileRows] = await Promise.all([
      tx
        .select()
        .from(users)
        .where(eq(users.id, ov.secondApproverAdminId))
        .limit(1),
      tx
        .select()
        .from(adminProfiles)
        .where(eq(adminProfiles.userId, ov.secondApproverAdminId))
        .limit(1),
    ]);

    const secondUser = secondUserRows[0];
    const secondProfile = secondProfileRows[0];
    if (
      !secondUser ||
      secondUser.status !== "ACTIVE" ||
      (secondUser.role !== "ADMIN" && secondUser.role !== "SUPER_ADMIN") ||
      !secondProfile?.isApproved
    ) {
      throw new AdminAuthError(
        "INVALID_SECOND_APPROVER",
        "Second approver for emergency pickup override must be an active, approved administrator.",
        403
      );
    }

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "EXCEPTIONAL_PICKUP_OVERRIDE_EXECUTED",
        entityType: "BOOKING",
        entityId: params.bookingId,
        summary: `Executed dual-admin emergency child release override for booking ${params.bookingReference} to ${params.authorizedGuardianName.trim()} (${params.authorizedGuardianRelationship.trim()}). Second approver: ${secondUser.email}`,
        newState: {
          bookingId: params.bookingId,
          childId: params.childId,
          centerId: params.centerId,
          secondApproverAdminId: secondUser.id,
          secondApproverEmail: secondUser.email,
          identityDocumentVerified: true,
          identityVerificationNotes: ov.identityVerificationNotes.trim(),
          overrideReason: ov.reason.trim(),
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
        recipientUserId: parent?.id ?? null,
        recipientEmail: parent?.email ?? null,
        audienceRole: "PARENT",
        eventType: "CHECK_OUT_COMPLETED",
        title: `Emergency Verified Pickup Override (${params.bookingReference})`,
        message: `An emergency dual-administrator verified release was recorded for booking ${params.bookingReference} at ${params.centerName}.`,
        idempotencyKey: `EMERGENCY_PICKUP_OVERRIDE:${params.bookingId}`,
      },
      tx
    );
    if (alertId) outboxIds.push(alertId);

    return {
      authorizedPickupId: null,
      verifiedPersonName: params.authorizedGuardianName.trim(),
      verifiedRelationship: params.authorizedGuardianRelationship.trim(),
      verificationMethod: "ADMIN_VERIFIED_OVERRIDE",
      authorizationBasis: "EMERGENCY_DUAL_ADMIN_OVERRIDE",
      overrideApprovedBy: secondUser.id,
      overrideReason: ov.reason.trim(),
      outboxIds,
    };
  }

  // Check if an explicit `authorizedPickupId` was supplied
  if (params.authorizedPickupId) {
    // Also verify whether the pickup ID belongs to a DIFFERENT child so we return an explicit wrong-child 403
    const [exactRow] = await tx
      .select()
      .from(authorizedPickups)
      .where(eq(authorizedPickups.id, params.authorizedPickupId))
      .limit(1);

    if (!exactRow) {
      throw new AdminAuthError(
        "UNAUTHORIZED_PICKUP",
        "Specified authorized pickup record does not exist.",
        403
      );
    }

    if (exactRow.childId !== params.childId) {
      throw new AdminAuthError(
        "PICKUP_CHILD_MISMATCH",
        "Checkout blocked: pickup authorization record belongs to a different child.",
        403
      );
    }

    if (exactRow.centerId && exactRow.centerId !== params.centerId) {
      throw new AdminAuthError(
        "PICKUP_CENTER_MISMATCH",
        "Checkout blocked: pickup authorization is restricted to a different daycare centre.",
        403
      );
    }

    if (exactRow.authorizationStatus === "REVOKED" || exactRow.revokedAt) {
      throw new AdminAuthError(
        "PICKUP_AUTHORIZATION_REVOKED",
        `Checkout blocked: pickup authorization for ${exactRow.pickupPersonName} has been revoked.`,
        403
      );
    }

    if (exactRow.authorizationStatus !== "ACTIVE") {
      throw new AdminAuthError(
        "PICKUP_AUTHORIZATION_INACTIVE",
        `Checkout blocked: pickup authorization for ${exactRow.pickupPersonName} is ${exactRow.authorizationStatus} (awaiting legitimate guardian confirmation).`,
        403
      );
    }

    if (exactRow.effectiveFrom.getTime() > now.getTime()) {
      throw new AdminAuthError(
        "PICKUP_AUTHORIZATION_NOT_YET_EFFECTIVE",
        "Checkout blocked: pickup authorization is not yet effective at the checkout time.",
        403
      );
    }

    if (exactRow.expiresAt && exactRow.expiresAt.getTime() <= now.getTime()) {
      throw new AdminAuthError(
        "PICKUP_AUTHORIZATION_EXPIRED",
        `Checkout blocked: pickup authorization for ${exactRow.pickupPersonName} expired at ${exactRow.expiresAt.toISOString()}.`,
        403
      );
    }

    if (
      normalizePersonName(exactRow.pickupPersonName) !== candidateNameNorm
    ) {
      throw new AdminAuthError(
        "PICKUP_PERSON_MISMATCH",
        "Checkout blocked: presented pickup person name does not match the selected authorized pickup record.",
        403
      );
    }

    if (exactRow.pinHash) {
      if (!params.guardianPin) {
        throw new AdminAuthError(
          "PICKUP_PIN_REQUIRED",
          "Checkout blocked: this authorized pickup record requires guardian PIN verification.",
          403
        );
      }
      const computedPin = computePickupHmac("pin", exactRow.id, params.guardianPin);
      if (!safeCompareHex(computedPin, exactRow.pinHash)) {
        throw new AdminAuthError(
          "INVALID_PICKUP_PIN",
          "Checkout blocked: incorrect guardian pickup PIN.",
          403
        );
      }
    }

    return {
      authorizedPickupId: exactRow.id,
      verifiedPersonName: exactRow.pickupPersonName,
      verifiedRelationship: exactRow.relationship,
      verificationMethod: params.pickupVerificationMethod,
      authorizationBasis: "PRE_AUTHORIZED_DELEGATE",
      overrideApprovedBy: null,
      overrideReason: null,
      outboxIds: [],
    };
  }

  // Check if any pickup record for this child with matching name was REVOKED (blocks even same-name attempts!)
  const matchingByName = childPickupRows.filter(
    (r) => normalizePersonName(r.pickupPersonName) === candidateNameNorm
  );
  const revokedMatch = matchingByName.find(
    (r) => r.authorizationStatus === "REVOKED" || Boolean(r.revokedAt)
  );
  const activeMatch = matchingByName.find(
    (r) =>
      r.authorizationStatus === "ACTIVE" &&
      !r.revokedAt &&
      (!r.centerId || r.centerId === params.centerId) &&
      r.effectiveFrom.getTime() <= now.getTime() &&
      (!r.expiresAt || r.expiresAt.getTime() > now.getTime())
  );

  if (activeMatch) {
    if (activeMatch.pinHash) {
      if (!params.guardianPin) {
        throw new AdminAuthError(
          "PICKUP_PIN_REQUIRED",
          "Checkout blocked: this authorized pickup person requires guardian PIN verification.",
          403
        );
      }
      const computedPin = computePickupHmac(
        "pin",
        activeMatch.id,
        params.guardianPin
      );
      if (!safeCompareHex(computedPin, activeMatch.pinHash)) {
        throw new AdminAuthError(
          "INVALID_PICKUP_PIN",
          "Checkout blocked: incorrect guardian pickup PIN.",
          403
        );
      }
    }

    return {
      authorizedPickupId: activeMatch.id,
      verifiedPersonName: activeMatch.pickupPersonName,
      verifiedRelationship: activeMatch.relationship,
      verificationMethod: params.pickupVerificationMethod,
      authorizationBasis: "PRE_AUTHORIZED_DELEGATE",
      overrideApprovedBy: null,
      overrideReason: null,
      outboxIds: [],
    };
  }

  if (revokedMatch) {
    throw new AdminAuthError(
      "PICKUP_AUTHORIZATION_REVOKED",
      `Checkout blocked: pickup authorization for "${params.authorizedGuardianName.trim()}" has been revoked.`,
      403
    );
  }

  const expiredMatch = matchingByName.find(
    (r) =>
      r.authorizationStatus === "EXPIRED" ||
      Boolean(r.expiresAt && r.expiresAt.getTime() <= now.getTime())
  );
  if (expiredMatch) {
    throw new AdminAuthError(
      "PICKUP_AUTHORIZATION_EXPIRED",
      `Checkout blocked: pickup authorization for "${params.authorizedGuardianName.trim()}" has expired.`,
      403
    );
  }

  const pendingMatch = matchingByName.find(
    (r) => r.authorizationStatus === "PENDING_GUARDIAN"
  );
  if (pendingMatch) {
    throw new AdminAuthError(
      "PICKUP_AUTHORIZATION_INACTIVE",
      `Checkout blocked: pickup authorization for "${params.authorizedGuardianName.trim()}" has not been confirmed by the child's guardian.`,
      403
    );
  }

  // Path A: Registered active parent of the child (`users.id === params.parentId`)
  // Note: `AUTHORIZED_PICKUP_LIST` requires an explicit `authorized_pickups` record;
  // registered parent pickup uses `GOVERNMENT_ID` or `GUARDIAN_PIN`.
  if (
    parent &&
    parent.status === "ACTIVE" &&
    params.pickupVerificationMethod !== "AUTHORIZED_PICKUP_LIST" &&
    normalizePersonName(parent.name) === candidateNameNorm
  ) {
    return {
      authorizedPickupId: null,
      verifiedPersonName: parent.name,
      verifiedRelationship: params.authorizedGuardianRelationship.trim(),
      verificationMethod: params.pickupVerificationMethod,
      authorizationBasis: "REGISTERED_PARENT",
      overrideApprovedBy: null,
      overrideReason: null,
      outboxIds: [],
    };
  }

  // Reject any unrecognized person even when client sent `pickupVerified: true`!
  await flushBookingNotificationOutbox([]);
  throw new AdminAuthError(
    "UNAUTHORIZED_PICKUP",
    `Checkout blocked: "${params.authorizedGuardianName.trim()}" is not the child's active registered parent and has no active, guardian-confirmed pickup authorization for this child.`,
    403
  );
}
