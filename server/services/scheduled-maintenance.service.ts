import crypto from "node:crypto";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { db } from "../../config/db";
import {
  authorizedPickups,
  bookingNotificationOutbox,
  emergencyPickupApprovalRequests,
  platformSettings,
} from "../../config/schema";
import type { AuthenticatedAdmin } from "../../lib/admin/types";
import { sanitizeErrorForServerLog } from "../config/runtime-config";
import { AdminAuthError } from "./admin-auth.service";
import { recordAdminAuditLog } from "./audit.service";
import { cleanupExpiredIdempotencyRecords } from "./booking-idempotency.service";
import { cleanupExpiredBookingHolds } from "./capacity.service";
import { processNotificationOutboxBatch } from "./notification-outbox.worker";

const MAINTENANCE_TELEMETRY_KEY = "ops:scheduled_maintenance_telemetry";
const MAINTENANCE_LEASE_KEY = "ops:scheduled_maintenance_lease";
const MAINTENANCE_LEASE_TTL_MS = 90_000;

export interface ScheduledMaintenanceTelemetry {
  pendingOutboxCount: number;
  retryableOutboxCount: number;
  permanentlyFailedOutboxCount: number;
  pendingGuardianOtpCount: number;
  failedGuardianOtpCount: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastTriggerSource: string | null;
  lastRunDurationMs: number | null;
  lastOutboxDeliveredCount: number;
  lastExpiredHoldsCleanedCount: number;
  lastExpiredEmergencyRequestsCount: number;
  lastErrorSummary: string | null;
  schedulerSecretConfigured: boolean;
}

export interface ScheduledMaintenanceRunResult {
  executed: boolean;
  skippedOverlappingRun: boolean;
  triggerSource: "SERVICE_CRON" | "ADMIN_MANUAL" | "CLI_WORKER";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  outbox: {
    claimed: number;
    delivered: number;
    retryScheduled: number;
    permanentlyFailed: number;
  };
  holds: {
    scannedExpiredHolds: number;
    expiredHoldsCleaned: number;
  };
  expiredEmergencyRequestsCleaned: number;
  expiredIdempotencyRecordsCleaned: number;
  telemetry: ScheduledMaintenanceTelemetry;
}

