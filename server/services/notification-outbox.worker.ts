import crypto from "node:crypto";
import { and, asc, desc, eq, inArray, lt, lte, or } from "drizzle-orm";
import nodemailer from "nodemailer";
import { db } from "../../config/db";
import { bookingNotificationOutbox, notifications } from "../../config/schema";
import type {
  AuthenticatedAdmin,
  NotificationOutboxStatus,
} from "../../lib/admin/types";
import { resolveSmtpTransportConfig } from "../mail/nodemailer";
import { AdminAuthError } from "./admin-auth.service";
import { recordAdminAuditLog } from "./audit.service";

const DEFAULT_LEASE_DURATION_MS = 60_000;
const DEFAULT_BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 30 * 60_000;

export type BookingEmailTestInterceptor = (input: {
  to: string;
  subject: string;
  text: string;
  eventType: string;
  bookingId: string;
}) => Promise<void> | void;

export interface OutboxWorkerTestHooks {
  onAfterClaim?: (rowId: string, workerId: string) => Promise<void> | void;
  onAfterInAppPersisted?: (rowId: string, workerId: string) => Promise<void> | void;
}

let emailTestInterceptor: BookingEmailTestInterceptor | null = null;
let workerTestHooks: OutboxWorkerTestHooks | null = null;

export function setOutboxEmailInterceptorForTests(
  fn: BookingEmailTestInterceptor | null
): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Booking email test interceptor is prohibited in production.");
  }
  emailTestInterceptor = fn;
}

export function setOutboxWorkerHooksForTests(
  hooks: OutboxWorkerTestHooks | null
): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Outbox worker test hooks are prohibited in production.");
  }
  workerTestHooks = hooks;
}

function maskEmail(email: string | null | undefined): string | null {
  if (!email || !email.includes("@")) return null;
  const [local, domain] = email.split("@");
  if (!local || !domain) return "***";
  const prefix = local.slice(0, 1);
  return `${prefix}***@${domain}`;
}

function sanitizeOutboxError(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: string }).code;
    const safeMsg = err.message
      .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[REDACTED_URI]")
      .slice(0, 180);
    return code ? `${err.name}:${code} (${safeMsg})` : `${err.name}: ${safeMsg}`;
  }
  return "EmailDeliveryError";
}

function isPermanentSmtpFailure(err: unknown): boolean {
  const responseCode = (err as { responseCode?: number })?.responseCode;
  if (
    typeof responseCode === "number" &&
    responseCode >= 500 &&
    responseCode < 600 &&
    responseCode !== 552 && // mailbox full can be transient
    responseCode !== 554
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : "";
  return /PERMANENT_DELIVERY_FAILURE|INVALID_RECIPIENT/i.test(msg);
}

async function deliverOperationalEmail(params: {
  to: string;
  subject: string;
  text: string;
  eventType: string;
  bookingId: string;
}): Promise<{
  sent: boolean;
  skipped?: boolean;
  permanentFailure?: boolean;
  error?: string;
}> {
  if (emailTestInterceptor && process.env.NODE_ENV !== "production") {
    try {
      await emailTestInterceptor(params);
      return { sent: true };
    } catch (err) {
      return {
        sent: false,
        permanentFailure: isPermanentSmtpFailure(err),
        error: sanitizeOutboxError(err),
      };
    }
  }

  let smtp: ReturnType<typeof resolveSmtpTransportConfig>;
  try {
    smtp = resolveSmtpTransportConfig();
  } catch {
    return { sent: false, skipped: true };
  }

  try {
    const transporter = nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.secure,
      connectionTimeout: 8_000,
      greetingTimeout: 8_000,
      socketTimeout: 10_000,
      auth: { user: smtp.user, pass: smtp.pass },
    });

    const fromAddress =
      process.env.SMTP_FROM || `Little Steps Notifications <${smtp.user}>`;

    await transporter.sendMail({
      from: fromAddress.trim(),
      to: params.to.trim(),
      subject: params.subject,
      text: params.text,
    });
    return { sent: true };
  } catch (err) {
    return {
      sent: false,
      permanentFailure: isPermanentSmtpFailure(err),
      error: sanitizeOutboxError(err),
    };
  }
}

/**
 * Atomically claims a bounded batch of eligible outbox rows for a single worker instance.
 *
 * Concurrency & Recovery Guarantees:
 * - Uses PostgreSQL `FOR UPDATE SKIP LOCKED` inside a transaction so concurrent workers
 *   never block each other or claim the same active outbox row.
 * - Claims rows in `PENDING`, `RETRY_SCHEDULED`, or `FAILED` whose `nextAttemptAt <= now`
 *   and `attempts < maxAttempts`, PLUS recovers `PROCESSING` rows whose worker lease
 *   expired (`leaseExpiresAt <= now`).
 */
