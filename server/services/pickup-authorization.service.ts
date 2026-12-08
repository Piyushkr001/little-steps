import crypto from "node:crypto";
import { and, desc, eq, lt, sql } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import {
  authorizedPickups,
  centers,
  children,
  guardianVerificationOutbox,
  users,
} from "../../config/schema";
import type {
  AuthenticatedAdmin,
  GuardianOtpDeliveryStatus,
  PickupAuthorizationStatus,
} from "../../lib/admin/types";
import {
  PublicAppOriginError,
  resolvePublicAppOrigin,
} from "../config/runtime-config";
import {
  buildGuardianPickupVerificationEmailContent,
  GuardianMailDeliveryError,
  sendGuardianPickupVerificationEmail,
} from "../mail/guardian-verification.mail";
import { checkRateLimit } from "../middleware/rate-limit";

import {
  generateNumericOtp,
  getAdminSessionSecretKey,
  getOtpHmacSecretKey,
} from "../security/crypto";

import {
  assertAdminOperationActor,
  type OperationalCaller,
} from "../security/operation-actor";
import { AdminAuthError } from "./admin-auth.service";
import { recordAdminAuditLog } from "./audit.service";
import { flushBookingNotificationOutbox } from "./booking-notifications.service";
import { consumeApprovedEmergencyPickupInsideTx } from "./emergency-pickup.service";

export const GUARDIAN_CHALLENGE_TTL_MS = 15 * 60_000;
export const GUARDIAN_CHALLENGE_MAX_ATTEMPTS = 5;
export const GUARDIAN_CHALLENGE_RESEND_COOLDOWN_MS = 60_000;
const GUARDIAN_RESEND_LINK_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

function resolvePickupSecretKey(domain: "otp" | "session"): Buffer | string {
  try {
    return domain === "otp" ? getOtpHmacSecretKey() : getAdminSessionSecretKey();
  } catch (err) {
    if (process.env.NODE_ENV === "test") {
      return domain === "otp"
        ? "test-only-guardian-otp-hmac-key-32bytes!!"
        : "test-only-pickup-hmac-ephemeral-key-32b!!";
    }
    throw err;
  }
}

function computePickupHmac(
  purpose: string,
  scopeId: string,
  secretValue: string
): string {
  const key = resolvePickupSecretKey(purpose.startsWith("challenge") ? "otp" : "session");
  return crypto
    .createHmac("sha256", key)
    .update(`little-steps:pickup:${purpose}:${scopeId}:${secretValue.trim()}`)
    .digest("hex");
}

function computeVersionedChallengeHash(
  pickupId: string,
  challengeVersion: number,
  otpCode: string
): string {
  return computePickupHmac(
    "challenge-v2",
    `${pickupId}:v${challengeVersion}`,
    otpCode
  );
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

function computePickupPersonBindingFingerprint(
  pickupPersonName: string,
  relationship: string
): string {
  return crypto
    .createHash("sha256")
    .update(
      `${normalizePersonName(pickupPersonName)}|${normalizePersonName(relationship)}`
    )
    .digest("hex");
}

function maskPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, "");
  if (digits.length <= 4) return "****";
  return `***-***-${digits.slice(-4)}`;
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

export interface GuardianPickupConfirmationTokenClaims {
  purpose: "GUARDIAN_PICKUP_CONFIRM_V1";
  pickupId: string;
  guardianUserId: string;
  childId: string;
  pickupPersonFingerprint: string;
  challengeVersion: number;
  iat: number;
  exp: number;
}

/**
 * Creates an HMAC-SHA256 signed, purpose-bound guardian confirmation token.
 * Contains ONLY binding claims (never the 6-digit OTP). Delivered exclusively
 * inside the email sent to the child's verified guardian address.
 */
export function createGuardianPickupConfirmationToken(params: {
  pickupId: string;
  guardianUserId: string;
  childId: string;
  pickupPersonName: string;
  relationship: string;
  challengeVersion: number;
  issuedAt: Date;
  expiresAt: Date;
}): string {
  const claims: GuardianPickupConfirmationTokenClaims = {
    purpose: "GUARDIAN_PICKUP_CONFIRM_V1",
    pickupId: params.pickupId,
    guardianUserId: params.guardianUserId,
    childId: params.childId,
    pickupPersonFingerprint: computePickupPersonBindingFingerprint(
      params.pickupPersonName,
      params.relationship
    ),
    challengeVersion: params.challengeVersion,
    iat: params.issuedAt.getTime(),
    exp: params.expiresAt.getTime(),
  };

  const encodedPayload = Buffer.from(JSON.stringify(claims), "utf8").toString(
    "base64url"
  );
  const sig = crypto
    .createHmac("sha256", resolvePickupSecretKey("otp"))
    .update(`guardian-confirm-token-v1.${encodedPayload}`)
    .digest("hex");

  return `${encodedPayload}.${sig}`;
}

export function verifyGuardianPickupConfirmationToken(
  token: string,
  options?: { allowExpiredChallengeWindow?: boolean; now?: Date }
): GuardianPickupConfirmationTokenClaims | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.trim().split(".");
  if (parts.length !== 2) return null;

  const [encodedPayload, providedSig] = parts;
  if (!encodedPayload || !providedSig || !/^[0-9a-f]{64}$/i.test(providedSig)) {
    return null;
  }

  const expectedSig = crypto
    .createHmac("sha256", resolvePickupSecretKey("otp"))
    .update(`guardian-confirm-token-v1.${encodedPayload}`)
    .digest("hex");

  if (!safeCompareHex(expectedSig, providedSig.toLowerCase())) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8")
    ) as Partial<GuardianPickupConfirmationTokenClaims>;

    if (
      parsed.purpose !== "GUARDIAN_PICKUP_CONFIRM_V1" ||
      typeof parsed.pickupId !== "string" ||
      typeof parsed.guardianUserId !== "string" ||
      typeof parsed.childId !== "string" ||
      typeof parsed.pickupPersonFingerprint !== "string" ||
      typeof parsed.challengeVersion !== "number" ||
      typeof parsed.iat !== "number" ||
      typeof parsed.exp !== "number"
    ) {
      return null;
    }

    const nowMs = (options?.now ?? new Date()).getTime();
    if (options?.allowExpiredChallengeWindow) {
      if (nowMs - parsed.iat > GUARDIAN_RESEND_LINK_MAX_AGE_MS) {
        return null;
      }
    } else if (parsed.exp <= nowMs) {
      return null;
    }

    return parsed as GuardianPickupConfirmationTokenClaims;
  } catch {
    return null;
  }
}

export type GuardianPickupChallengeInterceptor = (payload: {
  pickupId: string;
  childId: string;
  parentEmail: string;
  pickupPersonName: string;
  verificationCode: string;
  confirmationToken: string;
  confirmationUrl: string;
  challengeVersion: number;
}) => void | Promise<void>;

let testPickupChallengeInterceptor: GuardianPickupChallengeInterceptor | null =
  null;

