import { ZodError } from "zod";
import type { AdminPermission, AuthenticatedAdmin } from "../lib/admin/types";
import {
  addIncidentNoteSchema,
  adminCreateProviderSchema,
  approveCaregiverVerificationSchema,
  approveCenterVerificationSchema,
  approveVerificationDocumentSchema,
  approveVerificationSchema,
  assignCaregiverSchema,
  attendanceCorrectionSchema,
  availabilityQuerySchema,
  cancelBookingSchema,
  checkInChildSchema,
  checkOutChildSchema,
  cleanupExpiredHoldsSchema,
  confirmBookingSchema,
  confirmGuardianPickupSchema,
  createAuthorizedPickupSchema,
  createAvailabilityExceptionSchema,
  createBookingSchema,
  createCaregiverShiftSchema,
  createEmergencyPickupRequestSchema,
  executeBookingReconciliationSchema,
  processOutboxBatchSchema,
  rejectBookingSchema,
  rejectCaregiverVerificationSchema,
  rejectCenterVerificationSchema,
  rejectVerificationDocumentSchema,
  rejectVerificationSchema,
  requestCenterDocumentsSchema,
  requestDocumentsSchema,
  requestOtpSchema,
  rescheduleBookingSchema,
  resendGuardianPickupChallengeSchema,
  resendOtpSchema,
  retryOutboxItemSchema,
  reviewEmergencyPickupRequestSchema,
  revokeAuthorizedPickupSchema,
  runMaintenanceCycleSchema,
  updateBookingStatusSchema,
  updateCaregiverShiftSchema,
  updateCenterStatusSchema,
  updateChildAgeVerificationSchema,
  updateIncidentStatusSchema,
  updatePlatformSettingsSchema,
  updateUserStatusSchema,
  uploadVerificationDocumentSchema,
  upsertAvailabilityRulesSchema,
  upsertBookingPolicySchema,
  upsertCapacityRulesSchema,
  verifyOtpSchema,
} from "../lib/admin/validation";
import { GuardianMailDeliveryError } from "./mail/guardian-verification.mail";
import { AdminMailDeliveryError } from "./mail/nodemailer";
import { checkRateLimit } from "./middleware/rate-limit";
import {
  ADMIN_CSRF_COOKIE_NAME,
  ADMIN_CSRF_HEADER_NAME,
  ADMIN_SESSION_COOKIE_NAME,
  ADMIN_SESSION_TTL_HOURS,
  AdminCryptoSecretError,
  verifyCsrfToken,
  verifySignedDocumentAccessToken,
} from "./security/crypto";
import { hasAdminPermission } from "./security/permissions";
import {
  AdminAuthError,
  issueAdminOtpChallenge,
  revokeAdminSession,
  validateAdminSessionToken,
  verifyAdminOtpAndCreateSession,
} from "./services/admin-auth.service";
import { recordAdminAuditLog } from "./services/audit.service";
import { getSecurityAuditOutboxMetrics } from "./services/security-audit-reliability.service";
import {
  checkInChild,
  checkOutChild,
  getBookingAttendanceHistory,
  getCenterAttendanceSummary,
  recordAttendanceCorrection,
} from "./services/attendance.service";
import {
  checkCenterAvailability,
  getCenterAvailabilitySlots,
  getCenterCapacityOverview,
} from "./services/availability.service";
import {
  cancelBooking,
  confirmBooking,
  createBooking,
  getBookingQuote,
  listBookingAllocations,
  rejectBooking,
  rescheduleBooking,
} from "./services/booking.service";
import {
  executeHistoricalBookingReconciliation,
  inspectHistoricalBookingReconciliation,
} from "./services/booking-reconciliation.service";
import {
  cleanupExpiredBookingHolds,
  createCenterAvailabilityException,
  getCenterAvailabilityRules,
  getCenterBookingPolicy,
  getCenterCapacityRules,
  getCenterCapacityUtilization,
  inspectPhase3HistoricalBookingImpact,
  listCenterAvailabilityExceptions,
  upsertCenterAvailabilityRules,
  upsertCenterBookingPolicy,
  upsertCenterCapacityRules,
} from "./services/capacity.service";
import {
  assignCaregiverToBooking,
  cancelCaregiverShift,
  createCaregiverShift,
  getCenterCaregiverCoverage,
  listCaregiverShifts,
  updateCaregiverShift,
} from "./services/caregiver-scheduling.service";
import {
  evaluateChildAgeEligibility,
  updateChildAgeVerification,
} from "./services/child-eligibility.service";
import {
  createEmergencyPickupRequest,
  getEmergencyPickupRequestById,
  listEmergencyPickupRequests,
  reviewEmergencyPickupRequest,
} from "./services/emergency-pickup.service";
import {
  listBookingNotificationOutbox,
  processNotificationOutboxBatch,
  retryNotificationOutboxItem,
} from "./services/notification-outbox.worker";
import { inspectAdminPermissionsImpactReport } from "./services/permissions-diagnostics.service";
import {
  confirmPickupAuthorizationByGuardian,
  createChildPickupAuthorization,
  listChildAuthorizedPickups,
  resendGuardianPickupChallenge,
  revokePickupAuthorization,
} from "./services/pickup-authorization.service";
import {
  getScheduledMaintenanceStatus,
  runScheduledMaintenanceCycle,
} from "./services/scheduled-maintenance.service";
import { validateRuntimeConfiguration } from "./config/runtime-config";
import {
  getAdminDashboardActivity,
  getAdminDashboardAnalytics,
  getAdminDashboardStats,
} from "./services/dashboard.service";
import { isMalwareScannerConfigured } from "./services/document-scanner.service";
import {
  getActiveDocumentStorageDriverInfo,
  MAX_DOCUMENT_SIZE_BYTES,
  readAuthorizedDocumentContent,
  runAndPersistDocumentScan,
  uploadAndRegisterVerificationDocument,
} from "./services/document-storage.service";
import {
  addAdminIncidentNote,
  approveCaregiverVerification,
  approveCenterVerification,
  approveProviderVerification,
  approveVerificationDocument,
  createAdminProvider,
  getAdminBookingById,
  getAdminBookingHistory,
  getAdminCaregiverVerificationById,
  getAdminCenterById,
  getAdminCenterVerificationById,
  getAdminIncidentById,
  getAdminPlatformSettings,
  getAdminProviderById,
  getAdminReportsData,
  getAdminUserById,
  getAdminVerificationDocumentById,
  inspectHistoricalCleanDocumentsImpact,
  listAdminAuditLogs,
  listAdminBookings,
  listAdminCaregiverVerifications,
  listAdminCenters,
  listAdminCenterVerifications,
  listAdminIncidents,
  listAdminProviders,
  listAdminUsers,
  listAdminVerificationDocuments,
  listAdminVerifications,
  rejectCaregiverVerification,
  rejectCenterVerification,
  rejectProviderVerification,
  rejectVerificationDocument,
  requestCenterDocuments,
  requestProviderDocuments,
  transitionAdminBookingStatus,
  updateAdminCenterStatus,
  updateAdminIncidentStatus,
  updateAdminPlatformSettings,
  updateAdminUserStatus,
} from "./services/operations.service";

export interface UnifiedApiRequest {
  method: string;
  segments: string[];
  query: Record<string, string | undefined>;
  body: unknown;
  cookies: Record<string, string | undefined>;
  headers: Record<string, string | undefined>;
  ipAddress: string;
  userAgent: string;
}

export interface CookieInstruction {
  name: string;
  value: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "lax" | "strict";
  path: string;
  maxAge: number;
}

export interface UnifiedApiResponse {
  status: number;
  body: Record<string, unknown>;
  cookiesToSet?: CookieInstruction[];
  headers?: Record<string, string>;
}

function buildAuthCookies(
  rawSessionToken: string,
  csrfToken: string
): CookieInstruction[] {
  const isProd = process.env.NODE_ENV === "production";
  const maxAge = ADMIN_SESSION_TTL_HOURS * 3600;

  return [
    {
      name: ADMIN_SESSION_COOKIE_NAME,
      value: rawSessionToken,
      httpOnly: true,
      secure: isProd,
      sameSite: "lax",
      path: "/",
      maxAge,
    },
    {
      name: ADMIN_CSRF_COOKIE_NAME,
      value: csrfToken,
      httpOnly: false,
      secure: isProd,
      sameSite: "strict",
      path: "/",
      maxAge,
    },
  ];
}

function buildClearAuthCookies(): CookieInstruction[] {
  const isProd = process.env.NODE_ENV === "production";
  return [
    {
      name: ADMIN_SESSION_COOKIE_NAME,
      value: "",
      httpOnly: true,
      secure: isProd,
      sameSite: "lax",
      path: "/",
      maxAge: 0,
    },
    {
      name: ADMIN_CSRF_COOKIE_NAME,
      value: "",
      httpOnly: false,
      secure: isProd,
      sameSite: "strict",
      path: "/",
      maxAge: 0,
    },
  ];
}

function validateMutatingRequestOrigin(req: UnifiedApiRequest): void {
  const originHeader = req.headers["origin"];
  const refererHeader = req.headers["referer"];
  const hostHeader = req.headers["x-forwarded-host"] || req.headers["host"];

  if (!originHeader && !refererHeader) {
    return;
  }

  const allowedHosts = new Set<string>();
  if (hostHeader) {
    allowedHosts.add(hostHeader.split(",")[0]!.trim().toLowerCase());
  }

  const configuredAppUrl = process.env.NEXT_PUBLIC_APP_URL;
  if (configuredAppUrl) {
    try {
      allowedHosts.add(new URL(configuredAppUrl).host.toLowerCase());
    } catch {
      // Ignore malformed NEXT_PUBLIC_APP_URL
    }
  }

  if (allowedHosts.size === 0) {
    return;
  }

  const candidateUrl = originHeader || refererHeader;
  if (candidateUrl) {
    try {
      const parsedHost = new URL(candidateUrl).host.toLowerCase();
      if (!allowedHosts.has(parsedHost)) {
        throw new AdminAuthError(
          "CSRF_ORIGIN_MISMATCH",
          "Cross-origin administrative mutation request rejected.",
          403
        );
      }
    } catch (err) {
      if (err instanceof AdminAuthError) throw err;
      throw new AdminAuthError(
        "CSRF_ORIGIN_MISMATCH",
        "Invalid request origin header.",
        403
      );
    }
  }
}

