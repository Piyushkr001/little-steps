import { AdminAuthError } from "../services/admin-auth.service";

export const ALLOWED_ADMIN_SETTING_CATEGORIES = new Set([
  "GENERAL",
  "SECURITY",
  "VERIFICATION",
  "BOOKINGS",
  "NOTIFICATIONS",
]);

const RESERVED_NAMESPACE_TOKENS = new Set([
  "ops",
  "ratelimit",
  "internal",
  "system",
  "maintenance",
  "securityaudit",
  "auditoutbox",
  "worker",
  "lease",
  "cron",
]);

const RESERVED_EXACT_KEYS_NORMALIZED = new Set([
  "pendingsecurityauditqueue",
  "opspendingsecurityauditqueue",
  "scheduledmaintenancelease",
  "opsscheduledmaintenancelease",
  "scheduledmaintenancetelemetry",
  "opsscheduledmaintenancetelemetry",
  "securityauditoutbox",
]);

const RESERVED_SETTING_CATEGORIES = new Set([
  "RATE_LIMIT_INTERNAL",
  "INTERNAL",
  "SYSTEM",
  "SYSTEM_INTERNAL",
  "OPS",
  "OPS_INTERNAL",
  "MAINTENANCE",
  "MAINTENANCE_INTERNAL",
  "SECURITY_AUDIT_INTERNAL",
]);

const INVISIBLE_OR_CONTROL_CHARS_TEST = /[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/;
const INVISIBLE_OR_CONTROL_CHARS_STRIP = /[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/g;

/**
 * Strips Unicode compatibility quirks, invisible/control characters, and whitespace
 * around separators to prevent casing, whitespace, or formatting bypasses.
 */
export function canonicalizeSettingKey(rawKey: string): string {
  return rawKey
    .normalize("NFKC")
    .replace(INVISIBLE_OR_CONTROL_CHARS_STRIP, "")
    .trim()
    .toLowerCase();
}

export function canonicalizeSettingCategory(
  rawCategory: string | null | undefined
): string {
  if (!rawCategory) return "";
  return rawCategory
    .normalize("NFKC")
    .replace(INVISIBLE_OR_CONTROL_CHARS_STRIP, "")
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
}

/**
 * Returns `true` if `settingKey` belongs to an internal operational namespace
 * (`ops:*`, `ratelimit:*`, `internal:*`, `system:*`, `maintenance:*`,
 * `security_audit:*`, etc.), including casing, whitespace, separator, or
 * exact-name bypass variants.
 */
export function isReservedSettingKey(rawKey: string | null | undefined): boolean {
  if (!rawKey || typeof rawKey !== "string") return true;

  // Reject any key containing ASCII control characters or zero-width characters
  if (INVISIBLE_OR_CONTROL_CHARS_TEST.test(rawKey)) {
    return true;
  }

  const canonical = canonicalizeSettingKey(rawKey);
  if (!canonical) return true;

  // Collapse all internal whitespace so `"ops : pending_security_audit_queue"` is caught
  const compact = canonical.replace(/\s+/g, "");

  // Normalize fully alphanumeric form for exact-name protection
  const alphaNum = compact.replace(/[^a-z0-9]/g, "");
  if (RESERVED_EXACT_KEYS_NORMALIZED.has(alphaNum)) {
    return true;
  }

  // Extract leading namespace prefix before `:`, `.`, or `/`
  const sepMatch = compact.match(/^([^:./]+)[:./]/);
  if (sepMatch) {
    const prefixToken = sepMatch[1]!.replace(/[^a-z0-9]/g, "");
    if (RESERVED_NAMESPACE_TOKENS.has(prefixToken)) {
      return true;
    }
  }

  // Catch bare reserved namespace tokens or underscore/hyphen prefixed internal keys
  const firstSegment = compact.split(/[:./_-]/)[0]?.replace(/[^a-z0-9]/g, "") ?? "";
  if (
    firstSegment === "ops" ||
    firstSegment === "ratelimit" ||
    firstSegment === "internal" ||
    firstSegment === "system" ||
    firstSegment === "maintenance" ||
    firstSegment === "securityaudit"
  ) {
    return true;
  }

  if (
    compact.startsWith("rate_limit") ||
    compact.startsWith("rate-limit") ||
    compact.startsWith("security_audit") ||
    compact.startsWith("security-audit") ||
    compact.startsWith("audit_outbox") ||
    compact.startsWith("audit-outbox") ||
    compact.startsWith("__")
  ) {
    return true;
  }

  return false;
}

export function isReservedSettingCategory(
  rawCategory: string | null | undefined
): boolean {
  if (!rawCategory) return false;
  const canonical = canonicalizeSettingCategory(rawCategory);
  if (!canonical) return false;
  if (RESERVED_SETTING_CATEGORIES.has(canonical)) return true;
  if (
    canonical.includes("INTERNAL") ||
    canonical.includes("RATE_LIMIT") ||
    canonical.includes("RATELIMIT")
  ) {
    return true;
  }
  return false;
}

export function isAllowedWritableSettingCategory(
  rawCategory: string | null | undefined
): boolean {
  if (!rawCategory) return true;
  const canonical = canonicalizeSettingCategory(rawCategory);
  return ALLOWED_ADMIN_SETTING_CATEGORIES.has(canonical);
}

/**
 * Returns `true` if a persisted `platform_settings` row is internal/reserved
 * and MUST NEVER be exposed via generic Admin Settings read APIs.
 */
export function isReservedPlatformSettingRecord(record: {
  settingKey: string;
  category?: string | null;
}): boolean {
  return (
    isReservedSettingKey(record.settingKey) ||
    isReservedSettingCategory(record.category)
  );
}

/**
 * Enforces write protection against reserved setting keys, reserved categories,
 * and category-spoofing attempts against existing internal records.
 */
export function assertWritablePlatformSetting(params: {
  settingKey: string;
  category?: string | null;
  existingCategory?: string | null;
}): { normalizedKey: string; normalizedCategory: string | undefined } {
  const normalizedKey = params.settingKey.trim();

  if (isReservedSettingKey(params.settingKey)) {
    throw new AdminAuthError(
      "RESERVED_SETTING_KEY",
      "Cannot modify reserved internal operational platform settings.",
      403
    );
  }

  if (
    params.existingCategory &&
    isReservedSettingCategory(params.existingCategory)
  ) {
    throw new AdminAuthError(
      "RESERVED_SETTING_KEY",
      "Cannot modify an existing internal operational platform setting.",
      403
    );
  }

  let normalizedCategory: string | undefined;
  if (params.category !== undefined && params.category !== null) {
    if (
      isReservedSettingCategory(params.category) ||
      !isAllowedWritableSettingCategory(params.category)
    ) {
      throw new AdminAuthError(
        "RESERVED_SETTING_CATEGORY",
        "Cannot assign a reserved or unsupported setting category.",
        403
      );
    }
    normalizedCategory = canonicalizeSettingCategory(params.category);
  }

  return { normalizedKey, normalizedCategory };
}