export async function claimNotificationOutboxBatch(options?: {
  outboxIds?: string[];
  batchSize?: number;
  workerId?: string;
  leaseDurationMs?: number;
  now?: Date;
}): Promise<{
  workerId: string;
  claimedRows: Array<typeof bookingNotificationOutbox.$inferSelect>;
}> {
  const now = options?.now ?? new Date();
  const workerId =
    options?.workerId ?? `outbox-worker-${crypto.randomUUID().slice(0, 8)}`;
  const leaseDurationMs = options?.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
  const batchSize = Math.min(100, Math.max(1, options?.batchSize ?? 25));
  const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);
  const targetIds = (options?.outboxIds ?? []).filter(Boolean);

  const claimedRows = await db.transaction(async (tx) => {
    const claimableCondition = and(
      lt(
        bookingNotificationOutbox.attempts,
        bookingNotificationOutbox.maxAttempts
      ),
      or(
        and(
          inArray(bookingNotificationOutbox.status, [
            "PENDING",
            "RETRY_SCHEDULED",
            "FAILED",
          ]),
          lte(bookingNotificationOutbox.nextAttemptAt, now)
        ),
        and(
          eq(bookingNotificationOutbox.status, "PROCESSING"),
          lte(bookingNotificationOutbox.leaseExpiresAt, now)
        )
      )
    );

    const whereExpr =
      targetIds.length > 0
        ? and(inArray(bookingNotificationOutbox.id, targetIds), claimableCondition)
        : claimableCondition;

    const scanLimit = batchSize;
    const baseQuery = tx
      .select()
      .from(bookingNotificationOutbox)
      .where(whereExpr)
      .orderBy(asc(bookingNotificationOutbox.createdAt))
      .limit(scanLimit) as {
      for?: (
        strength: "update",
        config?: { skipLocked?: boolean }
      ) => Promise<Array<typeof bookingNotificationOutbox.$inferSelect>>;
      then: PromiseLike<
        Array<typeof bookingNotificationOutbox.$inferSelect>
      >["then"];
    };

    const candidates =
      typeof baseQuery.for === "function"
        ? await baseQuery.for("update", { skipLocked: true })
        : await baseQuery;

    const claimed: Array<typeof bookingNotificationOutbox.$inferSelect> = [];
    for (const candidate of candidates) {
      if (claimed.length >= batchSize) {
        break;
      }
      if (candidate.attempts >= candidate.maxAttempts) {
        continue;
      }
      // Double-check lease / status guard so even non-PG memory adapters never double-claim synchronously
      const isExpiredLease =
        candidate.status === "PROCESSING" &&
        candidate.leaseExpiresAt !== null &&
        candidate.leaseExpiresAt.getTime() <= now.getTime();
      const isUnclaimed =
        candidate.status === "PENDING" ||
        candidate.status === "RETRY_SCHEDULED" ||
        candidate.status === "FAILED";

      if (!isUnclaimed && !isExpiredLease) {
        continue;
      }

      const updated = await tx
        .update(bookingNotificationOutbox)
        .set({
          status: "PROCESSING",
          claimedByWorkerId: workerId,
          claimedAt: now,
          leaseExpiresAt,
          updatedAt: now,
        })
        .where(
          and(
            eq(bookingNotificationOutbox.id, candidate.id),
            eq(bookingNotificationOutbox.status, candidate.status)
          )
        )
        .returning();

      if (updated[0]) {
        claimed.push(updated[0]);
      }
    }

    return claimed;
  });

  return { workerId, claimedRows };
}

/**
 * Ensures at-most-once in-app notification creation per outbox event using
 * `notifications.source_outbox_id` uniqueness.
 * Even if an earlier worker crashed right after inserting the in-app notification
 * and before updating `inAppStatus`, recovery sees the existing row and never duplicates it.
 */
