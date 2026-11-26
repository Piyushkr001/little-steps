import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import { bookingNotificationOutbox } from "../../config/schema";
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
 * Delivery errors never roll back or corrupt the already-committed booking.
 */
export async function flushBookingNotificationOutbox(
  outboxIds: string[]
): Promise<{ delivered: number; failed: number }> {
  const validIds = outboxIds.filter(Boolean);
  if (validIds.length === 0) return { delivered: 0, failed: 0 };

  const result = await processNotificationOutboxBatch({
    outboxIds: validIds,
    batchSize: validIds.length,
  });

  return {
    delivered: result.delivered,
    failed: result.retryScheduled + result.permanentlyFailed,
  };
}
