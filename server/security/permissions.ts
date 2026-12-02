import type { AdminPermission, AdminRole } from "../../lib/admin/types";

/**
 * Explicit allowlist of all recognized administrative permissions.
 * Wildcard ("*") grants are never treated as an unchecked pass-through;
 * even SUPER_ADMIN is bound to this explicit privilege definition.
 */
export const ALL_ADMIN_PERMISSIONS: readonly AdminPermission[] = [
  "dashboard:read",
  "users:read",
  "users:manage",
  "providers:read",
  "providers:verify",
  "documents:read",
  "documents:review",
  "documents:upload",
  "documents:scan",
  "centers:manage",
  "availability:read",
  "availability:manage",
  "caregivers:schedule",
  "bookings:read",
  "bookings:manage",
  "attendance:read",
  "attendance:manage",
  "attendance:override_pickup",
  "attendance:approve_emergency_pickup",
  "incidents:read",
  "incidents:manage",
  "reports:read",
  "audit:read",
  "settings:manage",
] as const;

export const SUPER_ADMIN_EXPLICIT_PERMISSIONS: ReadonlySet<AdminPermission> =
  new Set<AdminPermission>(ALL_ADMIN_PERMISSIONS);

export const ADMIN_ALLOWED_PERMISSIONS: ReadonlySet<AdminPermission> =
  new Set<AdminPermission>([
    "dashboard:read",
    "users:read",
    "users:manage",
    "providers:read",
    "providers:verify",
    "documents:read",
    "documents:review",
    "documents:upload",
    "documents:scan",
    "centers:manage",
    "availability:read",
    "availability:manage",
    "caregivers:schedule",
    "bookings:read",
    "bookings:manage",
    "attendance:read",
    "attendance:manage",
    "attendance:override_pickup",
    "attendance:approve_emergency_pickup",
    "incidents:read",
    "incidents:manage",
    "reports:read",
    "audit:read",
    "settings:manage",
  ]);

export const DEFAULT_STANDARD_ADMIN_PERMISSIONS: readonly AdminPermission[] = [
  "dashboard:read",
  "users:read",
  "users:manage",
  "providers:read",
  "providers:verify",
  "documents:read",
  "documents:review",
  "documents:upload",
  "documents:scan",
  "centers:manage",
  "availability:read",
  "availability:manage",
  "caregivers:schedule",
  "bookings:read",
  "bookings:manage",
  "attendance:read",
  "attendance:manage",
  "incidents:read",
  "incidents:manage",
  "reports:read",
  "audit:read",
];

const IMPLIED_READ_PERMISSIONS: Partial<
  Record<AdminPermission, AdminPermission[]>
> = {
  "users:manage": ["users:read"],
  "providers:verify": ["providers:read"],
  "documents:review": ["documents:read"],
  "documents:upload": ["documents:read"],
  "documents:scan": ["documents:read"],
  "centers:manage": ["providers:read", "availability:read"],
  "availability:manage": ["availability:read"],
  "caregivers:schedule": ["availability:read"],
  "bookings:manage": ["bookings:read", "availability:read"],
  "attendance:manage": ["attendance:read", "bookings:read"],
  "attendance:override_pickup": ["attendance:read", "bookings:read"],
  "attendance:approve_emergency_pickup": ["attendance:read", "bookings:read"],
  "incidents:manage": ["incidents:read"],
};

/**
 * Sensitive child-release permissions that MUST ALWAYS be explicitly granted
 * on `admin_profiles.permissions` (or held via explicit `SUPER_ADMIN` role).
 * They are NEVER included in `DEFAULT_STANDARD_ADMIN_PERMISSIONS` and NEVER
 * implicitly granted by legacy operational permission expansion.
 */
export const SENSITIVE_CHILD_RELEASE_PERMISSIONS: readonly AdminPermission[] = [
  "attendance:override_pickup",
  "attendance:approve_emergency_pickup",
] as const;

export const LEGACY_COMPATIBILITY_GRANTED_PERMISSIONS: readonly AdminPermission[] =
  [
    "dashboard:read",
    "reports:read",
    "documents:read",
    "documents:review",
    "documents:upload",
    "documents:scan",
    "availability:read",
    "availability:manage",
    "caregivers:schedule",
    "attendance:read",
    "attendance:manage",
  ] as const;

function isKnownPermission(value: string): value is AdminPermission {
  return (ALL_ADMIN_PERMISSIONS as readonly string[]).includes(value);
}