async function ensureInAppNotificationDelivered(
  row: typeof bookingNotificationOutbox.$inferSelect,
  now: Date
): Promise<void> {
  if (row.inAppStatus === "DELIVERED" || row.inAppStatus === "SKIPPED") {
    return;
  }

  const payload = row.payload as {
    title?: string;
    message?: string;
    audienceRole?: string;
  };
  const title = payload.title || `Booking Update (${row.eventType})`;
  const message =
    payload.message || "A childcare booking lifecycle update occurred.";
  const audienceRole = payload.audienceRole || "ADMIN";

  const existing = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(eq(notifications.sourceOutboxId, row.id))
    .limit(1);

  if (existing.length === 0) {
    try {
      await db.insert(notifications).values({
        recipientUserId: row.recipientUserId ?? null,
        sourceOutboxId: row.id,
        audienceRole,
        type: row.eventType,
        title,
        message,
        entityType: "BOOKING",
        entityId: row.bookingId,
        isRead: false,
        createdAt: now,
      });
    } catch (err) {
      // PostgreSQL 23505 unique_violation on `notifications_source_outbox_unique_idx` -> safe idempotent no-op
      const pgCode = (err as { code?: string })?.code;
      if (pgCode !== "23505") {
        throw err;
      }
    }
  }

  await db
    .update(bookingNotificationOutbox)
    .set({
      inAppStatus: "DELIVERED",
      inAppDeliveredAt: now,
      updatedAt: now,
    })
    .where(eq(bookingNotificationOutbox.id, row.id));
}

export interface OutboxWorkerBatchResult {
  workerId: string;
  claimed: number;
  delivered: number;
  retryScheduled: number;
  permanentlyFailed: number;
}

/**
 * Processes a batch of booking notification outbox items safely across concurrent workers.
 *
 * Delivery Guarantees:
 * - **In-App Channel:** Effectively once-only, enforced by `notifications_source_outbox_unique_idx` (`source_outbox_id`).
 *   Retrying a failed email never creates a second in-app notification.
 * - **Email Channel:** Durable at-least-once delivery with exponential backoff, `nextAttemptAt`, and `maxAttempts`
 *   terminal transition (`PERMANENTLY_FAILED`). Because external SMTP servers do not participate in PostgreSQL 2PC,
 *   a worker crash strictly between SMTP `250 OK` and the local DB status update could resend the email upon lease recovery.
 */
