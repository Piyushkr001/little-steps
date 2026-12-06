import { NextRequest, NextResponse } from "next/server";
import { ZodError } from "zod";
import {
  guardianPublicConfirmSchema,
  guardianPublicResendSchema,
} from "@/lib/admin/validation";
import { sanitizeErrorForServerLog } from "@/server/config/runtime-config";
import {
  checkRateLimit,
  extractTrustedClientIp,
} from "@/server/middleware/rate-limit";
import { AdminAuthError } from "@/server/services/admin-auth.service";
import {
  confirmPickupAuthorizationByGuardian,
  inspectGuardianConfirmationChallenge,
  resendGuardianPickupChallenge,
  verifyGuardianPickupConfirmationToken,
} from "@/server/services/pickup-authorization.service";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
};

function mapGuardianApiError(err: unknown): NextResponse {
  if (err instanceof ZodError) {
    return NextResponse.json(
      {
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: err.issues[0]?.message ?? "Invalid guardian verification input.",
        },
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }
  if (err instanceof AdminAuthError) {
    return NextResponse.json(
      {
        success: false,
        error: {
          code: err.code,
          message: err.message,
        },
      },
      { status: err.statusCode, headers: NO_STORE_HEADERS }
    );
  }
  console.error("[Guardian Pickup Confirm API Error]", sanitizeErrorForServerLog(err));
  return NextResponse.json(
    {
      success: false,
      error: {
        code: "GUARDIAN_CONFIRMATION_ERROR",
        message: "Unable to process guardian verification right now.",
      },
    },
    { status: 500, headers: NO_STORE_HEADERS }
  );
}

/**
 * Inspects a signed guardian verification link token (read-only).
 * Returns masked child/delegate context without exposing emails, DOBs, or OTPs.
 */
export async function GET(request: NextRequest) {
  const ip = extractTrustedClientIp({
    "cf-connecting-ip": request.headers.get("cf-connecting-ip") ?? undefined,
    "x-vercel-forwarded-for":
      request.headers.get("x-vercel-forwarded-for") ?? undefined,
    "x-real-ip": request.headers.get("x-real-ip") ?? undefined,
    "x-forwarded-for": request.headers.get("x-forwarded-for") ?? undefined,
  });

  const rate = await checkRateLimit(`guardian-inspect:${ip}`, 30, 10 * 60_000);
  if (!rate.allowed) {
    return NextResponse.json(
      {
        success: false,
        error: {
          code: "RATE_LIMIT_EXCEEDED",
          message: "Too many verification link inspections. Please wait shortly.",
        },
      },
      { status: 429, headers: NO_STORE_HEADERS }
    );
  }

  try {
    const token = request.nextUrl.searchParams.get("token")?.trim() ?? "";
    if (!token) {
      throw new AdminAuthError(
        "INVALID_GUARDIAN_CONFIRMATION_TOKEN",
        "Verification link token is missing.",
        400
      );
    }

    const details = await inspectGuardianConfirmationChallenge(token);
    return NextResponse.json(
      { success: true, data: details },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    return mapGuardianApiError(err);
  }
}

/**
 * Minimal guardian-controlled pickup confirmation & resend endpoint.
 * Bound cryptographically to the exact guardian, child, pickup person, and challenge version.
 */
export async function POST(request: NextRequest) {
  const ip = extractTrustedClientIp({
    "cf-connecting-ip": request.headers.get("cf-connecting-ip") ?? undefined,
    "x-vercel-forwarded-for":
      request.headers.get("x-vercel-forwarded-for") ?? undefined,
    "x-real-ip": request.headers.get("x-real-ip") ?? undefined,
    "x-forwarded-for": request.headers.get("x-forwarded-for") ?? undefined,
  });
  const userAgent = request.headers.get("user-agent") ?? undefined;

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      {
        success: false,
        error: { code: "INVALID_JSON", message: "Request body must be valid JSON." },
      },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }

  try {
    if (body?.action === "resend") {
      const parsed = guardianPublicResendSchema.parse({ token: body.token });
      const claims = verifyGuardianPickupConfirmationToken(parsed.token, {
        allowExpiredChallengeWindow: true,
      });
      if (!claims) {
        throw new AdminAuthError(
          "INVALID_GUARDIAN_CONFIRMATION_TOKEN",
          "Invalid or expired guardian verification link.",
          403
        );
      }

      const resent = await resendGuardianPickupChallenge({
        pickupId: claims.pickupId,
        guardianConfirmationToken: parsed.token,
        ipAddress: ip,
        userAgent,
      });

      return NextResponse.json(
        {
          success: true,
          message: resent.deliveryMessage,
          data: {
            otpDispatched: resent.otpDispatched,
            deliveryStatus: resent.deliveryStatus,
            challengeExpiresInSeconds: resent.challengeExpiresInSeconds,
          },
        },
        { status: 200, headers: NO_STORE_HEADERS }
      );
    }

    const parsed = guardianPublicConfirmSchema.parse({
      token: body.token,
      otpCode: body.otpCode,
    });

    const confirmed = await confirmPickupAuthorizationByGuardian({
      guardianConfirmationToken: parsed.token,
      guardianVerificationCode: parsed.otpCode,
      ipAddress: ip,
      userAgent,
    });

    return NextResponse.json(
      {
        success: true,
        message:
          "Authorized pickup delegate confirmed. They are now eligible for child pickup according to your configured verification method.",
        data: {
          pickupId: confirmed.id,
          pickupPersonName: confirmed.pickupPersonName,
          relationship: confirmed.relationship,
          authorizationStatus: confirmed.authorizationStatus,
          guardianConfirmedAt: confirmed.guardianConfirmedAt,
        },
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    return mapGuardianApiError(err);
  }
}
