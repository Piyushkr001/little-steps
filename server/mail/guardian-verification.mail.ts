import nodemailer from "nodemailer";
import { sanitizeErrorForServerLog } from "../config/runtime-config";
import {
  AdminMailDeliveryError,
  resolveSmtpTransportConfig,
} from "./nodemailer";

export class GuardianMailDeliveryError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(
    code = "GUARDIAN_EMAIL_DELIVERY_FAILED",
    message = "Unable to deliver guardian verification email right now. Please try again later.",
    statusCode = 503
  ) {
    super(message);
    this.name = "GuardianMailDeliveryError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface GuardianPickupVerificationMailInput {
  recipientEmail: string;
  recipientName: string;
  childDisplayInitial: string;
  centerName?: string | null;
  pickupPersonName: string;
  pickupPersonRelationship: string;
  otpCode: string;
  confirmationUrl: string;
  expiresInMinutes: number;
  pickupId: string;
  challengeVersion: number;
}

export interface RenderedGuardianVerificationEmail {
  subject: string;
  html: string;
  text: string;
}

export type GuardianVerificationMailTestInterceptor = (
  payload: GuardianPickupVerificationMailInput &
    RenderedGuardianVerificationEmail
) => Promise<void> | void;

let testMailInterceptor: GuardianVerificationMailTestInterceptor | null = null;

/**
 * Non-production test hook for inspecting rendered guardian OTP emails and
 * simulating SMTP transport failures. Explicitly forbidden in production.
 */
export function setGuardianVerificationMailInterceptorForTests(
  fn: GuardianVerificationMailTestInterceptor | null
): void {
  if (process.env.NODE_ENV === "production" && fn !== null) {
    throw new Error(
      "SECURITY_VIOLATION: Guardian verification mail test interceptors cannot be enabled in production."
    );
  }
  testMailInterceptor = fn;
}

export function escapeGuardianHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Builds escaped HTML and plain-text email content for a guardian pickup
 * authorization challenge without exposing internal tokens in subject lines.
 */
export function buildGuardianPickupVerificationEmailContent(
  input: GuardianPickupVerificationMailInput
): RenderedGuardianVerificationEmail {
  const safeGuardian = escapeGuardianHtml(
    input.recipientName.trim() || "Parent / Guardian"
  );
  const safeChildInitial = escapeGuardianHtml(
    input.childDisplayInitial.trim() || "Child"
  );
  const safeCenter = escapeGuardianHtml(
    input.centerName?.trim() || "All Approved Little Steps Centres"
  );
  const safeDelegateName = escapeGuardianHtml(input.pickupPersonName.trim());
  const safeRelationship = escapeGuardianHtml(
    input.pickupPersonRelationship.trim()
  );
  const safeOtp = escapeGuardianHtml(input.otpCode.trim());
  const safeUrl = escapeGuardianHtml(input.confirmationUrl.trim());
  const safeExpiry = escapeGuardianHtml(String(input.expiresInMinutes));

  const subject =
    "Little Steps Child Safety — Confirm Authorized Pickup Delegate";

  const text = [
    `Hello ${input.recipientName.trim() || "Parent / Guardian"},`,
    "",
    "A request was submitted to authorize a third-party pickup delegate for your child at Little Steps.",
    "",
    "Pickup Authorization Context:",
    `- Child Profile: ${input.childDisplayInitial.trim() || "Child"}`,
    `- Scope: ${input.centerName?.trim() || "All Approved Little Steps Centres"}`,
    `- Proposed Pickup Person: ${input.pickupPersonName.trim()} (${input.pickupPersonRelationship.trim()})`,
    "",
    `Your one-time 6-digit Guardian Verification Code: ${input.otpCode.trim()}`,
    `Code Expiry: This code expires in ${input.expiresInMinutes} minutes and can only be used once.`,
    "",
    "Confirm securely using your guardian verification link:",
    input.confirmationUrl.trim(),
    "",
    "IMPORTANT SAFETY WARNING:",
    "Sending this email does NOT activate the pickup delegate. The delegate remains inactive until you confirm using the link and 6-digit code above.",
    "If you did NOT request or expect this pickup authorization, DO NOT enter or share this code with anyone (including centre staff), and contact your childcare centre immediately.",
  ].join("\n");

  const html = `
    <div style="font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 580px; margin: 0 auto; background: #ffffff; border: 1px solid #d7ece8; border-radius: 16px; overflow: hidden;">
      <div style="background: linear-gradient(135deg, #087F78 0%, #0E9F96 100%); padding: 24px 28px; color: #ffffff;">
        <div style="font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; opacity: 0.9;">Little Steps · Child Safeguarding</div>
        <h1 style="margin: 8px 0 0; font-size: 21px; font-weight: 700;">Confirm Authorized Pickup Delegate</h1>
      </div>
      <div style="padding: 28px; color: #1e293b;">
        <p style="margin: 0 0 14px; font-size: 15px; line-height: 1.6;">
          Hello <strong>${safeGuardian}</strong>,
        </p>
        <p style="margin: 0 0 16px; font-size: 14px; line-height: 1.6; color: #475569;">
          A childcare pickup authorization was requested for your child. Review the exact pickup details below before confirming:
        </p>
        <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 14px 16px; margin-bottom: 18px; font-size: 13px; line-height: 1.7;">
          <div><strong>Child Profile:</strong> ${safeChildInitial}</div>
          <div><strong>Centre Scope:</strong> ${safeCenter}</div>
          <div><strong>Proposed Pickup Person:</strong> ${safeDelegateName} (${safeRelationship})</div>
          <div><strong>Expiration:</strong> ${safeExpiry} minutes (single-use)</div>
        </div>
        <div style="background: #EAF8F5; border: 1px dashed #087F78; border-radius: 12px; padding: 18px; text-align: center; margin: 18px 0;">
          <div style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.1em; color: #087F78; font-weight: 600; margin-bottom: 6px;">Guardian One-Time Verification Code</div>
          <div style="font-size: 32px; letter-spacing: 8px; font-weight: 800; color: #0B3B3C; font-family: 'Courier New', monospace;">${safeOtp}</div>
          <div style="margin-top: 6px; font-size: 12px; color: #475569;">Valid for <strong>${safeExpiry} minutes</strong></div>
        </div>
        <div style="text-align: center; margin: 22px 0;">
          <a href="${safeUrl}" style="display: inline-block; background: #087F78; color: #ffffff; text-decoration: none; font-weight: 700; font-size: 14px; padding: 12px 22px; border-radius: 10px;">
            Review &amp; Confirm Pickup Authorization
          </a>
        </div>
        <div style="background: #FFF7ED; border: 1px solid #FED7AA; border-radius: 10px; padding: 12px 14px; font-size: 12px; color: #9A3412; line-height: 1.55;">
          <strong>Unexpected verification request?</strong> If you did not authorize <strong>${safeDelegateName}</strong> to collect your child, <strong>do not enter or share this code</strong> with anyone (including administrators) and contact your daycare centre immediately.
        </div>
      </div>
      <div style="background: #f8fafc; padding: 14px 28px; font-size: 11px; color: #94a3b8; border-top: 1px solid #e2e8f0;">
        Little Steps 24&times;7 Childcare Safeguarding &middot; Automated Guardian Verification Notice
      </div>
    </div>
  `;

  return { subject, html, text };
}

