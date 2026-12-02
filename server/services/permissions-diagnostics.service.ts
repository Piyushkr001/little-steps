import { eq } from "drizzle-orm";
import { db } from "../../config/db";
import { adminProfiles, userRoles, users } from "../../config/schema";
import type { AdminRole } from "../../lib/admin/types";
import {
  evaluateAdminPermissionResolution,
  LEGACY_COMPATIBILITY_GRANTED_PERMISSIONS,
  SENSITIVE_CHILD_RELEASE_PERMISSIONS,
} from "../security/permissions";

export interface AdminPermissionImpactAccount {
  userId: string;
  email: string;
  role: AdminRole;
  status: string;
  isApproved: boolean;
  explicitPermissionsCount: number;
  effectivePermissionsCount: number;
  reliesOnLegacyExpansion: boolean;
  legacyExpandedPermissions: string[];
  holdsSensitiveChildReleasePermissions: string[];
}

export interface AdminPermissionsImpactReport {
  generatedAt: string;
  readOnly: true;
  totalAdminProfiles: number;
  legacyExpandedAccountsCount: number;
  sensitiveOverrideAccountsCount: number;
  sensitiveSecondApproverAccountsCount: number;
  sensitiveChildReleasePermissions: readonly string[];
  legacyCompatibilityGrantedPermissions: readonly string[];
  accounts: AdminPermissionImpactAccount[];
  transitionGuidance: string[];
}

/**
 * Read-only audit report evaluating which administrator profiles rely on
 * controlled pre-Phase-2 operational permission expansion versus explicit grants,
 * and verifying that sensitive child-release permissions (`attendance:override_pickup`,
 * `attendance:approve_emergency_pickup`) are never implicitly granted.
 */
export async function inspectAdminPermissionsImpactReport(): Promise<AdminPermissionsImpactReport> {
  const [profiles, allUsers, activeRoles] = await Promise.all([
    db.select().from(adminProfiles),
    db.select().from(users),
    db.select().from(userRoles).where(eq(userRoles.isActive, true)),
  ]);

  const userMap = new Map(allUsers.map((u) => [u.id, u]));
  const roleMap = new Map<string, AdminRole>();
  for (const r of activeRoles) {
    if (r.role === "SUPER_ADMIN") {
      roleMap.set(r.userId, "SUPER_ADMIN");
    } else if (r.role === "ADMIN" && !roleMap.has(r.userId)) {
      roleMap.set(r.userId, "ADMIN");
    }
  }

  const accounts: AdminPermissionImpactAccount[] = [];
  let legacyExpandedAccountsCount = 0;
  let sensitiveOverrideAccountsCount = 0;
  let sensitiveSecondApproverAccountsCount = 0;

  for (const profile of profiles) {
    const user = userMap.get(profile.userId);
    if (!user) continue;

    const resolvedRole: AdminRole =
      roleMap.get(user.id) ??
      (user.role === "SUPER_ADMIN" ? "SUPER_ADMIN" : "ADMIN");

    const resolution = evaluateAdminPermissionResolution(
      resolvedRole,
      profile.permissions ?? []
    );

    if (resolution.reliesOnLegacyExpansion) {
      legacyExpandedAccountsCount += 1;
    }
    if (
      resolution.holdsSensitiveChildReleasePermissions.includes(
        "attendance:override_pickup"
      )
    ) {
      sensitiveOverrideAccountsCount += 1;
    }
    if (
      resolution.holdsSensitiveChildReleasePermissions.includes(
        "attendance:approve_emergency_pickup"
      )
    ) {
      sensitiveSecondApproverAccountsCount += 1;
    }

    accounts.push({
      userId: user.id,
      email: user.email,
      role: resolvedRole,
      status: user.status,
      isApproved: profile.isApproved,
      explicitPermissionsCount: resolution.explicitPermissions.length,
      effectivePermissionsCount: resolution.effectivePermissions.length,
      reliesOnLegacyExpansion: resolution.reliesOnLegacyExpansion,
      legacyExpandedPermissions: resolution.legacyExpandedPermissions,
      holdsSensitiveChildReleasePermissions:
        resolution.holdsSensitiveChildReleasePermissions,
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    readOnly: true,
    totalAdminProfiles: accounts.length,
    legacyExpandedAccountsCount,
    sensitiveOverrideAccountsCount,
    sensitiveSecondApproverAccountsCount,
    sensitiveChildReleasePermissions: SENSITIVE_CHILD_RELEASE_PERMISSIONS,
    legacyCompatibilityGrantedPermissions:
      LEGACY_COMPATIBILITY_GRANTED_PERMISSIONS,
    accounts,
    transitionGuidance: [
      "Sensitive child-release permissions ('attendance:override_pickup' and 'attendance:approve_emergency_pickup') are never granted implicitly by legacy expansion or standard admin defaults.",
      "Existing pre-Phase-2 full-domain operational profiles retain non-sensitive operational read/manage access without disruption.",
      "To retire legacy operational expansion for an account, explicitly persist its listed legacyExpandedPermissions on admin_profiles.permissions via Super Admin user management.",
      "Assign 'attendance:override_pickup' to frontline safeguarding leads who initiate emergency pickup requests, and 'attendance:approve_emergency_pickup' to independent second-person approvers.",
    ],
  };
}