function safeCompareSecret(expected: string, provided: string): boolean {
  const hashA = crypto
    .createHash("sha256")
    .update(`little-steps:maintenance-secret:${expected}`)
    .digest();
  const hashB = crypto
    .createHash("sha256")
    .update(`little-steps:maintenance-secret:${provided}`)
    .digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Authenticates a service-to-service scheduled maintenance invocation using
 * `CRON_MAINTENANCE_SECRET` (>= 32 characters). Fails closed when unset or invalid.
 */
export function verifyMaintenanceServiceSecret(headers: {
  authorization?: string | null;
  maintenanceSecret?: string | null;
}): void {
  const configuredSecret = process.env.CRON_MAINTENANCE_SECRET?.trim() ?? "";
  if (configuredSecret.length < 32) {
    throw new AdminAuthError(
      "MAINTENANCE_SECRET_UNCONFIGURED",
      "Scheduled maintenance service authentication secret is not configured.",
      503
    );
  }

  let candidate = headers.maintenanceSecret?.trim() || "";
  if (!candidate && headers.authorization) {
    const authHeader = headers.authorization.trim();
    if (authHeader.toLowerCase().startsWith("bearer ")) {
      candidate = authHeader.slice(7).trim();
    }
  }

  if (!candidate || !safeCompareSecret(configuredSecret, candidate)) {
    throw new AdminAuthError(
      "UNAUTHORIZED_MAINTENANCE_TRIGGER",
      "Invalid or missing scheduled maintenance service credentials.",
      401
    );
  }
}

async function computeCurrentQueueMetrics(): Promise<{
  pendingOutboxCount: number;
  retryableOutboxCount: number;
  permanentlyFailedOutboxCount: number;
  pendingGuardianOtpCount: number;
  failedGuardianOtpCount: number;
}> {
  const [outboxRows, pickupRows] = await Promise.all([
    db
      .select({ status: bookingNotificationOutbox.status })
      .from(bookingNotificationOutbox),
    db
      .select({
        authorizationStatus: authorizedPickups.authorizationStatus,
        deliveryStatus: authorizedPickups.guardianOtpDeliveryStatus,
      })
      .from(authorizedPickups),
  ]);

  let pendingOutboxCount = 0;
  let retryableOutboxCount = 0;
  let permanentlyFailedOutboxCount = 0;
  for (const r of outboxRows) {
    if (r.status === "PENDING" || r.status === "PROCESSING") {
      pendingOutboxCount++;
    } else if (r.status === "RETRY_SCHEDULED" || r.status === "FAILED") {
      retryableOutboxCount++;
    } else if (r.status === "PERMANENTLY_FAILED") {
      permanentlyFailedOutboxCount++;
    }
  }

  let pendingGuardianOtpCount = 0;
  let failedGuardianOtpCount = 0;
  for (const p of pickupRows) {
    if (p.authorizationStatus === "PENDING_GUARDIAN") {
      pendingGuardianOtpCount++;
      if (
        p.deliveryStatus === "FAILED" ||
        p.deliveryStatus === "BLOCKED_UNVERIFIED_EMAIL"
      ) {
        failedGuardianOtpCount++;
      }
    }
  }

  return {
    pendingOutboxCount,
    retryableOutboxCount,
    permanentlyFailedOutboxCount,
    pendingGuardianOtpCount,
    failedGuardianOtpCount,
  };
}

export async function getScheduledMaintenanceStatus(): Promise<ScheduledMaintenanceTelemetry> {
  const [counts, savedRows] = await Promise.all([
    computeCurrentQueueMetrics(),
    db
      .select()
      .from(platformSettings)
      .where(eq(platformSettings.settingKey, MAINTENANCE_TELEMETRY_KEY))
      .limit(1),
  ]);

  const saved = (savedRows[0]?.settingValue ?? {}) as Partial<ScheduledMaintenanceTelemetry>;
  const secretConfigured =
    (process.env.CRON_MAINTENANCE_SECRET?.trim().length ?? 0) >= 32;

  return {
    pendingOutboxCount: counts.pendingOutboxCount,
    retryableOutboxCount: counts.retryableOutboxCount,
    permanentlyFailedOutboxCount: counts.permanentlyFailedOutboxCount,
    pendingGuardianOtpCount: counts.pendingGuardianOtpCount,
    failedGuardianOtpCount: counts.failedGuardianOtpCount,
    lastSuccessAt: saved.lastSuccessAt ?? null,
    lastFailureAt: saved.lastFailureAt ?? null,
    lastTriggerSource: saved.lastTriggerSource ?? null,
    lastRunDurationMs: saved.lastRunDurationMs ?? null,
    lastOutboxDeliveredCount: saved.lastOutboxDeliveredCount ?? 0,
    lastExpiredHoldsCleanedCount: saved.lastExpiredHoldsCleanedCount ?? 0,
    lastExpiredEmergencyRequestsCount:
      saved.lastExpiredEmergencyRequestsCount ?? 0,
    lastErrorSummary: saved.lastErrorSummary ?? null,
    schedulerSecretConfigured: secretConfigured,
  };
}

async function claimMaintenanceExecutionLease(
  runId: string,
  now: Date
): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (typeof tx.execute === "function") {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(20261201, 3201)`);
    }

    const [existing] = await tx
      .select()
      .from(platformSettings)
      .where(eq(platformSettings.settingKey, MAINTENANCE_LEASE_KEY))
      .limit(1);

    const leaseVal = (existing?.settingValue ?? {}) as {
      runId?: string;
      leaseExpiresAt?: string;
    };

    if (
      leaseVal.leaseExpiresAt &&
      new Date(leaseVal.leaseExpiresAt).getTime() > now.getTime()
    ) {
      return false;
    }

    const nextLease = {
      runId,
      claimedAt: now.toISOString(),
      leaseExpiresAt: new Date(
        now.getTime() + MAINTENANCE_LEASE_TTL_MS
      ).toISOString(),
    };

    if (existing) {
      await tx
        .update(platformSettings)
        .set({ settingValue: nextLease, updatedAt: now })
        .where(eq(platformSettings.id, existing.id));
    } else {
      await tx.insert(platformSettings).values({
        settingKey: MAINTENANCE_LEASE_KEY,
        settingValue: nextLease,
        category: "BOOKINGS",
        description: "Coordinator lease preventing overlapping scheduled maintenance cycles",
        updatedAt: now,
      });
    }

    return true;
  });
}

async function releaseMaintenanceExecutionLease(runId: string): Promise<void> {
  const now = new Date();
  const [existing] = await db
    .select()
    .from(platformSettings)
    .where(eq(platformSettings.settingKey, MAINTENANCE_LEASE_KEY))
    .limit(1);

  if (!existing) return;
  const leaseVal = (existing.settingValue ?? {}) as { runId?: string };
  if (leaseVal.runId && leaseVal.runId !== runId) return;

  await db
    .update(platformSettings)
    .set({
      settingValue: { runId: null, leaseExpiresAt: new Date(0).toISOString() },
      updatedAt: now,
    })
    .where(eq(platformSettings.id, existing.id));
}

async function persistMaintenanceTelemetry(
  patch: Partial<ScheduledMaintenanceTelemetry>,
  adminUserId?: string | null
): Promise<ScheduledMaintenanceTelemetry> {
  const now = new Date();
  const [existing] = await db
    .select()
    .from(platformSettings)
    .where(eq(platformSettings.settingKey, MAINTENANCE_TELEMETRY_KEY))
    .limit(1);

  const prev = (existing?.settingValue ?? {}) as Partial<ScheduledMaintenanceTelemetry>;
  const merged = {
    ...prev,
    ...patch,
  };

  if (existing) {
    await db
      .update(platformSettings)
      .set({
        settingValue: merged,
        updatedByAdminId: adminUserId ?? existing.updatedByAdminId,
        updatedAt: now,
      })
      .where(eq(platformSettings.id, existing.id));
  } else {
    await db.insert(platformSettings).values({
      settingKey: MAINTENANCE_TELEMETRY_KEY,
      settingValue: merged,
      category: "BOOKINGS",
      description: "Operational metrics for scheduled outbox & hold maintenance",
      updatedByAdminId: adminUserId ?? null,
      updatedAt: now,
    });
  }

  return getScheduledMaintenanceStatus();
}

/**
 * Executes a bounded, idempotent scheduled maintenance cycle:
 * 1. Recovers expired worker leases and processes pending/retryable notification outbox events.
 * 2. Cleans up expired booking holds (`HELD` -> `EXPIRED` while preserving booking rows).
 * 3. Transitions expired emergency pickup approval requests (`PENDING_SECOND_APPROVAL`/`APPROVED` -> `EXPIRED`).
 * 4. Purges expired booking operation idempotency records past retention TTL.
 * 5. Records non-PII operational telemetry counters.
 */
export async function runScheduledMaintenanceCycle(params?: {
  triggerSource?: "SERVICE_CRON" | "ADMIN_MANUAL" | "CLI_WORKER";
  outboxBatchSize?: number;
  holdBatchSize?: number;
  now?: Date;
  admin?: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}): Promise<ScheduledMaintenanceRunResult> {
  const triggerSource = params?.triggerSource ?? "SERVICE_CRON";
  const startedDate = params?.now ?? new Date();
  const startedMs = Date.now();
  const runId = `maint-${crypto.randomUUID()}`;

  const claimed = await claimMaintenanceExecutionLease(runId, startedDate);
  if (!claimed) {
    const telemetry = await getScheduledMaintenanceStatus();
    return {
      executed: false,
      skippedOverlappingRun: true,
      triggerSource,
      startedAt: startedDate.toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      outbox: {
        claimed: 0,
        delivered: 0,
        retryScheduled: 0,
        permanentlyFailed: 0,
      },
      holds: {
        scannedExpiredHolds: 0,
        expiredHoldsCleaned: 0,
      },
      expiredEmergencyRequestsCleaned: 0,
      expiredIdempotencyRecordsCleaned: 0,
      telemetry,
    };
  }

  try {
    const outboxResult = await processNotificationOutboxBatch({
      batchSize: Math.min(100, Math.max(1, params?.outboxBatchSize ?? 50)),
      workerId: `scheduled-maint-${runId.slice(-8)}`,
      now: startedDate,
    });

    const holdResult = await cleanupExpiredBookingHolds({
      batchSize: Math.min(500, Math.max(1, params?.holdBatchSize ?? 200)),
      dryRun: false,
      now: startedDate,
      admin: params?.admin,
      ipAddress: params?.ipAddress,
      userAgent: params?.userAgent,
    });

    const expiredEmergRows = await db
      .update(emergencyPickupApprovalRequests)
      .set({ status: "EXPIRED", updatedAt: startedDate })
      .where(
        and(
          inArray(emergencyPickupApprovalRequests.status, [
            "PENDING_SECOND_APPROVAL",
            "APPROVED",
          ]),
          lt(emergencyPickupApprovalRequests.expiresAt, startedDate)
        )
      )
      .returning({ id: emergencyPickupApprovalRequests.id });

    const idempCleanup = await cleanupExpiredIdempotencyRecords(startedDate);

    const finishedDate = new Date();
    const durationMs = Math.max(0, Date.now() - startedMs);

    const telemetry = await persistMaintenanceTelemetry(
      {
        lastSuccessAt: finishedDate.toISOString(),
        lastTriggerSource: triggerSource,
        lastRunDurationMs: durationMs,
        lastOutboxDeliveredCount: outboxResult.delivered,
        lastExpiredHoldsCleanedCount: holdResult.expiredAllocationIds.length,
        lastExpiredEmergencyRequestsCount: expiredEmergRows.length,
        lastErrorSummary: null,
      },
      params?.admin?.id ?? null
    );

    if (params?.admin) {
      await recordAdminAuditLog({
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "SCHEDULED_MAINTENANCE_CYCLE_EXECUTED",
        entityType: "PLATFORM_MAINTENANCE",
        entityId: null,
        summary: `Executed maintenance cycle (${triggerSource}): outboxDelivered=${outboxResult.delivered}, holdsExpired=${holdResult.expiredAllocationIds.length}, emergencyApprovalsExpired=${expiredEmergRows.length}.`,
        newState: {
          triggerSource,
          outboxClaimed: outboxResult.claimed,
          outboxDelivered: outboxResult.delivered,
          outboxRetryScheduled: outboxResult.retryScheduled,
          outboxPermanentlyFailed: outboxResult.permanentlyFailed,
          expiredHoldsCleaned: holdResult.expiredAllocationIds.length,
          expiredEmergencyRequestsCleaned: expiredEmergRows.length,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      });
    }

    return {
      executed: true,
      skippedOverlappingRun: false,
      triggerSource,
      startedAt: startedDate.toISOString(),
      finishedAt: finishedDate.toISOString(),
      durationMs,
      outbox: {
        claimed: outboxResult.claimed,
        delivered: outboxResult.delivered,
        retryScheduled: outboxResult.retryScheduled,
        permanentlyFailed: outboxResult.permanentlyFailed,
      },
      holds: {
        scannedExpiredHolds: holdResult.scannedExpiredHolds,
        expiredHoldsCleaned: holdResult.expiredAllocationIds.length,
      },
      expiredEmergencyRequestsCleaned: expiredEmergRows.length,
      expiredIdempotencyRecordsCleaned: idempCleanup.deletedCount,
      telemetry,
    };
  } catch (err) {
    const safeErr = sanitizeErrorForServerLog(err).slice(0, 400);
    await persistMaintenanceTelemetry(
      {
        lastFailureAt: new Date().toISOString(),
        lastTriggerSource: triggerSource,
        lastErrorSummary: safeErr,
      },
      params?.admin?.id ?? null
    ).catch(() => null);
    throw err;
  } finally {
    await releaseMaintenanceExecutionLease(runId).catch(() => null);
  }
}