export function setPickupChallengeInterceptorForTests(
  fn: GuardianPickupChallengeInterceptor | null
): void {
  if (process.env.NODE_ENV === "production" && fn !== null) {
    throw new Error(
      "SECURITY_VIOLATION: Pickup challenge test interceptor is prohibited in production."
    );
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
  challengeVersion: number;
  guardianOtpDeliveryStatus: GuardianOtpDeliveryStatus;
  guardianOtpDeliveryError: string | null;
  challengeExpiresAt: string | null;
  isChallengeExpired: boolean;
  challengeAttempts: number;
  challengeMaxAttempts: number;
  isChallengeLocked: boolean;
  resendAvailableAt: string | null;
  canResendChallenge: boolean;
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

  const challengeAttempts = row.guardianChallengeAttempts ?? 0;
  const challengeMaxAttempts =
    row.guardianChallengeMaxAttempts ?? GUARDIAN_CHALLENGE_MAX_ATTEMPTS;
  const isChallengeLocked =
    Boolean(row.guardianChallengeLockedAt) ||
    challengeAttempts >= challengeMaxAttempts;
  const isChallengeExpired =
    effectiveStatus === "PENDING_GUARDIAN" &&
    Boolean(
      row.guardianChallengeExpiresAt &&
        row.guardianChallengeExpiresAt.getTime() <= now.getTime()
    );

  const resendAvailableAtDate = row.guardianChallengeLastSentAt
    ? new Date(
        row.guardianChallengeLastSentAt.getTime() +
          GUARDIAN_CHALLENGE_RESEND_COOLDOWN_MS
      )
    : null;
  const cooldownActive = Boolean(
    resendAvailableAtDate && resendAvailableAtDate.getTime() > now.getTime()
  );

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
    challengeVersion: row.challengeVersion ?? 1,
    guardianOtpDeliveryStatus:
      (row.guardianOtpDeliveryStatus as GuardianOtpDeliveryStatus) ?? "NONE",
    guardianOtpDeliveryError: row.guardianOtpDeliveryError ?? null,
    challengeExpiresAt: row.guardianChallengeExpiresAt?.toISOString() ?? null,
    isChallengeExpired,
    challengeAttempts,
    challengeMaxAttempts,
    isChallengeLocked,
    resendAvailableAt: resendAvailableAtDate?.toISOString() ?? null,
    canResendChallenge:
      effectiveStatus === "PENDING_GUARDIAN" && !cooldownActive,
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
 * challenge hashes, confirmation tokens, or unmasked phone numbers.
 */
export async function listChildAuthorizedPickups(
  params: { childId: string; now?: Date },
  executor: DbClientOrTx = db
): Promise<{
  childId: string;
  registeredParent: {
    id: string;
    name: string;
    status: string;
    emailVerified: boolean;
  } | null;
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
      .select({
        id: users.id,
        name: users.name,
        status: users.status,
        emailVerified: users.emailVerified,
      })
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

async function enforceGuardianChallengeRateLimits(params: {
  parentId: string;
  childId: string;
  ipAddress?: string;
}): Promise<void> {
  const checks = [
    checkRateLimit(`guardian-otp-issue:guardian:${params.parentId}`, 8, 15 * 60_000),
    checkRateLimit(`guardian-otp-issue:child:${params.childId}`, 6, 15 * 60_000),
  ];
  if (params.ipAddress) {
    checks.push(
      checkRateLimit(`guardian-otp-issue:ip:${params.ipAddress}`, 15, 15 * 60_000)
    );
  }

  const results = await Promise.all(checks);
  if (results.some((r) => !r.allowed)) {
    throw new AdminAuthError(
      "GUARDIAN_OTP_RATE_LIMITED",
      "Too many guardian verification code requests. Please wait before requesting another code.",
      429
    );
  }
}

async function dispatchGuardianChallengeEmailPostCommit(params: {
  pickup: typeof authorizedPickups.$inferSelect;
  outboxId: string;
  parent: { id: string; name: string; email: string };
  childFirstName: string;
  centerName: string | null;
  rawOtpCode: string;
  confirmationToken: string;
  actorUserId?: string | null;
  actorEmail: string;
  ipAddress?: string;
  userAgent?: string;
}): Promise<{
  updatedPickup: typeof authorizedPickups.$inferSelect;
  otpDispatched: boolean;
  deliveryStatus: GuardianOtpDeliveryStatus;
  deliveryMessage: string;
}> {
  const childDisplayInitial = params.childFirstName
    ? `${params.childFirstName.charAt(0).toUpperCase()}.`
    : "Child";

  try {
    // Strictly resolve trusted public origin BEFORE constructing verification link or sending email.
    // In production, missing/HTTP/localhost/malformed origins fail closed without sending an email.
    const appOrigin = resolvePublicAppOrigin();
    const confirmationUrl = `${appOrigin.replace(/\/+$/, "")}/guardian/confirm-pickup?token=${encodeURIComponent(
      params.confirmationToken
    )}`;

    const mailInput = {
      recipientEmail: params.parent.email,
      recipientName: params.parent.name,
      childDisplayInitial,
      centerName: params.centerName,
      pickupPersonName: params.pickup.pickupPersonName,
      pickupPersonRelationship: params.pickup.relationship,
      otpCode: params.rawOtpCode,
      confirmationUrl,
      expiresInMinutes: Math.floor(GUARDIAN_CHALLENGE_TTL_MS / 60_000),
      pickupId: params.pickup.id,
      challengeVersion: params.pickup.challengeVersion,
    };

    // Always validate template escaping & rendering first
    buildGuardianPickupVerificationEmailContent(mailInput);

    // If a real SMTP config or explicit mail test interceptor is present, send via mail service;
    // otherwise in non-production tests that only registered the legacy pickup interceptor, invoke it.
    if (
      process.env.NODE_ENV !== "production" &&
      testPickupChallengeInterceptor &&
      !process.env.SMTP_HOST?.trim()
    ) {
      // Still attempt mail service first in case `setGuardianVerificationMailInterceptorForTests` is active;
      // fall back to `testPickupChallengeInterceptor` only on `GUARDIAN_EMAIL_UNCONFIGURED`.
      try {
        await sendGuardianPickupVerificationEmail(mailInput);
      } catch (innerErr) {
        if (
          innerErr instanceof GuardianMailDeliveryError &&
          innerErr.code === "GUARDIAN_EMAIL_UNCONFIGURED"
        ) {
          // Handled below via testPickupChallengeInterceptor
        } else {
          throw innerErr;
        }
      }
      await testPickupChallengeInterceptor({
        pickupId: params.pickup.id,
        childId: params.pickup.childId,
        parentEmail: params.parent.email,
        pickupPersonName: params.pickup.pickupPersonName,
        verificationCode: params.rawOtpCode,
        confirmationToken: params.confirmationToken,
        confirmationUrl,
        challengeVersion: params.pickup.challengeVersion,
      });
    } else {
      await sendGuardianPickupVerificationEmail(mailInput);
      if (
        process.env.NODE_ENV !== "production" &&
        testPickupChallengeInterceptor
      ) {
        await testPickupChallengeInterceptor({
          pickupId: params.pickup.id,
          childId: params.pickup.childId,
          parentEmail: params.parent.email,
          pickupPersonName: params.pickup.pickupPersonName,
          verificationCode: params.rawOtpCode,
          confirmationToken: params.confirmationToken,
          confirmationUrl,
          challengeVersion: params.pickup.challengeVersion,
        });
      }
    }

    const sentAt = new Date();
    const [updatedPickup] = await db
      .update(authorizedPickups)
      .set({
        guardianOtpDeliveryStatus: "SENT",
        guardianOtpDeliveryError: null,
        guardianChallengeLastSentAt: sentAt,
        updatedAt: sentAt,
      })
      .where(eq(authorizedPickups.id, params.pickup.id))
      .returning();

    await db
      .update(guardianVerificationOutbox)
      .set({
        deliveryStatus: "SENT",
        attempts: 1,
        lastAttemptAt: sentAt,
        sentAt,
        lastError: null,
        updatedAt: sentAt,
      })
      .where(eq(guardianVerificationOutbox.id, params.outboxId));

    return {
      updatedPickup: updatedPickup ?? params.pickup,
      otpDispatched: true,
      deliveryStatus: "SENT",
      deliveryMessage:
        "Verification code sent to the child's verified guardian email. Authorization remains PENDING_GUARDIAN until the guardian confirms.",
    };
  } catch (err) {
    const failedAt = new Date();
    const isOriginConfigErr = err instanceof PublicAppOriginError;
    const genericError = isOriginConfigErr
      ? "Application public URL is not securely configured for guardian verification links."
      : err instanceof GuardianMailDeliveryError
        ? err.message
        : "Guardian verification email could not be delivered right now.";

    const [updatedPickup] = await db
      .update(authorizedPickups)
      .set({
        guardianOtpDeliveryStatus: "FAILED",
        guardianOtpDeliveryError: genericError,
        updatedAt: failedAt,
      })
      .where(eq(authorizedPickups.id, params.pickup.id))
      .returning();

    await db
      .update(guardianVerificationOutbox)
      .set({
        deliveryStatus: "FAILED",
        attempts: 1,
        lastAttemptAt: failedAt,
        lastError: genericError,
        updatedAt: failedAt,
      })
      .where(eq(guardianVerificationOutbox.id, params.outboxId));

    await recordAdminAuditLog({
      adminUserId: params.actorUserId ?? null,
      adminEmail: params.actorEmail,
      action: "GUARDIAN_PICKUP_OTP_DELIVERY_FAILED",
      entityType: "AUTHORIZED_PICKUP",
      entityId: params.pickup.id,
      summary: isOriginConfigErr
        ? `Blocked guardian OTP email dispatch for pickup authorization ${params.pickup.id} (v${params.pickup.challengeVersion}) due to unsafe public URL configuration (${err.code}); delegate remains PENDING_GUARDIAN.`
        : `Guardian OTP email delivery failed for pickup authorization ${params.pickup.id} (v${params.pickup.challengeVersion}); delegate remains PENDING_GUARDIAN.`,
      outcome: "FAILURE",
      newState: {
        authorizationStatus: "PENDING_GUARDIAN",
        guardianOtpDeliveryStatus: "FAILED",
        challengeVersion: params.pickup.challengeVersion,
        ...(isOriginConfigErr ? { configErrorCode: err.code } : {}),
      },
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    });

    return {
      updatedPickup: updatedPickup ?? params.pickup,
      otpDispatched: false,
      deliveryStatus: "FAILED",
      deliveryMessage: isOriginConfigErr
        ? "Pickup authorization saved in PENDING_GUARDIAN state, but the verification email was not sent because the application public URL is misconfigured."
        : "Pickup authorization saved in PENDING_GUARDIAN state, but the verification email could not be delivered. Retry sending when email service is available.",
    };
  }
}

/**
 * Registers a pickup person for a child (Phase 3.2 Hardened).
 *
 * CRITICAL SAFEGUARDS:
 * 1. Never accepts an arbitrary recipient email from admin input; exclusively uses
 *    the child's registered, active, email-verified guardian (`users.id === child.parentId`).
 * 2. If guardian email is unverified (`parent.emailVerified !== true`), leaves record in
 *    `PENDING_GUARDIAN` with `guardianOtpDeliveryStatus = 'BLOCKED_UNVERIFIED_EMAIL'` and
 *    `otpDispatched = false`.
 * 3. Persists pending authorization + `guardian_verification_outbox` record first, commits TX,
 *    and dispatches email post-commit without ever storing or returning plaintext OTPs.
 */
export async function createChildPickupAuthorization(params: {
  childId: string;
  centerId?: string | null;
  pickupPersonName: string;
  relationship: string;
  contactPhone?: string | null;
  verificationMethod?:
    | "GOVERNMENT_ID"
    | "GUARDIAN_PIN"
    | "AUTHORIZED_PICKUP_LIST";
  guardianPin?: string | null;
  effectiveFrom?: Date;
  expiresAt?: Date | null;
  actingParentId?: string | null;
  now?: Date;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  const method = params.verificationMethod ?? "GOVERNMENT_ID";
  if (
    method === "GUARDIAN_PIN" &&
    (!params.guardianPin || params.guardianPin.trim().length < 4)
  ) {
    throw new AdminAuthError(
      "PICKUP_PIN_REQUIRED",
      "A guardian PIN of at least 4 characters is required when verificationMethod is GUARDIAN_PIN.",
      400
    );
  }

  const now = params.now ?? new Date();
  const effectiveFrom = params.effectiveFrom ?? now;
  if (
    params.expiresAt &&
    params.expiresAt.getTime() <= effectiveFrom.getTime()
  ) {
    throw new AdminAuthError(
      "INVALID_PICKUP_EXPIRATION",
      "Pickup authorization expiresAt must be strictly after effectiveFrom.",
      400
    );
  }

  // Pre-load child & parent to enforce rate limits before mutating state
  const [preChild] = await db
    .select()
    .from(children)
    .where(eq(children.id, params.childId))
    .limit(1);
  if (!preChild) {
    throw new AdminAuthError("CHILD_NOT_FOUND", "Child profile not found.", 404);
  }

  const isDirectAuthenticatedGuardianPre =
    Boolean(params.actingParentId) &&
    params.actingParentId === preChild.parentId;

  if (!isDirectAuthenticatedGuardianPre) {
    await enforceGuardianChallengeRateLimits({
      parentId: preChild.parentId,
      childId: preChild.id,
      ipAddress: params.ipAddress,
    });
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
    if (!parent || parent.status !== "ACTIVE" || parent.role !== "PARENT") {
      throw new AdminAuthError(
        "PARENT_INELIGIBLE",
        "Child's registered guardian account is missing, non-parent, or inactive.",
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

    let centerName: string | null = null;
    if (params.centerId) {
      const [center] = await tx
        .select({ id: centers.id, name: centers.name })
        .from(centers)
        .where(eq(centers.id, params.centerId))
        .limit(1);
      if (!center) {
        throw new AdminAuthError(
          "CENTER_NOT_FOUND",
          "Daycare centre not found.",
          404
        );
      }
      centerName = center.name;
    }

    const isDirectAuthenticatedGuardian =
      Boolean(params.actingParentId) && params.actingParentId === child.parentId;

    const guardianEmailTrusted =
      Boolean(parent.email && parent.email.includes("@")) &&
      parent.emailVerified === true;

    const pickupId = crypto.randomUUID();
    const challengeVersion = 1;
    const shouldIssueOtpChallenge =
      !isDirectAuthenticatedGuardian && guardianEmailTrusted;

    const rawChallengeCode = shouldIssueOtpChallenge
      ? generateNumericOtp()
      : null;

    const guardianChallengeExpiresAt = rawChallengeCode
      ? new Date(now.getTime() + GUARDIAN_CHALLENGE_TTL_MS)
      : null;

    const guardianChallengeHash = rawChallengeCode
      ? computeVersionedChallengeHash(
          pickupId,
          challengeVersion,
          rawChallengeCode
        )
      : null;

    const pinHash = params.guardianPin
      ? computePickupHmac("pin", pickupId, params.guardianPin)
      : null;

    const initialStatus: PickupAuthorizationStatus =
      isDirectAuthenticatedGuardian ? "ACTIVE" : "PENDING_GUARDIAN";

    const initialDeliveryStatus: GuardianOtpDeliveryStatus =
      isDirectAuthenticatedGuardian
        ? "NONE"
        : guardianEmailTrusted
          ? "PENDING"
          : "BLOCKED_UNVERIFIED_EMAIL";

    const initialDeliveryError =
      !isDirectAuthenticatedGuardian && !guardianEmailTrusted
        ? "Registered guardian email address is not verified; OTP challenge cannot be sent until guardian email is verified."
        : null;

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
        challengeVersion,
        guardianChallengeAttempts: 0,
        guardianChallengeMaxAttempts: GUARDIAN_CHALLENGE_MAX_ATTEMPTS,
        guardianChallengeLockedAt: null,
        guardianChallengeLastSentAt: null,
        guardianOtpDeliveryStatus: initialDeliveryStatus,
        guardianOtpDeliveryError: initialDeliveryError,
        guardianConfirmedAt: isDirectAuthenticatedGuardian ? now : null,
        effectiveFrom,
        expiresAt: params.expiresAt ?? null,
        createdBy: params.admin.id,
        updatedBy: params.admin.id,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    let outboxId: string | null = null;
    if (!isDirectAuthenticatedGuardian) {
      const [outboxRow] = await tx
        .insert(guardianVerificationOutbox)
        .values({
          pickupId: created.id,
          childId: child.id,
          guardianUserId: parent.id,
          recipientEmail: parent.email,
          challengeVersion,
          deliveryStatus: guardianEmailTrusted
            ? "PENDING"
            : "BLOCKED_UNVERIFIED_EMAIL",
          attempts: 0,
          lastError: initialDeliveryError,
          requestedByUserId: params.admin.id,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: guardianVerificationOutbox.id });
      outboxId = outboxRow?.id ?? null;
    }

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: isDirectAuthenticatedGuardian
          ? "PICKUP_AUTHORIZATION_CREATED_BY_GUARDIAN"
          : guardianEmailTrusted
            ? "PICKUP_AUTHORIZATION_PENDING_GUARDIAN"
            : "PICKUP_AUTHORIZATION_BLOCKED_UNVERIFIED_GUARDIAN_EMAIL",
        entityType: "AUTHORIZED_PICKUP",
        entityId: created.id,
        summary: `Registered pickup authorization (${initialStatus}, delivery=${initialDeliveryStatus}) for ${created.pickupPersonName} (${created.relationship}) on child ${child.firstName.charAt(0)}.`,
        newState: {
          childId: child.id,
          parentId: parent.id,
          centerId: created.centerId,
          relationship: created.relationship,
          verificationMethod: created.verificationMethod,
          authorizationStatus: initialStatus,
          guardianOtpDeliveryStatus: initialDeliveryStatus,
          challengeVersion,
          expiresAt: created.expiresAt?.toISOString() ?? null,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return {
      created,
      outboxId,
      parent: { id: parent.id, name: parent.name, email: parent.email },
      childFirstName: child.firstName,
      centerName,
      rawChallengeCode,
      guardianChallengeExpiresAt,
    };
  });

  if (
    txOut.rawChallengeCode &&
    txOut.outboxId &&
    txOut.guardianChallengeExpiresAt
  ) {
    const confirmationToken = createGuardianPickupConfirmationToken({
      pickupId: txOut.created.id,
      guardianUserId: txOut.parent.id,
      childId: txOut.created.childId,
      pickupPersonName: txOut.created.pickupPersonName,
      relationship: txOut.created.relationship,
      challengeVersion: txOut.created.challengeVersion,
      issuedAt: now,
      expiresAt: txOut.guardianChallengeExpiresAt,
    });

    const delivery = await dispatchGuardianChallengeEmailPostCommit({
      pickup: txOut.created,
      outboxId: txOut.outboxId,
      parent: txOut.parent,
      childFirstName: txOut.childFirstName,
      centerName: txOut.centerName,
      rawOtpCode: txOut.rawChallengeCode,
      confirmationToken,
      actorUserId: params.admin.id,
      actorEmail: params.admin.email,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    });

    return {
      pickup: serializeAuthorizedPickup(delivery.updatedPickup, now),
      guardianConfirmationRequired: true,
      otpDispatched: delivery.otpDispatched,
      deliveryStatus: delivery.deliveryStatus,
      deliveryMessage: delivery.deliveryMessage,
      challengeExpiresInSeconds: delivery.otpDispatched
        ? Math.floor(GUARDIAN_CHALLENGE_TTL_MS / 1000)
        : null,
    };
  }

  const isPendingBlocked =
    txOut.created.authorizationStatus === "PENDING_GUARDIAN";

  return {
    pickup: serializeAuthorizedPickup(txOut.created, now),
    guardianConfirmationRequired: isPendingBlocked,
    otpDispatched: false,
    deliveryStatus: txOut.created
      .guardianOtpDeliveryStatus as GuardianOtpDeliveryStatus,
    deliveryMessage: isPendingBlocked
      ? "Pickup authorization saved in PENDING_GUARDIAN state, but guardian email is unverified so no verification code was sent."
      : "Authorized pickup contact registered by verified guardian.",
    challengeExpiresInSeconds: null,
  };
}

/**
 * Resends a fresh 6-digit OTP challenge to the child's verified guardian email:
 * 1. Verifies caller authorization (authenticated admin with `attendance:manage` OR
 *    valid guardian-signed confirmation token for this pickup).
 * 2. Enforces per-guardian, per-child, per-IP rate limits AND 60-second resend cooldown.
 * 3. Atomically increments `challenge_version` (invalidating any older OTP or confirmation link),
 *    resets attempt counters/lockout, persists the new HMAC hash + outbox row, and sends post-commit.
 */
export async function resendGuardianPickupChallenge(params: {
  pickupId: string;
  guardianConfirmationToken?: string;
  admin?: AuthenticatedAdmin;
  now?: Date;
  ipAddress?: string;
  userAgent?: string;
}): Promise<{
  pickup: SanitizedAuthorizedPickup;
  otpDispatched: boolean;
  deliveryStatus: GuardianOtpDeliveryStatus;
  deliveryMessage: string;
  challengeExpiresInSeconds: number | null;
}> {
  const now = params.now ?? new Date();

  if (!params.admin && !params.guardianConfirmationToken) {
    throw new AdminAuthError(
      "UNAUTHORIZED_RESEND",
      "Resending a guardian verification code requires an authorized administrator or guardian verification link.",
      403
    );
  }

  const [preRow] = await db
    .select()
    .from(authorizedPickups)
    .where(eq(authorizedPickups.id, params.pickupId))
    .limit(1);

  if (!preRow) {
    throw new AdminAuthError(
      "PICKUP_AUTHORIZATION_NOT_FOUND",
      "Pickup authorization record not found.",
      404
    );
  }

  if (!params.admin && params.guardianConfirmationToken) {
    const claims = verifyGuardianPickupConfirmationToken(
      params.guardianConfirmationToken,
      { allowExpiredChallengeWindow: true, now }
    );
    const expectedFp = computePickupPersonBindingFingerprint(
      preRow.pickupPersonName,
      preRow.relationship
    );
    if (
      !claims ||
      claims.pickupId !== preRow.id ||
      claims.guardianUserId !== preRow.parentId ||
      claims.childId !== preRow.childId ||
      !safeCompareHex(claims.pickupPersonFingerprint, expectedFp)
    ) {
      throw new AdminAuthError(
        "INVALID_GUARDIAN_CONFIRMATION_TOKEN",
        "Invalid or expired guardian verification link.",
        403
      );
    }
  }

  await enforceGuardianChallengeRateLimits({
    parentId: preRow.parentId,
    childId: preRow.childId,
    ipAddress: params.ipAddress,
  });

  const txOut = await db.transaction(async (tx) => {
    const [row] = await lockRowForUpdate(
      tx
        .select()
        .from(authorizedPickups)
        .where(eq(authorizedPickups.id, params.pickupId))
        .limit(1)
    );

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
        "Revoked pickup authorization cannot issue verification codes.",
        400
      );
    }

    if (row.authorizationStatus === "ACTIVE") {
      throw new AdminAuthError(
        "PICKUP_ALREADY_ACTIVE",
        "Pickup authorization has already been confirmed by the guardian.",
        409
      );
    }

    if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) {
      throw new AdminAuthError(
        "PICKUP_AUTHORIZATION_EXPIRED",
        "Pickup authorization window has already expired.",
        400
      );
    }

    if (row.guardianChallengeLastSentAt) {
      const elapsedMs = now.getTime() - row.guardianChallengeLastSentAt.getTime();
      if (elapsedMs < GUARDIAN_CHALLENGE_RESEND_COOLDOWN_MS) {
        const retryAfterSec = Math.ceil(
          (GUARDIAN_CHALLENGE_RESEND_COOLDOWN_MS - elapsedMs) / 1000
        );
        throw new AdminAuthError(
          "GUARDIAN_CHALLENGE_RESEND_COOLDOWN",
          `Please wait ${retryAfterSec} second(s) before requesting another guardian verification code.`,
          429
        );
      }
    }

    const [childRows, parentRows, centerRows] = await Promise.all([
      tx.select().from(children).where(eq(children.id, row.childId)).limit(1),
      tx.select().from(users).where(eq(users.id, row.parentId)).limit(1),
      row.centerId
        ? tx
            .select({ id: centers.id, name: centers.name })
            .from(centers)
            .where(eq(centers.id, row.centerId))
            .limit(1)
        : Promise.resolve([]),
    ]);

    const child = childRows[0];
    const parent = parentRows[0];
    if (!child || !parent || parent.status !== "ACTIVE" || parent.role !== "PARENT") {
      throw new AdminAuthError(
        "PARENT_INELIGIBLE",
        "Child's registered guardian account is unavailable or inactive.",
        400
      );
    }

    if (!parent.email || !parent.email.includes("@") || !parent.emailVerified) {
      const [blocked] = await tx
        .update(authorizedPickups)
        .set({
          guardianOtpDeliveryStatus: "BLOCKED_UNVERIFIED_EMAIL",
          guardianOtpDeliveryError:
            "Registered guardian email address is not verified.",
          updatedAt: now,
        })
        .where(eq(authorizedPickups.id, row.id))
        .returning();

      return {
        blockedUnverified: true as const,
        updatedRow: blocked ?? row,
      };
    }

    const nextVersion = (row.challengeVersion ?? 1) + 1;
    const rawChallengeCode = generateNumericOtp();
    const nextExpiresAt = new Date(now.getTime() + GUARDIAN_CHALLENGE_TTL_MS);
    const nextChallengeHash = computeVersionedChallengeHash(
      row.id,
      nextVersion,
      rawChallengeCode
    );

    // Mark any prior pending outbox records as SUPERSEDED
    await tx
      .update(guardianVerificationOutbox)
      .set({ deliveryStatus: "SUPERSEDED", updatedAt: now })
      .where(
        and(
          eq(guardianVerificationOutbox.pickupId, row.id),
          eq(guardianVerificationOutbox.deliveryStatus, "PENDING")
        )
      );

    const [updatedRow] = await tx
      .update(authorizedPickups)
      .set({
        challengeVersion: nextVersion,
        guardianChallengeHash: nextChallengeHash,
        guardianChallengeExpiresAt: nextExpiresAt,
        guardianChallengeAttempts: 0,
        guardianChallengeLockedAt: null,
        guardianOtpDeliveryStatus: "PENDING",
        guardianOtpDeliveryError: null,
        updatedBy: params.admin?.id ?? parent.id,
        updatedAt: now,
      })
      .where(
        and(
          eq(authorizedPickups.id, row.id),
          eq(authorizedPickups.authorizationStatus, "PENDING_GUARDIAN")
        )
      )
      .returning();

    if (!updatedRow) {
      throw new AdminAuthError(
        "PICKUP_RESEND_CONFLICT",
        "Pickup authorization was modified concurrently.",
        409
      );
    }

    const [outboxRow] = await tx
      .insert(guardianVerificationOutbox)
      .values({
        pickupId: updatedRow.id,
        childId: child.id,
        guardianUserId: parent.id,
        recipientEmail: parent.email,
        challengeVersion: nextVersion,
        deliveryStatus: "PENDING",
        attempts: 0,
        requestedByUserId: params.admin?.id ?? parent.id,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: guardianVerificationOutbox.id });

    await recordAdminAuditLog(
      {
        adminUserId: params.admin?.id ?? parent.id,
        adminEmail: params.admin?.email ?? parent.email,
        action: "GUARDIAN_PICKUP_CHALLENGE_ROTATED",
        entityType: "AUTHORIZED_PICKUP",
        entityId: updatedRow.id,
        summary: `Rotated guardian pickup verification challenge to v${nextVersion} (previous challenge invalidated).`,
        previousState: { challengeVersion: row.challengeVersion },
        newState: {
          challengeVersion: nextVersion,
          guardianOtpDeliveryStatus: "PENDING",
          expiresAt: nextExpiresAt.toISOString(),
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return {
      blockedUnverified: false as const,
      updatedRow,
      outboxId: outboxRow!.id,
      parent: { id: parent.id, name: parent.name, email: parent.email },
      childFirstName: child.firstName,
      centerName: centerRows[0]?.name ?? null,
      rawChallengeCode,
      nextExpiresAt,
    };
  });

  if (txOut.blockedUnverified) {
    return {
      pickup: serializeAuthorizedPickup(txOut.updatedRow, now),
      otpDispatched: false,
      deliveryStatus: "BLOCKED_UNVERIFIED_EMAIL",
      deliveryMessage:
        "Registered guardian email address is not verified; verification code was not dispatched.",
      challengeExpiresInSeconds: null,
    };
  }

  const confirmationToken = createGuardianPickupConfirmationToken({
    pickupId: txOut.updatedRow.id,
    guardianUserId: txOut.parent.id,
    childId: txOut.updatedRow.childId,
    pickupPersonName: txOut.updatedRow.pickupPersonName,
    relationship: txOut.updatedRow.relationship,
    challengeVersion: txOut.updatedRow.challengeVersion,
    issuedAt: now,
    expiresAt: txOut.nextExpiresAt,
  });

  const delivery = await dispatchGuardianChallengeEmailPostCommit({
    pickup: txOut.updatedRow,
    outboxId: txOut.outboxId,
    parent: txOut.parent,
    childFirstName: txOut.childFirstName,
    centerName: txOut.centerName,
    rawOtpCode: txOut.rawChallengeCode,
    confirmationToken,
    actorUserId: params.admin?.id ?? txOut.parent.id,
    actorEmail: params.admin?.email ?? txOut.parent.email,
    ipAddress: params.ipAddress,
    userAgent: params.userAgent,
  });

  return {
    pickup: serializeAuthorizedPickup(delivery.updatedPickup, now),
    otpDispatched: delivery.otpDispatched,
    deliveryStatus: delivery.deliveryStatus,
    deliveryMessage: delivery.deliveryMessage,
    challengeExpiresInSeconds: delivery.otpDispatched
      ? Math.floor(GUARDIAN_CHALLENGE_TTL_MS / 1000)
      : null,
  };
}

/**
 * Inspects a signed guardian confirmation link for the minimal `/guardian/confirm-pickup`
 * UI without leaking sensitive PII, emails, or codes.
 */
export async function inspectGuardianConfirmationChallenge(
  token: string,
  now = new Date()
): Promise<{
  pickupId: string;
  childDisplayInitial: string;
  centerName: string;
  pickupPersonName: string;
  relationship: string;
  effectiveStatus: PickupAuthorizationStatus;
  challengeVersion: number;
  isCurrentChallenge: boolean;
  isChallengeExpired: boolean;
  isChallengeLocked: boolean;
  attemptsRemaining: number;
  challengeExpiresAt: string | null;
  canResend: boolean;
}> {
  const claims = verifyGuardianPickupConfirmationToken(token, {
    allowExpiredChallengeWindow: true,
    now,
  });

  if (!claims) {
    throw new AdminAuthError(
      "INVALID_GUARDIAN_CONFIRMATION_TOKEN",
      "This guardian verification link is invalid or has expired.",
      403
    );
  }

  const [row] = await db
    .select()
    .from(authorizedPickups)
    .where(eq(authorizedPickups.id, claims.pickupId))
    .limit(1);

  if (!row) {
    throw new AdminAuthError(
      "INVALID_GUARDIAN_CONFIRMATION_TOKEN",
      "This guardian verification link is invalid or no longer active.",
      403
    );
  }

  const expectedFp = computePickupPersonBindingFingerprint(
    row.pickupPersonName,
    row.relationship
  );
  if (
    claims.guardianUserId !== row.parentId ||
    claims.childId !== row.childId ||
    !safeCompareHex(claims.pickupPersonFingerprint, expectedFp)
  ) {
    throw new AdminAuthError(
      "INVALID_GUARDIAN_CONFIRMATION_TOKEN",
      "This guardian verification link does not match the pickup authorization record.",
      403
    );
  }

  const [childRows, centerRows] = await Promise.all([
    db
      .select({ firstName: children.firstName })
      .from(children)
      .where(eq(children.id, row.childId))
      .limit(1),
    row.centerId
      ? db
          .select({ name: centers.name })
          .from(centers)
          .where(eq(centers.id, row.centerId))
          .limit(1)
      : Promise.resolve([]),
  ]);

  const serialized = serializeAuthorizedPickup(row, now);
  const isCurrentChallenge = claims.challengeVersion === row.challengeVersion;

  return {
    pickupId: row.id,
    childDisplayInitial: childRows[0]?.firstName
      ? `${childRows[0].firstName.charAt(0).toUpperCase()}.`
      : "Child",
    centerName: centerRows[0]?.name ?? "All Approved Little Steps Centres",
    pickupPersonName: row.pickupPersonName,
    relationship: row.relationship,
    effectiveStatus: serialized.effectiveStatus,
    challengeVersion: row.challengeVersion,
    isCurrentChallenge,
    isChallengeExpired:
      !isCurrentChallenge ||
      serialized.isChallengeExpired ||
      claims.exp <= now.getTime(),
    isChallengeLocked: serialized.isChallengeLocked,
    attemptsRemaining: Math.max(
      0,
      serialized.challengeMaxAttempts - serialized.challengeAttempts
    ),
    challengeExpiresAt: serialized.challengeExpiresAt,
    canResend: serialized.canResendChallenge,
  };
}

/**
 * Confirms a `PENDING_GUARDIAN` pickup authorization (Phase 3.2 Hardened).
 *
 * Security Invariants:
 * 1. An administrator CANNOT become equivalent to the guardian merely by submitting
 *    a 6-digit code! Requires EITHER:
 *    - A valid purpose-bound `guardianConfirmationToken` signed for the exact
 *      `(pickupId, guardianUserId, childId, pickupPersonName/relationship, challengeVersion, exp)`, OR
 *    - An authenticated guardian session (`actingParentId === row.parentId`).
 * 2. Enforces per-IP and per-pickup rate limits.
 * 3. Uses row-level `FOR UPDATE` locking + atomic PostgreSQL `guardian_challenge_attempts + 1`
 *    updates that COMMIT on failure so brute-force attempts lock the challenge after 5 failures.
 * 4. Single-use conditional consumption prevents concurrent code reuse and rejects old codes after resend.
 */
export async function confirmPickupAuthorizationByGuardian(params: {
  pickupId?: string;
  guardianVerificationCode: string;
  guardianConfirmationToken?: string;
  actingParentId?: string | null;
  expectedChildId?: string;
  admin?: AuthenticatedAdmin;
  now?: Date;
  ipAddress?: string;
  userAgent?: string;
}): Promise<SanitizedAuthorizedPickup> {
  const now = params.now ?? new Date();

  let tokenClaims: GuardianPickupConfirmationTokenClaims | null = null;
  if (params.guardianConfirmationToken) {
    // Allow parsing expired token claims first so we can return a clear expired vs unauthorized distinction,
    // while strictly enforcing `tokenClaims.exp > now.getTime()` below!
    tokenClaims = verifyGuardianPickupConfirmationToken(
      params.guardianConfirmationToken,
      { allowExpiredChallengeWindow: true, now }
    );
    if (!tokenClaims) {
      throw new AdminAuthError(
        "INVALID_GUARDIAN_CONFIRMATION_TOKEN",
        "Invalid or expired guardian verification request.",
        403
      );
    }
  }

  // Administrator alone (without guardianConfirmationToken or actingParentId) MUST fail!
  if (!tokenClaims && !params.actingParentId) {
    throw new AdminAuthError(
      "UNAUTHORIZED_GUARDIAN_CONFIRMATION",
      "Administrators cannot confirm guardian pickup authorizations directly. The child's verified guardian must confirm using their signed verification link.",
      403
    );
  }

  const targetPickupId = params.pickupId ?? tokenClaims?.pickupId;
  if (!targetPickupId) {
    throw new AdminAuthError(
      "INVALID_GUARDIAN_CONFIRMATION_TOKEN",
      "Invalid guardian verification request.",
      403
    );
  }

  if (tokenClaims && params.pickupId && tokenClaims.pickupId !== params.pickupId) {
    throw new AdminAuthError(
      "PICKUP_TOKEN_MISMATCH",
      "Invalid guardian verification request for this pickup record.",
      403
    );
  }

  // Rate limiting on confirmation endpoint
  const rateChecks = [
    checkRateLimit(`guardian-otp-confirm:pickup:${targetPickupId}`, 15, 10 * 60_000),
  ];
  if (params.ipAddress) {
    rateChecks.push(
      checkRateLimit(`guardian-otp-confirm:ip:${params.ipAddress}`, 25, 10 * 60_000)
    );
  }
  const rateResults = await Promise.all(rateChecks);
  if (rateResults.some((r) => !r.allowed)) {
    throw new AdminAuthError(
      "GUARDIAN_CONFIRM_RATE_LIMITED",
      "Too many verification attempts. Please wait before trying again.",
      429
    );
  }

  // Transaction returns `{ ok, updated, error }` rather than throwing on invalid OTP
  // so atomic PostgreSQL failed-attempt increments & lockout state COMMIT durably!
  const txOutcome = await db.transaction(async (tx) => {
    const [row] = await lockRowForUpdate(
      tx
        .select()
        .from(authorizedPickups)
        .where(eq(authorizedPickups.id, targetPickupId))
        .limit(1)
    );

    if (!row) {
      return {
        ok: false as const,
        error: new AdminAuthError(
          "INVALID_GUARDIAN_VERIFICATION",
          "Invalid or unavailable pickup authorization request.",
          404
        ),
      };
    }

    if (params.expectedChildId && row.childId !== params.expectedChildId) {
      return {
        ok: false as const,
        error: new AdminAuthError(
          "PICKUP_CHILD_MISMATCH",
          "Verification request does not match the specified child.",
          403
        ),
      };
    }

    // Verify guardian identity & binding
    const [parent] = await tx
      .select()
      .from(users)
      .where(eq(users.id, row.parentId))
      .limit(1);

    if (
      !parent ||
      parent.status !== "ACTIVE" ||
      parent.role !== "PARENT" ||
      !parent.emailVerified
    ) {
      return {
        ok: false as const,
        error: new AdminAuthError(
          "GUARDIAN_ACCOUNT_UNVERIFIED",
          "Registered guardian account or email is not verified.",
          403
        ),
      };
    }

    if (params.actingParentId && params.actingParentId !== row.parentId) {
      await recordAdminAuditLog(
        {
          adminUserId: params.actingParentId,
          adminEmail: params.admin?.email ?? "unauthorized-guardian",
          action: "GUARDIAN_PICKUP_CONFIRM_WRONG_GUARDIAN_DENIED",
          entityType: "AUTHORIZED_PICKUP",
          entityId: row.id,
          summary: `Blocked cross-guardian confirmation attempt on pickup authorization ${row.id}.`,
          outcome: "DENIED",
          ipAddress: params.ipAddress,
          userAgent: params.userAgent,
        },
        tx
      );
      return {
        ok: false as const,
        error: new AdminAuthError(
          "UNAUTHORIZED_GUARDIAN_CONFIRMATION",
          "Only the child's registered guardian can confirm this pickup authorization.",
          403
        ),
      };
    }

    if (tokenClaims) {
      const expectedFp = computePickupPersonBindingFingerprint(
        row.pickupPersonName,
        row.relationship
      );
      if (
        tokenClaims.guardianUserId !== row.parentId ||
        tokenClaims.childId !== row.childId ||
        !safeCompareHex(tokenClaims.pickupPersonFingerprint, expectedFp)
      ) {
        return {
          ok: false as const,
          error: new AdminAuthError(
            "INVALID_GUARDIAN_CONFIRMATION_TOKEN",
            "Invalid guardian verification request.",
            403
          ),
        };
      }

      if (tokenClaims.challengeVersion !== row.challengeVersion) {
        return {
          ok: false as const,
          error: new AdminAuthError(
            "GUARDIAN_CHALLENGE_SUPERSEDED",
            "A newer verification code has been issued. Please use the latest email sent to you.",
            403
          ),
        };
      }

      if (tokenClaims.exp <= now.getTime()) {
        return {
          ok: false as const,
          error: new AdminAuthError(
            "GUARDIAN_CHALLENGE_EXPIRED",
            "Verification code has expired. Please request a new code.",
            400
          ),
        };
      }
    }

    if (row.authorizationStatus === "REVOKED" || row.revokedAt) {
      return {
        ok: false as const,
        error: new AdminAuthError(
          "PICKUP_AUTHORIZATION_REVOKED",
          "Revoked pickup authorization cannot be confirmed.",
          400
        ),
      };
    }

    // Single-use enforcement: replay of an already confirmed pickup MUST fail (never silently succeed!)
    if (row.authorizationStatus === "ACTIVE") {
      return {
        ok: false as const,
        error: new AdminAuthError(
          "GUARDIAN_CHALLENGE_ALREADY_USED",
          "This verification code has already been used.",
          409
        ),
      };
    }

    if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) {
      return {
        ok: false as const,
        error: new AdminAuthError(
          "PICKUP_AUTHORIZATION_EXPIRED",
          "Pickup authorization window has expired.",
          400
        ),
      };
    }

    const maxAttempts =
      row.guardianChallengeMaxAttempts ?? GUARDIAN_CHALLENGE_MAX_ATTEMPTS;
    if (
      row.guardianChallengeLockedAt ||
      row.guardianChallengeAttempts >= maxAttempts
    ) {
      return {
        ok: false as const,
        error: new AdminAuthError(
          "GUARDIAN_CHALLENGE_LOCKED",
          "Maximum verification attempts exceeded. Please request a new verification code.",
          429
        ),
      };
    }

    if (
      !row.guardianChallengeHash ||
      !row.guardianChallengeExpiresAt ||
      row.guardianChallengeExpiresAt.getTime() <= now.getTime()
    ) {
      return {
        ok: false as const,
        error: new AdminAuthError(
          "GUARDIAN_CHALLENGE_EXPIRED",
          "Verification code has expired or is unavailable. Request a new code.",
          400
        ),
      };
    }

    const expectedVersionedHash = computeVersionedChallengeHash(
      row.id,
      row.challengeVersion,
      params.guardianVerificationCode
    );
    // Support verifying pre-Phase-3.2 rows only if challengeVersion === 1 and hash was legacy format
    const expectedLegacyHash =
      row.challengeVersion === 1
        ? computePickupHmac("challenge", row.id, params.guardianVerificationCode)
        : null;

    const codeValid =
      safeCompareHex(expectedVersionedHash, row.guardianChallengeHash) ||
      Boolean(
        expectedLegacyHash &&
          safeCompareHex(expectedLegacyHash, row.guardianChallengeHash)
      );

    if (!codeValid) {
      // Atomic PostgreSQL increment of failed attempts + lockout when reaching maxAttempts
      const [incremented] = await tx
        .update(authorizedPickups)
        .set({
          guardianChallengeAttempts: sql`${authorizedPickups.guardianChallengeAttempts} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(authorizedPickups.id, row.id),
            eq(authorizedPickups.authorizationStatus, "PENDING_GUARDIAN"),
            eq(authorizedPickups.challengeVersion, row.challengeVersion)
          )
        )
        .returning();

      const attemptsAfter =
        incremented?.guardianChallengeAttempts ??
        row.guardianChallengeAttempts + 1;
      const nowLocked = attemptsAfter >= maxAttempts;

      if (nowLocked) {
        await tx
          .update(authorizedPickups)
          .set({
            guardianChallengeLockedAt: now,
            guardianChallengeHash: null,
            updatedAt: now,
          })
          .where(eq(authorizedPickups.id, row.id));
      }

      await recordAdminAuditLog(
        {
          adminUserId: parent.id,
          adminEmail: parent.email,
          action: nowLocked
            ? "GUARDIAN_PICKUP_CHALLENGE_LOCKED"
            : "GUARDIAN_PICKUP_CHALLENGE_FAILED_ATTEMPT",
          entityType: "AUTHORIZED_PICKUP",
          entityId: row.id,
          summary: nowLocked
            ? `Guardian pickup challenge locked after ${attemptsAfter}/${maxAttempts} failed attempts.`
            : `Invalid guardian verification code attempt (${attemptsAfter}/${maxAttempts}) on pickup ${row.id}.`,
          outcome: "DENIED",
          newState: {
            challengeVersion: row.challengeVersion,
            attempts: attemptsAfter,
            maxAttempts,
            locked: nowLocked,
          },
          ipAddress: params.ipAddress,
          userAgent: params.userAgent,
        },
        tx
      );

      return {
        ok: false as const,
        error: nowLocked
          ? new AdminAuthError(
              "GUARDIAN_CHALLENGE_LOCKED",
              "Maximum verification attempts exceeded. This verification code has been locked; please request a new code.",
              429
            )
          : new AdminAuthError(
              "INVALID_GUARDIAN_VERIFICATION_CODE",
              "Invalid verification code. Pickup delegate remains unauthorized.",
              403
            ),
      };
    }

    // Atomic single-use activation in PostgreSQL
    const activatedRows = await tx
      .update(authorizedPickups)
      .set({
        authorizationStatus: "ACTIVE",
        guardianConfirmedAt: now,
        guardianChallengeHash: null,
        guardianChallengeExpiresAt: null,
        guardianChallengeLockedAt: null,
        updatedBy: parent.id,
        updatedAt: now,
      })
      .where(
        and(
          eq(authorizedPickups.id, row.id),
          eq(authorizedPickups.authorizationStatus, "PENDING_GUARDIAN"),
          eq(authorizedPickups.challengeVersion, row.challengeVersion),
          lt(
            authorizedPickups.guardianChallengeAttempts,
            authorizedPickups.guardianChallengeMaxAttempts
          )
        )
      )
      .returning();

    if (activatedRows.length === 0) {
      return {
        ok: false as const,
        error: new AdminAuthError(
          "GUARDIAN_CHALLENGE_ALREADY_USED",
          "This verification code has already been used or superseded.",
          409
        ),
      };
    }

    const updated = activatedRows[0]!;

    await recordAdminAuditLog(
      {
        adminUserId: parent.id,
        adminEmail: parent.email,
        action: "PICKUP_AUTHORIZATION_CONFIRMED_BY_GUARDIAN",
        entityType: "AUTHORIZED_PICKUP",
        entityId: updated.id,
        summary: `Verified guardian ${parent.email} confirmed pickup authorization for ${updated.pickupPersonName} (${updated.relationship}).`,
        previousState: { authorizationStatus: row.authorizationStatus },
        newState: {
          authorizationStatus: "ACTIVE",
          challengeVersion: row.challengeVersion,
          guardianConfirmedAt: now.toISOString(),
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

  return serializeAuthorizedPickup(txOutcome.updated, now);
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
        guardianChallengeHash: null,
        guardianChallengeExpiresAt: null,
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
  emergencyApprovalRequestId: string | null;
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
 * Authoritative Checkout Pickup Verification Engine (Phase 3.2 Hardened).
 *
 * Enforces:
 * 1. Client-supplied `pickupVerified: true` is NEVER sufficient by itself!
 * 2. Matches pickup person against either:
 *    a) Active registered parent (`users.id === booking.parentId`, provided no REVOKED block exists), OR
 *    b) An `ACTIVE`, non-revoked, non-expired `authorized_pickups` record scoped to `booking.childId`
 *       (and `booking.centerId` if centre-scoped), verifying HMAC `guardianPin` if configured, OR
 *    c) Independently approved, unexpired, single-use two-person emergency pickup approval
 *       (`emergencyRequestId` reviewed by a distinct authenticated second admin holding
 *       `attendance:approve_emergency_pickup`). Supplying `secondApproverAdminId` alone FAILS 403!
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
      emergencyRequestId?: string;
      reason?: string;
      secondApproverAdminId?: string;
      identityDocumentVerified?: boolean;
      identityVerificationNotes?: string;
    } | null;
    admin: OperationalCaller;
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

  // Defense-in-depth: providers can NEVER supply emergencyOverride or ADMIN_VERIFIED_OVERRIDE
  if (
    params.pickupVerificationMethod === "ADMIN_VERIFIED_OVERRIDE" ||
    (params.emergencyOverride !== undefined && params.emergencyOverride !== null)
  ) {
    assertAdminOperationActor(
      params.admin,
      "Providers cannot approve or execute emergency pickup overrides. Two-administrator approval is required.",
      "PROVIDER_EMERGENCY_OVERRIDE_FORBIDDEN"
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

  // Path C: Controlled Two-Person Emergency Pickup Override (Stage C Consumption)
  if (params.pickupVerificationMethod === "ADMIN_VERIFIED_OVERRIDE") {
    const verifiedAdminActor = assertAdminOperationActor(
      params.admin,
      "Providers cannot approve or execute emergency pickup overrides. Two-administrator approval is required.",
      "PROVIDER_EMERGENCY_OVERRIDE_FORBIDDEN"
    );
    const consumed = await consumeApprovedEmergencyPickupInsideTx(tx, {
      emergencyRequestId: params.emergencyOverride?.emergencyRequestId ?? null,
      bookingId: params.bookingId,
      bookingReference: params.bookingReference,
      childId: params.childId,
      centerId: params.centerId,
      centerName: params.centerName,
      parent: parent ? { id: parent.id, email: parent.email } : null,
      checkoutTimestamp: now,
      authorizedGuardianName: params.authorizedGuardianName,
      authorizedGuardianRelationship: params.authorizedGuardianRelationship,
      identityDocumentVerified:
        params.emergencyOverride?.identityDocumentVerified,
      actingAdmin: verifiedAdminActor,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    });

    return {
      authorizedPickupId: null,
      emergencyApprovalRequestId: consumed.emergencyApprovalRequestId,
      verifiedPersonName: consumed.verifiedPersonName,
      verifiedRelationship: consumed.verifiedRelationship,
      verificationMethod: "ADMIN_VERIFIED_OVERRIDE",
      authorizationBasis: "EMERGENCY_DUAL_ADMIN_OVERRIDE",
      overrideApprovedBy: consumed.secondApproverAdminId,
      overrideReason: consumed.overrideReason,
      outboxIds: consumed.outboxIds,
    };
  }

  // Explicit `authorizedPickupId` check
  if (params.authorizedPickupId) {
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

    if (normalizePersonName(exactRow.pickupPersonName) !== candidateNameNorm) {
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
      const computedPin = computePickupHmac(
        "pin",
        exactRow.id,
        params.guardianPin
      );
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
      emergencyApprovalRequestId: null,
      verifiedPersonName: exactRow.pickupPersonName,
      verifiedRelationship: exactRow.relationship,
      verificationMethod: params.pickupVerificationMethod,
      authorizationBasis: "PRE_AUTHORIZED_DELEGATE",
      overrideApprovedBy: null,
      overrideReason: null,
      outboxIds: [],
    };
  }

  // Name-based match against child's pickup records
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
      emergencyApprovalRequestId: null,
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
  if (
    parent &&
    parent.status === "ACTIVE" &&
    params.pickupVerificationMethod !== "AUTHORIZED_PICKUP_LIST" &&
    normalizePersonName(parent.name) === candidateNameNorm
  ) {
    return {
      authorizedPickupId: null,
      emergencyApprovalRequestId: null,
      verifiedPersonName: parent.name,
      verifiedRelationship: params.authorizedGuardianRelationship.trim(),
      verificationMethod: params.pickupVerificationMethod,
      authorizationBasis: "REGISTERED_PARENT",
      overrideApprovedBy: null,
      overrideReason: null,
      outboxIds: [],
    };
  }

  await flushBookingNotificationOutbox([]);
  throw new AdminAuthError(
    "UNAUTHORIZED_PICKUP",
    `Checkout blocked: "${params.authorizedGuardianName.trim()}" is not the child's active registered parent and has no active, guardian-confirmed pickup authorization for this child.`,
    403
  );
}