export interface AdminPermissionResolutionDetail {
  effectivePermissions: AdminPermission[];
  explicitPermissions: AdminPermission[];
  impliedReadPermissions: AdminPermission[];
  legacyExpandedPermissions: AdminPermission[];
  reliesOnLegacyExpansion: boolean;
  holdsSensitiveChildReleasePermissions: AdminPermission[];
}

export function evaluateAdminPermissionResolution(
  role: AdminRole,
  rawPermissions: readonly string[] | null | undefined
): AdminPermissionResolutionDetail {
  const roleCeiling =
    role === "SUPER_ADMIN"
      ? SUPER_ADMIN_EXPLICIT_PERMISSIONS
      : ADMIN_ALLOWED_PERMISSIONS;

  const inputList = Array.isArray(rawPermissions) ? rawPermissions : [];
  const explicitSet = new Set<AdminPermission>();
  const impliedSet = new Set<AdminPermission>();
  const effective = new Set<AdminPermission>();

  for (const item of inputList) {
    if (!isKnownPermission(item)) continue;
    if (!roleCeiling.has(item)) continue;

    explicitSet.add(item);
    effective.add(item);
    const implied = IMPLIED_READ_PERMISSIONS[item];
    if (implied) {
      for (const imp of implied) {
        if (roleCeiling.has(imp) && !explicitSet.has(imp)) {
          impliedSet.add(imp);
          effective.add(imp);
        }
      }
    }
  }

  const hasFullLegacyOperationalSet =
    effective.has("users:manage") &&
    effective.has("providers:verify") &&
    effective.has("centers:manage") &&
    effective.has("bookings:manage") &&
    effective.has("incidents:manage") &&
    effective.has("audit:read");

  const legacyExpanded: AdminPermission[] = [];
  if (hasFullLegacyOperationalSet) {
    for (const legPerm of LEGACY_COMPATIBILITY_GRANTED_PERMISSIONS) {
      if (roleCeiling.has(legPerm) && !effective.has(legPerm)) {
        legacyExpanded.push(legPerm);
        effective.add(legPerm);
      }
    }
  }

  // Defense-in-depth invariant: sensitive child-release permissions can NEVER
  // enter `effective` unless explicitly present in `explicitSet`.
  for (const sensitivePerm of SENSITIVE_CHILD_RELEASE_PERMISSIONS) {
    if (!explicitSet.has(sensitivePerm)) {
      effective.delete(sensitivePerm);
    }
  }

  const effectivePermissions = Array.from(effective);
  const holdsSensitiveChildReleasePermissions =
    SENSITIVE_CHILD_RELEASE_PERMISSIONS.filter((p) =>
      effectivePermissions.includes(p)
    );

  return {
    effectivePermissions,
    explicitPermissions: Array.from(explicitSet),
    impliedReadPermissions: Array.from(impliedSet),
    legacyExpandedPermissions: legacyExpanded,
    reliesOnLegacyExpansion: legacyExpanded.length > 0,
    holdsSensitiveChildReleasePermissions,
  };
}

/**
 * Resolves the effective, normalized list of permissions for an administrator
 * based on their `AdminRole` and `admin_profiles.permissions` array.
 *
 * Security Rules:
 * 1. Unknown/unrecognized permission strings are rejected.
 * 2. Every permission is intersected with the role's explicit ceiling
 *    (`SUPER_ADMIN_EXPLICIT_PERMISSIONS` or `ADMIN_ALLOWED_PERMISSIONS`).
 * 3. Domain mutation permissions imply the corresponding `:read` permission.
 * 4. Controlled backward-compatibility grants non-sensitive operational
 *    permissions to pre-Phase-2 full-domain profiles without silently revoking
 *    existing accounts, while NEVER implicitly granting sensitive child-release
 *    override or second-person approval permissions.
 */
export function resolveEffectiveAdminPermissions(
  role: AdminRole,
  rawPermissions: readonly string[] | null | undefined
): AdminPermission[] {
  return evaluateAdminPermissionResolution(role, rawPermissions)
    .effectivePermissions;
}

/**
 * Checks whether an authenticated administrator holds a specific permission.
 */
export function hasAdminPermission(
  admin: { role: AdminRole; permissions: readonly string[] },
  requiredPermission: AdminPermission
): boolean {
  const roleCeiling =
    admin.role === "SUPER_ADMIN"
      ? SUPER_ADMIN_EXPLICIT_PERMISSIONS
      : ADMIN_ALLOWED_PERMISSIONS;

  if (!roleCeiling.has(requiredPermission)) {
    return false;
  }

  const effective = resolveEffectiveAdminPermissions(
    admin.role,
    admin.permissions
  );
  return effective.includes(requiredPermission);
}
