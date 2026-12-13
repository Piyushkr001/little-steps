import { desc } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import { adminAuditLogs } from "../../config/schema";
import { computeAuditIntegrityHash } from "../security/crypto";

export type AuditOutcome = "SUCCESS" | "FAILURE" | "DENIED";

export interface RecordAdminAuditInput {
  adminUserId?: string | null;
  adminEmail: string;
  action: string;
  entityType: string;
  entityId?: string | null;
  summary: string;
  outcome?: AuditOutcome;
  previousState?: Record<string, unknown> | null;
  newState?: Record<string, unknown> | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  eventDedupeKey?: string | null;
}

const MAX_AUDIT_DEPTH = 8;
const MAX_AUDIT_ARRAY_LENGTH = 50;
const MAX_AUDIT_OBJECT_KEYS = 60;
const MAX_AUDIT_STRING_LENGTH = 2_000;
const MAX_AUDIT_PAYLOAD_BYTES = 16_384;

const DANGEROUS_OBJECT_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/**
 * Normalizes any field key consistently (case-insensitive, alphanumeric-only)
 * so underscore, hyphen, dot, space, and camelCase variants map identically.
 */
export function normalizeAuditKey(key: string): string {
  return key
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

const RAW_SENSITIVE_AUDIT_KEYS = [
  // OTP, MFA & pickup verification secrets
  "otp",
  "otp_code",
  "otp_hash",
  "step_up_otp",
  "email_otp",
  "admin_otp",
  "provider_otp",
  "guardian_otp",
  "guardian_verification_code",
  "guardian_challenge_hash",
  "guardian_confirmation_token",
  "guardian_pin",
  "pin",
  "pin_hash",
  "passcode",
  "verification_code",
  "verification_token",
  "confirmation_token",
  "reset_token",
  // Session, CSRF & auth tokens
  "session_token",
  "raw_session_token",
  "session_token_hash",
  "csrf_token",
  "xsrf_token",
  "access_token",
  "refresh_token",
  "id_token",
  "bearer_token",
  "auth_token",
  "authorization",
  "cookie",
  "set_cookie",
  "jwt",
  "jwt_token",
  "jwt_secret",
  "token_hash",
  // Platform, DB, SMTP, storage, Redis & maintenance secrets
  "secret",
  "client_secret",
  "hmac_secret",
  "webhook_secret",
  "api_key",
  "api_secret",
  "private_key",
  "signing_key",
  "encryption_key",
  "admin_otp_hmac_secret",
  "admin_session_secret",
  "provider_otp_hmac_secret",
  "provider_session_secret",
  "password",
  "passwd",
  "passphrase",
  "smtp_pass",
  "smtp_password",
  "db_password",
  "database_password",
  "database_url",
  "test_database_url",
  "connection_string",
  "redis_url",
  "redis_token",
  "upstash_redis_rest_token",
  "s3_secret_access_key",
  "s3_session_token",
  "r2_secret_access_key",
  "maintenance_secret",
  "cron_maintenance_secret",
  "cron_secret",
  "x_maintenance_secret",
  // Child medical & sensitive identity PII
  "medical_notes",
  "allergies",
  "special_needs",
  "child_full_name",
  "date_of_birth",
  "dob",
  "ssn",
  "social_security_number",
  "government_id_number",
  "passport_number",
  "drivers_license",
  "storage_reference",
  "file_buffer",
  "raw_file_bytes",
] as const;

const SENSITIVE_AUDIT_KEYS = new Set(
  RAW_SENSITIVE_AUDIT_KEYS.map((key) => normalizeAuditKey(key))
);

/**
 * Determines whether a field key is sensitive under canonical normalization.
 * Preserves safe boolean diagnostic indicators such as `schedulerSecretConfigured`.
 */
export function isSensitiveAuditKey(key: string, value?: unknown): boolean {
  const normalized = normalizeAuditKey(key);
  if (!normalized) return false;
  if (SENSITIVE_AUDIT_KEYS.has(normalized)) return true;

  if (
    normalized.endsWith("password") ||
    normalized.endsWith("passwd") ||
    normalized.endsWith("smtppass") ||
    normalized.endsWith("privatekey") ||
    normalized.endsWith("apikey") ||
    normalized.endsWith("accesstoken") ||
    normalized.endsWith("refreshtoken") ||
    normalized.endsWith("sessiontoken") ||
    normalized.endsWith("csrftoken") ||
    normalized.endsWith("bearertoken") ||
    normalized.endsWith("otphash") ||
    normalized.endsWith("otpcode") ||
    normalized.endsWith("databaseurl") ||
    normalized.endsWith("redisurl") ||
    normalized.includes("connectionstring")
  ) {
    return true;
  }

  if (
    normalized.endsWith("secret") &&
    !(typeof value === "boolean" && normalized.endsWith("secretconfigured"))
  ) {
    return true;
  }

  return false;
}

/**
 * Redacts connection strings, embedded credentials in URLs, Bearer/Basic tokens,
 * and inline key=value secrets from free-form audit strings, and bounds length.
 */
export function sanitizeAuditString(
  raw: string,
  maxLength = MAX_AUDIT_STRING_LENGTH
): string {
  let out = raw
    .replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, "[REDACTED_DB_URI]")
    .replace(/rediss?:\/\/[^\s"'<>]+/gi, "[REDACTED_REDIS_URI]")
    .replace(/mongodb(?:\+srv)?:\/\/[^\s"'<>]+/gi, "[REDACTED_DB_URI]")
    .replace(
      /(https?|amqps?|smtps?):\/\/[^/\s"'<>:@]+:[^/\s"'<>@]+@[^\s"'<>]+/gi,
      "$1://[REDACTED_CREDENTIALS]"
    )
    .replace(
      /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi,
      "$1 [REDACTED_TOKEN]"
    )
    .replace(
      /\b(password|passwd|smtp_pass|smtp_password|admin_otp_hmac_secret|admin_session_secret|jwt_secret|cron_maintenance_secret|cron_secret|maintenance_secret|session_token|csrf_token|access_token|refresh_token|api_key|s3_secret_access_key|s3_session_token|upstash_redis_rest_token)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;&"']+)/gi,
      "$1$2[REDACTED]"
    );

  if (out.length > maxLength) {
    out = `${out.slice(0, maxLength)}...[TRUNCATED]`;
  }
  return out;
}

/**
 * Recursively sanitizes arbitrary audit values:
 * - Traverses nested plain objects AND arrays (including objects inside arrays).
 * - Strips sensitive keys under canonical key normalization.
 * - Blocks prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
 * - Handles circular references safely (`"[CIRCULAR]"`).
 * - Enforces depth, array-length, key-count, and string-length limits.
 */
export function sanitizeAuditValue(
  value: unknown,
  depth = 0,
  ancestors: WeakSet<object> = new WeakSet()
): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === "string") {
    return sanitizeAuditString(value);
  }

  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (typeof value === "function" || typeof value === "symbol") {
    return undefined;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }

  if (value instanceof Error) {
    return {
      name: sanitizeAuditString(value.name || "Error", 120),
      message: sanitizeAuditString(value.message || "Unknown error", 500),
    };
  }

  if (typeof Buffer !== "undefined" && Buffer.isBuffer(value)) {
    return "[REDACTED_BINARY]";
  }

  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    return "[REDACTED_BINARY]";
  }

  if (typeof value !== "object") {
    return undefined;
  }

  if (depth >= MAX_AUDIT_DEPTH) {
    return "[MAX_DEPTH_EXCEEDED]";
  }

  const objRef = value as object;
  if (ancestors.has(objRef)) {
    return "[CIRCULAR]";
  }

  ancestors.add(objRef);
  try {
    if (Array.isArray(value)) {
      const limited = value.slice(0, MAX_AUDIT_ARRAY_LENGTH);
      const out: unknown[] = [];
      for (const item of limited) {
        const sanitizedItem = sanitizeAuditValue(item, depth + 1, ancestors);
        if (sanitizedItem !== undefined) {
          out.push(sanitizedItem);
        }
      }
      if (value.length > MAX_AUDIT_ARRAY_LENGTH) {
        out.push(
          `[TRUNCATED_${value.length - MAX_AUDIT_ARRAY_LENGTH}_ITEMS]`
        );
      }
      return out;
    }

    const sanitizedObj: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    let includedKeys = 0;

    for (const [key, entryVal] of entries) {
      if (DANGEROUS_OBJECT_KEYS.has(key)) {
        continue;
      }
      if (isSensitiveAuditKey(key, entryVal)) {
        continue;
      }
      if (includedKeys >= MAX_AUDIT_OBJECT_KEYS) {
        sanitizedObj._truncatedKeys = true;
        break;
      }
      const cleaned = sanitizeAuditValue(entryVal, depth + 1, ancestors);
      if (cleaned !== undefined) {
        sanitizedObj[key] = cleaned;
        includedKeys++;
      }
    }

    return sanitizedObj;
  } finally {
    ancestors.delete(objRef);
  }
}

/**
 * Recursively sanitizes audit state objects so plaintext OTPs, secrets,
 * session tokens, credentials, and sensitive child medical/PII fields are never
 * persisted, and enforces a hard serialized byte cap.
 */
export function sanitizeAuditState(
  input: Record<string, unknown> | null | undefined
): Record<string, unknown> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return undefined;
  }

  const sanitized = sanitizeAuditValue(input, 0, new WeakSet());
  if (!sanitized || typeof sanitized !== "object" || Array.isArray(sanitized)) {
    return undefined;
  }

  const record = sanitized as Record<string, unknown>;
  try {
    const serialized = JSON.stringify(record);
    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes > MAX_AUDIT_PAYLOAD_BYTES) {
      const compact: Record<string, unknown> = {
        _truncatedPayload: true,
        _originalByteLength: bytes,
        _preservedKeys: Object.keys(record).slice(0, 20),
      };
      if (typeof record.outcome === "string") {
        compact.outcome = record.outcome;
      }
      if (typeof record.auditDedupeKey === "string") {
        compact.auditDedupeKey = record.auditDedupeKey;
      }
      if (typeof record.actorType === "string") {
        compact.actorType = record.actorType;
      }
      return compact;
    }
  } catch {
    return { _truncatedPayload: true };
  }

  return record;
}