export async function requireAuthenticatedAdmin(
  req: UnifiedApiRequest,
  enforceCsrfForMutating = true
): Promise<AuthenticatedAdmin> {
  const rawToken = req.cookies[ADMIN_SESSION_COOKIE_NAME];
  const admin = await validateAdminSessionToken(rawToken);

  if (!admin) {
    throw new AdminAuthError(
      "UNAUTHORIZED_ADMIN_SESSION",
      "Authentication required. Please sign in to the Little Steps Admin Portal.",
      401
    );
  }

  const isMutating = ["POST", "PATCH", "PUT", "DELETE"].includes(
    req.method.toUpperCase()
  );

  if (enforceCsrfForMutating && isMutating) {
    validateMutatingRequestOrigin(req);

    const headerCsrf =
      req.headers[ADMIN_CSRF_HEADER_NAME] ||
      req.headers[ADMIN_CSRF_HEADER_NAME.toUpperCase()];
    const cookieCsrf = req.cookies[ADMIN_CSRF_COOKIE_NAME];

    const matchesSessionCsrf =
      Boolean(headerCsrf) && verifyCsrfToken(headerCsrf!, admin.csrfToken);
    const matchesCookieCsrf =
      !cookieCsrf || (Boolean(headerCsrf) && verifyCsrfToken(headerCsrf!, cookieCsrf));

    if (!matchesSessionCsrf || !matchesCookieCsrf) {
      await recordAdminAuditLog({
        adminUserId: admin.id,
        adminEmail: admin.email,
        action: "ADMIN_CSRF_VALIDATION_FAILED",
        entityType: "ADMIN_SESSION",
        entityId: admin.sessionId,
        summary: `Rejected mutating request (${req.method.toUpperCase()} /${req.segments.join("/")}) due to invalid or missing CSRF token`,
        outcome: "DENIED",
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });

      throw new AdminAuthError(
        "CSRF_VALIDATION_FAILED",
        "Invalid or missing CSRF security token.",
        403
      );
    }
  }

  return admin;
}

/**
 * Centralized server-side permission guard.
 * Kept strictly separate from session authentication (`requireAuthenticatedAdmin`).
 */
export async function requireAdminPermission(
  admin: AuthenticatedAdmin,
  requiredPermission: AdminPermission,
  req: UnifiedApiRequest,
  routeKey: string
): Promise<void> {
  if (hasAdminPermission(admin, requiredPermission)) {
    return;
  }

  await recordAdminAuditLog({
    adminUserId: admin.id,
    adminEmail: admin.email,
    action: "UNAUTHORIZED_ADMIN_ACCESS_ATTEMPT",
    entityType: "ADMIN_PERMISSION",
    entityId: admin.id,
    summary: `Denied ${admin.email} (${admin.role}) access to ${routeKey}: missing required permission '${requiredPermission}'`,
    outcome: "DENIED",
    newState: {
      routeKey,
      requiredPermission,
      role: admin.role,
    },
    ipAddress: req.ipAddress,
    userAgent: req.userAgent,
  });

  throw new AdminAuthError(
    "INSUFFICIENT_ADMIN_PERMISSIONS",
    `Access denied. Required permission '${requiredPermission}' is not granted to your administrator profile.`,
    403
  );
}

function sanitizeErrorForServerLog(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    const redactedMessage = error.message
      .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[REDACTED_DB_URI]")
      .replace(/\b[0-9a-fA-F]{48,}\b/g, "[REDACTED_HEX_TOKEN]");
    return {
      name: error.name,
      message: redactedMessage,
    };
  }
  return { name: "UnknownError" };
}

