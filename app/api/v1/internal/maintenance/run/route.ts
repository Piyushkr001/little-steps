import { NextRequest, NextResponse } from "next/server";
import { sanitizeErrorForServerLog } from "../../../../../../server/config/runtime-config";
import {
  checkRateLimit,
  extractTrustedClientIp,
} from "../../../../../../server/middleware/rate-limit";
import { AdminAuthError } from "../../../../../../server/services/admin-auth.service";
import {
  runScheduledMaintenanceCycle,
  verifyMaintenanceServiceSecret,
} from "../../../../../../server/services/scheduled-maintenance.service";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
};

/**
 * Service-to-service authenticated maintenance endpoint compatible with:
 * - External schedulers sending `POST` with `Authorization: Bearer <CRON_MAINTENANCE_SECRET>`
 *   or `x-maintenance-secret: <CRON_MAINTENANCE_SECRET>` (GitHub Actions, Upstash QStash,
 *   Cloud Scheduler, Railway/Render Cron).
 * - Vercel Cron Jobs sending `GET` with `Authorization: Bearer <CRON_SECRET>` (or
 *   `CRON_MAINTENANCE_SECRET`).
 *
 * Both `GET` and `POST` enforce identical constant-time secret verification and rate
 * limiting. Public/unauthenticated execution is strictly prohibited.
 */
async function executeAuthenticatedMaintenanceRequest(
  request: NextRequest
): Promise<NextResponse> {
  const ip = extractTrustedClientIp({
    "cf-connecting-ip": request.headers.get("cf-connecting-ip") ?? undefined,
    "x-vercel-forwarded-for":
      request.headers.get("x-vercel-forwarded-for") ?? undefined,
    "x-real-ip": request.headers.get("x-real-ip") ?? undefined,
    "x-forwarded-for": request.headers.get("x-forwarded-for") ?? undefined,
  });

  const rate = await checkRateLimit(`internal-maint:${ip}`, 12, 60_000);
  if (!rate.allowed) {
    return NextResponse.json(
      {
        success: false,
        error: {
          code: "RATE_LIMIT_EXCEEDED",
          message: "Too many maintenance trigger requests.",
        },
      },
      { status: 429, headers: NO_STORE_HEADERS }
    );
  }

  try {
    verifyMaintenanceServiceSecret({
      authorization: request.headers.get("authorization"),
      maintenanceSecret: request.headers.get("x-maintenance-secret"),
    });

    const result = await runScheduledMaintenanceCycle({
      triggerSource: "SERVICE_CRON",
      ipAddress: ip,
      userAgent: request.headers.get("user-agent") ?? undefined,
    });

    if (result.partialFailure) {
      return NextResponse.json(
        {
          success: false,
          message:
            "Scheduled maintenance completed with partial subtask failures; remaining subtasks will retry on next run.",
          data: result,
        },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      {
        success: true,
        message: result.skippedOverlappingRun
          ? "Skipped maintenance cycle because another worker lease is currently active."
          : "Scheduled maintenance cycle completed.",
        data: result,
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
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

    console.error(
      "[Scheduled Maintenance Route Error]",
      sanitizeErrorForServerLog(err)
    );
    return NextResponse.json(
      {
        success: false,
        error: {
          code: "MAINTENANCE_EXECUTION_FAILED",
          message: "Scheduled maintenance execution failed.",
        },
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(request: NextRequest) {
  return executeAuthenticatedMaintenanceRequest(request);
}

export async function GET(request: NextRequest) {
  return executeAuthenticatedMaintenanceRequest(request);
}
