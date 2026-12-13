import crypto from "node:crypto";
import { and, asc, eq, inArray, lt, lte, or, sql } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import {
  platformSettings,
  securityAuditOutbox,
  type SecurityAuditOutboxItem,
} from "../../config/schema";
import { sanitizeErrorForServerLog } from "../config/runtime-config";
import {
  recordAdminAuditLog,
  recordAdminAuditLogIdempotent,
  sanitizeAuditState,
  sanitizeAuditString,
  type AuditOutcome,
  type RecordAdminAuditInput,
} from "./audit.service";

/**
 * Legacy platform_settings key used prior to Phase 4.3.1.
 * Retained strictly for idempotent read-only reconciliation into `security_audit_outbox`.
 * New events are NEVER written to `platform_settings`.
 */
export const PENDING_SECURITY_AUDIT_QUEUE_KEY = "ops:pending_security_audit_queue";
export const LEGACY_SECURITY_AUDIT_QUEUE_KEY = PENDING_SECURITY_AUDIT_QUEUE_KEY;

const MAX_DEGRADED_MEMORY_BUFFER = 200;
const DEFAULT_MAX_AUDIT_RETRY_ATTEMPTS = 5;
const DEFAULT_AUDIT_LEASE_DURATION_MS = 60_000;
const DEFAULT_RETRY_BASE_DELAY_MS = 5_000;
const MAX_RETRY_BACKOFF_MS = 600_000;

export type SecurityAuditActorType = "ADMIN" | "PROVIDER" | "SYSTEM" | "ANONYMOUS";
export type SecurityAuditFailurePolicy = "degrade_memory" | "fail_closed";

export type SecurityAuditWriter = (
  input: RecordAdminAuditInput,
  executor?: DbClientOrTx
) => Promise<unknown>;

export class SecurityAuditDurabilityError extends Error {
  readonly code = "SECURITY_AUDIT_PERSISTENCE_UNAVAILABLE";
  readonly statusCode = 503;

  constructor(message = "Durable security audit persistence is currently unavailable.") {
    super(message);
    this.name = "SecurityAuditDurabilityError";
  }
}

export interface LegacyPendingSecurityAuditEntry {
  dedupeKey: string;
  contextLabel?: string;
  input: RecordAdminAuditInput;
  attempts?: number;
  maxAttempts?: number;
  firstFailedAt?: string;
  lastFailedAt?: string;
  lastError?: string;
}

interface DegradedMemoryAuditEntry {
  eventId: string;
  dedupeKey: string;
  actorType: SecurityAuditActorType;
  contextLabel: string;
  input: RecordAdminAuditInput;
  maxAttempts: number;
  lastError: string;
  bufferedAt: string;
}

export interface SecurityAuditFlushResult {
  workerId: string;
  reconciledLegacyCount: number;
  drainedMemoryCount: number;
  claimed: number;
  attempted: number;
  delivered: number;
  skippedDuplicates: number;
  retryScheduled: number;
  deadLettered: number;
  /** Backward-compatible count of events moved to terminal DEAD_LETTER status during this flush. */
  droppedAfterMaxAttempts: number;
  remainingPending: number;
}

export interface SecurityAuditOutboxMetrics {
  pendingCount: number;
  processingCount: number;
  retryScheduledCount: number;
  deliveredCount: number;
  deadLetterCount: number;
  inMemoryDegradedCount: number;
  oldestPendingAgeSeconds: number | null;
  lastSuccessfulFlushAt: string | null;
  lastFailedFlushAt: string | null;
}

export interface LegacyReconciliationResult {
  reconciled: number;
  skippedDuplicates: number;
  remainingLegacy: number;
}

// Strictly bounded NON-DURABLE process-local fallback buffer used ONLY when
// PostgreSQL itself is unreachable and failurePolicy === "degrade_memory".
// Never stores plaintext OTPs, session tokens, or credentials.
const memoryDegradedAudits = new Map<string, DegradedMemoryAuditEntry>();
let lastSuccessfulFlushIso: string | null = null;
let lastFailedFlushIso: string | null = null;

export function resetPendingSecurityAuditsForTests(): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "SECURITY_VIOLATION: Resetting pending security audits is prohibited in production."
    );
  }
  memoryDegradedAudits.clear();
  lastSuccessfulFlushIso = null;
  lastFailedFlushIso = null;
}

export function getDegradedMemoryAuditCountForTests(): number {
  return memoryDegradedAudits.size;
}

