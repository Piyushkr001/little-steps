import type {
  AccountStatus,
  AdminRole,
  AuthenticatedAdmin,
} from "../../lib/admin/types";
import type { AuthenticatedProvider } from "../../lib/provider/types";
import { AdminAuthError } from "../services/admin-auth.service";

/**
 * Explicit discriminated actor model separating Administrator and Provider
 * identities across all shared backend services.
 *
 * SECURITY INVARIANT:
 * Providers MUST NEVER be represented with `role: "ADMIN"` or granted any
 * administrative permissions (`permissions: readonly []`).
 */
export interface AdminOperationActor {
  actorType: "ADMIN";
  id: string;
  email: string;
  name: string;
  role: AdminRole;
  status: AccountStatus;
  department: string;
  title: string;
  permissions: string[];
  lastLoginAt: string | null;
  sessionId: string;
  csrfToken: string;
  sessionExpiresAt: string;
}

export interface ProviderOperationActor {
  actorType: "PROVIDER";
  id: string; // Authenticated users.id (ownerUserId)
  providerId: string; // Owning providers.id
  organizationName: string;
  email: string;
  name: string;
  role: "PROVIDER";
  status: AccountStatus;
  permissions: readonly [];
  lastLoginAt: string | null;
  sessionId: string;
  csrfToken: string;
  sessionExpiresAt: string;
}

export type OperationActor = AdminOperationActor | ProviderOperationActor;

/**
 * Backwards-compatible caller type accepted by shared operational services
 * (accepts either a newly discriminated `OperationActor` or an existing
 * `AuthenticatedAdmin` session from Admin Portal handlers/tests).
 */
export type OperationalCaller = OperationActor | AuthenticatedAdmin;

export function toAdminOperationActor(
  admin: AuthenticatedAdmin
): AdminOperationActor {
  return {
    actorType: "ADMIN",
    ...admin,
  };
}

export function toProviderOperationActor(
  provider: AuthenticatedProvider
): ProviderOperationActor {
  return {
    actorType: "PROVIDER",
    id: provider.userId,
    providerId: provider.providerId,
    organizationName: provider.organizationName,
    email: provider.email,
    name: provider.name,
    role: "PROVIDER",
    status: provider.status,
    permissions: [],
    lastLoginAt: provider.lastLoginAt,
    sessionId: provider.sessionId,
    csrfToken: provider.csrfToken,
    sessionExpiresAt: provider.sessionExpiresAt,
  };
}

export function isProviderActor(
  caller: OperationalCaller
): caller is ProviderOperationActor {
  return (
    ("actorType" in caller && caller.actorType === "PROVIDER") ||
    (caller as { role?: string }).role === "PROVIDER"
  );
}

export function isAdminActor(
  caller: OperationalCaller
): caller is AdminOperationActor | AuthenticatedAdmin {
  return !isProviderActor(caller) && (caller.role === "ADMIN" || caller.role === "SUPER_ADMIN");
}

/**
 * Asserts at runtime that a sensitive admin-only operation was invoked by a
 * genuine authenticated administrator (never a `PROVIDER` actor).
 */
export function assertAdminOperationActor(
  caller: OperationalCaller,
  message = "This operation requires an authenticated Little Steps administrator.",
  errorCode = "ADMIN_PRIVILEGE_REQUIRED"
): AuthenticatedAdmin {
  if (!isAdminActor(caller)) {
    throw new AdminAuthError(errorCode, message, 403);
  }
  return caller;
}

export function resolveOperationActorContext(
  caller: OperationalCaller,
  explicitActingProviderId?: string | null
): {
  actorType: "ADMIN" | "PROVIDER";
  actorRole: "ADMIN" | "SUPER_ADMIN" | "PROVIDER";
  userId: string;
  email: string;
  providerId: string | null;
  organizationName: string | null;
  auditFields: Record<string, unknown>;
} {
  if (isProviderActor(caller)) {
    if (
      explicitActingProviderId &&
      explicitActingProviderId !== caller.providerId
    ) {
      throw new AdminAuthError(
        "PROVIDER_IDENTITY_MISMATCH",
        "Acting provider context does not match authenticated provider identity.",
        403
      );
    }
    return {
      actorType: "PROVIDER",
      actorRole: "PROVIDER",
      userId: caller.id,
      email: caller.email,
      providerId: caller.providerId,
      organizationName: caller.organizationName,
      auditFields: {
        actorType: "PROVIDER",
        actorRole: "PROVIDER",
        providerId: caller.providerId,
        organizationName: caller.organizationName,
      },
    };
  }

  return {
    actorType: "ADMIN",
    actorRole: caller.role,
    userId: caller.id,
    email: caller.email,
    providerId: explicitActingProviderId ?? null,
    organizationName: null,
    auditFields: {
      actorType: "ADMIN",
      actorRole: caller.role,
      ...(explicitActingProviderId
        ? { actingProviderId: explicitActingProviderId }
        : {}),
    },
  };
}