function inferDefaultOutcome(action: string): AuditOutcome {
  const upper = action.toUpperCase();
  if (
    upper.includes("DENIED") ||
    upper.includes("UNAUTHORIZED") ||
    upper.includes("FORBIDDEN")
  ) {
    return "DENIED";
  }
  if (upper.includes("FAILED") || upper.includes("ERROR")) {
    return "FAILURE";
  }
  return "SUCCESS";
}

function buildAuditInsertPayload(input: RecordAdminAuditInput, now: Date) {
  const timestampIso = now.toISOString();
  const outcome = input.outcome ?? inferDefaultOutcome(input.action);

  const safeSummary = sanitizeAuditString(input.summary, 1_500);
  const safeUserAgent =
    typeof input.userAgent === "string"
      ? sanitizeAuditString(input.userAgent, 500)
      : null;

  const sanitizedPrev = sanitizeAuditState(input.previousState);
  const sanitizedNext = sanitizeAuditState({
    ...(input.newState ?? {}),
    outcome,
  });

  const integrityHash = computeAuditIntegrityHash({
    adminEmail: input.adminEmail,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId ?? null,
    summary: safeSummary,
    timestampIso,
  });

  const normalizedDedupeKey = input.eventDedupeKey?.trim()
    ? input.eventDedupeKey.trim().slice(0, 180)
    : null;

  return {
    adminUserId: input.adminUserId ?? null,
    adminEmail: input.adminEmail,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId ?? null,
    summary: safeSummary,
    previousState: sanitizedPrev,
    newState: sanitizedNext,
    ipAddress: input.ipAddress ?? null,
    userAgent: safeUserAgent,
    eventDedupeKey: normalizedDedupeKey,
    integrityHash,
    createdAt: now,
  };
}