export async function processNotificationOutboxBatch(options?: {
  outboxIds?: string[];
  batchSize?: number;
  workerId?: string;
  leaseDurationMs?: number;
  baseBackoffMs?: number;
  now?: Date;
}): Promise<OutboxWorkerBatchResult> {
  const now = options?.now ?? new Date();
  const baseBackoffMs = options?.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;

  const { workerId, claimedRows } = await claimNotificationOutboxBatch({
    outboxIds: options?.outboxIds,
    batchSize: options?.batchSize,
    workerId: options?.workerId,
    leaseDurationMs: options?.leaseDurationMs,
    now,
  });

  let delivered = 0;
  let retryScheduled = 0;
  let permanentlyFailed = 0;

  for (const row of claimedRows) {
    try {
      if (workerTestHooks?.onAfterClaim && process.env.NODE_ENV !== "production") {
        await workerTestHooks.onAfterClaim(row.id, workerId);
      }

      // 1. Independent idempotent in-app channel
      await ensureInAppNotificationDelivered(row, now);

      if (
        workerTestHooks?.onAfterInAppPersisted &&
        process.env.NODE_ENV !== "production"
      ) {
        await workerTestHooks.onAfterInAppPersisted(row.id, workerId);
      }

      // 2. Independent email channel
      const payload = row.payload as {
        title?: string;
        message?: string;
      };
      const title = payload.title || `Booking Update (${row.eventType})`;
      const message =
        payload.message || "A childcare booking lifecycle update occurred.";

      if (
        row.emailStatus === "SENT" ||
        row.emailStatus === "SKIPPED_NO_RECIPIENT" ||
        row.emailStatus === "SKIPPED_UNCONFIGURED"
      ) {
        await db
          .update(bookingNotificationOutbox)
          .set({
            status: "DELIVERED",
            deliveredAt: row.deliveredAt ?? now,
            claimedByWorkerId: null,
            claimedAt: null,
            leaseExpiresAt: null,
            lastError: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(bookingNotificationOutbox.id, row.id),
              eq(bookingNotificationOutbox.claimedByWorkerId, workerId)
            )
          );
        delivered++;
        continue;
      }

      if (!row.recipientEmail || !row.recipientEmail.includes("@")) {
        await db
          .update(bookingNotificationOutbox)
          .set({
            status: "DELIVERED",
            emailStatus: "SKIPPED_NO_RECIPIENT",
            attempts: row.attempts + 1,
            deliveredAt: now,
            claimedByWorkerId: null,
            claimedAt: null,
            leaseExpiresAt: null,
            lastError: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(bookingNotificationOutbox.id, row.id),
              eq(bookingNotificationOutbox.claimedByWorkerId, workerId)
            )
          );
        delivered++;
        continue;
      }

      const emailRes = await deliverOperationalEmail({
        to: row.recipientEmail,
        subject: `Little Steps — ${title}`,
        text: `${title}\n\n${message}\n\nBooking ID: ${row.bookingId}`,
        eventType: row.eventType,
        bookingId: row.bookingId,
      });

      const nextAttempts = row.attempts + 1;

      if (emailRes.sent || emailRes.skipped) {
        await db
          .update(bookingNotificationOutbox)
          .set({
            status: "DELIVERED",
            emailStatus: emailRes.sent ? "SENT" : "SKIPPED_UNCONFIGURED",
            attempts: nextAttempts,
            emailAttempts: emailRes.sent
              ? row.emailAttempts + 1
              : row.emailAttempts,
            deliveredAt: now,
            lastError: null,
            claimedByWorkerId: null,
            claimedAt: null,
            leaseExpiresAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(bookingNotificationOutbox.id, row.id),
              eq(bookingNotificationOutbox.claimedByWorkerId, workerId)
            )
          );
        delivered++;
      } else {
        const nextEmailAttempts = row.emailAttempts + 1;
        const exhausted =
          Boolean(emailRes.permanentFailure) ||
          nextEmailAttempts >= row.maxAttempts ||
          nextAttempts >= row.maxAttempts;

        if (exhausted) {
          await db
            .update(bookingNotificationOutbox)
            .set({
              status: "PERMANENTLY_FAILED",
              emailStatus: "PERMANENTLY_FAILED",
              attempts: nextAttempts,
              emailAttempts: nextEmailAttempts,
              lastError: emailRes.error ?? "Maximum email delivery attempts exceeded.",
              claimedByWorkerId: null,
              claimedAt: null,
              leaseExpiresAt: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(bookingNotificationOutbox.id, row.id),
                eq(bookingNotificationOutbox.claimedByWorkerId, workerId)
              )
            );
          permanentlyFailed++;
        } else {
          const backoffMs = Math.min(
            MAX_BACKOFF_MS,
            baseBackoffMs * Math.pow(2, Math.max(0, nextEmailAttempts - 1))
          );
          const nextAttemptAt = new Date(now.getTime() + backoffMs);

          await db
            .update(bookingNotificationOutbox)
            .set({
              status: "RETRY_SCHEDULED",
              emailStatus: "RETRY_SCHEDULED",
              attempts: nextAttempts,
              emailAttempts: nextEmailAttempts,
              nextAttemptAt,
              lastError: emailRes.error ?? "Transient email delivery failure.",
              claimedByWorkerId: null,
              claimedAt: null,
              leaseExpiresAt: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(bookingNotificationOutbox.id, row.id),
                eq(bookingNotificationOutbox.claimedByWorkerId, workerId)
              )
            );
          retryScheduled++;
        }
      }
    } catch (err) {
      // Note: if test simulated a hard worker process crash before DB update, leave the lease intact
      // so lease-expiration recovery can be verified accurately!
      if (
        err instanceof Error &&
        err.message.includes("SIMULATED_WORKER_CRASH")
      ) {
        continue;
      }

      const nextAttempts = row.attempts + 1;
      const terminal = nextAttempts >= row.maxAttempts;
      try {
        await db
          .update(bookingNotificationOutbox)
          .set({
            status: terminal ? "PERMANENTLY_FAILED" : "RETRY_SCHEDULED",
            attempts: nextAttempts,
            nextAttemptAt: new Date(now.getTime() + baseBackoffMs),
            lastError: sanitizeOutboxError(err),
            claimedByWorkerId: null,
            claimedAt: null,
            leaseExpiresAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(bookingNotificationOutbox.id, row.id),
              eq(bookingNotificationOutbox.claimedByWorkerId, workerId)
            )
          );
      } catch {
        // Ignore secondary DB error while recording worker failure
      }

      if (terminal) permanentlyFailed++;
      else retryScheduled++;
    }
  }

  return {
    workerId,
    claimed: claimedRows.length,
    delivered,
    retryScheduled,
    permanentlyFailed,
  };
}

export interface SanitizedOutboxItem {
  id: string;
  bookingId: string;
  eventType: string;
  status: NotificationOutboxStatus;
  inAppStatus: string;
  inAppDeliveredAt: string | null;
  emailStatus: string;
  maskedRecipientEmail: string | null;
  attempts: number;
  emailAttempts: number;
  maxAttempts: number;
  retryEligible: boolean;
  nextAttemptAt: string;
  lastError: string | null;
  deliveredAt: string | null;
  createdAt: string;
}

