import nodemailer from "nodemailer";
import { sanitizeErrorForServerLog } from "../config/runtime-config";
import { OTP_EXPIRY_MINUTES } from "../security/crypto";
import {
  AdminMailDeliveryError,
  resolveSmtpTransportConfig,
} from "./nodemailer";

export interface ProviderOtpMailPayload {
  toEmail: string;
  providerName: string;
  organizationName: string;
  otpCode: string;
  ipAddress?: string;
}

export type ProviderOtpMailTestInterceptor = (
  payload: ProviderOtpMailPayload
) => Promise<void> | void;

let testProviderMailInterceptor: ProviderOtpMailTestInterceptor | null = null;

export function setProviderOtpMailInterceptorForTests(
  fn: ProviderOtpMailTestInterceptor | null
): void {
  if (process.env.NODE_ENV === "production" && fn !== null) {
    throw new Error(
      "SECURITY_VIOLATION: Provider OTP test interceptor is prohibited in production."
    );
  }
  testProviderMailInterceptor = fn;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export async function sendProviderOtpEmail(
  input: ProviderOtpMailPayload
): Promise<{ delivered: boolean; transportMode: "smtp" | "test-interceptor" }> {
  const recipient = input.toEmail.trim().toLowerCase();
  if (!recipient || !recipient.includes("@")) {
    throw new AdminMailDeliveryError("Invalid provider email address.");
  }
  if (!/^\d{6}$/.test(input.otpCode)) {
    throw new AdminMailDeliveryError("Invalid OTP format for provider delivery.");
  }

  if (testProviderMailInterceptor && process.env.NODE_ENV !== "production") {
    await testProviderMailInterceptor({ ...input, toEmail: recipient });
    return { delivered: true, transportMode: "test-interceptor" };
  }

  const smtp = resolveSmtpTransportConfig();
  const transporter = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    auth: {
      user: smtp.user,
      pass: smtp.pass,
    },
  });

  const fromAddress =
    process.env.SMTP_FROM ||
    `Little Steps Provider Security <${smtp.user}>`;

  const safeName = escapeHtml(input.providerName);
  const safeOrg = escapeHtml(input.organizationName);
  const safeOtp = escapeHtml(input.otpCode);

  const html = `
    <div style="font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 560px; margin: 0 auto; background: #ffffff; border: 1px solid #d7ece8; border-radius: 16px; overflow: hidden;">
      <div style="background: linear-gradient(135deg, #087F78 0%, #0E9F96 100%); padding: 24px 28px; color: #ffffff;">
        <div style="font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; opacity: 0.9;">Little Steps · Provider Operations Portal</div>
        <h1 style="margin: 8px 0 0; font-size: 20px; font-weight: 700;">Your Provider Sign-In Code</h1>
      </div>
      <div style="padding: 28px; color: #1e293b;">
        <p style="margin: 0 0 14px; font-size: 15px;">Hello ${safeName},</p>
        <p style="margin: 0 0 18px; font-size: 14px; line-height: 1.6;">
          Use the single-use verification code below to access the Little Steps Provider Portal for <strong>${safeOrg}</strong>:
        </p>
        <div style="text-align: center; background: #EAF8F5; border: 1px solid #b5e0d8; border-radius: 12px; padding: 18px; margin: 20px 0;">
          <div style="font-size: 32px; font-weight: 800; letter-spacing: 8px; color: #087F78; font-family: monospace;">${safeOtp}</div>
          <div style="margin-top: 8px; font-size: 12px; color: #475569;">Expires in ${OTP_EXPIRY_MINUTES} minutes · Single-use</div>
        </div>
        <p style="margin: 16px 0 0; font-size: 12px; color: #64748b; line-height: 1.5;">
          <strong>Security Notice:</strong> Never share this code with anyone. Little Steps staff will never ask you to read back a login code. If you did not request this sign-in, ignore this email.
        </p>
      </div>
    </div>
  `;

  const text = [
    "Little Steps — Provider Portal Sign-In Verification",
    `Hello ${input.providerName},`,
    `Organization: ${input.organizationName}`,
    `Your 6-digit verification code is: ${input.otpCode}`,
    `This code expires in ${OTP_EXPIRY_MINUTES} minutes and can only be used once.`,
    "Security Warning: Never share this OTP with anyone.",
  ].join("\n\n");

  try {
    await transporter.sendMail({
      from: fromAddress.trim(),
      to: recipient,
      subject: "Little Steps Provider Portal — Your Verification Code",
      html,
      text,
    });
    return { delivered: true, transportMode: "smtp" };
  } catch (err) {
    console.error("[Provider OTP Mail Delivery Error]", sanitizeErrorForServerLog(err));
    throw new AdminMailDeliveryError(
      "Unable to deliver provider verification code right now. Please try again shortly."
    );
  }
}
