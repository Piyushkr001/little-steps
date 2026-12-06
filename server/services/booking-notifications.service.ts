import crypto from "node:crypto";
import { and, eq, inArray, isNull, lt, lte, ne, or } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import { bookingNotificationOutbox } from "../../config/schema";
import { sanitizeErrorForServerLog } from "../config/runtime-config";
import {
  type BookingEmailTestInterceptor,
  processNotificationOutboxBatch,
  setOutboxEmailInterceptorForTests,
} from "./notification-outbox.worker";

export type BookingNotificationEventType =
  | "BOOKING_REQUESTED"
  | "BOOKING_CONFIRMED"
  | "BOOKING_REJECTED"
  | "BOOKING_CANCELLED"
  | "BOOKING_RESCHEDULED"
  | "BOOKING_APPROACHING"
  | "CHECK_IN_COMPLETED"
  | "CHECK_OUT_COMPLETED"
  | "SCHEDULE_CHANGE_AFFECTED";

export interface EnqueueBookingNotificationInput {
  bookingId: string;
  recipientUserId?: string | null;
  recipientEmail?: string | null;
  eventType: BookingNotificationEventType;
  title: string;
  message: string;
  audienceRole?: "PARENT" | "PROVIDER" | "ADMIN";
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Enqueues a booking lifecycle notification inside the caller's PostgreSQL transaction
 * (`tx`). If the booking transaction rolls back, the outbox record is never committed
 * and no phantom notification is ever delivered.
 *
 * Duplicate event enqueue protection: deduplicates by `idempotency_key` (`UNIQUE` index).
 */
export async function enqueueBookingNotification(
  input: EnqueueBookingNotificationInput,
  executor: DbClientOrTx = db
): Promise<string | null> {
  const idempotencyKey =
    input.idempotencyKey ||
    `${input.eventType}:${input.bookingId}:${crypto.randomUUID()}`;

  const existing = await executor
    .select({ id: bookingNotificationOutbox.id })
    .from(bookingNotificationOutbox)
    .where(eq(bookingNotificationOutbox.idempotencyKey, idempotencyKey))
    .limit(1);

  if (existing.length > 0) {
    return existing[0]!.id;
  }

  const now = new Date();
  try {
    const [inserted] = await executor
      .insert(bookingNotificationOutbox)
      .values({
        bookingId: input.bookingId,
        recipientUserId: input.recipientUserId ?? null,
        recipientEmail: input.recipientEmail ?? null,
        eventType: input.eventType,
        channel: "IN_APP_AND_EMAIL",
        payload: {
          title: input.title,
          message: input.message,
          audienceRole: input.audienceRole ?? "ADMIN",
          ...(input.metadata ?? {}),
        },
        status: "PENDING",
        inAppStatus: "PENDING",
        emailStatus:
          input.recipientEmail && input.recipientEmail.includes("@")
            ? "PENDING"
            : "SKIPPED_NO_RECIPIENT",
        attempts: 0,
        emailAttempts: 0,
        maxAttempts: 5,
        nextAttemptAt: now,
        idempotencyKey,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: bookingNotificationOutbox.id });

    return inserted?.id ?? null;
  } catch (err) {
    // Handle concurrent duplicate enqueue via PostgreSQL unique constraint (23505)
    if ((err as { code?: string })?.code === "23505") {
      const [winner] = await executor
        .select({ id: bookingNotificationOutbox.id })
        .from(bookingNotificationOutbox)
        .where(eq(bookingNotificationOutbox.idempotencyKey, idempotencyKey))
        .limit(1);
      return winner?.id ?? null;
    }
    throw err;
  }
}

export type BookingEmailInterceptor = BookingEmailTestInterceptor;

export function setBookingEmailInterceptorForTests(
  fn: BookingEmailInterceptor | null
): void {
  setOutboxEmailInterceptorForTests(fn);
}

/**
 * Post-commit outbox dispatcher. MUST ONLY be invoked AFTER a booking transaction commits.
 * Delegates to the lease-based `processNotificationOutboxBatch` worker so concurrent
 * instances never double-claim rows or duplicate in-app notifications.
 *
 * Phase 3.2 Guarantee:
 * - Catches any unexpected worker, DB, or SMTP error after commit.
 * - Logs redacted operational diagnostics and preserves outbox items in a retryable state
 *   with `lastError` and backoff metadata.
 * - NEVER throws or turns an already-committed booking/checkout into an apparent API failure.
 */
export async function flushBookingNotificationOutbox(
  outboxIds: string[],
  options?: {
    workerId?: string;
    now?: Date;
  }
): Promise<{
  delivered: number;
  failed: number;
  deferredForRetry?: boolean;
  errorSummary?: string;
}> {
  const validIds = outboxIds.filter(Boolean);
  if (validIds.length === 0) return { delivered: 0, failed: 0 };

  // Bind every post-commit flush to a unique worker identity so error recovery can
  // only release THIS worker's own lease (or legitimately expired/unclaimed rows),
  // never another concurrent worker's active PROCESSING lease.
  const flushWorkerId =
    options?.workerId ?? `post-commit-${crypto.randomUUID().slice(0, 8)}`;

  try {
    const result = await processNotificationOutboxBatch({
      outboxIds: validIds,
      batchSize: validIds.length,
      workerId: flushWorkerId,
      now: options?.now,
    });

    return {
      delivered: result.delivered,
      failed: result.retryScheduled + result.permanentlyFailed,
    };
  } catch (err) {
    const safeError = sanitizeErrorForServerLog(err).slice(0, 500);
    console.error("[Post-Commit Notification Outbox Dispatch Error]", {
      outboxCount: validIds.length,
      workerId: flushWorkerId,
      error: safeError,
    });

    // Concurrency-safe conditional recovery:
    // - Never clears another worker's valid active PROCESSING lease (`leaseExpiresAt > now`).
    // - Never revives DELIVERED or PERMANENTLY_FAILED items, and preserves `attempts < maxAttempts`.
    // - Only recovers rows that are unclaimed (PENDING/RETRY_SCHEDULED/FAILED), owned by THIS
    //   failed flush worker (`claimedByWorkerId = flushWorkerId`), or whose lease has expired.
    try {
      const now = options?.now ?? new Date();
      const nextRetry = new Date(now.getTime() + 30_000);
      await db
        .update(bookingNotificationOutbox)
        .set({
          status: "RETRY_SCHEDULED",
          claimedByWorkerId: null,
          claimedAt: null,
          leaseExpiresAt: null,
          nextAttemptAt: nextRetry,
          lastError: safeError,
          updatedAt: now,
        })
        .where(
          and(
            inArray(bookingNotificationOutbox.id, validIds),
            ne(bookingNotificationOutbox.status, "DELIVERED"),
            ne(bookingNotificationOutbox.status, "PERMANENTLY_FAILED"),
            lt(
              bookingNotificationOutbox.attempts,
              bookingNotificationOutbox.maxAttempts
            ),
            or(
              inArray(bookingNotificationOutbox.status, [
                "PENDING",
                "RETRY_SCHEDULED",
                "FAILED",
              ]),
              and(
                eq(bookingNotificationOutbox.status, "PROCESSING"),
                or(
                  eq(bookingNotificationOutbox.claimedByWorkerId, flushWorkerId),
                  lte(bookingNotificationOutbox.leaseExpiresAt, now),
                  isNull(bookingNotificationOutbox.leaseExpiresAt)
                )
              )
            )
          )
        );
    } catch (innerErr) {
      console.error("[Post-Commit Outbox Lease Recovery Warning]", {
        workerId: flushWorkerId,
        error: sanitizeErrorForServerLog(innerErr).slice(0, 300),
      });
    }

    return {
      delivered: 0,
      failed: validIds.length,
      deferredForRetry: true,
      errorSummary: safeError,
    };
  }
}