function inferActorType(input: RecordAdminAuditInput): SecurityAuditActorType {
  const newState = input.newState as Record<string, unknown> | null | undefined;
  const rawActor = String(
    newState?.actorType ?? newState?.actorRole ?? ""
  ).toUpperCase();
  if (rawActor === "ADMIN" || rawActor === "SUPER_ADMIN") return "ADMIN";
  if (rawActor === "PROVIDER") return "PROVIDER";
  if (rawActor === "ANONYMOUS") return "ANONYMOUS";

  const upperAction = input.action.toUpperCase();
  if (upperAction.startsWith("PROVIDER_")) return "PROVIDER";
  if (upperAction.startsWith("ADMIN_")) return "ADMIN";
  if (input.adminUserId) return "ADMIN";
  return "SYSTEM";
}

function normalizeOutcome(raw: unknown): AuditOutcome | undefined {
  if (raw === "SUCCESS" || raw === "FAILURE" || raw === "DENIED") {
    return raw;
  }
  return undefined;
}

function sanitizeAuditInputForOutbox(
  input: RecordAdminAuditInput,
  dedupeKey: string
): RecordAdminAuditInput {
  const safeSummary = sanitizeAuditString(input.summary, 1_500);
  const safeUserAgent =
    typeof input.userAgent === "string"
      ? sanitizeAuditString(input.userAgent, 500)
      : null;
  const sanitizedPrev = sanitizeAuditState(input.previousState) ?? null;
  const sanitizedNext =
    sanitizeAuditState({
      ...(input.newState ?? {}),
      auditDedupeKey: dedupeKey,
    }) ?? { auditDedupeKey: dedupeKey };

  return {
    adminUserId: input.adminUserId ?? null,
    adminEmail: sanitizeAuditString(input.adminEmail, 255),
    action: sanitizeAuditString(input.action, 120),
    entityType: sanitizeAuditString(input.entityType, 80),
    entityId: input.entityId ? sanitizeAuditString(input.entityId, 120) : null,
    summary: safeSummary,
    outcome: normalizeOutcome(input.outcome),
    previousState: sanitizedPrev,
    newState: sanitizedNext,
    ipAddress: input.ipAddress ? sanitizeAuditString(input.ipAddress, 64) : null,
    userAgent: safeUserAgent,
    eventDedupeKey: dedupeKey,
  };
}

function buildSafeOutboxPayload(
  sanitizedInput: RecordAdminAuditInput
): Record<string, unknown> {
  return {
    summary: sanitizedInput.summary,
    outcome: sanitizedInput.outcome ?? null,
    previousState: sanitizedInput.previousState ?? null,
    newState: sanitizedInput.newState ?? null,
    ipAddress: sanitizedInput.ipAddress ?? null,
    userAgent: sanitizedInput.userAgent ?? null,
  };
}

function reconstructAuditInputFromOutbox(
  row: SecurityAuditOutboxItem
): RecordAdminAuditInput {
  const payload = (row.safePayload ?? {}) as Record<string, unknown>;
  const summary =
    typeof payload.summary === "string" && payload.summary.trim().length > 0
      ? sanitizeAuditString(payload.summary, 1_500)
      : `Security audit event ${row.action}`;
  const previousState =
    payload.previousState &&
    typeof payload.previousState === "object" &&
    !Array.isArray(payload.previousState)
      ? (sanitizeAuditState(payload.previousState as Record<string, unknown>) ??
        null)
      : null;
  const rawNewState =
    payload.newState &&
    typeof payload.newState === "object" &&
    !Array.isArray(payload.newState)
      ? (payload.newState as Record<string, unknown>)
      : {};
  const newState =
    sanitizeAuditState({
      ...rawNewState,
      auditDedupeKey: row.dedupeKey,
      actorType: rawNewState.actorType ?? row.actorType,
    }) ?? {
      auditDedupeKey: row.dedupeKey,
      actorType: row.actorType,
    };

  return {
    adminUserId: row.actorUserId ?? null,
    adminEmail: row.actorEmail,
    action: row.action,
    entityType: row.entityType,
    entityId: row.entityId ?? null,
    summary,
    outcome: normalizeOutcome(payload.outcome),
    previousState,
    newState,
    ipAddress: typeof payload.ipAddress === "string" ? payload.ipAddress : null,
    userAgent: typeof payload.userAgent === "string" ? payload.userAgent : null,
    eventDedupeKey: row.dedupeKey,
  };
}

function addToDegradedMemoryBuffer(entry: DegradedMemoryAuditEntry): void {
  if (
    !memoryDegradedAudits.has(entry.dedupeKey) &&
    memoryDegradedAudits.size >= MAX_DEGRADED_MEMORY_BUFFER
  ) {
    const oldestKey = memoryDegradedAudits.keys().next().value;
    if (oldestKey) {
      memoryDegradedAudits.delete(oldestKey);
    }
  }
  memoryDegradedAudits.set(entry.dedupeKey, entry);
}

function isPgUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: string; cause?: { code?: string } })?.code ??
    (err as { cause?: { code?: string } })?.cause?.code;
  return code === "23505";
}