export function serializeOutboxItem(
  row: typeof bookingNotificationOutbox.$inferSelect
): SanitizedOutboxItem {
  const retryEligible =
    row.status === "RETRY_SCHEDULED" ||
    row.status === "FAILED" ||
    row.status === "PERMANENTLY_FAILED";

  return {
    id: row.id,
    bookingId: row.bookingId,
    eventType: row.eventType,
    status: row.status as NotificationOutboxStatus,
    inAppStatus: row.inAppStatus,
    inAppDeliveredAt: row.inAppDeliveredAt?.toISOString() ?? null,
    emailStatus: row.emailStatus,
    maskedRecipientEmail: maskEmail(row.recipientEmail),
    attempts: row.attempts,
    emailAttempts: row.emailAttempts,
    maxAttempts: row.maxAttempts,
    retryEligible,
    nextAttemptAt: row.nextAttemptAt.toISOString(),
    lastError: row.lastError,
    deliveredAt: row.deliveredAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listBookingNotificationOutbox(params?: {
  bookingId?: string;
  status?: string;
  limit?: number;
}): Promise<SanitizedOutboxItem[]> {
  const maxRows = Math.min(200, Math.max(1, params?.limit ?? 50));
  const conditions = [];
  if (params?.bookingId) {
    conditions.push(eq(bookingNotificationOutbox.bookingId, params.bookingId));
  }
  if (params?.status && params.status !== "ALL") {
    conditions.push(eq(bookingNotificationOutbox.status, params.status));
  }

  const rows = await db
    .select()
    .from(bookingNotificationOutbox)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(bookingNotificationOutbox.createdAt))
    .limit(maxRows);

  return rows.map(serializeOutboxItem);
}

/**
 * Operator-triggered retry of a `RETRY_SCHEDULED`, `FAILED`, or `PERMANENTLY_FAILED`
 * outbox item. Preserves `inAppStatus = 'DELIVERED'` so in-app notifications are NEVER duplicated.
 */
export async function retryNotificationOutboxItem(params: {
  outboxId: string;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  const now = new Date();

  const [existing] = await db
    .select()
    .from(bookingNotificationOutbox)
    .where(eq(bookingNotificationOutbox.id, params.outboxId))
    .limit(1);

  if (!existing) {
    throw new AdminAuthError(
      "OUTBOX_ITEM_NOT_FOUND",
      "Notification outbox record not found.",
      404
    );
  }

  if (existing.status === "DELIVERED") {
    return {
      item: serializeOutboxItem(existing),
      reprocessed: false,
    };
  }

  const bumpedMax =
    existing.attempts >= existing.maxAttempts
      ? existing.attempts + 2
      : existing.maxAttempts;

  await db
    .update(bookingNotificationOutbox)
    .set({
      status: "RETRY_SCHEDULED",
      emailStatus:
        existing.emailStatus === "SENT" ? "SENT" : "RETRY_SCHEDULED",
      maxAttempts: bumpedMax,
      nextAttemptAt: now,
      claimedByWorkerId: null,
      claimedAt: null,
      leaseExpiresAt: null,
      updatedAt: now,
    })
    .where(eq(bookingNotificationOutbox.id, existing.id));

  await recordAdminAuditLog({
    adminUserId: params.admin.id,
    adminEmail: params.admin.email,
    action: "BOOKING_NOTIFICATION_RETRY_TRIGGERED",
    entityType: "BOOKING_NOTIFICATION_OUTBOX",
    entityId: existing.id,
    summary: `Triggered controlled notification outbox retry for booking ${existing.bookingId} (${existing.eventType})`,
    previousState: {
      status: existing.status,
      inAppStatus: existing.inAppStatus,
      emailStatus: existing.emailStatus,
      attempts: existing.attempts,
    },
    newState: {
      status: "RETRY_SCHEDULED",
      maxAttempts: bumpedMax,
    },
    ipAddress: params.ipAddress,
    userAgent: params.userAgent,
  });

  await processNotificationOutboxBatch({ outboxIds: [existing.id], now });

  const [refreshed] = await db
    .select()
    .from(bookingNotificationOutbox)
    .where(eq(bookingNotificationOutbox.id, existing.id))
    .limit(1);

  return {
    item: serializeOutboxItem(refreshed ?? existing),
    reprocessed: true,
  };
}