/**
 * Sends a guardian pickup confirmation OTP email using the existing Nodemailer
 * SMTP configuration (`resolveSmtpTransportConfig`).
 *
 * Security guarantees:
 * - Never logs OTP values, confirmation URLs, or SMTP credentials.
 * - Throws generic `GuardianMailDeliveryError` on unconfigured or failed SMTP.
 * - Never executes test interceptors when `NODE_ENV === "production"`.
 */
export async function sendGuardianPickupVerificationEmail(
  input: GuardianPickupVerificationMailInput
): Promise<{ deliveredVia: "smtp" | "test_interceptor" }> {
  const rendered = buildGuardianPickupVerificationEmailContent(input);

  if (process.env.NODE_ENV !== "production" && testMailInterceptor) {
    try {
      await testMailInterceptor({
        ...input,
        ...rendered,
      });
      return { deliveredVia: "test_interceptor" };
    } catch (err) {
      if (err instanceof GuardianMailDeliveryError) {
        throw err;
      }
      console.error("[Guardian OTP Mail Test Interceptor Failure]", {
        pickupId: input.pickupId,
        challengeVersion: input.challengeVersion,
        error: sanitizeErrorForServerLog(err),
      });
      throw new GuardianMailDeliveryError(
        "GUARDIAN_EMAIL_SEND_FAILED",
        "Unable to deliver guardian verification email right now. Please try again later.",
        503
      );
    }
  }

  let smtpConfig: ReturnType<typeof resolveSmtpTransportConfig>;
  try {
    smtpConfig = resolveSmtpTransportConfig();
  } catch (err) {
    if (err instanceof AdminMailDeliveryError) {
      throw new GuardianMailDeliveryError(
        "GUARDIAN_EMAIL_UNCONFIGURED",
        "Guardian verification email service is not configured.",
        503
      );
    }
    throw new GuardianMailDeliveryError(
      "GUARDIAN_EMAIL_UNCONFIGURED",
      "Guardian verification email service is not configured.",
      503
    );
  }

  const fromAddress =
    process.env.SMTP_FROM?.trim() ||
    `Little Steps Safeguarding <${smtpConfig.user}>`;

  const transporter = nodemailer.createTransport({
    host: smtpConfig.host,
    port: smtpConfig.port,
    secure: smtpConfig.secure,
    auth: {
      user: smtpConfig.user,
      pass: smtpConfig.pass,
    },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });

  try {
    await transporter.sendMail({
      from: fromAddress,
      to: input.recipientEmail,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
    });
    return { deliveredVia: "smtp" };
  } catch (error) {
    console.error("[Guardian OTP Mail Delivery Error]", {
      pickupId: input.pickupId,
      challengeVersion: input.challengeVersion,
      error: sanitizeErrorForServerLog(error),
    });
    throw new GuardianMailDeliveryError(
      "GUARDIAN_EMAIL_SEND_FAILED",
      "Unable to deliver guardian verification email right now. Please try again later.",
      503
    );
  }
}
