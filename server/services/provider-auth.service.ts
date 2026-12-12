import { and, desc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import {
  providerOtpChallenges,
  providers,
  providerSessions,
  providerVerifications,
  userRoles,
  users,
  verificationReviewHistory,
} from "../../config/schema";
import type { AuthenticatedProvider } from "../../lib/provider/types";
import { sanitizeErrorForServerLog } from "../config/runtime-config";
import { sendProviderOtpEmail } from "../mail/provider-otp.mail";
import {
  generateCsrfToken,
  generateNumericOtp,
  generateSessionToken,
  hashProviderOtp,
  hashProviderSessionToken,
  OTP_EXPIRY_MINUTES,
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_SECONDS,
  PROVIDER_SESSION_TTL_HOURS,
  verifyProviderOtpHash,
} from "../security/crypto";
import {
  recordAdminAuditLog,
  type RecordAdminAuditInput,
} from "./audit.service";
import { recordSecurityCriticalAuditWithRetry } from "./security-audit-reliability.service";

export type ProviderAuthAuditLogger = (
  input: RecordAdminAuditInput,
  executor?: DbClientOrTx
) => Promise<unknown>;

let testProviderAuthAuditHook: ProviderAuthAuditLogger | null = null;

export function setProviderAuthAuditHookForTests(
  fn: ProviderAuthAuditLogger | null
): void {
  if (process.env.NODE_ENV === "production" && fn !== null) {
    throw new Error(
      "SECURITY_VIOLATION: Provider auth audit test hook is prohibited in production."
    );
  }
  testProviderAuthAuditHook = fn;
}

/**
 * Persists a non-critical Provider Auth audit event without allowing an audit-table
 * outage to falsely fail an already-delivered OTP email, roll back failed-attempt
 * lockout increments, or mask an underlying SMTP delivery error.
 * Never logs OTP values, hashes, session tokens, or credentials.
 */
async function safeRecordProviderAuthAudit(
  input: RecordAdminAuditInput,
  contextLabel: string,
  executor: DbClientOrTx = db,
  dedupeKey?: string
): Promise<boolean> {
  const logger: ProviderAuthAuditLogger =
    (process.env.NODE_ENV !== "production" && testProviderAuthAuditHook) ||
    recordAdminAuditLog;
  const result = await recordSecurityCriticalAuditWithRetry({
    input,
    contextLabel,
    dedupeKey,
    logger,
    executor,
  });
  return result.delivered;
}

export class ProviderAuthError extends Error {
  statusCode: number;
  code: string;

  constructor(code: string, message: string, statusCode = 401) {
    super(message);
    this.name = "ProviderAuthError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface EligibleProviderRecord {
  user: typeof users.$inferSelect;
  provider: typeof providers.$inferSelect;
}

const UNIFORM_PROVIDER_ELIGIBILITY_MESSAGE =
  "Access denied. This account is not an approved Little Steps childcare provider.";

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
 * Validates all Provider Portal sign-in eligibility rules:
 * 1. Account exists in `users` with `status === "ACTIVE"`.
 * 2. Account holds active `PROVIDER` role in both `users` and `user_roles`.
 * 3. Account owns a registered `providers` organization (`ownerUserId === user.id`).
 * 4. Provider organization has `verificationStatus === "APPROVED"`.
 *
 * Returns uniform public 403 error on denial to prevent account enumeration, while
 * recording specific denial reason in tamper-evident audit logs.
 */
export async function verifyProviderEligibilityByEmail(
  rawEmail: string,
  auditContext?: {
    ipAddress?: string;
    userAgent?: string;
    recordRejectionAudit?: boolean;
  },
  executor: DbClientOrTx = db
): Promise<EligibleProviderRecord> {
  const email = rawEmail.trim().toLowerCase();

  const rejectEligibility = async (
    internalReason: string,
    userId?: string | null,
    providerId?: string | null
  ): Promise<never> => {
    if (auditContext?.recordRejectionAudit) {
      await safeRecordProviderAuthAudit(
        {
          adminUserId: userId ?? null,
          adminEmail: email || "unknown",
          action: "UNAUTHORIZED_PROVIDER_ACCESS_ATTEMPT",
          entityType: "PROVIDER_AUTH",
          entityId: providerId ?? userId ?? null,
          summary: `Rejected Provider Portal authentication attempt (${internalReason})`,
          outcome: "DENIED",
          newState: { reason: internalReason },
          ipAddress: auditContext.ipAddress,
          userAgent: auditContext.userAgent,
        },
        "eligibility_rejected"
      );
    }
    throw new ProviderAuthError(
      "PROVIDER_ACCESS_DENIED",
      UNIFORM_PROVIDER_ELIGIBILITY_MESSAGE,
      403
    );
  };

  if (!email || !email.includes("@")) {
    return rejectEligibility("INVALID_EMAIL_FORMAT");
  }

  const [userRecord] = await executor
    .select()
    .from(users)
    .where(eq(users.email, email))
    .limit(1);

  if (!userRecord) {
    return rejectEligibility("ACCOUNT_NOT_FOUND");
  }

  if (userRecord.status !== "ACTIVE") {
    return rejectEligibility(
      `ACCOUNT_STATUS_${userRecord.status}`,
      userRecord.id
    );
  }

  if (userRecord.role !== "PROVIDER") {
    return rejectEligibility(
      `NON_PROVIDER_USER_ROLE_${userRecord.role}`,
      userRecord.id
    );
  }

  const activeRoles = await executor
    .select()
    .from(userRoles)
    .where(
      and(eq(userRoles.userId, userRecord.id), eq(userRoles.isActive, true))
    );

  const hasActiveProviderRole = activeRoles.some((r) => r.role === "PROVIDER");
  if (!hasActiveProviderRole) {
    return rejectEligibility("NO_ACTIVE_PROVIDER_ROLE", userRecord.id);
  }

  const [providerRecord] = await executor
    .select()
    .from(providers)
    .where(eq(providers.ownerUserId, userRecord.id))
    .limit(1);

  if (!providerRecord) {
    return rejectEligibility("PROVIDER_ORGANIZATION_NOT_FOUND", userRecord.id);
  }

  if (providerRecord.verificationStatus !== "APPROVED") {
    return rejectEligibility(
      `PROVIDER_VERIFICATION_${providerRecord.verificationStatus}`,
      userRecord.id,
      providerRecord.id
    );
  }

  return { user: userRecord, provider: providerRecord };
}

export async function issueProviderOtpChallenge(params: {
  email: string;
  ipAddress?: string;
  userAgent?: string;
  isResend?: boolean;
}): Promise<{
  email: string;
  expiresInSeconds: number;
  resendCooldownSeconds: number;
}> {
  const initialEligible = await verifyProviderEligibilityByEmail(params.email, {
    ipAddress: params.ipAddress,
    userAgent: params.userAgent,
    recordRejectionAudit: true,
  });

  // Serialize OTP issuance per provider organization using a PostgreSQL row-level
  // `FOR UPDATE` lock on `providers` so concurrent requests across independent
  // server instances cannot bypass resend cooldown or create overlapping active OTPs.
  const issuedTx = await db.transaction(async (tx) => {
    await lockRowForUpdate(
      tx
        .select({ id: providers.id })
        .from(providers)
        .where(eq(providers.id, initialEligible.provider.id))
        .limit(1)
    );

    // Re-verify live eligibility under the exclusive lock
    const { user, provider } = await verifyProviderEligibilityByEmail(
      params.email,
      {
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
        recordRejectionAudit: true,
      },
      tx
    );

    const now = new Date();
    const recentChallenges = await tx
      .select()
      .from(providerOtpChallenges)
      .where(
        and(
          eq(providerOtpChallenges.userId, user.id),
          isNull(providerOtpChallenges.consumedAt),
          isNull(providerOtpChallenges.invalidatedAt),
          gt(providerOtpChallenges.expiresAt, now)
        )
      )
      .orderBy(desc(providerOtpChallenges.createdAt))
      .limit(1);

    const latestActive = recentChallenges[0];
    if (latestActive && latestActive.resendAvailableAt > now) {
      const waitSeconds = Math.max(
        1,
        Math.ceil((latestActive.resendAvailableAt.getTime() - now.getTime()) / 1000)
      );
      throw new ProviderAuthError(
        "OTP_RESEND_COOLDOWN",
        `Please wait ${waitSeconds} seconds before requesting another verification code.`,
        429
      );
    }

    const otpCode = generateNumericOtp();
    const otpHash = hashProviderOtp(user.email, otpCode);
    const expiresAt = new Date(now.getTime() + OTP_EXPIRY_MINUTES * 60 * 1000);
    const resendAvailableAt = new Date(
      now.getTime() + OTP_RESEND_COOLDOWN_SECONDS * 1000
    );

    // Atomically invalidate any prior unconsumed challenges before inserting the single new active challenge
    await tx
      .update(providerOtpChallenges)
      .set({ invalidatedAt: now })
      .where(
        and(
          eq(providerOtpChallenges.userId, user.id),
          isNull(providerOtpChallenges.consumedAt),
          isNull(providerOtpChallenges.invalidatedAt)
        )
      );

    const [createdChallenge] = await tx
      .insert(providerOtpChallenges)
      .values({
        userId: user.id,
        providerId: provider.id,
        email: user.email,
        otpHash,
        expiresAt,
        attempts: 0,
        maxAttempts: OTP_MAX_ATTEMPTS,
        resendAvailableAt,
        resendCount: params.isResend ? (latestActive?.resendCount ?? 0) + 1 : 0,
        ipAddress: params.ipAddress ?? null,
        userAgent: params.userAgent ?? null,
      })
      .returning();

    if (!createdChallenge) {
      throw new ProviderAuthError(
        "OTP_ISSUE_FAILED",
        "Unable to issue verification code right now.",
        500
      );
    }

    return {
      user,
      provider,
      otpCode,
      challengeId: createdChallenge.id,
    };
  });

  // Deliver OTP email outside the DB lock so SMTP network latency never stalls DB connections.
  // If delivery fails, invalidate this challenge immediately so the provider is not locked in cooldown.
  try {
    await sendProviderOtpEmail({
      toEmail: issuedTx.user.email,
      providerName: issuedTx.user.name,
      organizationName: issuedTx.provider.organizationName,
      otpCode: issuedTx.otpCode,
      ipAddress: params.ipAddress,
    });
  } catch (mailErr) {
    try {
      await db
        .update(providerOtpChallenges)
        .set({ invalidatedAt: new Date() })
        .where(
          and(
            eq(providerOtpChallenges.id, issuedTx.challengeId),
            isNull(providerOtpChallenges.consumedAt)
          )
        );
    } catch (invErr) {
      console.error("[ProviderAuth] Challenge invalidation after SMTP failure failed", {
        providerId: issuedTx.provider.id,
        challengeId: issuedTx.challengeId,
        error: sanitizeErrorForServerLog(invErr),
      });
    }

    await safeRecordProviderAuthAudit(
      {
        adminUserId: issuedTx.user.id,
        adminEmail: issuedTx.user.email,
        action: "PROVIDER_OTP_DELIVERY_FAILED",
        entityType: "PROVIDER_AUTH",
        entityId: issuedTx.provider.id,
        summary: `Failed to deliver Provider Portal OTP email for ${issuedTx.provider.organizationName}; challenge invalidated.`,
        outcome: "FAILURE",
        newState: {
          actorType: "PROVIDER",
          actorRole: "PROVIDER",
          providerId: issuedTx.provider.id,
          challengeId: issuedTx.challengeId,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      "otp_delivery_failed",
      db,
      `provider-otp-delivery-failed:${issuedTx.challengeId}`
    );

    throw mailErr;
  }

  // Audit persistence is deliberately decoupled from SMTP delivery so an audit write
  // failure NEVER misreports a successfully delivered OTP email as failed or causes duplicate sends.
  await safeRecordProviderAuthAudit(
    {
      adminUserId: issuedTx.user.id,
      adminEmail: issuedTx.user.email,
      action: params.isResend ? "PROVIDER_OTP_RESENT" : "PROVIDER_OTP_ISSUED",
      entityType: "PROVIDER_AUTH",
      entityId: issuedTx.provider.id,
      summary: `Issued Provider Portal login OTP for ${issuedTx.provider.organizationName}`,
      outcome: "SUCCESS",
      newState: {
        actorType: "PROVIDER",
        actorRole: "PROVIDER",
        providerId: issuedTx.provider.id,
        challengeId: issuedTx.challengeId,
      },
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    },
    params.isResend ? "otp_resent" : "otp_issued",
    db,
    `provider-otp-issued:${issuedTx.challengeId}`
  );

  return {
    email: issuedTx.user.email,
    expiresInSeconds: OTP_EXPIRY_MINUTES * 60,
    resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
  };
}

export async function verifyProviderOtpAndCreateSession(params: {
  email: string;
  otp: string;
  ipAddress?: string;
  userAgent?: string;
}): Promise<{
  provider: AuthenticatedProvider;
  sessionToken: string;
  csrfToken: string;
  sessionMaxAgeSeconds: number;
}> {
  const initialEligible = await verifyProviderEligibilityByEmail(params.email, {
    ipAddress: params.ipAddress,
    userAgent: params.userAgent,
    recordRejectionAudit: true,
  });

  const txOutcome = await db.transaction(async (tx) => {
    // Database-level row lock serializes concurrent verification attempts and issuance races
    // across all server instances (never relies on process-local memory locks).
    await lockRowForUpdate(
      tx
        .select({ id: providers.id })
        .from(providers)
        .where(eq(providers.id, initialEligible.provider.id))
        .limit(1)
    );

    const { user, provider } = await verifyProviderEligibilityByEmail(
      params.email,
      {
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
        recordRejectionAudit: true,
      },
      tx
    );

    const now = new Date();
    const activeList = await tx
      .select()
      .from(providerOtpChallenges)
      .where(
        and(
          eq(providerOtpChallenges.userId, user.id),
          isNull(providerOtpChallenges.consumedAt),
          isNull(providerOtpChallenges.invalidatedAt)
        )
      )
      .orderBy(desc(providerOtpChallenges.createdAt))
      .limit(1);

    const challenge = activeList[0];
    if (!challenge) {
      return {
        ok: false as const,
        error: new ProviderAuthError(
          "OTP_NOT_FOUND",
          "No active verification code found. Please request a new code.",
          400
        ),
      };
    }

    if (challenge.expiresAt <= now) {
      await tx
        .update(providerOtpChallenges)
        .set({ invalidatedAt: now })
        .where(eq(providerOtpChallenges.id, challenge.id));
      return {
        ok: false as const,
        error: new ProviderAuthError(
          "OTP_EXPIRED",
          "Verification code has expired. Please request a new code.",
          400
        ),
      };
    }

    if (challenge.attempts >= challenge.maxAttempts) {
      await tx
        .update(providerOtpChallenges)
        .set({ invalidatedAt: now })
        .where(eq(providerOtpChallenges.id, challenge.id));
      return {
        ok: false as const,
        error: new ProviderAuthError(
          "OTP_MAX_ATTEMPTS_EXCEEDED",
          "Maximum verification attempts exceeded. Please request a new code.",
          429
        ),
      };
    }

    const validOtp = verifyProviderOtpHash(
      user.email,
      params.otp,
      challenge.otpHash
    );

    if (!validOtp) {
      const [incremented] = await tx
        .update(providerOtpChallenges)
        .set({
          attempts: sql`${providerOtpChallenges.attempts} + 1`,
        })
        .where(
          and(
            eq(providerOtpChallenges.id, challenge.id),
            isNull(providerOtpChallenges.consumedAt),
            isNull(providerOtpChallenges.invalidatedAt)
          )
        )
        .returning();

      const nextAttempts = incremented?.attempts ?? challenge.attempts + 1;
      const locked = nextAttempts >= challenge.maxAttempts;
      if (locked) {
        await tx
          .update(providerOtpChallenges)
          .set({ invalidatedAt: now })
          .where(eq(providerOtpChallenges.id, challenge.id));
      }

      return {
        ok: false as const,
        auditDedupeKey: `provider-otp-verify-failed:${challenge.id}:attempt-${nextAttempts}`,
        auditInput: {
          adminUserId: user.id,
          adminEmail: user.email,
          action: "PROVIDER_OTP_VERIFICATION_FAILED",
          entityType: "PROVIDER_AUTH",
          entityId: provider.id,
          summary: locked
            ? `Provider OTP locked after ${nextAttempts} failed attempts for ${provider.organizationName}`
            : `Invalid Provider OTP attempt (${nextAttempts}/${challenge.maxAttempts})`,
          outcome: "DENIED" as const,
          newState: {
            actorType: "PROVIDER",
            actorRole: "PROVIDER",
            providerId: provider.id,
            attempts: nextAttempts,
            locked,
          },
          ipAddress: params.ipAddress,
          userAgent: params.userAgent,
        },
        error: new ProviderAuthError(
          locked ? "OTP_MAX_ATTEMPTS_EXCEEDED" : "INVALID_OTP",
          locked
            ? "Maximum verification attempts exceeded. Please request a new code."
            : `Invalid verification code. ${Math.max(0, challenge.maxAttempts - nextAttempts)} attempts remaining.`,
          locked ? 429 : 400
        ),
      };
    }

    // Single-use atomic consumption guard
    const consumedRows = await tx
      .update(providerOtpChallenges)
      .set({ consumedAt: now })
      .where(
        and(
          eq(providerOtpChallenges.id, challenge.id),
          isNull(providerOtpChallenges.consumedAt),
          isNull(providerOtpChallenges.invalidatedAt),
          gt(providerOtpChallenges.expiresAt, now),
          lt(providerOtpChallenges.attempts, challenge.maxAttempts)
        )
      )
      .returning({ id: providerOtpChallenges.id });

    if (consumedRows.length === 0) {
      return {
        ok: false as const,
        error: new ProviderAuthError(
          "OTP_ALREADY_CONSUMED",
          "This verification code has already been used or invalidated.",
          409
        ),
      };
    }

    const rawSessionToken = generateSessionToken();
    const sessionTokenHash = hashProviderSessionToken(rawSessionToken);
    const csrfToken = generateCsrfToken();
    const sessionMaxAgeSeconds = PROVIDER_SESSION_TTL_HOURS * 60 * 60;
    const sessionExpiresAt = new Date(
      now.getTime() + sessionMaxAgeSeconds * 1000
    );

    const [createdSession] = await tx
      .insert(providerSessions)
      .values({
        userId: user.id,
        providerId: provider.id,
        sessionTokenHash,
        csrfToken,
        ipAddress: params.ipAddress ?? null,
        userAgent: params.userAgent ?? null,
        expiresAt: sessionExpiresAt,
        lastActiveAt: now,
      })
      .returning();

    await tx
      .update(users)
      .set({ lastLoginAt: now, updatedAt: now })
      .where(eq(users.id, user.id));

    return {
      ok: true as const,
      user,
      provider,
      now,
      session: createdSession!,
      rawSessionToken,
      csrfToken,
      sessionMaxAgeSeconds,
      sessionExpiresAt,
    };
  });

  if (!txOutcome.ok) {
    if ("auditInput" in txOutcome && txOutcome.auditInput) {
      await safeRecordProviderAuthAudit(
        txOutcome.auditInput,
        "otp_verification_failed",
        db,
        "auditDedupeKey" in txOutcome ? txOutcome.auditDedupeKey : undefined
      );
    }
    throw txOutcome.error;
  }

  await safeRecordProviderAuthAudit(
    {
      adminUserId: txOutcome.user.id,
      adminEmail: txOutcome.user.email,
      action: "PROVIDER_LOGIN_SUCCEEDED",
      entityType: "PROVIDER_AUTH",
      entityId: txOutcome.provider.id,
      summary: `Provider user authenticated for ${txOutcome.provider.organizationName}`,
      outcome: "SUCCESS",
      newState: {
        actorType: "PROVIDER",
        actorRole: "PROVIDER",
        providerId: txOutcome.provider.id,
        sessionId: txOutcome.session.id,
      },
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
    },
    "login_succeeded",
    db,
    `provider-login:${txOutcome.session.id}`
  );

  const authenticatedProvider: AuthenticatedProvider = {
    userId: txOutcome.user.id,
    email: txOutcome.user.email,
    name: txOutcome.user.name,
    phone: txOutcome.user.phone,
    status: txOutcome.user.status,
    providerId: txOutcome.provider.id,
    organizationName: txOutcome.provider.organizationName,
    registrationNumber: txOutcome.provider.registrationNumber,
    verificationStatus: txOutcome.provider.verificationStatus,
    subscriptionTier: txOutcome.provider.subscriptionTier,
    subscriptionActive: txOutcome.provider.subscriptionActive,
    isPublished: txOutcome.provider.isPublished,
    sessionId: txOutcome.session.id,
    csrfToken: txOutcome.csrfToken,
    lastLoginAt: txOutcome.now.toISOString(),
    sessionExpiresAt: txOutcome.sessionExpiresAt.toISOString(),
  };

  return {
    provider: authenticatedProvider,
    sessionToken: txOutcome.rawSessionToken,
    csrfToken: txOutcome.csrfToken,
    sessionMaxAgeSeconds: txOutcome.sessionMaxAgeSeconds,
  };
}

/**
 * Validates a Provider Portal session cookie against `provider_sessions`, live `users`,
 * active `user_roles`, and approved `providers` state.
 * Never authenticates admin sessions or suspended/unapproved providers.
 */
export async function validateProviderSessionToken(
  rawSessionToken?: string | null
): Promise<AuthenticatedProvider | null> {
  if (!rawSessionToken || rawSessionToken.trim().length < 16) {
    return null;
  }

  let tokenHash: string;
  try {
    tokenHash = hashProviderSessionToken(rawSessionToken.trim());
  } catch {
    return null;
  }

  const now = new Date();
  const [session] = await db
    .select()
    .from(providerSessions)
    .where(
      and(
        eq(providerSessions.sessionTokenHash, tokenHash),
        isNull(providerSessions.revokedAt),
        gt(providerSessions.expiresAt, now)
      )
    )
    .limit(1);

  if (!session) {
    return null;
  }

  const [userRows, roleRows, providerRows] = await Promise.all([
    db.select().from(users).where(eq(users.id, session.userId)).limit(1),
    db
      .select()
      .from(userRoles)
      .where(
        and(eq(userRoles.userId, session.userId), eq(userRoles.isActive, true))
      ),
    db
      .select()
      .from(providers)
      .where(
        and(
          eq(providers.id, session.providerId),
          eq(providers.ownerUserId, session.userId)
        )
      )
      .limit(1),
  ]);

  const user = userRows[0];
  const provider = providerRows[0];
  const hasProviderRole = roleRows.some((r) => r.role === "PROVIDER");

  if (
    !user ||
    user.status !== "ACTIVE" ||
    user.role !== "PROVIDER" ||
    !hasProviderRole ||
    !provider ||
    provider.verificationStatus !== "APPROVED"
  ) {
    return null;
  }

  // Throttle lastActiveAt writes (every 5 minutes)
  if (now.getTime() - session.lastActiveAt.getTime() > 5 * 60 * 1000) {
    try {
      await db
        .update(providerSessions)
        .set({ lastActiveAt: now })
        .where(eq(providerSessions.id, session.id));
    } catch {
      // Non-critical session heartbeat update
    }
  }

  return {
    userId: user.id,
    email: user.email,
    name: user.name,
    phone: user.phone,
    status: user.status,
    providerId: provider.id,
    organizationName: provider.organizationName,
    registrationNumber: provider.registrationNumber,
    verificationStatus: provider.verificationStatus,
    subscriptionTier: provider.subscriptionTier,
    subscriptionActive: provider.subscriptionActive,
    isPublished: provider.isPublished,
    sessionId: session.id,
    csrfToken: session.csrfToken,
    lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
    sessionExpiresAt: session.expiresAt.toISOString(),
  };
}

export interface ProviderRegistrationInput {
  ownerName: string;
  email: string;
  contactEmail?: string;
  contactPhone: string;
  organizationName: string;
  registrationNumber: string;
  taxId?: string | null;
  website?: string | null;
  address: string;
  city: string;
  state: string;
  postalCode: string;
  yearsInOperation?: number;
}

/**
 * Public self-service provider onboarding application.
 *
 * Security guarantees:
 * 1. Accepts any valid normal email address (e.g. `abcd@gmail.com`) — no special keyword required.
 * 2. Never overwrites existing Admin, Parent, or Provider user accounts (returns 409).
 * 3. Always starts in `PENDING` verification status (`isPublished: false`, `subscriptionActive: false`).
 *    Newly registered providers cannot authenticate into the Provider Portal until an Admin
 *    reviews and approves their organization.
 */
export async function registerProviderApplication(
  input: ProviderRegistrationInput,
  ctx?: { ipAddress?: string; userAgent?: string }
): Promise<{
  providerId: string;
  verificationId: string;
  organizationName: string;
  email: string;
  verificationStatus: "PENDING";
}> {
  const email = input.email.trim().toLowerCase();
  const contactEmail =
    input.contactEmail && input.contactEmail.trim()
      ? input.contactEmail.trim().toLowerCase()
      : email;
  const registrationNumber = input.registrationNumber.trim();
  const website =
    input.website && input.website.trim() ? input.website.trim() : null;
  const taxId = input.taxId && input.taxId.trim() ? input.taxId.trim() : null;
  const now = new Date();

  try {
    return await db.transaction(async (tx) => {
      const [existingUser] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, email))
        .limit(1);

      if (existingUser) {
        throw new ProviderAuthError(
          "EMAIL_ALREADY_REGISTERED",
          "An account with this email address already exists. If your provider organization is already approved, sign in on the Provider Login page.",
          409
        );
      }

      const [existingReg] = await tx
        .select({ id: providers.id })
        .from(providers)
        .where(eq(providers.registrationNumber, registrationNumber))
        .limit(1);

      if (existingReg) {
        throw new ProviderAuthError(
          "REGISTRATION_NUMBER_EXISTS",
          "A provider organization with this registration number is already registered.",
          409
        );
      }

      const [createdUser] = await tx
        .insert(users)
        .values({
          email,
          name: input.ownerName.trim(),
          phone: input.contactPhone.trim(),
          role: "PROVIDER",
          status: "ACTIVE",
          emailVerified: false,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      if (!createdUser) {
        throw new ProviderAuthError(
          "REGISTRATION_FAILED",
          "Unable to create provider account right now.",
          500
        );
      }

      await tx.insert(userRoles).values({
        userId: createdUser.id,
        role: "PROVIDER",
        isActive: true,
        createdAt: now,
      });

      const [createdProvider] = await tx
        .insert(providers)
        .values({
          ownerUserId: createdUser.id,
          organizationName: input.organizationName.trim(),
          registrationNumber,
          taxId,
          contactEmail,
          contactPhone: input.contactPhone.trim(),
          website,
          address: input.address.trim(),
          city: input.city.trim(),
          state: input.state.trim(),
          postalCode: input.postalCode.trim(),
          verificationStatus: "PENDING",
          subscriptionTier: "STANDARD",
          subscriptionActive: false,
          isPublished: false,
          yearsInOperation: input.yearsInOperation ?? 1,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      if (!createdProvider) {
        throw new ProviderAuthError(
          "REGISTRATION_FAILED",
          "Unable to create provider organization right now.",
          500
        );
      }

      const [createdVerification] = await tx
        .insert(providerVerifications)
        .values({
          providerId: createdProvider.id,
          status: "PENDING",
          submittedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      await tx.insert(verificationReviewHistory).values({
        subjectType: "PROVIDER",
        subjectId: createdProvider.id,
        verificationId: createdVerification?.id ?? null,
        previousStatus: null,
        newStatus: "PENDING",
        decision: "SUBMITTED",
        reviewerId: null,
        reviewerEmail: email,
        reviewComments: "Self-service provider application submitted.",
        createdAt: now,
      });

      await recordAdminAuditLog(
        {
          adminUserId: createdUser.id,
          adminEmail: email,
          action: "PROVIDER_REGISTRATION_SUBMITTED",
          entityType: "PROVIDER",
          entityId: createdProvider.id,
          summary: `Provider application submitted for ${createdProvider.organizationName} (${email}) — awaiting admin verification`,
          outcome: "SUCCESS",
          newState: {
            providerId: createdProvider.id,
            organizationName: createdProvider.organizationName,
            registrationNumber,
            verificationStatus: "PENDING",
          },
          ipAddress: ctx?.ipAddress,
          userAgent: ctx?.userAgent,
        },
        tx
      );

      return {
        providerId: createdProvider.id,
        verificationId: createdVerification?.id ?? createdProvider.id,
        organizationName: createdProvider.organizationName,
        email: createdUser.email,
        verificationStatus: "PENDING" as const,
      };
    });
  } catch (err) {
    if (err instanceof ProviderAuthError) {
      throw err;
    }
    const pgCode =
      (err as { code?: string; cause?: { code?: string } })?.code ??
      (err as { cause?: { code?: string } })?.cause?.code;
    if (pgCode === "23505") {
      throw new ProviderAuthError(
        "DUPLICATE_PROVIDER_REGISTRATION",
        "An account with this email or registration number is already registered.",
        409
      );
    }
    throw err;
  }
}

export async function revokeProviderSession(params: {
  rawSessionToken?: string | null;
  reason?: string;
  ipAddress?: string;
  userAgent?: string;
}): Promise<void> {
  if (!params.rawSessionToken) return;
  let tokenHash: string;
  try {
    tokenHash = hashProviderSessionToken(params.rawSessionToken.trim());
  } catch {
    return;
  }

  const now = new Date();
  const [revoked] = await db
    .update(providerSessions)
    .set({
      revokedAt: now,
      revokedReason: params.reason ?? "PROVIDER_LOGOUT",
    })
    .where(
      and(
        eq(providerSessions.sessionTokenHash, tokenHash),
        isNull(providerSessions.revokedAt)
      )
    )
    .returning();

  if (revoked) {
    const [u] = await db
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, revoked.userId))
      .limit(1);
    await safeRecordProviderAuthAudit(
      {
        adminUserId: revoked.userId,
        adminEmail: u?.email ?? "provider",
        action: "PROVIDER_LOGOUT",
        entityType: "PROVIDER_AUTH",
        entityId: revoked.providerId,
        summary: `Revoked Provider Portal session (${params.reason ?? "PROVIDER_LOGOUT"})`,
        outcome: "SUCCESS",
        newState: {
          actorType: "PROVIDER",
          actorRole: "PROVIDER",
          providerId: revoked.providerId,
          sessionId: revoked.id,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      "logout",
      db,
      `provider-logout:${revoked.id}`
    );
  }
}
