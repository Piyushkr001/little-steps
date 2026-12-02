import crypto from "node:crypto";
import { and, eq, lt, sql } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import {
  bookingOperationIdempotency,
  providers,
  users,
} from "../../config/schema";
import { AdminAuthError } from "./admin-auth.service";

export type BookingIdempotentOperation =
  | "CREATE_BOOKING"
  | "CONFIRM_BOOKING"
  | "REJECT_BOOKING"
  | "CANCEL_BOOKING"
  | "RESCHEDULE_BOOKING"
  | "CHECK_IN"
  | "CHECK_OUT"
  | "ATTENDANCE_CORRECTION";

export type BookingActorScope = "ADMIN" | "PARENT" | "PROVIDER";

/**
 * Resolves the authenticated `users.id` actor separately from any provider
 * organization context (`providers.id`). Prevents passing a `providers.id` UUID
 * into `booking_operation_idempotency.actor_id` (which references `users.id`).
 */
export function resolveAuthenticatedActorIdentity(params: {
  authenticatedUserId: string;
  actingParentId?: string | null;
  actingProviderId?: string | null;
}): {
  actorUserId: string;
  actorScope: BookingActorScope;
  providerId: string | null;
} {
  if (params.actingParentId) {
    return {
      actorUserId: params.actingParentId,
      actorScope: "PARENT",
      providerId: null,
    };
  }
  if (params.actingProviderId) {
    return {
      actorUserId: params.authenticatedUserId,
      actorScope: "PROVIDER",
      providerId: params.actingProviderId,
    };
  }
  return {
    actorUserId: params.authenticatedUserId,
    actorScope: "ADMIN",
    providerId: null,
  };
}

const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;

function canonicalizeValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort();
    const result: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      const normalized = canonicalizeValue(record[key]);
      if (normalized !== undefined) {
        result[key] = normalized;
      }
    }
    return result;
  }
  if (typeof value === "string") {
    return value.trim();
  }
  return value;
}

/**
 * Computes a deterministic SHA-256 hex fingerprint binding an idempotency key to:
 * - Authenticated actor (`actorId`, `actorScope`)
 * - Operation type (`operation`)
 * - Target resource (`targetResourceId`)
 * - Normalized request parameters (`payload`)
 */
export function computeBookingOperationFingerprint(params: {
  actorId: string;
  actorScope?: BookingActorScope;
  providerId?: string | null;
  centerId?: string | null;
  operation: BookingIdempotentOperation;
  targetResourceId: string | null;
  payload: Record<string, unknown>;
}): string {
  const canonicalPayload = canonicalizeValue({
    actorId: params.actorId,
    actorScope: params.actorScope ?? "ADMIN",
    providerId: params.providerId ?? null,
    centerId: params.centerId ?? null,
    operation: params.operation,
    targetResourceId: params.targetResourceId ?? null,
    payload: params.payload,
  });

  return crypto
    .createHash("sha256")
    .update(JSON.stringify(canonicalPayload))
    .digest("hex");
}

/**
 * Formats an actor-scoped key for legacy `bookings.idempotency_key` and
 * `attendance_events.idempotency_key` columns (max 128 chars) so two distinct
 * actors supplying the same raw `Idempotency-Key` header never collide or leak
 * records across actors while preserving compatibility with existing column indexes.
 */
export function formatActorScopedColumnKey(
  actorId: string,
  rawIdempotencyKey?: string | null
): string | null {
  const trimmed = rawIdempotencyKey?.trim();
  if (!trimmed) return null;
  const keyDigest = crypto
    .createHash("sha256")
    .update(trimmed)
    .digest("hex")
    .slice(0, 48);
  return `${actorId}:${keyDigest}`;
}

function deriveIdempotencyAdvisoryLockPair(
  actorId: string,
  idempotencyKey: string
): [number, number] {
  const digest = crypto
    .createHash("sha256")
    .update(`little-steps:booking-op-idemp:${actorId}:${idempotencyKey}`)
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}

/**
 * Acquires a deterministic transaction-scoped PostgreSQL advisory lock for `(actorId, idempotencyKey)`.
 * MUST be acquired at the start of a transaction BEFORE `acquireCenterCapacityLocks` to preserve
 * global lock ordering (`Idempotency Lock -> Centre Capacity Lock -> Booking Row Lock`).
 */