function computeBackoffDelayMs(
  attemptCount: number,
  baseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS
): number {
  if (baseDelayMs <= 0) return 0;
  const exp = Math.pow(2, Math.max(0, attemptCount - 1));
  return Math.min(MAX_RETRY_BACKOFF_MS, Math.round(baseDelayMs * exp));
}

/**
 * Inserts a strictly sanitized security-audit event into the dedicated
 * `security_audit_outbox` PostgreSQL table using `ON CONFLICT DO NOTHING`
 * so concurrent enqueues and flushes can NEVER overwrite or drop events.
 */
export async function enqueueSecurityAuditOutbox(params: {
  input: RecordAdminAuditInput;
  contextLabel?: string;
  eventId?: string;
  dedupeKey?: string;
  actorType?: SecurityAuditActorType;
  maxAttempts?: number;
  initialAttempts?: number;
  lastError?: string | null;
  nextAttemptAt?: Date;
  failurePolicy?: SecurityAuditFailurePolicy;
  executor?: DbClientOrTx;
}): Promise<{
  enqueued: boolean;
  duplicate: boolean;
  queueBackend: "database" | "memory";
  durable: boolean;
  eventId: string;
  dedupeKey: string;
  rowId: string | null;
}> {
  const eventId =
    params.eventId?.trim().slice(0, 120) || `sa-${crypto.randomUUID()}`;
  const dedupeKey = (
    params.dedupeKey?.trim() ||
    params.input.eventDedupeKey?.trim() ||
    eventId
  ).slice(0, 180);
  const contextLabel = (params.contextLabel?.trim() || "security_audit").slice(
    0,
    120
  );
  const maxAttempts = Math.min(
    20,
    Math.max(1, params.maxAttempts ?? DEFAULT_MAX_AUDIT_RETRY_ATTEMPTS)
  );
  const initialAttempts = Math.max(0, params.initialAttempts ?? 0);
  const sanitizedInput = sanitizeAuditInputForOutbox(params.input, dedupeKey);
  const actorType = params.actorType ?? inferActorType(sanitizedInput);
  const safePayload = buildSafeOutboxPayload(sanitizedInput);
  const safeLastError = params.lastError
    ? sanitizeAuditString(params.lastError, 400)
    : null;
  const now = new Date();
  const nextAttemptAt = params.nextAttemptAt ?? now;
  const executor = params.executor ?? db;

  try {
    const insertBuilder = executor.insert(securityAuditOutbox).values({
      eventId,
      dedupeKey,
      action: sanitizedInput.action,
      entityType: sanitizedInput.entityType,
      entityId: sanitizedInput.entityId ?? null,
      actorUserId: sanitizedInput.adminUserId ?? null,
      actorEmail: sanitizedInput.adminEmail,
      actorType,
      contextLabel,
      safePayload,
      status: "PENDING",
      attemptCount: initialAttempts,
      maxAttempts,
      nextAttemptAt,
      claimedByWorkerId: null,
      claimedAt: null,
      leaseExpiresAt: null,
      lastError: safeLastError,
      createdAt: now,
      updatedAt: now,
    }) as {
      onConflictDoNothing?: () => {
        returning: () => Promise<Array<{ id: string }>>;
      };
      returning: () => Promise<Array<{ id: string }>>;
    };

    let inserted: Array<{ id: string }>;
    if (typeof insertBuilder.onConflictDoNothing === "function") {
      inserted = await insertBuilder.onConflictDoNothing().returning();
    } else {
      try {
        inserted = await insertBuilder.returning();
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          inserted = [];
        } else {
          throw err;
        }
      }
    }

    if (inserted.length === 0) {
      return {
        enqueued: false,
        duplicate: true,
        queueBackend: "database",
        durable: true,
        eventId,
        dedupeKey,
        rowId: null,
      };
    }

    return {
      enqueued: true,
      duplicate: false,
      queueBackend: "database",
      durable: true,
      eventId,
      dedupeKey,
      rowId: inserted[0]!.id,
    };
  } catch (queueErr) {
    const safeErr = sanitizeErrorForServerLog(queueErr).slice(0, 250);
    if (params.failurePolicy === "fail_closed") {
      console.error(
        "[SecurityAudit][FAIL_CLOSED] Durable outbox enqueue failed; rejecting operation",
        {
          eventId,
          dedupeKey,
          action: sanitizedInput.action,
          error: safeErr,
        }
      );
      throw new SecurityAuditDurabilityError();
    }

    addToDegradedMemoryBuffer({
      eventId,
      dedupeKey,
      actorType,
      contextLabel,
      input: sanitizedInput,
      maxAttempts,
      lastError: safeErr,
      bufferedAt: now.toISOString(),
    });
    console.error(
      "[SecurityAudit][DEGRADED_MEMORY_BUFFER_NON_DURABLE] PostgreSQL outbox unavailable; held sanitized event in bounded process-local buffer (non-durable across restarts/instances)",
      {
        eventId,
        dedupeKey,
        action: sanitizedInput.action,
        degradedBufferSize: memoryDegradedAudits.size,
        error: safeErr,
      }
    );
    return {
      enqueued: true,
      duplicate: false,
      queueBackend: "memory",
      durable: false,
      eventId,
      dedupeKey,
      rowId: null,
    };
  }
}

