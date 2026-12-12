import { ZodError } from "zod";
import {
  providerAssignCaregiverSchema,
  providerAttendanceQuerySchema,
  providerAvailabilityExceptionSchema,
  providerAvailabilityPreviewQuerySchema,
  providerAvailabilityRulesSchema,
  providerBookingPolicySchema,
  providerCancelBookingSchema,
  providerCancelShiftSchema,
  providerCheckInSchema,
  providerCheckOutSchema,
  providerConfirmBookingSchema,
  providerCoverageQuerySchema,
  providerCreateCaregiverSchema,
  providerCreateShiftSchema,
  providerDashboardQuerySchema,
  providerListBookingsQuerySchema,
  providerListCaregiversQuerySchema,
  providerListNotificationsQuerySchema,
  providerListShiftsQuerySchema,
  providerRegisterSchema,
  providerRejectBookingSchema,
  providerRequestOtpSchema,
  providerRescheduleBookingSchema,
  providerUpdateCaregiverSchema,
  providerUpdateCenterSchema,
  providerUpdateProfileSchema,
  providerUpdateShiftSchema,
  providerVerifyOtpSchema,
} from "../lib/provider/validation";
import type { AuthenticatedProvider } from "../lib/provider/types";
import { sanitizeErrorForServerLog } from "./config/runtime-config";
import type {
  CookieInstruction,
  UnifiedApiRequest,
  UnifiedApiResponse,
} from "./dispatcher";
import { AdminMailDeliveryError } from "./mail/nodemailer";
import { checkRateLimit } from "./middleware/rate-limit";
import {
  PROVIDER_CSRF_COOKIE_NAME,
  PROVIDER_CSRF_HEADER_NAME,
  PROVIDER_SESSION_COOKIE_NAME,
  verifyCsrfToken,
} from "./security/crypto";
import { AdminAuthError } from "./services/admin-auth.service";
import {
  issueProviderOtpChallenge,
  ProviderAuthError,
  registerProviderApplication,
  revokeProviderSession,
  validateProviderSessionToken,
  verifyProviderOtpAndCreateSession,
} from "./services/provider-auth.service";
import {
  addProviderCenterAvailabilityException,
  cancelProviderCaregiverShift,
  createProviderCaregiver,
  createProviderCaregiverShift,
  getProviderAttendanceOverview,
  getProviderBookingDetail,
  getProviderCenterAvailabilityBundle,
  getProviderCenterCoverage,
  getProviderDashboard,
  getProviderProfile,
  listProviderBookingsPaginated,
  listProviderCaregivers,
  listProviderCaregiverShifts,
  listProviderCenters,
  listProviderNotifications,
  markProviderNotificationRead,
  previewProviderCenterAvailability,
  providerAssignCaregiverToBooking,
  providerCancelBooking,
  providerCheckInChild,
  providerCheckOutChild,
  providerConfirmBooking,
  providerRejectBooking,
  providerRescheduleBooking,
  updateProviderCaregiver,
  updateProviderCaregiverShift,
  updateProviderCenter,
  updateProviderCenterAvailabilityRules,
  updateProviderCenterBookingPolicy,
  updateProviderProfile,
} from "./services/provider-portal.service";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidUuid(value?: string): value is string {
  return Boolean(value && UUID_REGEX.test(value));
}

function cleanQueryParams(
  raw: Record<string, string | undefined>
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (value !== undefined && value !== "") {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

function getRequestIdempotencyKey(req: UnifiedApiRequest): string | undefined {
  const fromHeader =
    req.headers["idempotency-key"] || req.headers["x-idempotency-key"];
  if (typeof fromHeader === "string" && fromHeader.trim()) {
    return fromHeader.trim();
  }
  const fromBody = (req.body as { idempotencyKey?: unknown } | undefined)
    ?.idempotencyKey;
  if (typeof fromBody === "string" && fromBody.trim()) {
    return fromBody.trim();
  }
  return undefined;
}

function validateMutationOrigin(req: UnifiedApiRequest): boolean {
  const origin = req.headers["origin"];
  if (!origin) return true;

  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }

  const allowedHosts = new Set<string>();
  const hostHeader = req.headers["host"]?.toLowerCase();
  if (hostHeader) allowedHosts.add(hostHeader);

  const configuredAppUrl = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configuredAppUrl) {
    try {
      allowedHosts.add(new URL(configuredAppUrl).host.toLowerCase());
    } catch {
      // Ignore malformed NEXT_PUBLIC_APP_URL in host comparison
    }
  }

  if (allowedHosts.size === 0) return true;
  return allowedHosts.has(originHost);
}