export async function dispatchAdminApiRequest(
  req: UnifiedApiRequest
): Promise<UnifiedApiResponse> {
  const method = req.method.toUpperCase();
  const routeKey = `${method} /${req.segments.join("/")}`;

  try {
    // ==========================================
    // 1. Admin Auth Endpoints
    // ==========================================

    if (routeKey === "POST /auth/request-otp") {
      const parsed = requestOtpSchema.parse(req.body);
      const [ipLimit, acctLimit] = await Promise.all([
        checkRateLimit(`otp-req-ip:${req.ipAddress}`, 10, 10 * 60_000),
        checkRateLimit(`otp-req-acct:${parsed.email}`, 5, 10 * 60_000),
      ]);

      if (!ipLimit.allowed || !acctLimit.allowed) {
        return {
          status: 429,
          body: {
            success: false,
            error: {
              code: "RATE_LIMIT_EXCEEDED",
              message:
                "Too many OTP requests. Please wait before trying again.",
            },
          },
        };
      }

      const result = await issueAdminOtpChallenge({
        email: parsed.email,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
        isResend: false,
      });

      return {
        status: 200,
        body: {
          success: true,
          message:
            "A 6-digit verification code has been sent to your registered admin email.",
          data: result,
        },
      };
    }

    if (routeKey === "POST /auth/resend-otp") {
      const parsed = resendOtpSchema.parse(req.body);
      const [ipLimit, acctLimit] = await Promise.all([
        checkRateLimit(`otp-resend-ip:${req.ipAddress}`, 10, 10 * 60_000),
        checkRateLimit(`otp-resend-acct:${parsed.email}`, 5, 10 * 60_000),
      ]);

      if (!ipLimit.allowed || !acctLimit.allowed) {
        return {
          status: 429,
          body: {
            success: false,
            error: {
              code: "RATE_LIMIT_EXCEEDED",
              message:
                "Too many OTP resend attempts. Please wait a few minutes.",
            },
          },
        };
      }

      const result = await issueAdminOtpChallenge({
        email: parsed.email,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
        isResend: true,
      });

      return {
        status: 200,
        body: {
          success: true,
          message:
            "A new 6-digit verification code has been sent to your admin email.",
          data: result,
        },
      };
    }

    if (routeKey === "POST /auth/verify-otp") {
      const parsed = verifyOtpSchema.parse(req.body);
      const [ipLimit, acctLimit] = await Promise.all([
        checkRateLimit(`otp-verify-ip:${req.ipAddress}`, 15, 10 * 60_000),
        checkRateLimit(`otp-verify-acct:${parsed.email}`, 10, 10 * 60_000),
      ]);

      if (!ipLimit.allowed || !acctLimit.allowed) {
        return {
          status: 429,
          body: {
            success: false,
            error: {
              code: "RATE_LIMIT_EXCEEDED",
              message:
                "Too many verification attempts. Please try again later.",
            },
          },
        };
      }

      const sessionResult = await verifyAdminOtpAndCreateSession({
        email: parsed.email,
        otp: parsed.otp,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });

      return {
        status: 200,
        cookiesToSet: buildAuthCookies(
          sessionResult.rawSessionToken,
          sessionResult.csrfToken
        ),
        body: {
          success: true,
          message: "Admin authentication successful.",
          data: {
            admin: sessionResult.admin,
          },
        },
      };
    }

    if (routeKey === "POST /auth/logout") {
      const rawToken = req.cookies[ADMIN_SESSION_COOKIE_NAME];
      await revokeAdminSession({
        rawSessionToken: rawToken,
        reason: "ADMIN_LOGOUT",
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });

      return {
        status: 200,
        cookiesToSet: buildClearAuthCookies(),
        body: {
          success: true,
          message: "Admin session terminated.",
          data: { loggedOut: true },
        },
      };
    }

    if (routeKey === "GET /auth/me") {
      const admin = await requireAuthenticatedAdmin(req, false);
      return {
        status: 200,
        body: {
          success: true,
          data: { admin },
        },
      };
    }

    // All subsequent endpoints require a valid authenticated administrator session (+ CSRF for mutations)
    const admin = await requireAuthenticatedAdmin(req, true);

    // ==========================================
    // 2. Dashboard Endpoints (`dashboard:read`)
    // ==========================================

    if (routeKey === "GET /dashboard/stats") {
      await requireAdminPermission(admin, "dashboard:read", req, routeKey);
      const stats = await getAdminDashboardStats();
      return { status: 200, body: { success: true, data: stats } };
    }

    if (routeKey === "GET /dashboard/analytics") {
      await requireAdminPermission(admin, "dashboard:read", req, routeKey);
      const analytics = await getAdminDashboardAnalytics({
        centerLimit: req.query.centerLimit
          ? Number(req.query.centerLimit)
          : undefined,
      });
      return { status: 200, body: { success: true, data: analytics } };
    }

    if (routeKey === "GET /dashboard/activity") {
      await requireAdminPermission(admin, "dashboard:read", req, routeKey);
      const activity = await getAdminDashboardActivity({
        limit: req.query.limit ? Number(req.query.limit) : undefined,
        auditLimit: req.query.auditLimit
          ? Number(req.query.auditLimit)
          : undefined,
        notificationLimit: req.query.notificationLimit
          ? Number(req.query.notificationLimit)
          : undefined,
      });
      return { status: 200, body: { success: true, data: activity } };
    }

    // ==========================================
    // 3. User Management Endpoints (`users:read` / `users:manage`)
    // ==========================================

    if (routeKey === "GET /users") {
      await requireAdminPermission(admin, "users:read", req, routeKey);
      const result = await listAdminUsers({
        search: req.query.search,
        role: req.query.role,
        status: req.query.status,
        page: req.query.page ? Number(req.query.page) : 1,
        limit: req.query.limit ? Number(req.query.limit) : 25,
      });
      return {
        status: 200,
        body: {
          success: true,
          data: result.items,
          meta: result.meta,
        },
      };
    }

    if (
      method === "GET" &&
      req.segments[0] === "users" &&
      req.segments.length === 2
    ) {
      await requireAdminPermission(admin, "users:read", req, routeKey);
      const user = await getAdminUserById(req.segments[1]);
      return { status: 200, body: { success: true, data: user } };
    }

    if (
      method === "PATCH" &&
      req.segments[0] === "users" &&
      req.segments.length === 3 &&
      req.segments[2] === "status"
    ) {
      await requireAdminPermission(admin, "users:manage", req, routeKey);
      const parsed = updateUserStatusSchema.parse(req.body);
      const updated = await updateAdminUserStatus({
        userId: req.segments[1],
        status: parsed.status,
        reason: parsed.reason,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: `Account status updated to ${parsed.status}.`,
          data: updated,
        },
      };
    }

    // ==========================================
    // 4. Provider & Verification Endpoints (`providers:read` / `providers:verify`)
    // ==========================================

    if (routeKey === "GET /providers") {
      await requireAdminPermission(admin, "providers:read", req, routeKey);
      const items = await listAdminProviders({
        search: req.query.search,
        verificationStatus: req.query.status,
      });
      return { status: 200, body: { success: true, data: items } };
    }

    if (routeKey === "POST /providers") {
      await requireAdminPermission(admin, "providers:verify", req, routeKey);
      const parsed = adminCreateProviderSchema.parse(req.body ?? {});
      const created = await createAdminProvider({
        ...parsed,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 201,
        body: {
          success: true,
          message: created.canSignInImmediately
            ? `Provider ${created.organizationName} created and approved. ${created.ownerEmail} can now sign in via OTP at /provider/login.`
            : `Provider ${created.organizationName} created in PENDING status and added to the verification queue.`,
          data: created,
        },
      };
    }

    if (
      method === "GET" &&
      req.segments[0] === "providers" &&
      req.segments.length === 2
    ) {
      await requireAdminPermission(admin, "providers:read", req, routeKey);
      const provider = await getAdminProviderById(req.segments[1]);
      return { status: 200, body: { success: true, data: provider } };
    }

    if (routeKey === "GET /verifications") {
      await requireAdminPermission(admin, "providers:read", req, routeKey);
      const items = await listAdminVerifications({
        status: req.query.status,
        search: req.query.search,
      });
      return { status: 200, body: { success: true, data: items } };
    }

    if (
      method === "POST" &&
      req.segments[0] === "verifications" &&
      req.segments.length === 3 &&
      req.segments[2] === "approve"
    ) {
      await requireAdminPermission(admin, "providers:verify", req, routeKey);
      const parsed = approveVerificationSchema.parse(req.body);
      const result = await approveProviderVerification({
        verificationId: req.segments[1],
        reviewComments: parsed.reviewComments,
        checklistState: parsed.checklistState,
        expiresAt: parsed.expiresAt,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Provider verification approved.",
          data: result,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "verifications" &&
      req.segments.length === 3 &&
      req.segments[2] === "reject"
    ) {
      await requireAdminPermission(admin, "providers:verify", req, routeKey);
      const parsed = rejectVerificationSchema.parse(req.body);
      const result = await rejectProviderVerification({
        verificationId: req.segments[1],
        rejectionReason: parsed.rejectionReason,
        reviewComments: parsed.reviewComments,
        suspendProvider: parsed.suspendProvider,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: parsed.suspendProvider
            ? "Provider verification suspended."
            : "Provider verification rejected.",
          data: result,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "verifications" &&
      req.segments.length === 3 &&
      req.segments[2] === "request-documents"
    ) {
      await requireAdminPermission(admin, "providers:verify", req, routeKey);
      const parsed = requestDocumentsSchema.parse(req.body);
      const result = await requestProviderDocuments({
        verificationId: req.segments[1],
        requestedDocuments: parsed.requestedDocuments,
        reviewComments: parsed.reviewComments,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Additional verification documents requested.",
          data: result,
        },
      };
    }

    // ==========================================
    // 4b. Centre Verification Endpoints (`providers:read` / `providers:verify`)
    // ==========================================

    if (routeKey === "GET /center-verifications") {
      await requireAdminPermission(admin, "providers:read", req, routeKey);
      const items = await listAdminCenterVerifications({
        status: req.query.status,
        search: req.query.search,
      });
      return { status: 200, body: { success: true, data: items } };
    }

    if (
      method === "GET" &&
      req.segments[0] === "center-verifications" &&
      req.segments.length === 2
    ) {
      await requireAdminPermission(admin, "providers:read", req, routeKey);
      const item = await getAdminCenterVerificationById(req.segments[1]);
      return { status: 200, body: { success: true, data: item } };
    }

    if (
      method === "POST" &&
      req.segments[0] === "center-verifications" &&
      req.segments.length === 3 &&
      req.segments[2] === "approve"
    ) {
      await requireAdminPermission(admin, "providers:verify", req, routeKey);
      const parsed = approveCenterVerificationSchema.parse(req.body);
      const result = await approveCenterVerification({
        idOrCenterId: req.segments[1],
        reviewComments: parsed.reviewComments,
        checklistState: parsed.checklistState,
        safetyComplianceNotes: parsed.safetyComplianceNotes,
        activateListing: parsed.activateListing,
        expiresAt: parsed.expiresAt,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Daycare centre verification approved and listing activated.",
          data: result,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "center-verifications" &&
      req.segments.length === 3 &&
      req.segments[2] === "reject"
    ) {
      await requireAdminPermission(admin, "providers:verify", req, routeKey);
      const parsed = rejectCenterVerificationSchema.parse(req.body);
      const result = await rejectCenterVerification({
        idOrCenterId: req.segments[1],
        rejectionReason: parsed.rejectionReason,
        reviewComments: parsed.reviewComments,
        suspendCenter: parsed.suspendCenter,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: parsed.suspendCenter
            ? "Daycare centre verification suspended."
            : "Daycare centre verification rejected.",
          data: result,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "center-verifications" &&
      req.segments.length === 3 &&
      req.segments[2] === "request-documents"
    ) {
      await requireAdminPermission(admin, "providers:verify", req, routeKey);
      const parsed = requestCenterDocumentsSchema.parse(req.body);
      const result = await requestCenterDocuments({
        idOrCenterId: req.segments[1],
        requestedDocuments: parsed.requestedDocuments,
        reviewComments: parsed.reviewComments,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Additional daycare centre verification documents requested.",
          data: result,
        },
      };
    }

    // ==========================================
    // 4c. Caregiver Verification Endpoints (`providers:read` / `providers:verify`)
    // ==========================================

    if (routeKey === "GET /caregiver-verifications") {
      await requireAdminPermission(admin, "providers:read", req, routeKey);
      const items = await listAdminCaregiverVerifications({
        status: req.query.status,
        search: req.query.search,
        centerId: req.query.centerId,
      });
      return { status: 200, body: { success: true, data: items } };
    }

    if (
      method === "GET" &&
      req.segments[0] === "caregiver-verifications" &&
      req.segments.length === 2
    ) {
      await requireAdminPermission(admin, "providers:read", req, routeKey);
      const item = await getAdminCaregiverVerificationById(req.segments[1]);
      return { status: 200, body: { success: true, data: item } };
    }

    if (
      method === "POST" &&
      req.segments[0] === "caregiver-verifications" &&
      req.segments.length === 3 &&
      req.segments[2] === "approve"
    ) {
      await requireAdminPermission(admin, "providers:verify", req, routeKey);
      const parsed = approveCaregiverVerificationSchema.parse(req.body);
      const result = await approveCaregiverVerification({
        idOrCaregiverId: req.segments[1],
        reviewComments: parsed.reviewComments,
        expiresAt: parsed.expiresAt,
        checklistState: parsed.checklistState,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Caregiver verification approved.",
          data: result,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "caregiver-verifications" &&
      req.segments.length === 3 &&
      req.segments[2] === "reject"
    ) {
      await requireAdminPermission(admin, "providers:verify", req, routeKey);
      const parsed = rejectCaregiverVerificationSchema.parse(req.body);
      const result = await rejectCaregiverVerification({
        idOrCaregiverId: req.segments[1],
        rejectionReason: parsed.rejectionReason,
        reviewComments: parsed.reviewComments,
        suspendCaregiver: parsed.suspendCaregiver,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: parsed.suspendCaregiver
            ? "Caregiver verification suspended."
            : "Caregiver verification rejected.",
          data: result,
        },
      };
    }

    // ==========================================
    // 4d. Verification Document Endpoints (`providers:read` / `providers:verify`)
    // ==========================================

    if (routeKey === "GET /verification-documents") {
      await requireAdminPermission(admin, "documents:read", req, routeKey);
      const items = await listAdminVerificationDocuments({
        status: req.query.status,
        providerId: req.query.providerId,
        centerId: req.query.centerId,
        caregiverId: req.query.caregiverId,
        search: req.query.search,
      });
      return { status: 200, body: { success: true, data: items } };
    }

    if (routeKey === "GET /verification-documents/diagnostics/status") {
      await requireAdminPermission(admin, "documents:read", req, routeKey);
      const storageInfo = getActiveDocumentStorageDriverInfo();
      const configReport = validateRuntimeConfiguration();
      return {
        status: 200,
        body: {
          success: true,
          data: {
            storageDriver: storageInfo.driver,
            uploadsEnabled: storageInfo.uploadsEnabled,
            storageMessage: storageInfo.message,
            scannerConfigured: isMalwareScannerConfigured(),
            maxUploadSizeBytes: MAX_DOCUMENT_SIZE_BYTES,
            productionReady: configReport.productionReady,
          },
        },
      };
    }

    if (
      routeKey === "GET /verification-documents/diagnostics/historical-report"
    ) {
      await requireAdminPermission(admin, "documents:read", req, routeKey);
      const report = await inspectHistoricalCleanDocumentsImpact();
      return { status: 200, body: { success: true, data: report } };
    }

    if (
      method === "GET" &&
      req.segments[0] === "verification-documents" &&
      req.segments.length === 2
    ) {
      await requireAdminPermission(admin, "documents:read", req, routeKey);
      const item = await getAdminVerificationDocumentById(
        req.segments[1],
        admin.id
      );
      return { status: 200, body: { success: true, data: item } };
    }

    if (routeKey === "POST /verification-documents/upload") {
      await requireAdminPermission(admin, "documents:upload", req, routeKey);
      const [ipLimit, acctLimit] = await Promise.all([
        checkRateLimit(`doc-upload-ip:${req.ipAddress}`, 30, 10 * 60_000),
        checkRateLimit(`doc-upload-acct:${admin.id}`, 30, 10 * 60_000),
      ]);
      if (!ipLimit.allowed || !acctLimit.allowed) {
        return {
          status: 429,
          body: {
            success: false,
            error: {
              code: "RATE_LIMIT_EXCEEDED",
              message:
                "Too many document upload requests. Please try again shortly.",
            },
          },
        };
      }

      const parsed = uploadVerificationDocumentSchema.parse(req.body);
      const estimatedBytes = Math.ceil((parsed.fileBase64.length * 3) / 4);
      if (estimatedBytes > MAX_DOCUMENT_SIZE_BYTES + 16) {
        throw new AdminAuthError(
          "PAYLOAD_TOO_LARGE",
          "Uploaded verification document exceeds the 10 MB security size limit.",
          413
        );
      }
      const fileBuffer = Buffer.from(parsed.fileBase64, "base64");
      if (fileBuffer.byteLength === 0) {
        throw new AdminAuthError(
          "EMPTY_DOCUMENT_FILE",
          "Uploaded verification document cannot be empty.",
          400
        );
      }
      if (fileBuffer.byteLength > MAX_DOCUMENT_SIZE_BYTES) {
        throw new AdminAuthError(
          "PAYLOAD_TOO_LARGE",
          "Uploaded verification document exceeds the 10 MB security size limit.",
          413
        );
      }

      const expiresAtDate = parsed.expiresAt ? new Date(parsed.expiresAt) : null;
      const result = await uploadAndRegisterVerificationDocument({
        providerId: parsed.providerId,
        centerId: parsed.centerId ?? null,
        caregiverId: parsed.caregiverId ?? null,
        documentCategory: parsed.documentCategory,
        documentType: parsed.documentType,
        documentTitle: parsed.documentTitle,
        fileName: parsed.fileName,
        declaredMimeType: parsed.mimeType,
        buffer: fileBuffer,
        expiresAt: expiresAtDate,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });

      return {
        status: 201,
        body: {
          success: true,
          message:
            result.malwareScanStatus === "CLEAN"
              ? "Verification document uploaded and scanned cleanly."
              : "Verification document uploaded to private storage with PENDING malware scan.",
          data: result,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "verification-documents" &&
      req.segments.length === 3 &&
      req.segments[2] === "scan"
    ) {
      await requireAdminPermission(admin, "documents:scan", req, routeKey);
      const [ipLimit, acctLimit] = await Promise.all([
        checkRateLimit(`doc-scan-ip:${req.ipAddress}`, 30, 10 * 60_000),
        checkRateLimit(`doc-scan-acct:${admin.id}`, 30, 10 * 60_000),
      ]);
      if (!ipLimit.allowed || !acctLimit.allowed) {
        return {
          status: 429,
          body: {
            success: false,
            error: {
              code: "RATE_LIMIT_EXCEEDED",
              message: "Too many malware scan requests. Please wait shortly.",
            },
          },
        };
      }

      const result = await runAndPersistDocumentScan({
        documentId: req.segments[1],
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: `Malware scan finished with status ${result.malwareScanStatus}.`,
          data: result,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "verification-documents" &&
      req.segments.length === 3 &&
      req.segments[2] === "approve"
    ) {
      await requireAdminPermission(admin, "documents:review", req, routeKey);
      const parsed = approveVerificationDocumentSchema.parse(req.body);
      const result = await approveVerificationDocument({
        documentId: req.segments[1],
        reviewNotes: parsed.reviewNotes,
        evidenceReviewed: parsed.evidenceReviewed,
        reviewedChecksumSha256: parsed.reviewedChecksumSha256,
        expiresAt: parsed.expiresAt,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Verification document approved.",
          data: result,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "verification-documents" &&
      req.segments.length === 3 &&
      req.segments[2] === "reject"
    ) {
      await requireAdminPermission(admin, "documents:review", req, routeKey);
      const parsed = rejectVerificationDocumentSchema.parse(req.body);
      const result = await rejectVerificationDocument({
        documentId: req.segments[1],
        rejectionReason: parsed.rejectionReason,
        reviewNotes: parsed.reviewNotes,
        requestReplacement: parsed.requestReplacement,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Verification document rejected.",
          data: result,
        },
      };
    }

    // ==========================================
    // 5. Daycare Centre Endpoints (`providers:read` / `centers:manage`)
    // ==========================================

    if (routeKey === "GET /centers") {
      await requireAdminPermission(admin, "providers:read", req, routeKey);
      const items = await listAdminCenters({
        search: req.query.search,
        listingStatus: req.query.listingStatus,
        verificationStatus: req.query.verificationStatus,
        city: req.query.city,
      });
      return { status: 200, body: { success: true, data: items } };
    }

    if (
      method === "GET" &&
      req.segments[0] === "centers" &&
      req.segments.length === 2
    ) {
      await requireAdminPermission(admin, "providers:read", req, routeKey);
      const center = await getAdminCenterById(req.segments[1]);
      return { status: 200, body: { success: true, data: center } };
    }

    if (
      method === "PATCH" &&
      req.segments[0] === "centers" &&
      req.segments.length === 3 &&
      req.segments[2] === "status"
    ) {
      await requireAdminPermission(admin, "centers:manage", req, routeKey);
      const parsed = updateCenterStatusSchema.parse(req.body);
      const updated = await updateAdminCenterStatus({
        centerId: req.segments[1],
        listingStatus: parsed.listingStatus,
        reason: parsed.reason,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: `Centre listing status updated to ${parsed.listingStatus}.`,
          data: updated,
        },
      };
    }

    // ==========================================
    // 5b. Phase 3 Availability, Capacity, Caregiver Scheduling & Attendance Endpoints
    // ==========================================

    const headerIdempotencyKey =
      req.headers["idempotency-key"]?.trim() ||
      req.headers["x-idempotency-key"]?.trim() ||
      undefined;

    const parseIsoQueryDate = (
      raw: string | undefined,
      fieldName: string,
      fallback?: Date
    ): Date => {
      if (!raw) {
        if (fallback) return fallback;
        throw new AdminAuthError(
          "MISSING_QUERY_PARAMETER",
          `Query parameter '${fieldName}' is required (ISO-8601 datetime).`,
          400
        );
      }
      const d = new Date(raw);
      if (Number.isNaN(d.getTime())) {
        throw new AdminAuthError(
          "INVALID_QUERY_DATE",
          `Query parameter '${fieldName}' must be a valid ISO-8601 datetime.`,
          400
        );
      }
      return d;
    };

    // Availability Search: GET /availability/centers/:centerId
    if (
      method === "GET" &&
      req.segments[0] === "availability" &&
      req.segments[1] === "centers" &&
      req.segments.length === 3
    ) {
      await requireAdminPermission(admin, "availability:read", req, routeKey);
      const rate = await checkRateLimit(`avail-read:${admin.id}`, 120, 60_000);
      if (!rate.allowed) {
        return {
          status: 429,
          body: {
            success: false,
            error: {
              code: "RATE_LIMIT_EXCEEDED",
              message: "Too many availability search requests. Please retry shortly.",
            },
          },
        };
      }
      const parsed = availabilityQuerySchema.parse({
        startTime: req.query.startTime,
        endTime: req.query.endTime,
        careType: req.query.careType,
        ageGroup: req.query.ageGroup,
        childId: req.query.childId || undefined,
        childrenCount: req.query.childrenCount ?? 1,
        requiredCertifications: req.query.requiredCertifications
          ? req.query.requiredCertifications.split(",").map((s) => s.trim()).filter(Boolean)
          : undefined,
      });
      const result = await checkCenterAvailability({
        centerId: req.segments[2]!,
        startTime: new Date(parsed.startTime),
        endTime: new Date(parsed.endTime),
        careType: parsed.careType,
        ageGroup: parsed.ageGroup,
        childId: parsed.childId,
        childrenCount: parsed.childrenCount,
        requiredCertifications: parsed.requiredCertifications,
      });
      return { status: 200, body: { success: true, data: result } };
    }

    // Availability Slots: GET /availability/centers/:centerId/slots
    if (
      method === "GET" &&
      req.segments[0] === "availability" &&
      req.segments[1] === "centers" &&
      req.segments.length === 4 &&
      req.segments[3] === "slots"
    ) {
      await requireAdminPermission(admin, "availability:read", req, routeKey);
      const rate = await checkRateLimit(`avail-slots:${admin.id}`, 60, 60_000);
      if (!rate.allowed) {
        return {
          status: 429,
          body: {
            success: false,
            error: {
              code: "RATE_LIMIT_EXCEEDED",
              message: "Too many availability slot search requests.",
            },
          },
        };
      }
      const careType = (req.query.careType || "HOURLY").toUpperCase();
      if (!["HOURLY", "FULL_DAY", "OVERNIGHT"].includes(careType)) {
        throw new AdminAuthError(
          "UNSUPPORTED_CARE_TYPE",
          "careType must be HOURLY, FULL_DAY, or OVERNIGHT.",
          400
        );
      }
      if (!req.query.date || !req.query.ageGroup) {
        throw new AdminAuthError(
          "MISSING_QUERY_PARAMETER",
          "Query parameters 'date' (YYYY-MM-DD) and 'ageGroup' are required.",
          400
        );
      }
      const result = await getCenterAvailabilitySlots({
        centerId: req.segments[2]!,
        date: req.query.date,
        days: req.query.days ? Number(req.query.days) : 1,
        careType: careType as "HOURLY" | "FULL_DAY" | "OVERNIGHT",
        ageGroup: req.query.ageGroup,
        slotDurationMinutes: req.query.slotDurationMinutes
          ? Number(req.query.slotDurationMinutes)
          : 60,
        childrenCount: req.query.childrenCount
          ? Number(req.query.childrenCount)
          : 1,
      });
      return { status: 200, body: { success: true, data: result } };
    }

    // Availability Capacity Summary: GET /availability/centers/:centerId/capacity
    if (
      method === "GET" &&
      req.segments[0] === "availability" &&
      req.segments[1] === "centers" &&
      req.segments.length === 4 &&
      req.segments[3] === "capacity"
    ) {
      await requireAdminPermission(admin, "availability:read", req, routeKey);
      const now = new Date();
      const startTime = parseIsoQueryDate(req.query.startTime, "startTime", now);
      const endTime = parseIsoQueryDate(
        req.query.endTime,
        "endTime",
        new Date(startTime.getTime() + 24 * 3600_000)
      );
      const result = await getCenterCapacityOverview({
        centerId: req.segments[2]!,
        startTime,
        endTime,
      });
      return { status: 200, body: { success: true, data: result } };
    }

    // Center Capacity Rules: GET / PATCH /centers/:id/capacity-rules
    if (
      method === "GET" &&
      req.segments[0] === "centers" &&
      req.segments.length === 3 &&
      req.segments[2] === "capacity-rules"
    ) {
      await requireAdminPermission(admin, "availability:read", req, routeKey);
      const data = await getCenterCapacityRules(req.segments[1]!);
      return { status: 200, body: { success: true, data } };
    }

    if (
      method === "PATCH" &&
      req.segments[0] === "centers" &&
      req.segments.length === 3 &&
      req.segments[2] === "capacity-rules"
    ) {
      await requireAdminPermission(admin, "availability:manage", req, routeKey);
      const parsed = upsertCapacityRulesSchema.parse(req.body);
      const updated = await upsertCenterCapacityRules({
        centerId: req.segments[1]!,
        rules: parsed.rules,
        reason: parsed.reason,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Centre capacity rules updated.",
          data: updated,
        },
      };
    }

    // Center Capacity Utilization: GET /centers/:id/capacity-utilization
    if (
      method === "GET" &&
      req.segments[0] === "centers" &&
      req.segments.length === 3 &&
      req.segments[2] === "capacity-utilization"
    ) {
      await requireAdminPermission(admin, "availability:read", req, routeKey);
      const now = new Date();
      const startTime = parseIsoQueryDate(req.query.startTime, "startTime", now);
      const endTime = parseIsoQueryDate(
        req.query.endTime,
        "endTime",
        new Date(startTime.getTime() + 24 * 3600_000)
      );
      const data = await getCenterCapacityUtilization({
        centerId: req.segments[1]!,
        startTime,
        endTime,
      });
      return { status: 200, body: { success: true, data } };
    }

    // Center Availability Rules: GET / PATCH /centers/:id/availability-rules
    if (
      method === "GET" &&
      req.segments[0] === "centers" &&
      req.segments.length === 3 &&
      req.segments[2] === "availability-rules"
    ) {
      await requireAdminPermission(admin, "availability:read", req, routeKey);
      const data = await getCenterAvailabilityRules(req.segments[1]!);
      return { status: 200, body: { success: true, data } };
    }

    if (
      method === "PATCH" &&
      req.segments[0] === "centers" &&
      req.segments.length === 3 &&
      req.segments[2] === "availability-rules"
    ) {
      await requireAdminPermission(admin, "availability:manage", req, routeKey);
      const parsed = upsertAvailabilityRulesSchema.parse(req.body);
      const updated = await upsertCenterAvailabilityRules({
        centerId: req.segments[1]!,
        timezone: parsed.timezone,
        overnightEnabled: parsed.overnightEnabled,
        rules: parsed.rules,
        reason: parsed.reason,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Centre availability rules updated.",
          data: updated,
        },
      };
    }

    // Center Availability Exceptions: GET / POST /centers/:id/availability-exceptions
    if (
      method === "GET" &&
      req.segments[0] === "centers" &&
      req.segments.length === 3 &&
      req.segments[2] === "availability-exceptions"
    ) {
      await requireAdminPermission(admin, "availability:read", req, routeKey);
      const data = await listCenterAvailabilityExceptions({
        centerId: req.segments[1]!,
        startTime: req.query.startTime
          ? parseIsoQueryDate(req.query.startTime, "startTime")
          : undefined,
        endTime: req.query.endTime
          ? parseIsoQueryDate(req.query.endTime, "endTime")
          : undefined,
      });
      return { status: 200, body: { success: true, data } };
    }

    if (
      method === "POST" &&
      req.segments[0] === "centers" &&
      req.segments.length === 3 &&
      req.segments[2] === "availability-exceptions"
    ) {
      await requireAdminPermission(admin, "availability:manage", req, routeKey);
      const parsed = createAvailabilityExceptionSchema.parse(req.body);
      const result = await createCenterAvailabilityException({
        centerId: req.segments[1]!,
        startTime: new Date(parsed.startTime),
        endTime: new Date(parsed.endTime),
        exceptionType: parsed.exceptionType,
        reason: parsed.reason,
        reducedCapacity: parsed.reducedCapacity,
        specialOpenTime: parsed.specialOpenTime,
        specialCloseTime: parsed.specialCloseTime,
        blocksOvernight: parsed.blocksOvernight,
        overrideMetadata: parsed.overrideMetadata,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 201,
        body: {
          success: true,
          message: "Operational availability exception created.",
          data: result,
        },
      };
    }

    // Center Booking Policy & Pricing: GET / PATCH /centers/:id/booking-policy
    if (
      method === "GET" &&
      req.segments[0] === "centers" &&
      req.segments.length === 3 &&
      req.segments[2] === "booking-policy"
    ) {
      await requireAdminPermission(admin, "availability:read", req, routeKey);
      const data = await getCenterBookingPolicy(req.segments[1]!);
      return { status: 200, body: { success: true, data } };
    }

    if (
      method === "PATCH" &&
      req.segments[0] === "centers" &&
      req.segments.length === 3 &&
      req.segments[2] === "booking-policy"
    ) {
      await requireAdminPermission(admin, "availability:manage", req, routeKey);
      const parsed = upsertBookingPolicySchema.parse(req.body);
      const saved = await upsertCenterBookingPolicy({
        centerId: req.segments[1]!,
        ...parsed,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Centre booking and pricing policy saved.",
          data: saved,
        },
      };
    }

    // Center Caregiver Coverage: GET /centers/:id/caregiver-coverage
    if (
      method === "GET" &&
      req.segments[0] === "centers" &&
      req.segments.length === 3 &&
      req.segments[2] === "caregiver-coverage"
    ) {
      await requireAdminPermission(admin, "availability:read", req, routeKey);
      const now = new Date();
      const startTime = parseIsoQueryDate(req.query.startTime, "startTime", now);
      const endTime = parseIsoQueryDate(
        req.query.endTime,
        "endTime",
        new Date(startTime.getTime() + 7 * 24 * 3600_000)
      );
      const data = await getCenterCaregiverCoverage({
        centerId: req.segments[1]!,
        startTime,
        endTime,
      });
      return { status: 200, body: { success: true, data } };
    }

    // Center Attendance Summary: GET /centers/:id/attendance
    if (
      method === "GET" &&
      req.segments[0] === "centers" &&
      req.segments.length === 3 &&
      req.segments[2] === "attendance"
    ) {
      await requireAdminPermission(admin, "attendance:read", req, routeKey);
      const data = await getCenterAttendanceSummary({
        centerId: req.segments[1]!,
      });
      return { status: 200, body: { success: true, data } };
    }

    // Caregiver Shifts: GET / POST /caregivers/:id/shifts
    if (
      method === "GET" &&
      req.segments[0] === "caregivers" &&
      req.segments.length === 3 &&
      req.segments[2] === "shifts"
    ) {
      await requireAdminPermission(admin, "availability:read", req, routeKey);
      const data = await listCaregiverShifts({
        caregiverId: req.segments[1]!,
        startTime: req.query.startTime
          ? parseIsoQueryDate(req.query.startTime, "startTime")
          : undefined,
        endTime: req.query.endTime
          ? parseIsoQueryDate(req.query.endTime, "endTime")
          : undefined,
      });
      return { status: 200, body: { success: true, data } };
    }

    if (
      method === "POST" &&
      req.segments[0] === "caregivers" &&
      req.segments.length === 3 &&
      req.segments[2] === "shifts"
    ) {
      await requireAdminPermission(admin, "caregivers:schedule", req, routeKey);
      const parsed = createCaregiverShiftSchema.parse(req.body);
      const shift = await createCaregiverShift({
        caregiverId: req.segments[1]!,
        centerId: parsed.centerId,
        shiftStart: new Date(parsed.shiftStart),
        shiftEnd: new Date(parsed.shiftEnd),
        supportedAgeGroups: parsed.supportedAgeGroups,
        maxConcurrentChildren: parsed.maxConcurrentChildren,
        breaks: parsed.breaks,
        notes: parsed.notes,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 201,
        body: {
          success: true,
          message: "Caregiver shift scheduled.",
          data: shift,
        },
      };
    }

    // Caregiver Shift Mutations: PATCH / DELETE /caregiver-shifts/:id
    if (
      method === "PATCH" &&
      req.segments[0] === "caregiver-shifts" &&
      req.segments.length === 2
    ) {
      await requireAdminPermission(admin, "caregivers:schedule", req, routeKey);
      const parsed = updateCaregiverShiftSchema.parse(req.body);
      const updated = await updateCaregiverShift({
        shiftId: req.segments[1]!,
        shiftStart: parsed.shiftStart ? new Date(parsed.shiftStart) : undefined,
        shiftEnd: parsed.shiftEnd ? new Date(parsed.shiftEnd) : undefined,
        status: parsed.status,
        supportedAgeGroups: parsed.supportedAgeGroups,
        maxConcurrentChildren: parsed.maxConcurrentChildren,
        breaks: parsed.breaks,
        notes: parsed.notes,
        reason: parsed.reason,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Caregiver shift updated.",
          data: updated,
        },
      };
    }

    if (
      method === "DELETE" &&
      req.segments[0] === "caregiver-shifts" &&
      req.segments.length === 2
    ) {
      await requireAdminPermission(admin, "caregivers:schedule", req, routeKey);
      const bodyObj =
        req.body && typeof req.body === "object"
          ? (req.body as { reason?: string })
          : {};
      const cancelled = await cancelCaregiverShift({
        shiftId: req.segments[1]!,
        reason: bodyObj.reason,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Caregiver shift cancelled; affected bookings flagged if any.",
          data: cancelled,
        },
      };
    }

    // ==========================================
    // 5c. Phase 3.1 Child Age Eligibility & Authorized Pickup Safeguarding Endpoints
    // ==========================================

    if (
      method === "GET" &&
      req.segments[0] === "children" &&
      req.segments.length === 3 &&
      req.segments[2] === "eligibility"
    ) {
      await requireAdminPermission(admin, "availability:read", req, routeKey);
      if (!req.query.centerId) {
        throw new AdminAuthError(
          "MISSING_QUERY_PARAMETER",
          "Query parameter 'centerId' is required.",
          400
        );
      }
      const now = new Date();
      const startTime = parseIsoQueryDate(req.query.startTime, "startTime", now);
      const endTime = parseIsoQueryDate(
        req.query.endTime,
        "endTime",
        new Date(startTime.getTime() + 4 * 3600_000)
      );
      const eligibility = await evaluateChildAgeEligibility({
        childId: req.segments[1]!,
        centerId: req.query.centerId,
        bookingStartTime: startTime,
        bookingEndTime: endTime,
        requestedAgeGroup: req.query.ageGroup ?? null,
      });
      return { status: 200, body: { success: true, data: eligibility } };
    }

    if (
      method === "PATCH" &&
      req.segments[0] === "children" &&
      req.segments.length === 3 &&
      req.segments[2] === "age-verification"
    ) {
      await requireAdminPermission(admin, "bookings:manage", req, routeKey);
      const parsed = updateChildAgeVerificationSchema.parse(req.body);
      const rawSource =
        parsed.verificationSource ??
        (parsed.ageVerificationSource === "PARENT_DECLARED"
          ? "GUARDIAN_ATTESTED"
          : parsed.ageVerificationSource) ??
        "ADMIN_VERIFIED";
      const updated = await updateChildAgeVerification({
        childId: req.segments[1]!,
        dateOfBirth: parsed.dateOfBirth,
        ageMonths: parsed.ageMonths,
        ageGroup: parsed.ageGroup,
        verificationSource: rawSource,
        reason: parsed.reason,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Child age verification record updated.",
          data: updated,
        },
      };
    }

    if (
      method === "GET" &&
      req.segments[0] === "children" &&
      req.segments.length === 3 &&
      req.segments[2] === "authorized-pickups"
    ) {
      await requireAdminPermission(admin, "attendance:read", req, routeKey);
      const data = await listChildAuthorizedPickups({
        childId: req.segments[1]!,
      });
      return { status: 200, body: { success: true, data } };
    }

    if (
      method === "POST" &&
      req.segments[0] === "children" &&
      req.segments.length === 3 &&
      req.segments[2] === "authorized-pickups"
    ) {
      await requireAdminPermission(admin, "attendance:manage", req, routeKey);
      const parsed = createAuthorizedPickupSchema.parse(req.body);
      const created = await createChildPickupAuthorization({
        childId: req.segments[1]!,
        centerId: parsed.centerId ?? null,
        pickupPersonName: (parsed.pickupPersonName ?? parsed.fullName)!,
        relationship: parsed.relationship,
        contactPhone: parsed.contactPhone ?? parsed.phone ?? null,
        verificationMethod:
          parsed.verificationMethod ??
          (parsed.guardianPin ? "GUARDIAN_PIN" : "GOVERNMENT_ID"),
        guardianPin: parsed.guardianPin ?? null,
        effectiveFrom: parsed.effectiveFrom
          ? new Date(parsed.effectiveFrom)
          : undefined,
        expiresAt: parsed.expiresAt ? new Date(parsed.expiresAt) : null,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 201,
        body: {
          success: true,
          message: created.deliveryMessage,
          data: created,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "authorized-pickups" &&
      req.segments.length === 3 &&
      req.segments[2] === "resend-challenge"
    ) {
      await requireAdminPermission(admin, "attendance:manage", req, routeKey);
      resendGuardianPickupChallengeSchema.parse(req.body ?? {});
      const resent = await resendGuardianPickupChallenge({
        pickupId: req.segments[1]!,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: resent.deliveryMessage,
          data: resent,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "authorized-pickups" &&
      req.segments.length === 3 &&
      req.segments[2] === "confirm-guardian"
    ) {
      await requireAdminPermission(admin, "attendance:manage", req, routeKey);
      const parsed = confirmGuardianPickupSchema.parse(req.body);
      const confirmed = await confirmPickupAuthorizationByGuardian({
        pickupId: req.segments[1]!,
        guardianVerificationCode: parsed.guardianVerificationCode,
        guardianConfirmationToken: parsed.guardianConfirmationToken,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Guardian challenge verified; pickup delegate is now ACTIVE.",
          data: confirmed,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "authorized-pickups" &&
      req.segments.length === 3 &&
      req.segments[2] === "revoke"
    ) {
      await requireAdminPermission(admin, "attendance:manage", req, routeKey);
      const parsed = revokeAuthorizedPickupSchema.parse(req.body);
      const revoked = await revokePickupAuthorization({
        pickupId: req.segments[1]!,
        reason: parsed.reason,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Pickup authorization revoked immediately.",
          data: revoked,
        },
      };
    }

    // ==========================================
    // 5d. Phase 3.2 Independent Two-Person Emergency Pickup Endpoints
    // ==========================================

    if (routeKey === "GET /emergency-pickup-requests") {
      await requireAdminPermission(admin, "attendance:read", req, routeKey);
      const items = await listEmergencyPickupRequests({
        bookingId: req.query.bookingId,
        centerId: req.query.centerId,
        status: req.query.status,
        limit: req.query.limit ? Number(req.query.limit) : 50,
      });
      return { status: 200, body: { success: true, data: items } };
    }

    if (
      method === "GET" &&
      req.segments[0] === "emergency-pickup-requests" &&
      req.segments.length === 2
    ) {
      await requireAdminPermission(admin, "attendance:read", req, routeKey);
      const item = await getEmergencyPickupRequestById(req.segments[1]!);
      return { status: 200, body: { success: true, data: item } };
    }

    if (
      method === "POST" &&
      req.segments[0] === "emergency-pickup-requests" &&
      req.segments.length === 3 &&
      req.segments[2] === "review"
    ) {
      await requireAdminPermission(
        admin,
        "attendance:approve_emergency_pickup",
        req,
        routeKey
      );
      const rate = await checkRateLimit(
        `emerg-pickup-review:${admin.id}`,
        20,
        10 * 60_000
      );
      if (!rate.allowed) {
        return {
          status: 429,
          body: {
            success: false,
            error: {
              code: "RATE_LIMIT_EXCEEDED",
              message: "Too many emergency pickup review attempts.",
            },
          },
        };
      }
      const parsed = reviewEmergencyPickupRequestSchema.parse(req.body);
      const reviewed = await reviewEmergencyPickupRequest({
        requestId: req.segments[1]!,
        decision: parsed.decision,
        reviewNotes: parsed.reviewNotes,
        stepUpOtp: parsed.stepUpOtp,
        secondAdmin: admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message:
            parsed.decision === "APPROVED"
              ? "Independent second-administrator emergency pickup approval recorded."
              : "Emergency pickup request rejected.",
          data: reviewed,
        },
      };
    }

    if (
      method === "GET" &&
      req.segments[0] === "bookings" &&
      req.segments.length === 3 &&
      req.segments[2] === "emergency-pickup-requests"
    ) {
      await requireAdminPermission(admin, "attendance:read", req, routeKey);
      const items = await listEmergencyPickupRequests({
        bookingId: req.segments[1]!,
      });
      return { status: 200, body: { success: true, data: items } };
    }

    if (
      method === "POST" &&
      req.segments[0] === "bookings" &&
      req.segments.length === 3 &&
      req.segments[2] === "emergency-pickup-requests"
    ) {
      await requireAdminPermission(
        admin,
        "attendance:override_pickup",
        req,
        routeKey
      );
      const rate = await checkRateLimit(
        `emerg-pickup-create:${admin.id}`,
        15,
        10 * 60_000
      );
      if (!rate.allowed) {
        return {
          status: 429,
          body: {
            success: false,
            error: {
              code: "RATE_LIMIT_EXCEEDED",
              message: "Too many emergency pickup override requests.",
            },
          },
        };
      }
      const parsed = createEmergencyPickupRequestSchema.parse(req.body);
      const created = await createEmergencyPickupRequest({
        bookingId: req.segments[1]!,
        centerId: parsed.centerId,
        childId: parsed.childId,
        pickupPersonName: parsed.pickupPersonName,
        pickupPersonRelationship: parsed.pickupPersonRelationship,
        verificationMethod: parsed.verificationMethod,
        identityDocumentVerified: parsed.identityDocumentVerified,
        identityVerificationNotes: parsed.identityVerificationNotes,
        reason: parsed.reason,
        expiresInMinutes: parsed.expiresInMinutes,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 201,
        body: {
          success: true,
          message:
            "Emergency pickup request created (PENDING_SECOND_APPROVAL). Independent second-administrator approval is required before release.",
          data: created,
        },
      };
    }

    if (routeKey === "GET /diagnostics/permissions-report") {
      await requireAdminPermission(admin, "audit:read", req, routeKey);
      const report = await inspectAdminPermissionsImpactReport();
      return { status: 200, body: { success: true, data: report } };
    }

    // ==========================================
    // 6. Booking Oversight & Phase 3 / 3.1 Transactional Booking Endpoints
    // ==========================================

    if (routeKey === "GET /bookings/diagnostics/migration-impact") {
      await requireAdminPermission(admin, "bookings:read", req, routeKey);
      const report = await inspectPhase3HistoricalBookingImpact();
      return { status: 200, body: { success: true, data: report } };
    }

    if (routeKey === "GET /bookings/diagnostics/reconciliation-report") {
      await requireAdminPermission(admin, "bookings:read", req, routeKey);
      const report = await inspectHistoricalBookingReconciliation();
      return { status: 200, body: { success: true, data: report } };
    }

    if (routeKey === "POST /bookings/diagnostics/reconcile") {
      await requireAdminPermission(admin, "bookings:manage", req, routeKey);
      const parsed = executeBookingReconciliationSchema.parse(req.body ?? {});
      const result = await executeHistoricalBookingReconciliation({
        dryRun: parsed.dryRun,
        confirmOperatorAuthorization: parsed.confirmOperatorAuthorization,
        reason: parsed.reason,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: result.dryRun
            ? "Dry-run historical booking reconciliation plan generated (no database rows modified)."
            : "Controlled historical booking reconciliation completed.",
          data: result,
        },
      };
    }

    if (routeKey === "GET /bookings/maintenance/status") {
      await requireAdminPermission(admin, "bookings:read", req, routeKey);
      const telemetry = await getScheduledMaintenanceStatus();
      return { status: 200, body: { success: true, data: telemetry } };
    }

    if (routeKey === "POST /bookings/maintenance/run") {
      await requireAdminPermission(admin, "bookings:manage", req, routeKey);
      const parsed = runMaintenanceCycleSchema.parse(req.body ?? {});
      const result = await runScheduledMaintenanceCycle({
        triggerSource: "ADMIN_MANUAL",
        outboxBatchSize: parsed.outboxBatchSize,
        holdBatchSize: parsed.holdBatchSize,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: result.skippedOverlappingRun
            ? "Skipped because another maintenance worker lease is active."
            : `Maintenance cycle completed (outbox delivered=${result.outbox.delivered}, holds expired=${result.holds.expiredHoldsCleaned}).`,
          data: result,
        },
      };
    }

    if (routeKey === "POST /bookings/maintenance/cleanup-holds") {
      await requireAdminPermission(admin, "availability:manage", req, routeKey);
      const parsed = cleanupExpiredHoldsSchema.parse(req.body ?? {});
      const result = await cleanupExpiredBookingHolds({
        centerId: parsed.centerId,
        batchSize: parsed.batchSize ?? parsed.batchLimit,
        dryRun: parsed.dryRun,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: `Expired temporary hold cleanup completed (${result.expiredAllocationIds.length} hold(s) expired).`,
          data: result,
        },
      };
    }

    if (routeKey === "GET /bookings/notifications/outbox") {
      await requireAdminPermission(admin, "bookings:read", req, routeKey);
      const items = await listBookingNotificationOutbox({
        bookingId: req.query.bookingId,
        status: req.query.status,
        limit: req.query.limit ? Number(req.query.limit) : 50,
      });
      return { status: 200, body: { success: true, data: items } };
    }

    if (routeKey === "POST /bookings/notifications/outbox/process") {
      await requireAdminPermission(admin, "bookings:manage", req, routeKey);
      const parsed = processOutboxBatchSchema.parse(req.body ?? {});
      const result = await processNotificationOutboxBatch({
        batchSize: parsed.batchSize,
        workerId: parsed.workerId,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: `Processed ${result.claimed} notification outbox item(s).`,
          data: result,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "bookings" &&
      req.segments[1] === "notifications" &&
      req.segments[2] === "outbox" &&
      req.segments.length === 5 &&
      req.segments[4] === "retry"
    ) {
      await requireAdminPermission(admin, "bookings:manage", req, routeKey);
      retryOutboxItemSchema.parse(req.body ?? {});
      const result = await retryNotificationOutboxItem({
        outboxId: req.segments[3]!,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Notification outbox item queued and retried.",
          data: result,
        },
      };
    }

    if (routeKey === "GET /bookings") {
      await requireAdminPermission(admin, "bookings:read", req, routeKey);
      const items = await listAdminBookings({
        search: req.query.search,
        status: req.query.status,
        centerId: req.query.centerId,
        providerId: req.query.providerId,
        careType: req.query.careType,
        startDate: req.query.startDate,
        endDate: req.query.endDate,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      });
      return { status: 200, body: { success: true, data: items } };
    }

    if (routeKey === "POST /bookings") {
      await requireAdminPermission(admin, "bookings:manage", req, routeKey);
      const rate = await checkRateLimit(`booking-write:${admin.id}`, 60, 60_000);
      if (!rate.allowed) {
        return {
          status: 429,
          body: {
            success: false,
            error: {
              code: "RATE_LIMIT_EXCEEDED",
              message: "Too many booking creation requests. Please wait shortly.",
            },
          },
        };
      }
      const parsed = createBookingSchema.parse(req.body);
      const created = await createBooking({
        parentId: parsed.parentId,
        childId: parsed.childId,
        centerId: parsed.centerId,
        careType: parsed.careType,
        startTime: new Date(parsed.startTime),
        endTime: new Date(parsed.endTime),
        notes: parsed.notes,
        idempotencyKey: parsed.idempotencyKey ?? headerIdempotencyKey,
        createTemporaryHold: parsed.createTemporaryHold,
        confirmImmediately: parsed.confirmImmediately,
        caregiverIds: parsed.caregiverIds,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: created.idempotentReplay ? 200 : 201,
        body: {
          success: true,
          message: created.idempotentReplay
            ? "Existing booking returned via idempotency key."
            : "Booking created successfully.",
          data: created.booking,
        },
      };
    }

    if (
      method === "GET" &&
      req.segments[0] === "bookings" &&
      req.segments.length === 2
    ) {
      await requireAdminPermission(admin, "bookings:read", req, routeKey);
      const booking = await getAdminBookingById(req.segments[1]!);
      return { status: 200, body: { success: true, data: booking } };
    }

    if (
      method === "GET" &&
      req.segments[0] === "bookings" &&
      req.segments.length === 3 &&
      req.segments[2] === "history"
    ) {
      await requireAdminPermission(admin, "bookings:read", req, routeKey);
      const history = await getAdminBookingHistory(req.segments[1]!);
      return { status: 200, body: { success: true, data: history } };
    }

    if (
      method === "GET" &&
      req.segments[0] === "bookings" &&
      req.segments.length === 3 &&
      req.segments[2] === "allocations"
    ) {
      await requireAdminPermission(admin, "bookings:read", req, routeKey);
      const allocations = await listBookingAllocations(req.segments[1]!);
      return { status: 200, body: { success: true, data: allocations } };
    }

    if (
      method === "GET" &&
      req.segments[0] === "bookings" &&
      req.segments.length === 3 &&
      req.segments[2] === "quote"
    ) {
      await requireAdminPermission(admin, "bookings:read", req, routeKey);
      const quote = await getBookingQuote(req.segments[1]!);
      return { status: 200, body: { success: true, data: quote } };
    }

    if (
      method === "PATCH" &&
      req.segments[0] === "bookings" &&
      req.segments.length === 3 &&
      req.segments[2] === "status"
    ) {
      await requireAdminPermission(admin, "bookings:manage", req, routeKey);
      const parsed = updateBookingStatusSchema.parse(req.body);
      const updated = await transitionAdminBookingStatus({
        bookingId: req.segments[1]!,
        toStatus: parsed.status,
        reason: parsed.reason,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: `Booking transitioned to ${parsed.status}.`,
          data: updated,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "bookings" &&
      req.segments.length === 3 &&
      req.segments[2] === "confirm"
    ) {
      await requireAdminPermission(admin, "bookings:manage", req, routeKey);
      const parsed = confirmBookingSchema.parse(req.body ?? {});
      const result = await confirmBooking({
        bookingId: req.segments[1]!,
        reason: parsed.reason,
        caregiverIds: parsed.caregiverIds,
        idempotencyKey: parsed.idempotencyKey ?? headerIdempotencyKey,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: result.idempotentReplay
            ? "Booking already confirmed (idempotent replay)."
            : "Booking confirmed transactionally.",
          data: result.booking,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "bookings" &&
      req.segments.length === 3 &&
      req.segments[2] === "reject"
    ) {
      await requireAdminPermission(admin, "bookings:manage", req, routeKey);
      const parsed = rejectBookingSchema.parse(req.body);
      const updated = await rejectBooking({
        bookingId: req.segments[1]!,
        reason: parsed.reason,
        idempotencyKey: parsed.idempotencyKey ?? headerIdempotencyKey,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Booking rejected.",
          data: updated,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "bookings" &&
      req.segments.length === 3 &&
      req.segments[2] === "cancel"
    ) {
      await requireAdminPermission(admin, "bookings:manage", req, routeKey);
      const parsed = cancelBookingSchema.parse(req.body);
      const result = await cancelBooking({
        bookingId: req.segments[1]!,
        reason: parsed.reason,
        bypassCutoff: parsed.bypassCutoff,
        idempotencyKey: parsed.idempotencyKey ?? headerIdempotencyKey,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: result.idempotentReplay
            ? "Booking already cancelled (idempotent replay)."
            : "Booking cancelled and future allocations released.",
          data: result.booking,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "bookings" &&
      req.segments.length === 3 &&
      req.segments[2] === "reschedule"
    ) {
      await requireAdminPermission(admin, "bookings:manage", req, routeKey);
      const parsed = rescheduleBookingSchema.parse(req.body);
      const updated = await rescheduleBooking({
        bookingId: req.segments[1]!,
        newStartTime: new Date(parsed.newStartTime),
        newEndTime: new Date(parsed.newEndTime),
        newCareType: parsed.newCareType,
        reason: parsed.reason,
        caregiverIds: parsed.caregiverIds,
        bypassCutoff: parsed.bypassCutoff,
        idempotencyKey: parsed.idempotencyKey ?? headerIdempotencyKey,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Booking rescheduled atomically.",
          data: updated,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "bookings" &&
      req.segments.length === 3 &&
      req.segments[2] === "assign-caregiver"
    ) {
      await requireAdminPermission(admin, "caregivers:schedule", req, routeKey);
      const parsed = assignCaregiverSchema.parse(req.body);
      const assignment = await assignCaregiverToBooking({
        bookingId: req.segments[1]!,
        caregiverId: parsed.caregiverId,
        shiftId: parsed.shiftId,
        reason: parsed.reason,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 201,
        body: {
          success: true,
          message: "Verified caregiver assigned to booking.",
          data: assignment,
        },
      };
    }

    // Attendance Endpoints: check-in, check-out, history, audited corrections
    if (
      method === "POST" &&
      req.segments[0] === "bookings" &&
      req.segments.length === 3 &&
      req.segments[2] === "check-in"
    ) {
      await requireAdminPermission(admin, "attendance:manage", req, routeKey);
      const parsed = checkInChildSchema.parse(req.body);
      const result = await checkInChild({
        bookingId: req.segments[1]!,
        centerId: parsed.centerId,
        childId: parsed.childId,
        actualTimestamp: parsed.actualTimestamp
          ? new Date(parsed.actualTimestamp)
          : undefined,
        authorizedGuardianName: parsed.authorizedGuardianName,
        authorizedGuardianRelationship: parsed.authorizedGuardianRelationship,
        notes: parsed.notes,
        idempotencyKey: parsed.idempotencyKey ?? headerIdempotencyKey,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: result.idempotentReplay
            ? "Check-in already recorded (idempotent replay)."
            : "Child checked in and physical occupancy updated.",
          data: result,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "bookings" &&
      req.segments.length === 3 &&
      req.segments[2] === "check-out"
    ) {
      await requireAdminPermission(admin, "attendance:manage", req, routeKey);
      const parsed = checkOutChildSchema.parse(req.body);
      const result = await checkOutChild({
        bookingId: req.segments[1]!,
        centerId: parsed.centerId,
        childId: parsed.childId,
        actualTimestamp: parsed.actualTimestamp
          ? new Date(parsed.actualTimestamp)
          : undefined,
        authorizedGuardianName: parsed.authorizedGuardianName,
        authorizedGuardianRelationship: parsed.authorizedGuardianRelationship,
        pickupVerificationMethod: parsed.pickupVerificationMethod,
        pickupVerified: parsed.pickupVerified,
        authorizedPickupId: parsed.authorizedPickupId ?? null,
        guardianPin: parsed.guardianPin,
        emergencyOverride: parsed.emergencyOverride,
        notes: parsed.notes,
        idempotencyKey: parsed.idempotencyKey ?? headerIdempotencyKey,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: result.idempotentReplay
            ? "Checkout already recorded (idempotent replay)."
            : result.latePickup
              ? "Authorized late pickup checkout completed."
              : "Authorized child checkout completed.",
          data: result,
        },
      };
    }

    if (
      method === "GET" &&
      req.segments[0] === "bookings" &&
      req.segments.length === 3 &&
      req.segments[2] === "attendance"
    ) {
      await requireAdminPermission(admin, "attendance:read", req, routeKey);
      const data = await getBookingAttendanceHistory(req.segments[1]!);
      return { status: 200, body: { success: true, data } };
    }

    if (
      method === "POST" &&
      req.segments[0] === "bookings" &&
      req.segments.length === 4 &&
      req.segments[2] === "attendance" &&
      req.segments[3] === "corrections"
    ) {
      await requireAdminPermission(admin, "attendance:manage", req, routeKey);
      const parsed = attendanceCorrectionSchema.parse(req.body);
      const correction = await recordAttendanceCorrection({
        bookingId: req.segments[1]!,
        correctsEventId: parsed.correctsEventId,
        correctedEventType: parsed.correctedEventType,
        correctedTimestamp: new Date(parsed.correctedTimestamp),
        reason: parsed.reason,
        authorizedGuardianName: parsed.authorizedGuardianName,
        notes: parsed.notes,
        idempotencyKey: parsed.idempotencyKey ?? headerIdempotencyKey,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 201,
        body: {
          success: true,
          message: "Audited attendance correction appended.",
          data: correction,
        },
      };
    }

    // ==========================================
    // 7. Safety Incidents Endpoints (`incidents:read` / `incidents:manage`)
    // ==========================================

    if (routeKey === "GET /incidents") {
      await requireAdminPermission(admin, "incidents:read", req, routeKey);
      const items = await listAdminIncidents({
        status: req.query.status,
        severity: req.query.severity,
        category: req.query.category,
        search: req.query.search,
      });
      return { status: 200, body: { success: true, data: items } };
    }

    if (
      method === "GET" &&
      req.segments[0] === "incidents" &&
      req.segments.length === 2
    ) {
      await requireAdminPermission(admin, "incidents:read", req, routeKey);
      const incident = await getAdminIncidentById(req.segments[1]);
      return { status: 200, body: { success: true, data: incident } };
    }

    if (
      method === "PATCH" &&
      req.segments[0] === "incidents" &&
      req.segments.length === 3 &&
      req.segments[2] === "status"
    ) {
      await requireAdminPermission(admin, "incidents:manage", req, routeKey);
      const parsed = updateIncidentStatusSchema.parse(req.body);
      const updated = await updateAdminIncidentStatus({
        incidentId: req.segments[1],
        status: parsed.status,
        assignedAdminId: parsed.assignedAdminId,
        resolutionOutcome: parsed.resolutionOutcome,
        note: parsed.note,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: `Incident status updated to ${parsed.status}.`,
          data: updated,
        },
      };
    }

    if (
      method === "POST" &&
      req.segments[0] === "incidents" &&
      req.segments.length === 3 &&
      req.segments[2] === "notes"
    ) {
      await requireAdminPermission(admin, "incidents:manage", req, routeKey);
      const parsed = addIncidentNoteSchema.parse(req.body);
      const updated = await addAdminIncidentNote({
        incidentId: req.segments[1],
        note: parsed.note,
        assignedAdminId: parsed.assignedAdminId,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Investigation note recorded.",
          data: updated,
        },
      };
    }

    // ==========================================
    // 8. Reports, Audit Logs & Settings Endpoints
    // ==========================================

    if (routeKey === "GET /reports") {
      await requireAdminPermission(admin, "reports:read", req, routeKey);
      const reports = await getAdminReportsData();
      return { status: 200, body: { success: true, data: reports } };
    }

    if (routeKey === "GET /audit-logs") {
      await requireAdminPermission(admin, "audit:read", req, routeKey);
      const logs = await listAdminAuditLogs({
        action: req.query.action,
        entityType: req.query.entityType,
        search: req.query.search,
        limit: req.query.limit ? Number(req.query.limit) : 100,
      });
      return { status: 200, body: { success: true, data: logs } };
    }

    if (routeKey === "GET /audit-logs/outbox-metrics") {
      await requireAdminPermission(admin, "audit:read", req, routeKey);
      const metrics = await getSecurityAuditOutboxMetrics();
      return { status: 200, body: { success: true, data: metrics } };
    }

    if (routeKey === "GET /settings") {
      await requireAdminPermission(admin, "settings:manage", req, routeKey);
      const settings = await getAdminPlatformSettings();
      return { status: 200, body: { success: true, data: settings } };
    }

    if (routeKey === "PATCH /settings") {
      await requireAdminPermission(admin, "settings:manage", req, routeKey);
      const parsed = updatePlatformSettingsSchema.parse(req.body);
      const updated = await updateAdminPlatformSettings({
        settings: parsed.settings,
        admin,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });
      return {
        status: 200,
        body: {
          success: true,
          message: "Platform settings saved.",
          data: updated,
        },
      };
    }

    return {
      status: 404,
      body: {
        success: false,
        error: {
          code: "ENDPOINT_NOT_FOUND",
          message: "Requested administrative API endpoint does not exist.",
        },
      },
    };
  } catch (error) {
    return mapAdminApiError(error);
  }
}

export function mapAdminApiError(error: unknown): UnifiedApiResponse {
  if (error instanceof ZodError) {
    const firstIssue = error.issues[0];
    return {
      status: 400,
      body: {
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: firstIssue?.message || "Invalid request payload.",
          details: error.issues.map((i) => ({
            path: i.path,
            message: i.message,
          })),
        },
      },
    };
  }

  if (error instanceof AdminAuthError) {
    return {
      status: error.statusCode,
      body: {
        success: false,
        error: {
          code: error.code,
          message: error.message,
        },
      },
    };
  }

  if (
    error instanceof AdminMailDeliveryError ||
    error instanceof GuardianMailDeliveryError
  ) {
    return {
      status: error.statusCode,
      body: {
        success: false,
        error: {
          code: error.code,
          message: error.message,
        },
      },
    };
  }

  if (error instanceof AdminCryptoSecretError) {
    console.error(
      "[Admin Security Config Error]",
      sanitizeErrorForServerLog(error)
    );
    return {
      status: 500,
      body: {
        success: false,
        error: {
          code: "SERVER_SECURITY_CONFIGURATION_ERROR",
          message:
            "Administrative authentication service is temporarily unavailable.",
        },
      },
    };
  }

  console.error("[Admin API Error]", sanitizeErrorForServerLog(error));
  return {
    status: 500,
    body: {
      success: false,
      error: {
        code: "INTERNAL_SERVER_ERROR",
        message: "An unexpected server error occurred. Please try again later.",
      },
    },
  };
}

export async function handleDocumentContentStreamRequest(
  req: UnifiedApiRequest,
  documentId: string
): Promise<
  | {
      ok: true;
      buffer: Buffer;
      mimeType: string;
      headers: Record<string, string>;
    }
  | {
      ok: false;
      response: UnifiedApiResponse;
    }
> {
  try {
    const admin = await requireAuthenticatedAdmin(req, false);
    const routeKey = `GET /verification-documents/${documentId}/content`;
    await requireAdminPermission(admin, "documents:read", req, routeKey);

    const tokenParam = req.query.token;
    if (tokenParam) {
      const validToken = verifySignedDocumentAccessToken(
        tokenParam,
        documentId,
        admin.id
      );
      if (!validToken) {
        await recordAdminAuditLog({
          adminUserId: admin.id,
          adminEmail: admin.email,
          action: "DOCUMENT_ACCESS_TOKEN_REJECTED",
          entityType: "VERIFICATION_DOCUMENT",
          entityId: documentId,
          summary: `Rejected invalid or mismatched signed document access token by ${admin.email}`,
          outcome: "DENIED",
          ipAddress: req.ipAddress,
          userAgent: req.userAgent,
        });
        throw new AdminAuthError(
          "INVALID_DOCUMENT_ACCESS_TOKEN",
          "Signed document access token is invalid, expired, or belongs to a different administrator.",
          403
        );
      }
    }

    const content = await readAuthorizedDocumentContent({
      documentId,
      expectedProviderId: req.query.providerId,
      expectedCenterId: req.query.centerId,
      expectedCaregiverId: req.query.caregiverId,
      admin,
      ipAddress: req.ipAddress,
      userAgent: req.userAgent,
    });

    const safeFileName = content.fileName.replace(/["\\\r\n;]/g, "_");
    const disposition = req.query.download === "1" ? "attachment" : "inline";

    return {
      ok: true,
      buffer: content.buffer,
      mimeType: content.mimeType,
      headers: {
        "Content-Type": content.mimeType,
        "Content-Length": String(content.buffer.byteLength),
        "Content-Disposition": `${disposition}; filename="${safeFileName}"`,
        "Cache-Control": "no-store, no-cache, must-revalidate, private",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "SAMEORIGIN",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    };
  } catch (error) {
    return {
      ok: false,
      response: mapAdminApiError(error),
    };
  }
}
