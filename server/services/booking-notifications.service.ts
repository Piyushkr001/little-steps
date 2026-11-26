import crypto from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import nodemailer from "nodemailer";
import { db, type DbClientOrTx } from "../../config/db";
import { bookingNotificationOutbox, notifications } from "../../config/schema";
import { resolveSmtpTransportConfig } from "../mail/nodemailer";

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
 */
export async function enqueueBookingNotification(
  input: EnqueueBookingNotificationInput,
  executor: DbClientOrTx = db
): Promise<string | null> {
  const idempotencyKey =
    input.idempotencyKey ||
    `${input.eventType}:${input.bookingId}:${crypto.randomUUID()}`;

  const existing = await executor
    .select()
    .from(bookingNotificationOutbox)
    .where(eq(bookingNotificationOutbox.idempotencyKey, idempotencyKey))
    .limit(1);

  if (existing.length > 0) {
    return existing[0]!.id;
  }

  const now = new Date();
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
      attempts: 0,
      idempotencyKey,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: bookingNotificationOutbox.id });

  return inserted?.id ?? null;
}

export type BookingEmailInterceptor = (input: {
  to: string;
  subject: string;
  text: string;
  eventType: string;
  bookingId: string;
}) => Promise<void> | void;

let testBookingEmailInterceptor: BookingEmailInterceptor | null = null;

export function setBookingEmailInterceptorForTests(
  fn: BookingEmailInterceptor | null
): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Booking email test interceptor is prohibited in production.");
  }
  testBookingEmailInterceptor = fn;
}

async function tryDeliverOperationalEmail(params: {
  to: string;
  subject: string;
  text: string;
  eventType: string;
  bookingId: string;
}): Promise<{ sent: boolean; skipped?: boolean; error?: string }> {
  if (testBookingEmailInterceptor && process.env.NODE_ENV !== "production") {
    await testBookingEmailInterceptor(params);
    return { sent: true };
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
      process.env.SMTP_FROM ||
      `Little Steps Notifications <${smtp.user}>`;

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
      error: err instanceof Error ? err.name : "EmailDeliveryError",
    };
  }
}

/**
 * Post-commit outbox dispatcher. MUST ONLY be invoked AFTER a booking transaction
 * commits. Writes in-app notifications and attempts non-blocking Nodemailer dispatch.
 * Delivery errors never roll back or duplicate the committed booking.
 */
export async function flushBookingNotificationOutbox(
  outboxIds: string[]
): Promise<{ delivered: number; failed: number }> {
  const validIds = outboxIds.filter(Boolean);
  if (validIds.length === 0) return { delivered: 0, failed: 0 };

  const rows = await db
    .select()
    .from(bookingNotificationOutbox)
    .where(inArray(bookingNotificationOutbox.id, validIds));

  let delivered = 0;
  let failed = 0;

  for (const row of rows) {
    if (row.status === "DELIVERED") continue;

    const payload = row.payload as {
      title?: string;
      message?: string;
      audienceRole?: string;
    };
    const title = payload.title || `Booking Update (${row.eventType})`;
    const message =
      payload.message || "A childcare booking lifecycle update occurred.";
    const audienceRole = payload.audienceRole || "ADMIN";

    try {
      await db.insert(notifications).values({
        recipientUserId: row.recipientUserId ?? null,
        audienceRole,
        type: row.eventType,
        title,
        message,
        entityType: "BOOKING",
        entityId: row.bookingId,
        isRead: false,
        createdAt: new Date(),
      });

      let emailError: string | undefined;
      if (row.recipientEmail && row.recipientEmail.includes("@")) {
        const emailRes = await tryDeliverOperationalEmail({
          to: row.recipientEmail,
          subject: `Little Steps — ${title}`,
          text: `${title}\n\n${message}\n\nBooking ID: ${row.bookingId}`,
          eventType: row.eventType,
          bookingId: row.bookingId,
        });
        if (!emailRes.sent && !emailRes.skipped) {
          emailError = emailRes.error;
        }
      }

      const now = new Date();
      if (emailError) {
        await db
          .update(bookingNotificationOutbox)
          .set({
            status: "FAILED",
            attempts: row.attempts + 1,
            lastError: emailError,
            updatedAt: now,
          })
          .where(eq(bookingNotificationOutbox.id, row.id));
        failed++;
      } else {
        await db
          .update(bookingNotificationOutbox)
          .set({
            status: "DELIVERED",
            attempts: row.attempts + 1,
            deliveredAt: now,
            lastError: null,
            updatedAt: now,
          })
          .where(eq(bookingNotificationOutbox.id, row.id));
        delivered++;
      }
    } catch (err) {
      failed++;
      await db
        .update(bookingNotificationOutbox)
        .set({
          status: "FAILED",
          attempts: row.attempts + 1,
          lastError: err instanceof Error ? err.name : "OutboxError",
          updatedAt: new Date(),
        })
        .where(eq(bookingNotificationOutbox.id, row.id))
        .catch(() => {});
    }
  }

  return { delivered, failed };
}