function mapProviderApiError(err: unknown): UnifiedApiResponse {
  if (err instanceof ZodError) {
    return {
      status: 400,
      body: {
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: err.issues[0]?.message ?? "Invalid request payload.",
          details: err.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        },
      },
    };
  }

  if (err instanceof ProviderAuthError || err instanceof AdminAuthError) {
    return {
      status: err.statusCode,
      body: {
        success: false,
        error: {
          code: err.code,
          message: err.message,
        },
      },
    };
  }

  if (err instanceof AdminMailDeliveryError) {
    return {
      status: err.statusCode,
      body: {
        success: false,
        error: {
          code: err.code,
          message: err.message,
        },
      },
    };
  }

  console.error("[Provider API Error]", sanitizeErrorForServerLog(err));
  return {
    status: 500,
    body: {
      success: false,
      error: {
        code: "INTERNAL_SERVER_ERROR",
        message: "An unexpected server error occurred. Please try again.",
      },
    },
  };
}

async function requireAuthenticatedProvider(
  req: UnifiedApiRequest,
  requireCsrf = false
): Promise<AuthenticatedProvider> {
  const sessionToken = req.cookies[PROVIDER_SESSION_COOKIE_NAME];
  const provider = await validateProviderSessionToken(sessionToken);

  if (!provider) {
    throw new ProviderAuthError(
      "UNAUTHORIZED_PROVIDER_SESSION",
      "Provider authentication required. Please sign in to the Little Steps Provider Portal.",
      401
    );
  }

  if (requireCsrf) {
    if (!validateMutationOrigin(req)) {
      throw new ProviderAuthError(
        "CSRF_ORIGIN_MISMATCH",
        "Request origin verification failed.",
        403
      );
    }

    const headerToken = req.headers[PROVIDER_CSRF_HEADER_NAME] ?? "";
    const cookieToken = req.cookies[PROVIDER_CSRF_COOKIE_NAME] ?? "";
    if (
      !headerToken ||
      !cookieToken ||
      !verifyCsrfToken(headerToken, provider.csrfToken) ||
      !verifyCsrfToken(cookieToken, provider.csrfToken)
    ) {
      throw new ProviderAuthError(
        "INVALID_CSRF_TOKEN",
        "Security token verification failed. Please refresh the page and retry.",
        403
      );
    }
  }

  return provider;
}

/**
 * Unified, strictly provider-scoped API dispatcher for `/api/v1/provider/*`.
 * Never accepts admin session cookies and never exposes admin-only operations.
 */