export async function acquireIdempotencyAdvisoryLock(
  tx: DbClientOrTx,
  actorId: string,
  rawIdempotencyKey?: string | null
): Promise<string | null> {
  const trimmed = rawIdempotencyKey?.trim();
  if (!trimmed) return null;

  const [k1, k2] = deriveIdempotencyAdvisoryLockPair(actorId, trimmed);
  if (typeof tx.execute === "function") {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${k1}, ${k2})`);
  }
  return trimmed;
}

export interface IdempotencyCheckResult {
  key: string | null;
  fingerprint: string | null;
  replay: boolean;
  existingRecord: typeof bookingOperationIdempotency.$inferSelect | null;
}

/**
 * Checks `(actorId, idempotencyKey)` inside an active transaction after acquiring
 * the transaction-scoped PostgreSQL advisory lock:
 * - Same actor + same key + same operation + same target + identical fingerprint -> `replay: true`
 * - Same actor + same key + different operation/target/payload -> throws HTTP 409 `IDEMPOTENCY_KEY_CONFLICT`
 * - Different actor + same key -> isolated by `actorId` (never sees or replays another actor's record)
 */
export async function checkScopedIdempotencyInsideTx(
  tx: DbClientOrTx,
  params: {
    actorId: string;
    actorScope?: BookingActorScope;
    providerId?: string | null;
    centerId?: string | null;
    operation: BookingIdempotentOperation;
    targetResourceId: string | null;
    idempotencyKey?: string | null;
    payload: Record<string, unknown>;
    now?: Date;
  }
): Promise<IdempotencyCheckResult> {
  const key = await acquireIdempotencyAdvisoryLock(
    tx,
    params.actorId,
    params.idempotencyKey
  );
  if (!key) {
    return {
      key: null,
      fingerprint: null,
      replay: false,
      existingRecord: null,
    };
  }

  // Prevent a `providers.id` organization UUID from ever being passed as `actorId`
  // (`booking_operation_idempotency.actor_id` references `users.id`).
  const [actorUserRows, mistakenProviderRows] = await Promise.all([
    tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, params.actorId))
      .limit(1),
    tx
      .select({ id: providers.id })
      .from(providers)
      .where(eq(providers.id, params.actorId))
      .limit(1),
  ]);

  if (actorUserRows.length === 0 && mistakenProviderRows.length > 0) {
    throw new AdminAuthError(
      "INVALID_IDEMPOTENCY_ACTOR",
      "Idempotency actorId must be an authenticated users.id, never a provider organization ID.",
      400
    );
  }

  const now = params.now ?? new Date();
  const fingerprint = computeBookingOperationFingerprint({
    actorId: params.actorId,
    actorScope: params.actorScope ?? "ADMIN",
    providerId: params.providerId ?? null,
    centerId: params.centerId ?? null,
    operation: params.operation,
    targetResourceId: params.targetResourceId,
    payload: params.payload,
  });

  const [existing] = await tx
    .select()
    .from(bookingOperationIdempotency)
    .where(
      and(
        eq(bookingOperationIdempotency.actorId, params.actorId),
        eq(bookingOperationIdempotency.idempotencyKey, key)
      )
    )
    .limit(1);

  if (!existing) {
    return {
      key,
      fingerprint,
      replay: false,
      existingRecord: null,
    };
  }

  // If the previous record has expired, purge it inside tx so the key can be reused cleanly after retention TTL
  if (existing.expiresAt.getTime() <= now.getTime()) {
    await tx
      .delete(bookingOperationIdempotency)
      .where(eq(bookingOperationIdempotency.id, existing.id));
    return {
      key,
      fingerprint,
      replay: false,
      existingRecord: null,
    };
  }

  if (existing.operation !== params.operation) {
    throw new AdminAuthError(
      "IDEMPOTENCY_KEY_CONFLICT",
      `Idempotency key "${key}" was already used by this actor for operation ${existing.operation} and cannot be reused for ${params.operation}.`,
      409
    );
  }

  const normalizedTarget = params.targetResourceId ?? null;
  if ((existing.targetResourceId ?? null) !== normalizedTarget) {
    throw new AdminAuthError(
      "IDEMPOTENCY_KEY_CONFLICT",
      `Idempotency key "${key}" was already bound to a different target resource.`,
      409
    );
  }

  if (existing.requestFingerprint !== fingerprint) {
    throw new AdminAuthError(
      "IDEMPOTENCY_KEY_CONFLICT",
      `Idempotency key "${key}" was already used with different request parameters.`,
      409
    );
  }

  if (existing.status === "COMPLETED") {
    return {
      key,
      fingerprint,
      replay: true,
      existingRecord: existing,
    };
  }

  return {
    key,
    fingerprint,
    replay: false,
    existingRecord: null,
  };
}

/**
 * Records a successfully completed operation outcome inside the same PostgreSQL transaction (`tx`).
 * If the surrounding transaction rolls back for any reason, this record rolls back atomically too,
 * allowing subsequent retries with the same key to execute cleanly.
 */
export async function recordScopedIdempotencyCompletionInsideTx(
  tx: DbClientOrTx,
  params: {
    actorId: string;
    actorScope?: BookingActorScope;
    providerId?: string | null;
    centerId?: string | null;
    operation: BookingIdempotentOperation;
    targetResourceId: string | null;
    key: string | null;
    fingerprint: string | null;
    resultResourceId: string;
    responseStatusCode?: number;
    responseSnapshot?: Record<string, unknown>;
    ttlMs?: number;
    now?: Date;
  }
): Promise<void> {
  if (!params.key || !params.fingerprint) return;

  const now = params.now ?? new Date();
  const expiresAt = new Date(
    now.getTime() + (params.ttlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS)
  );

  await tx.insert(bookingOperationIdempotency).values({
    actorId: params.actorId,
    actorScope: params.actorScope ?? "ADMIN",
    providerId: params.providerId ?? null,
    centerId: params.centerId ?? null,
    operation: params.operation,
    targetResourceId: params.targetResourceId ?? null,
    idempotencyKey: params.key,
    requestFingerprint: params.fingerprint,
    status: "COMPLETED",
    resultResourceId: params.resultResourceId,
    responseStatusCode: params.responseStatusCode ?? 200,
    responseSnapshot: params.responseSnapshot ?? {},
    completedAt: now,
    expiresAt,
    createdAt: now,
    updatedAt: now,
  });
}

/**
 * Bounded maintenance cleanup for expired idempotency records (`expires_at <= now`).
 */
export async function cleanupExpiredIdempotencyRecords(
  now = new Date(),
  executor: DbClientOrTx = db
): Promise<number> {
  const expired = await executor
    .select({ id: bookingOperationIdempotency.id })
    .from(bookingOperationIdempotency)
    .where(lt(bookingOperationIdempotency.expiresAt, now))
    .limit(500);

  for (const row of expired) {
    await executor
      .delete(bookingOperationIdempotency)
      .where(eq(bookingOperationIdempotency.id, row.id));
  }
  return expired.length;
}