/**
 * Records a security-critical audit event directly into `admin_audit_logs`,
 * falling back to the durable PostgreSQL `security_audit_outbox` if direct
 * persistence fails.
 *
 * Guarantees:
 * - Sanitizes all state upfront (zero plaintext OTPs, session tokens, or secrets).
 * - Deduplicates via database-enforced `event_dedupe_key` / `dedupe_key`.
 * - Under default `degrade_memory` policy, never throws back to callers (so an
 *   already-delivered OTP email is never misreported as SMTP failure or resent,
 *   and committed OTP attempt lockouts are never rolled back).
 * - Under `fail_closed` policy, throws `SecurityAuditDurabilityError` if neither
 *   direct persistence nor durable PostgreSQL outbox persistence succeeds.
 * - Never recursively generates secondary audit records on failure.
 */
export async function recordSecurityCriticalAuditWithRetry(params: {
  input: RecordAdminAuditInput;
  contextLabel: string;
  eventId?: string;
  dedupeKey?: string;
  actorType?: SecurityAuditActorType;
  maxAttempts?: number;
  failurePolicy?: SecurityAuditFailurePolicy;
  logger?: SecurityAuditWriter;
  executor?: DbClientOrTx;
}): Promise<{
  delivered: boolean;
  queuedForRetry: boolean;
  queueBackend: "none" | "database" | "memory";
  durable: boolean;
  eventId: string;
  dedupeKey: string;
}> {
  const eventId =
    params.eventId?.trim().slice(0, 120) || `sa-${crypto.randomUUID()}`;
  const dedupeKey = (
    params.dedupeKey?.trim() ||
    params.input.eventDedupeKey?.trim() ||
    `audit-${crypto.randomUUID()}`
  ).slice(0, 180);
  const sanitizedInput = sanitizeAuditInputForOutbox(params.input, dedupeKey);
  const writer: SecurityAuditWriter = params.logger ?? recordAdminAuditLog;

  try {
    await writer(sanitizedInput, params.executor);
    return {
      delivered: true,
      queuedForRetry: false,
      queueBackend: "none",
      durable: true,
      eventId,
      dedupeKey,
    };
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      return {
        delivered: true,
        queuedForRetry: false,
        queueBackend: "none",
        durable: true,
        eventId,
        dedupeKey,
      };
    }

    const safeError = sanitizeErrorForServerLog(err).slice(0, 200);
    console.error("[SecurityAudit] Direct audit write failed; routing to durable outbox", {
      context: params.contextLabel,
      action: sanitizedInput.action,
      entityId: sanitizedInput.entityId ?? null,
      eventId,
      dedupeKey,
      error: safeError,
    });

    const queued = await enqueueSecurityAuditOutbox({
      input: sanitizedInput,
      contextLabel: params.contextLabel,
      eventId,
      dedupeKey,
      actorType: params.actorType,
      maxAttempts: params.maxAttempts ?? DEFAULT_MAX_AUDIT_RETRY_ATTEMPTS,
      initialAttempts: 0,
      lastError: safeError,
      failurePolicy: params.failurePolicy ?? "degrade_memory",
    });

    return {
      delivered: false,
      queuedForRetry: true,
      queueBackend: queued.queueBackend,
      durable: queued.durable,
      eventId: queued.eventId,
      dedupeKey: queued.dedupeKey,
    };
  }
}

/**
 * Drains any events temporarily held in the non-durable process-local degraded
 * buffer into the durable PostgreSQL `security_audit_outbox`.
 */
async function drainDegradedMemoryBufferToOutbox(): Promise<number> {
  if (memoryDegradedAudits.size === 0) return 0;
  let drained = 0;
  const snapshot = Array.from(memoryDegradedAudits.entries());

  for (const [key, entry] of snapshot) {
    try {
      const res = await enqueueSecurityAuditOutbox({
        input: entry.input,
        contextLabel: entry.contextLabel,
        eventId: entry.eventId,
        dedupeKey: entry.dedupeKey,
        actorType: entry.actorType,
        maxAttempts: entry.maxAttempts,
        lastError: entry.lastError,
        failurePolicy: "fail_closed",
      });
      if (res.durable) {
        memoryDegradedAudits.delete(key);
        if (res.enqueued) {
          drained++;
        }
      }
    } catch {
      // PostgreSQL still unavailable; stop draining and keep remaining items buffered.
      break;
    }
  }
  return drained;
}

