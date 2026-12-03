import { NextRequest, NextResponse } from "next/server";
import { sanitizeErrorForServerLog } from "@/server/config/runtime-config";
import {
  checkRateLimit,
  extractTrustedClientIp,
} from "@/server/middleware/rate-limit";
import { AdminAuthError } from "@/server/services/admin-auth.service";
import {
  runScheduledMaintenanceCycle,
  verifyMaintenanceServiceSecret,
} from "@/server/services/scheduled-maintenance.service";

/**
 * Service-to-service authenticated maintenance endpoint compatible with external
 * schedulers (GitHub Actions scheduled workflow, Vercel Cron, Render/Railway Cron,
 * or systemd/Kubernetes CronJob).
 *
 * Requires `Authorization: Bearer <CRON_MAINTENANCE_SECRET>` or
 * `x-maintenance-secret: <CRON_MAINTENANCE_SECRET>`. Never allows public unauthenticated access.
 */
export async function POST(request: NextRequest) {
  const ip = extractTrustedClientIp({
    "cf-connecting-ip": request.headers.get("cf-connecting-ip") ?? undefined,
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
      { status: 429 }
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

    return NextResponse.json(
      {
        success: true,
        message: result.skippedOverlappingRun
          ? "Skipped maintenance cycle because another worker lease is currently active."
          : "Scheduled maintenance cycle completed.",
        data: result,
      },
      { status: 200 }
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
        { status: err.statusCode }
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
      { status: 500 }
    );
  }
}