export async function dispatchProviderApiRequest(
  req: UnifiedApiRequest
): Promise<UnifiedApiResponse> {
  const method = req.method.toUpperCase();
  const segments = req.segments.filter(Boolean);
  const routeKey = `${method} /${segments.join("/")}`;
  const isProd = process.env.NODE_ENV === "production";
  const ctx = { ipAddress: req.ipAddress, userAgent: req.userAgent };

  try {
    // ==========================================
    // 1. Provider Registration & OTP Auth Endpoints
    // ==========================================

    if (routeKey === "POST /auth/register") {
      if (!validateMutationOrigin(req)) {
        throw new ProviderAuthError(
          "CSRF_ORIGIN_MISMATCH",
          "Request origin verification failed.",
          403
        );
      }
      const parsed = providerRegisterSchema.parse(req.body ?? {});
      const normalizedEmail = parsed.email.toLowerCase();

      const [ipLimit, emailLimit] = await Promise.all([
        checkRateLimit(
          `provider-register-ip:${req.ipAddress}`,
          5,
          15 * 60_000
        ),
        checkRateLimit(
          `provider-register-email:${normalizedEmail}`,
          3,
          15 * 60_000
        ),
      ]);

      if (!ipLimit.allowed || !emailLimit.allowed) {
        const retry = Math.max(
          ipLimit.retryAfterSeconds,
          emailLimit.retryAfterSeconds
        );
        throw new ProviderAuthError(
          "RATE_LIMIT_EXCEEDED",
          `Too many registration attempts. Please retry after ${retry} seconds.`,
          429
        );
      }

      const registered = await registerProviderApplication(parsed, ctx);

      return {
        status: 201,
        body: {
          success: true,
          message:
            "Provider application submitted! Once Little Steps Safety Operations approves your organization, you can sign in with your email via OTP.",
          data: registered,
        },
      };
    }

    if (
      routeKey === "POST /auth/request-otp" ||
      routeKey === "POST /auth/resend-otp"
    ) {
      if (!validateMutationOrigin(req)) {
        throw new ProviderAuthError(
          "CSRF_ORIGIN_MISMATCH",
          "Request origin verification failed.",
          403
        );
      }
      const parsed = providerRequestOtpSchema.parse(req.body ?? {});
      const normalizedEmail = parsed.email.toLowerCase();

      const [ipLimit, emailLimit] = await Promise.all([
        checkRateLimit(`provider-otp-req-ip:${req.ipAddress}`, 10, 10 * 60_000),
        checkRateLimit(
          `provider-otp-req-email:${normalizedEmail}`,
          6,
          10 * 60_000
        ),
      ]);

      if (!ipLimit.allowed || !emailLimit.allowed) {
        const retry = Math.max(
          ipLimit.retryAfterSeconds,
          emailLimit.retryAfterSeconds
        );
        throw new ProviderAuthError(
          "RATE_LIMIT_EXCEEDED",
          `Too many verification requests. Please retry after ${retry} seconds.`,
          429
        );
      }

      const issued = await issueProviderOtpChallenge({
        email: normalizedEmail,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
        isResend: routeKey === "POST /auth/resend-otp",
      });

      return {
        status: 200,
        body: {
          success: true,
          message: "Verification code sent to your registered provider email.",
          data: issued,
        },
      };
    }

    if (routeKey === "POST /auth/verify-otp") {
      if (!validateMutationOrigin(req)) {
        throw new ProviderAuthError(
          "CSRF_ORIGIN_MISMATCH",
          "Request origin verification failed.",
          403
        );
      }
      const parsed = providerVerifyOtpSchema.parse(req.body ?? {});
      const normalizedEmail = parsed.email.toLowerCase();

      const [ipLimit, emailLimit] = await Promise.all([
        checkRateLimit(`provider-otp-ver-ip:${req.ipAddress}`, 15, 10 * 60_000),
        checkRateLimit(
          `provider-otp-ver-email:${normalizedEmail}`,
          10,
          10 * 60_000
        ),
      ]);

      if (!ipLimit.allowed || !emailLimit.allowed) {
        const retry = Math.max(
          ipLimit.retryAfterSeconds,
          emailLimit.retryAfterSeconds
        );
        throw new ProviderAuthError(
          "RATE_LIMIT_EXCEEDED",
          `Too many verification attempts. Please retry after ${retry} seconds.`,
          429
        );
      }

      const authResult = await verifyProviderOtpAndCreateSession({
        email: normalizedEmail,
        otp: parsed.otp,
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });

      const cookiesToSet: CookieInstruction[] = [
        {
          name: PROVIDER_SESSION_COOKIE_NAME,
          value: authResult.sessionToken,
          httpOnly: true,
          secure: isProd,
          sameSite: "lax",
          path: "/",
          maxAge: authResult.sessionMaxAgeSeconds,
        },
        {
          name: PROVIDER_CSRF_COOKIE_NAME,
          value: authResult.csrfToken,
          httpOnly: false,
          secure: isProd,
          sameSite: "lax",
          path: "/",
          maxAge: authResult.sessionMaxAgeSeconds,
        },
      ];

      return {
        status: 200,
        body: {
          success: true,
          message: "Provider authentication verified.",
          data: {
            provider: {
              ...authResult.provider,
              csrfToken: undefined,
            },
          },
        },
        cookiesToSet,
      };
    }

    if (routeKey === "GET /auth/session") {
      const provider = await requireAuthenticatedProvider(req, false);
      return {
        status: 200,
        body: {
          success: true,
          data: {
            provider: {
              ...provider,
              csrfToken: undefined,
            },
          },
        },
      };
    }

    if (routeKey === "POST /auth/logout") {
      const provider = await requireAuthenticatedProvider(req, true);
      await revokeProviderSession({
        rawSessionToken: req.cookies[PROVIDER_SESSION_COOKIE_NAME],
        reason: "PROVIDER_LOGOUT",
        ipAddress: req.ipAddress,
        userAgent: req.userAgent,
      });

      return {
        status: 200,
        body: {
          success: true,
          message: `Signed out of ${provider.organizationName}.`,
          data: { loggedOut: true },
        },
        cookiesToSet: [
          {
            name: PROVIDER_SESSION_COOKIE_NAME,
            value: "",
            httpOnly: true,
            secure: isProd,
            sameSite: "lax",
            path: "/",
            maxAge: 0,
          },
          {
            name: PROVIDER_CSRF_COOKIE_NAME,
            value: "",
            httpOnly: false,
            secure: isProd,
            sameSite: "lax",
            path: "/",
            maxAge: 0,
          },
        ],
      };
    }

    // All remaining routes require an active approved Provider Portal session
    const isMutation = ["POST", "PATCH", "PUT", "DELETE"].includes(method);
    const provider = await requireAuthenticatedProvider(req, isMutation);

    // ==========================================
    // 2. Provider Dashboard & Profile
    // ==========================================

    if (routeKey === "GET /dashboard") {
      const parsedQuery = providerDashboardQuerySchema.parse(
        cleanQueryParams(req.query)
      );
      const data = await getProviderDashboard(provider, {
        availabilityWindowStart: parsedQuery.windowStart
          ? new Date(parsedQuery.windowStart)
          : undefined,
        availabilityWindowEnd: parsedQuery.windowEnd
          ? new Date(parsedQuery.windowEnd)
          : undefined,
      });
      return { status: 200, body: { success: true, data } };
    }

    if (routeKey === "GET /profile") {
      const data = await getProviderProfile(provider);
      return { status: 200, body: { success: true, data } };
    }

    if (routeKey === "PATCH /profile") {
      const parsed = providerUpdateProfileSchema.parse(req.body ?? {});
      const data = await updateProviderProfile(provider, parsed, ctx);
      return {
        status: 200,
        body: {
          success: true,
          message: "Provider organization profile updated.",
          data,
        },
      };
    }

    // ==========================================
    // 3. Owned Centres & Availability
    // ==========================================

    if (routeKey === "GET /centers") {
      const data = await listProviderCenters(provider);
      return { status: 200, body: { success: true, data } };
    }

    if (
      method === "PATCH" &&
      segments.length === 2 &&
      segments[0] === "centers" &&
      isValidUuid(segments[1])
    ) {
      const parsed = providerUpdateCenterSchema.parse(req.body ?? {});
      const data = await updateProviderCenter(provider, segments[1], parsed, ctx);
      return {
        status: 200,
        body: {
          success: true,
          message: "Daycare centre details updated.",
          data,
        },
      };
    }

    if (
      method === "GET" &&
      segments.length === 3 &&
      segments[0] === "centers" &&
      isValidUuid(segments[1]) &&
      segments[2] === "availability"
    ) {
      const data = await getProviderCenterAvailabilityBundle(
        provider,
        segments[1],
        ctx
      );
      return { status: 200, body: { success: true, data } };
    }

    if (
      method === "PUT" &&
      segments.length === 3 &&
      segments[0] === "centers" &&
      isValidUuid(segments[1]) &&
      segments[2] === "availability-rules"
    ) {
      const parsed = providerAvailabilityRulesSchema.parse(req.body ?? {});
      const data = await updateProviderCenterAvailabilityRules(
        provider,
        segments[1],
        {
          timezone: parsed.timezone,
          overnightEnabled: parsed.overnightEnabled,
          rules: parsed.rules,
          reason: parsed.reason,
        },
        ctx
      );
      return {
        status: 200,
        body: {
          success: true,
          message: "Centre weekly availability rules saved.",
          data,
        },
      };
    }

    if (
      method === "POST" &&
      segments.length === 3 &&
      segments[0] === "centers" &&
      isValidUuid(segments[1]) &&
      segments[2] === "availability-exceptions"
    ) {
      const parsed = providerAvailabilityExceptionSchema.parse(req.body ?? {});
      const data = await addProviderCenterAvailabilityException(
        provider,
        segments[1],
        {
          startTime: new Date(parsed.startTime),
          endTime: new Date(parsed.endTime),
          exceptionType: parsed.exceptionType,
          reducedCapacity: parsed.reducedCapacity ?? null,
          specialOpenTime: parsed.specialOpenTime ?? null,
          specialCloseTime: parsed.specialCloseTime ?? null,
          blocksOvernight: parsed.blocksOvernight,
          overrideMetadata: parsed.overrideMetadata,
          reason: parsed.reason,
        },
        ctx
      );
      return {
        status: 201,
        body: {
          success: true,
          message: "Availability exception recorded.",
          data,
        },
      };
    }

    if (
      method === "PUT" &&
      segments.length === 3 &&
      segments[0] === "centers" &&
      isValidUuid(segments[1]) &&
      segments[2] === "booking-policy"
    ) {
      const parsed = providerBookingPolicySchema.parse(req.body ?? {});
      const data = await updateProviderCenterBookingPolicy(
        provider,
        segments[1],
        {
          currency: parsed.currency,
          hourlyRate: parsed.hourlyRate,
          fullDayRate: parsed.fullDayRate,
          overnightRate: parsed.overnightRate,
          minimumCharge: parsed.minimumCharge,
          roundingIncrementMinutes: parsed.roundingIncrementMinutes,
          fullDayWindowStart: parsed.fullDayWindowStart,
          fullDayWindowEnd: parsed.fullDayWindowEnd,
          overnightWindowStart: parsed.overnightWindowStart,
          overnightWindowEnd: parsed.overnightWindowEnd,
          checkInEarlyGraceMinutes: parsed.checkInEarlyGraceMinutes,
          checkInLateGraceMinutes: parsed.checkInLateGraceMinutes,
          checkOutGraceMinutes: parsed.checkOutGraceMinutes,
          noShowCutoffMinutes: parsed.noShowCutoffMinutes,
          cancellationCutoffMinutes: parsed.cancellationCutoffMinutes,
          modificationCutoffMinutes: parsed.modificationCutoffMinutes,
          holdDurationMinutes: parsed.holdDurationMinutes,
          staffingAssignmentMode: parsed.staffingAssignmentMode,
          cancellationPolicyText: parsed.cancellationPolicyText,
          reason: parsed.reason,
        },
        ctx
      );
      return {
        status: 200,
        body: {
          success: true,
          message: "Booking policy saved.",
          data,
        },
      };
    }

    if (
      method === "GET" &&
      segments.length === 3 &&
      segments[0] === "centers" &&
      isValidUuid(segments[1]) &&
      segments[2] === "availability-preview"
    ) {
      const parsedQuery = providerAvailabilityPreviewQuerySchema.parse(
        cleanQueryParams(req.query)
      );
      const data = await previewProviderCenterAvailability(
        provider,
        {
          centerId: segments[1],
          startTime: new Date(parsedQuery.startTime),
          endTime: new Date(parsedQuery.endTime),
          careType: parsedQuery.careType,
          ageGroup: parsedQuery.ageGroup,
          childrenCount: parsedQuery.childrenCount,
        },
        ctx
      );
      return { status: 200, body: { success: true, data } };
    }

    if (
      method === "GET" &&
      segments.length === 3 &&
      segments[0] === "centers" &&
      isValidUuid(segments[1]) &&
      segments[2] === "coverage"
    ) {
      const parsedQuery = providerCoverageQuerySchema.parse(
        cleanQueryParams(req.query)
      );
      const startTime = parsedQuery.startTime
        ? new Date(parsedQuery.startTime)
        : new Date();
      const endTime = parsedQuery.endTime
        ? new Date(parsedQuery.endTime)
        : new Date(startTime.getTime() + 12 * 60 * 60_000);
      if (endTime.getTime() <= startTime.getTime()) {
        throw new ProviderAuthError(
          "INVALID_INTERVAL",
          "endTime must be strictly after startTime.",
          400
        );
      }
      const data = await getProviderCenterCoverage(
        provider,
        { centerId: segments[1], startTime, endTime },
        ctx
      );
      return { status: 200, body: { success: true, data } };
    }

    // ==========================================
    // 4. Owned Caregivers & Shifts
    // ==========================================

    if (routeKey === "GET /caregivers") {
      const parsedQuery = providerListCaregiversQuerySchema.parse(
        cleanQueryParams(req.query)
      );
      const data = await listProviderCaregivers(provider, {
        centerId: parsedQuery.centerId,
      });
      return { status: 200, body: { success: true, data } };
    }

    if (routeKey === "POST /caregivers") {
      const parsed = providerCreateCaregiverSchema.parse(req.body ?? {});
      const data = await createProviderCaregiver(provider, parsed, ctx);
      return {
        status: 201,
        body: {
          success: true,
          message:
            "Caregiver registered. Background verification by Little Steps Admin is required before shift assignment.",
          data,
        },
      };
    }

    if (
      method === "PATCH" &&
      segments.length === 2 &&
      segments[0] === "caregivers" &&
      isValidUuid(segments[1])
    ) {
      const parsed = providerUpdateCaregiverSchema.parse(req.body ?? {});
      const data = await updateProviderCaregiver(
        provider,
        segments[1],
        parsed,
        ctx
      );
      return {
        status: 200,
        body: {
          success: true,
          message: "Caregiver details updated.",
          data,
        },
      };
    }

    if (routeKey === "GET /shifts") {
      const parsedQuery = providerListShiftsQuerySchema.parse(
        cleanQueryParams(req.query)
      );
      const data = await listProviderCaregiverShifts(
        provider,
        {
          centerId: parsedQuery.centerId,
          caregiverId: parsedQuery.caregiverId,
          from: parsedQuery.from ? new Date(parsedQuery.from) : undefined,
          to: parsedQuery.to ? new Date(parsedQuery.to) : undefined,
        },
        ctx
      );
      return { status: 200, body: { success: true, data } };
    }

    if (routeKey === "POST /shifts") {
      const parsed = providerCreateShiftSchema.parse(req.body ?? {});
      const data = await createProviderCaregiverShift(
        provider,
        {
          caregiverId: parsed.caregiverId,
          centerId: parsed.centerId,
          shiftStart: new Date(parsed.shiftStart),
          shiftEnd: new Date(parsed.shiftEnd),
          supportedAgeGroups: parsed.supportedAgeGroups,
          maxConcurrentChildren: parsed.maxConcurrentChildren,
          breaks: parsed.breaks,
          notes: parsed.notes,
        },
        ctx
      );
      return {
        status: 201,
        body: {
          success: true,
          message: "Caregiver shift scheduled.",
          data,
        },
      };
    }

    if (
      method === "PATCH" &&
      segments.length === 2 &&
      segments[0] === "shifts" &&
      isValidUuid(segments[1])
    ) {
      const parsed = providerUpdateShiftSchema.parse(req.body ?? {});
      const data = await updateProviderCaregiverShift(
        provider,
        segments[1],
        {
          shiftStart: parsed.shiftStart ? new Date(parsed.shiftStart) : undefined,
          shiftEnd: parsed.shiftEnd ? new Date(parsed.shiftEnd) : undefined,
          status: parsed.status,
          supportedAgeGroups: parsed.supportedAgeGroups,
          maxConcurrentChildren: parsed.maxConcurrentChildren,
          breaks: parsed.breaks,
          notes: parsed.notes,
          reason: parsed.reason,
        },
        ctx
      );
      return {
        status: 200,
        body: {
          success: true,
          message: "Caregiver shift updated.",
          data,
        },
      };
    }

    if (
      method === "POST" &&
      segments.length === 3 &&
      segments[0] === "shifts" &&
      isValidUuid(segments[1]) &&
      segments[2] === "cancel"
    ) {
      const parsed = providerCancelShiftSchema.parse(req.body ?? {});
      const data = await cancelProviderCaregiverShift(
        provider,
        segments[1],
        parsed.reason,
        ctx
      );
      return {
        status: 200,
        body: {
          success: true,
          message: "Caregiver shift cancelled.",
          data,
        },
      };
    }

    // ==========================================
    // 5. Scoped Bookings & Attendance
    // ==========================================

    if (routeKey === "GET /bookings") {
      const parsedQuery = providerListBookingsQuerySchema.parse(
        cleanQueryParams(req.query)
      );
      const result = await listProviderBookingsPaginated(
        provider,
        {
          centerId: parsedQuery.centerId,
          status: parsedQuery.status,
          search: parsedQuery.search,
          from: parsedQuery.from ? new Date(parsedQuery.from) : undefined,
          to: parsedQuery.to ? new Date(parsedQuery.to) : undefined,
          upcomingOnly: parsedQuery.upcomingOnly,
          flaggedOnly: parsedQuery.flaggedOnly,
          limit: parsedQuery.limit,
          page: parsedQuery.page,
          offset: parsedQuery.offset,
        },
        ctx
      );
      return {
        status: 200,
        body: {
          success: true,
          data: result.items,
          meta: result.pagination,
        },
      };
    }

    if (
      method === "GET" &&
      segments.length === 2 &&
      segments[0] === "bookings" &&
      isValidUuid(segments[1])
    ) {
      const data = await getProviderBookingDetail(provider, segments[1], ctx);
      return { status: 200, body: { success: true, data } };
    }

    if (
      method === "POST" &&
      segments.length === 3 &&
      segments[0] === "bookings" &&
      isValidUuid(segments[1]) &&
      segments[2] === "confirm"
    ) {
      const parsed = providerConfirmBookingSchema.parse(req.body ?? {});
      const data = await providerConfirmBooking(
        provider,
        segments[1],
        {
          ...parsed,
          idempotencyKey: getRequestIdempotencyKey(req),
        },
        ctx
      );
      return {
        status: 200,
        body: {
          success: true,
          message: "Booking confirmed with capacity and staffing verification.",
          data,
        },
      };
    }

    if (
      method === "POST" &&
      segments.length === 3 &&
      segments[0] === "bookings" &&
      isValidUuid(segments[1]) &&
      segments[2] === "reject"
    ) {
      const parsed = providerRejectBookingSchema.parse(req.body ?? {});
      const data = await providerRejectBooking(
        provider,
        segments[1],
        {
          ...parsed,
          idempotencyKey: getRequestIdempotencyKey(req),
        },
        ctx
      );
      return {
        status: 200,
        body: {
          success: true,
          message: "Booking declined and capacity hold released.",
          data,
        },
      };
    }

    if (
      method === "POST" &&
      segments.length === 3 &&
      segments[0] === "bookings" &&
      isValidUuid(segments[1]) &&
      segments[2] === "cancel"
    ) {
      const parsed = providerCancelBookingSchema.parse(req.body ?? {});
      const data = await providerCancelBooking(
        provider,
        segments[1],
        {
          ...parsed,
          idempotencyKey: getRequestIdempotencyKey(req),
        },
        ctx
      );
      return {
        status: 200,
        body: {
          success: true,
          message: "Booking cancelled.",
          data,
        },
      };
    }

    if (
      method === "POST" &&
      segments.length === 3 &&
      segments[0] === "bookings" &&
      isValidUuid(segments[1]) &&
      segments[2] === "reschedule"
    ) {
      const parsed = providerRescheduleBookingSchema.parse(req.body ?? {});
      const data = await providerRescheduleBooking(
        provider,
        segments[1],
        {
          newStartTime: new Date(parsed.newStartTime),
          newEndTime: new Date(parsed.newEndTime),
          newCareType: parsed.newCareType,
          caregiverIds: parsed.caregiverIds,
          reason: parsed.reason,
          idempotencyKey: getRequestIdempotencyKey(req),
        },
        ctx
      );
      return {
        status: 200,
        body: {
          success: true,
          message: "Booking rescheduled atomically.",
          data,
        },
      };
    }

    if (
      method === "POST" &&
      segments.length === 3 &&
      segments[0] === "bookings" &&
      isValidUuid(segments[1]) &&
      segments[2] === "assign-caregiver"
    ) {
      const parsed = providerAssignCaregiverSchema.parse(req.body ?? {});
      const data = await providerAssignCaregiverToBooking(
        provider,
        segments[1],
        parsed,
        ctx
      );
      return {
        status: 200,
        body: {
          success: true,
          message: "Verified caregiver assigned to booking.",
          data,
        },
      };
    }

    if (routeKey === "GET /attendance") {
      const parsedQuery = providerAttendanceQuerySchema.parse(
        cleanQueryParams(req.query)
      );
      const data = await getProviderAttendanceOverview(
        provider,
        { centerId: parsedQuery.centerId },
        ctx
      );
      return { status: 200, body: { success: true, data } };
    }

    if (
      method === "POST" &&
      segments.length === 3 &&
      segments[0] === "bookings" &&
      isValidUuid(segments[1]) &&
      segments[2] === "check-in"
    ) {
      const parsed = providerCheckInSchema.parse(req.body ?? {});
      const data = await providerCheckInChild(
        provider,
        segments[1],
        {
          centerId: parsed.centerId,
          childId: parsed.childId,
          actualTimestamp: parsed.actualTimestamp
            ? new Date(parsed.actualTimestamp)
            : undefined,
          authorizedGuardianName: parsed.authorizedGuardianName,
          authorizedGuardianRelationship: parsed.authorizedGuardianRelationship,
          notes: parsed.notes,
          idempotencyKey: getRequestIdempotencyKey(req),
        },
        ctx
      );
      return {
        status: 200,
        body: {
          success: true,
          message: "Child checked in safely.",
          data,
        },
      };
    }

    if (
      method === "POST" &&
      segments.length === 3 &&
      segments[0] === "bookings" &&
      isValidUuid(segments[1]) &&
      segments[2] === "check-out"
    ) {
      const rawBody = (req.body ?? {}) as Record<string, unknown>;
      // Explicitly intercept attempted emergency override before Zod to record safeguarding audit & return 403
      if (
        rawBody.pickupVerificationMethod === "ADMIN_VERIFIED_OVERRIDE" ||
        rawBody.emergencyOverride !== undefined
      ) {
        await providerCheckOutChild(
          provider,
          segments[1],
          {
            authorizedGuardianName: String(
              rawBody.authorizedGuardianName ?? "Unknown"
            ),
            authorizedGuardianRelationship: String(
              rawBody.authorizedGuardianRelationship ?? "Unknown"
            ),
            pickupVerificationMethod: "ADMIN_VERIFIED_OVERRIDE",
            pickupVerified: Boolean(rawBody.pickupVerified),
            emergencyOverride: rawBody.emergencyOverride,
          },
          ctx
        );
      }

      const parsed = providerCheckOutSchema.parse(req.body ?? {});
      const data = await providerCheckOutChild(
        provider,
        segments[1],
        {
          centerId: parsed.centerId,
          childId: parsed.childId,
          actualTimestamp: parsed.actualTimestamp
            ? new Date(parsed.actualTimestamp)
            : undefined,
          authorizedGuardianName: parsed.authorizedGuardianName,
          authorizedGuardianRelationship: parsed.authorizedGuardianRelationship,
          pickupVerificationMethod: parsed.pickupVerificationMethod,
          pickupVerified: parsed.pickupVerified,
          authorizedPickupId: parsed.authorizedPickupId,
          guardianPin: parsed.guardianPin,
          notes: parsed.notes,
          idempotencyKey: getRequestIdempotencyKey(req),
        },
        ctx
      );
      return {
        status: 200,
        body: {
          success: true,
          message: "Authorized child checkout completed.",
          data,
        },
      };
    }

    // ==========================================
    // 6. Scoped Provider Notifications
    // ==========================================

    if (routeKey === "GET /notifications") {
      const parsedQuery = providerListNotificationsQuerySchema.parse(
        cleanQueryParams(req.query)
      );
      const data = await listProviderNotifications(provider, parsedQuery.limit);
      return { status: 200, body: { success: true, data } };
    }

    if (
      method === "PATCH" &&
      segments.length === 3 &&
      segments[0] === "notifications" &&
      isValidUuid(segments[1]) &&
      segments[2] === "read"
    ) {
      const data = await markProviderNotificationRead(provider, segments[1]);
      return {
        status: 200,
        body: { success: true, data },
      };
    }

    // Reject malformed non-UUID resource IDs cleanly with 400 instead of 404
    if (
      segments.length >= 2 &&
      ["centers", "caregivers", "shifts", "bookings", "notifications"].includes(
        segments[0]!
      ) &&
      !isValidUuid(segments[1])
    ) {
      throw new ProviderAuthError(
        "INVALID_RESOURCE_ID",
        `Invalid ${segments[0]!.slice(0, -1)} identifier format.`,
        400
      );
    }

    return {
      status: 404,
      body: {
        success: false,
        error: {
          code: "PROVIDER_ROUTE_NOT_FOUND",
          message: `Provider API endpoint not found: ${routeKey}`,
        },
      },
    };
  } catch (err) {
    return mapProviderApiError(err);
  }
}