/**
 * Idempotently reconciles any pending legacy events stored in
 * `platform_settings` (`ops:pending_security_audit_queue`) into the dedicated
 * `security_audit_outbox` table.
 *
 * Guarantees:
 * - Preserves every valid legacy event (zero event loss).
 * - Uses `ON CONFLICT DO NOTHING` so repeated reconciliation never duplicates events.
 * - Sanitizes all payloads before inserting into `security_audit_outbox`.
 * - Does NOT drop the legacy row; clears only reconciled entries from its JSON array
 *   inside an advisory-locked transaction.
 */
export async function reconcileLegacySecurityAuditQueue(): Promise<LegacyReconciliationResult> {
  return db.transaction(async (tx) => {
    if (typeof tx.execute === "function") {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(20261212, 4302)`);
    }

    const [legacyRow] = await tx
      .select()
      .from(platformSettings)
      .where(eq(platformSettings.settingKey, LEGACY_SECURITY_AUDIT_QUEUE_KEY))
      .limit(1);

    if (!legacyRow) {
      return { reconciled: 0, skippedDuplicates: 0, remainingLegacy: 0 };
    }

    const raw = legacyRow.settingValue as { entries?: unknown } | null;
    const rawEntries = Array.isArray(raw?.entries)
      ? (raw.entries as LegacyPendingSecurityAuditEntry[])
      : [];

    if (rawEntries.length === 0) {
      return { reconciled: 0, skippedDuplicates: 0, remainingLegacy: 0 };
    }

    let reconciled = 0;
    let skippedDuplicates = 0;
    const unreconciled: LegacyPendingSecurityAuditEntry[] = [];

    for (const item of rawEntries) {
      if (!item?.dedupeKey || !item?.input?.action || !item?.input?.adminEmail) {
        continue;
      }
      const dedupeKey = String(item.dedupeKey).trim().slice(0, 180);
      if (!dedupeKey) continue;
      const eventId = `legacy-${crypto
        .createHash("sha256")
        .update(dedupeKey)
        .digest("hex")
        .slice(0, 40)}`;
      const maxAttempts = Math.min(
        20,
        Math.max(1, Number(item.maxAttempts) || DEFAULT_MAX_AUDIT_RETRY_ATTEMPTS)
      );
      const initialAttempts = Math.min(
        Math.max(0, maxAttempts - 1),
        Math.max(0, Number(item.attempts ?? 0) - 1)
      );

      try {
        const res = await enqueueSecurityAuditOutbox({
          input: item.input,
          contextLabel: item.contextLabel ?? "legacy_reconciliation",
          eventId,
          dedupeKey,
          maxAttempts,
          initialAttempts,
          lastError: item.lastError ?? null,
          failurePolicy: "fail_closed",
          executor: tx,
        });
        if (res.enqueued) {
          reconciled++;
        } else if (res.duplicate) {
          skippedDuplicates++;
        }
      } catch {
        unreconciled.push(item);
      }
    }

    const now = new Date();
    await tx
      .update(platformSettings)
      .set({
        settingValue: {
          entries: unreconciled,
          reconciledAt: now.toISOString(),
          migratedToTable: "security_audit_outbox",
        },
        updatedAt: now,
      })
      .where(eq(platformSettings.id, legacyRow.id));

    return {
      reconciled,
      skippedDuplicates,
      remainingLegacy: unreconciled.length,
    };
  });
}

/**
 * Atomically claims a bounded batch of eligible `security_audit_outbox` rows
 * using PostgreSQL `FOR UPDATE SKIP LOCKED` inside a transaction.
 *
 * Eligible rows:
 * - `PENDING` or `RETRY_SCHEDULED` where `nextAttemptAt <= now` and `attemptCount < maxAttempts`
 * - `PROCESSING` whose worker lease expired (`leaseExpiresAt <= now`) for crash recovery
 */
export async function claimSecurityAuditOutboxBatch(options?: {
  outboxIds?: string[];
  batchSize?: number;
  workerId?: string;
  leaseDurationMs?: number;
  now?: Date;
}): Promise<{
  workerId: string;
  claimedRows: SecurityAuditOutboxItem[];
}> {
  const now = options?.now ?? new Date();
  const workerId =
    options?.workerId?.trim() ||
    `audit-worker-${crypto.randomUUID().slice(0, 8)}`;
  const leaseDurationMs = Math.max(
    1_000,
    options?.leaseDurationMs ?? DEFAULT_AUDIT_LEASE_DURATION_MS
  );
  const batchSize = Math.min(200, Math.max(1, options?.batchSize ?? 50));
  const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);
  const targetIds = (options?.outboxIds ?? []).filter(Boolean);

  const claimedRows = await db.transaction(async (tx) => {
    const claimableCondition = or(
      and(
        inArray(securityAuditOutbox.status, ["PENDING", "RETRY_SCHEDULED"]),
        lte(securityAuditOutbox.nextAttemptAt, now),
        lt(securityAuditOutbox.attemptCount, securityAuditOutbox.maxAttempts)
      ),
      and(
        eq(securityAuditOutbox.status, "PROCESSING"),
        lte(securityAuditOutbox.leaseExpiresAt, now)
      )
    );

    const whereExpr =
      targetIds.length > 0
        ? and(inArray(securityAuditOutbox.id, targetIds), claimableCondition)
        : claimableCondition;

    const baseQuery = tx
      .select()
      .from(securityAuditOutbox)
      .where(whereExpr)
      .orderBy(asc(securityAuditOutbox.createdAt))
      .limit(batchSize) as {
      for?: (
        strength: "update",
        config?: { skipLocked?: boolean }
      ) => Promise<SecurityAuditOutboxItem[]>;
      then: PromiseLike<SecurityAuditOutboxItem[]>["then"];
    };

    const candidates =
      typeof baseQuery.for === "function"
        ? await baseQuery.for("update", { skipLocked: true })
        : await baseQuery;

    const claimed: SecurityAuditOutboxItem[] = [];
    for (const candidate of candidates) {
      if (claimed.length >= batchSize) break;

      const isExpiredLease =
        candidate.status === "PROCESSING" &&
        candidate.leaseExpiresAt !== null &&
        candidate.leaseExpiresAt.getTime() <= now.getTime();
      const isDuePending =
        (candidate.status === "PENDING" ||
          candidate.status === "RETRY_SCHEDULED") &&
        candidate.attemptCount < candidate.maxAttempts &&
        candidate.nextAttemptAt.getTime() <= now.getTime();

      if (!isDuePending && !isExpiredLease) {
        continue;
      }

      const [updated] = await tx
        .update(securityAuditOutbox)
        .set({
          status: "PROCESSING",
          claimedByWorkerId: workerId,
          claimedAt: now,
          leaseExpiresAt,
          updatedAt: now,
        })
        .where(
          and(
            eq(securityAuditOutbox.id, candidate.id),
            eq(securityAuditOutbox.status, candidate.status)
          )
        )
        .returning();

      if (updated) {
        claimed.push(updated);
      }
    }

    return claimed;
  });

  return { workerId, claimedRows };
}

/**
 * Processes pending and retryable security-audit outbox events with:
 * - Idempotent legacy JSON-queue reconciliation + degraded memory buffer drain.
 * - Concurrency-safe `FOR UPDATE SKIP LOCKED` claiming with worker leases.
 * - Atomic single-transaction `admin_audit_logs` insert + outbox `DELIVERED` transition.
 * - Database-enforced deduplication via `admin_audit_logs.event_dedupe_key`.
 * - Exponential retry backoff (`RETRY_SCHEDULED`) and retained `DEAD_LETTER` terminal state.
 */
export async function flushPendingSecurityAudits(options?: {
  batchSize?: number;
  workerId?: string;
  leaseDurationMs?: number;
  retryBaseDelayMs?: number;
  now?: Date;
  logger?: SecurityAuditWriter;
  /** Test-only hook invoked after a row is claimed and before its delivery transaction runs. */
  onAfterClaim?: (
    claimedRows: SecurityAuditOutboxItem[],
    workerId: string
  ) => Promise<void>;
  /** Test-only hook invoked inside the delivery transaction right after audit insert, before outbox completion. */
  onAfterAuditInsertBeforeComplete?: (
    row: SecurityAuditOutboxItem,
    tx: DbClientOrTx
  ) => Promise<void>;
}): Promise<SecurityAuditFlushResult> {
  const now = options?.now ?? new Date();
  const batchSize = Math.min(200, Math.max(1, options?.batchSize ?? 50));
  const retryBaseDelayMs =
    options?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const isProd = process.env.NODE_ENV === "production";

  let drainedMemoryCount = 0;
  let reconciledLegacyCount = 0;

  try {
    drainedMemoryCount = await drainDegradedMemoryBufferToOutbox();
  } catch (err) {
    lastFailedFlushIso = new Date().toISOString();
    console.error("[SecurityAudit] Failed draining degraded memory buffer", {
      error: sanitizeErrorForServerLog(err),
    });
  }

  try {
    const legacyRes = await reconcileLegacySecurityAuditQueue();
    reconciledLegacyCount = legacyRes.reconciled;
  } catch (err) {
    lastFailedFlushIso = new Date().toISOString();
    console.error("[SecurityAudit] Legacy queue reconciliation skipped due to DB error", {
      error: sanitizeErrorForServerLog(err),
    });
  }

  let workerId =
    options?.workerId?.trim() ||
    `audit-worker-${crypto.randomUUID().slice(0, 8)}`;
  let claimedRows: SecurityAuditOutboxItem[] = [];

  try {
    const claimRes = await claimSecurityAuditOutboxBatch({
      batchSize,
      workerId,
      leaseDurationMs: options?.leaseDurationMs,
      now,
    });
    workerId = claimRes.workerId;
    claimedRows = claimRes.claimedRows;
  } catch (err) {
    lastFailedFlushIso = new Date().toISOString();
    console.error("[SecurityAudit] Unable to claim security_audit_outbox batch", {
      error: sanitizeErrorForServerLog(err),
    });
    return {
      workerId,
      reconciledLegacyCount,
      drainedMemoryCount,
      claimed: 0,
      attempted: 0,
      delivered: 0,
      skippedDuplicates: 0,
      retryScheduled: 0,
      deadLettered: 0,
      droppedAfterMaxAttempts: 0,
      remainingPending: memoryDegradedAudits.size,
    };
  }

  if (!isProd && options?.onAfterClaim && claimedRows.length > 0) {
    await options.onAfterClaim(claimedRows, workerId);
  }

  let attempted = 0;
  let delivered = 0;
  let skippedDuplicates = 0;
  let retryScheduled = 0;
  let deadLettered = 0;

  for (const row of claimedRows) {
    attempted++;
    const reconstructedInput = reconstructAuditInputFromOutbox(row);

    try {
      const outcome = await db.transaction(async (tx) => {
        let wasInserted = true;
        if (options?.logger) {
          await options.logger(reconstructedInput, tx);
        } else {
          const insertRes = await recordAdminAuditLogIdempotent(
            reconstructedInput,
            tx
          );
          wasInserted = insertRes.inserted;
        }

        if (!isProd && options?.onAfterAuditInsertBeforeComplete) {
          await options.onAfterAuditInsertBeforeComplete(row, tx);
        }

        const deliveryTime = options?.now ?? new Date();
        const updated = await tx
          .update(securityAuditOutbox)
          .set({
            status: "DELIVERED",
            deliveredAt: deliveryTime,
            attemptCount: row.attemptCount + 1,
            claimedByWorkerId: null,
            claimedAt: null,
            leaseExpiresAt: null,
            lastError: null,
            updatedAt: deliveryTime,
          })
          .where(
            and(
              eq(securityAuditOutbox.id, row.id),
              eq(securityAuditOutbox.claimedByWorkerId, workerId)
            )
          )
          .returning({ id: securityAuditOutbox.id });

        if (updated.length === 0) {
          throw new Error("AUDIT_OUTBOX_LEASE_LOST");
        }

        return wasInserted ? "delivered" : "duplicate";
      });

      if (outcome === "delivered") {
        delivered++;
      } else {
        skippedDuplicates++;
      }
    } catch (err) {
      const safeError = sanitizeAuditString(
        sanitizeErrorForServerLog(err),
        400
      );
      if (safeError.includes("AUDIT_OUTBOX_LEASE_LOST")) {
        continue;
      }

      const nextAttemptCount = row.attemptCount + 1;
      const isDeadLetter = nextAttemptCount >= row.maxAttempts;
      const failTime = options?.now ?? new Date();
      const backoffMs = computeBackoffDelayMs(
        nextAttemptCount,
        retryBaseDelayMs
      );
      const nextAttemptAt = isDeadLetter
        ? failTime
        : new Date(failTime.getTime() + backoffMs);

      try {
        await db
          .update(securityAuditOutbox)
          .set({
            status: isDeadLetter ? "DEAD_LETTER" : "RETRY_SCHEDULED",
            attemptCount: nextAttemptCount,
            nextAttemptAt,
            claimedByWorkerId: null,
            claimedAt: null,
            leaseExpiresAt: null,
            lastError: safeError,
            alertedAt: isDeadLetter ? failTime : row.alertedAt,
            updatedAt: failTime,
          })
          .where(
            and(
              eq(securityAuditOutbox.id, row.id),
              eq(securityAuditOutbox.claimedByWorkerId, workerId)
            )
          );
      } catch (updateErr) {
        console.error(
          "[SecurityAudit] Failed updating outbox failure state; lease will recover",
          {
            eventId: row.eventId,
            dedupeKey: row.dedupeKey,
            error: sanitizeErrorForServerLog(updateErr),
          }
        );
      }

      if (isDeadLetter) {
        deadLettered++;
        console.error(
          "[SecurityAudit][DEAD_LETTER_ALERT] Security audit event exhausted max retries and was retained in DEAD_LETTER status for investigation",
          {
            eventId: row.eventId,
            dedupeKey: row.dedupeKey,
            action: row.action,
            entityType: row.entityType,
            actorType: row.actorType,
            attemptCount: nextAttemptCount,
            maxAttempts: row.maxAttempts,
            lastError: safeError,
          }
        );
      } else {
        retryScheduled++;
      }
    }
  }

  const finishIso = new Date().toISOString();
  if (retryScheduled === 0 && deadLettered === 0) {
    lastSuccessfulFlushIso = finishIso;
  } else {
    lastFailedFlushIso = finishIso;
    if (delivered > 0 || skippedDuplicates > 0) {
      lastSuccessfulFlushIso = finishIso;
    }
  }

  const remainingPending = await getPendingSecurityAuditCount();

  return {
    workerId,
    reconciledLegacyCount,
    drainedMemoryCount,
    claimed: claimedRows.length,
    attempted,
    delivered,
    skippedDuplicates,
    retryScheduled,
    deadLettered,
    droppedAfterMaxAttempts: deadLettered,
    remainingPending,
  };
}

/**
 * Returns sanitized, high-level operational metrics for the security-audit outbox
 * using bounded SQL aggregation (status counts + single oldest-pending row lookup).
 * Never exposes raw payloads, actor emails, IP addresses, or secrets.
 */
export async function getSecurityAuditOutboxMetrics(
  now: Date = new Date(),
  persistedTimestamps?: {
    lastSuccessfulFlushAt?: string | null;
    lastFailedFlushAt?: string | null;
  }
): Promise<SecurityAuditOutboxMetrics> {
  const effectiveLastSuccess =
    lastSuccessfulFlushIso ?? persistedTimestamps?.lastSuccessfulFlushAt ?? null;
  const effectiveLastFailure =
    lastFailedFlushIso ?? persistedTimestamps?.lastFailedFlushAt ?? null;

  try {
    const [groupedCounts, oldestPendingRows] = await Promise.all([
      db
        .select({
          status: securityAuditOutbox.status,
          count: sql<number>`count(*)::int`,
        })
        .from(securityAuditOutbox)
        .groupBy(securityAuditOutbox.status),
      db
        .select({
          createdAt: securityAuditOutbox.createdAt,
        })
        .from(securityAuditOutbox)
        .where(
          inArray(securityAuditOutbox.status, [
            "PENDING",
            "RETRY_SCHEDULED",
            "PROCESSING",
          ])
        )
        .orderBy(asc(securityAuditOutbox.createdAt))
        .limit(1),
    ]);

    let pendingCount = 0;
    let processingCount = 0;
    let retryScheduledCount = 0;
    let deliveredCount = 0;
    let deadLetterCount = 0;

    for (const row of groupedCounts) {
      const cnt = Number(row.count) || 0;
      if (row.status === "PENDING") {
        pendingCount = cnt;
      } else if (row.status === "PROCESSING") {
        processingCount = cnt;
      } else if (row.status === "RETRY_SCHEDULED") {
        retryScheduledCount = cnt;
      } else if (row.status === "DELIVERED") {
        deliveredCount = cnt;
      } else if (row.status === "DEAD_LETTER") {
        deadLetterCount = cnt;
      }
    }

    const oldestPendingMs = oldestPendingRows[0]?.createdAt
      ? new Date(oldestPendingRows[0].createdAt).getTime()
      : null;

    const oldestPendingAgeSeconds =
      oldestPendingMs !== null && Number.isFinite(oldestPendingMs)
        ? Math.max(0, Math.floor((now.getTime() - oldestPendingMs) / 1000))
        : null;

    return {
      pendingCount,
      processingCount,
      retryScheduledCount,
      deliveredCount,
      deadLetterCount,
      inMemoryDegradedCount: memoryDegradedAudits.size,
      oldestPendingAgeSeconds,
      lastSuccessfulFlushAt: effectiveLastSuccess,
      lastFailedFlushAt: effectiveLastFailure,
    };
  } catch {
    return {
      pendingCount: 0,
      processingCount: 0,
      retryScheduledCount: 0,
      deliveredCount: 0,
      deadLetterCount: 0,
      inMemoryDegradedCount: memoryDegradedAudits.size,
      oldestPendingAgeSeconds: null,
      lastSuccessfulFlushAt: effectiveLastSuccess,
      lastFailedFlushAt: effectiveLastFailure,
    };
  }
}

export async function getPendingSecurityAuditCount(): Promise<number> {
  const metrics = await getSecurityAuditOutboxMetrics();
  return (
    metrics.pendingCount +
    metrics.processingCount +
    metrics.retryScheduledCount +
    metrics.inMemoryDegradedCount
  );
}