export async function recordAdminAuditLog(
  input: RecordAdminAuditInput,
  executor: DbClientOrTx = db
) {
  const now = new Date();
  const values = buildAuditInsertPayload(input, now);

  const [created] = await executor
    .insert(adminAuditLogs)
    .values(values)
    .returning();

  return created;
}

/**
 * Idempotent insert for durable outbox delivery. Uses `ON CONFLICT (event_dedupe_key)
 * DO NOTHING` so duplicate replay never aborts an enclosing PostgreSQL transaction
 * and guarantees at-most-one `admin_audit_logs` row per `eventDedupeKey`.
 */
export async function recordAdminAuditLogIdempotent(
  input: RecordAdminAuditInput,
  executor: DbClientOrTx = db
): Promise<{
  inserted: boolean;
  record: typeof adminAuditLogs.$inferSelect | null;
}> {
  const now = new Date();
  const values = buildAuditInsertPayload(input, now);

  const insertBuilder = executor.insert(adminAuditLogs).values(values) as {
    onConflictDoNothing?: (config?: { target?: unknown }) => {
      returning: () => Promise<Array<typeof adminAuditLogs.$inferSelect>>;
    };
    returning: () => Promise<Array<typeof adminAuditLogs.$inferSelect>>;
  };

  if (
    values.eventDedupeKey &&
    typeof insertBuilder.onConflictDoNothing === "function"
  ) {
    const rows = await insertBuilder
      .onConflictDoNothing({ target: adminAuditLogs.eventDedupeKey })
      .returning();
    if (rows.length === 0) {
      return { inserted: false, record: null };
    }
    return { inserted: true, record: rows[0]! };
  }

  try {
    const [created] = await insertBuilder.returning();
    return { inserted: true, record: created ?? null };
  } catch (err) {
    const pgCode = (err as { code?: string })?.code;
    if (pgCode === "23505" && values.eventDedupeKey) {
      return { inserted: false, record: null };
    }
    throw err;
  }
}

export async function listRecentAdminAuditLogs(limit = 50) {
  return db
    .select()
    .from(adminAuditLogs)
    .orderBy(desc(adminAuditLogs.createdAt))
    .limit(limit);
}
