import crypto from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import { adminAuditLogs, platformSettings } from "../../config/schema";
import { sanitizeErrorForServerLog } from "../config/runtime-config";
import {
  recordAdminAuditLog,
  sanitizeAuditState,
  type RecordAdminAuditInput,
} from "./audit.service";

export const PENDING_SECURITY_AUDIT_QUEUE_KEY = "ops:pending_security_audit_queue";
const MAX_PENDING_SECURITY_AUDITS = 200;
const DEFAULT_MAX_AUDIT_RETRY_ATTEMPTS = 5;

export type SecurityAuditWriter = (
  input: RecordAdminAuditInput,
  executor?: DbClientOrTx
) => Promise<unknown>;

export interface PendingSecurityAuditEntry {
  dedupeKey: string;
  contextLabel: string;
  input: RecordAdminAuditInput;
  attempts: number;
  maxAttempts: number;
  firstFailedAt: string;
  lastFailedAt: string;
  lastError: string;
}

export interface SecurityAuditFlushResult {
  attempted: number;
  delivered: number;
  skippedDuplicates: number;
  remainingPending: number;
  droppedAfterMaxAttempts: number;
}

// Strictly bounded process-local fallback buffer used ONLY if PostgreSQL itself
// is unreachable when persisting to `platform_settings`. Never stores OTPs/secrets.
const memoryPendingAudits = new Map<string, PendingSecurityAuditEntry>();

export function resetPendingSecurityAuditsForTests(): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "SECURITY_VIOLATION: Resetting pending security audits is prohibited in production."
    );
  }
  memoryPendingAudits.clear();
}

function sanitizeAuditInputForQueue(
  input: RecordAdminAuditInput,
  dedupeKey: string
): RecordAdminAuditInput {
  const safeSummary = input.summary.replace(
    /postgres(?:ql)?:\/\/[^\s"']+/gi,
    "[REDACTED_DB_URI]"
  );
  const sanitizedPrev = sanitizeAuditState(input.previousState) ?? null;
  const sanitizedNext =
    sanitizeAuditState({
      ...(input.newState ?? {}),
      auditDedupeKey: dedupeKey,
    }) ?? { auditDedupeKey: dedupeKey };

  return {
    adminUserId: input.adminUserId ?? null,
    adminEmail: input.adminEmail,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId ?? null,
    summary: safeSummary,
    outcome: input.outcome,
    previousState: sanitizedPrev,
    newState: sanitizedNext,
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
  };
}

function enforceBoundedEntries(
  entries: PendingSecurityAuditEntry[]
): PendingSecurityAuditEntry[] {
  const byKey = new Map<string, PendingSecurityAuditEntry>();
  for (const item of entries) {
    if (!item?.dedupeKey || !item?.input?.action) continue;
    const prev = byKey.get(item.dedupeKey);
    if (!prev || item.attempts >= prev.attempts) {
      byKey.set(item.dedupeKey, item);
    }
  }
  const deduped = Array.from(byKey.values());
  if (deduped.length <= MAX_PENDING_SECURITY_AUDITS) {
    return deduped;
  }
  // Retain most recent bounded window
  return deduped.slice(deduped.length - MAX_PENDING_SECURITY_AUDITS);
}

function addToMemoryBuffer(entry: PendingSecurityAuditEntry): void {
  if (
    !memoryPendingAudits.has(entry.dedupeKey) &&
    memoryPendingAudits.size >= MAX_PENDING_SECURITY_AUDITS
  ) {
    const oldestKey = memoryPendingAudits.keys().next().value;
    if (oldestKey) memoryPendingAudits.delete(oldestKey);
  }
  memoryPendingAudits.set(entry.dedupeKey, entry);
}

async function readDurableQueue(
  executor: DbClientOrTx = db
): Promise<{ rowId: string | null; entries: PendingSecurityAuditEntry[] }> {
  const [row] = await executor
    .select()
    .from(platformSettings)
    .where(eq(platformSettings.settingKey, PENDING_SECURITY_AUDIT_QUEUE_KEY))
    .limit(1);

  if (!row) {
    return { rowId: null, entries: [] };
  }

  const raw = row.settingValue as { entries?: unknown } | null;
  const parsed = Array.isArray(raw?.entries)
    ? (raw.entries as PendingSecurityAuditEntry[])
    : [];
  return { rowId: row.id, entries: enforceBoundedEntries(parsed) };
}

async function writeDurableQueue(
  entries: PendingSecurityAuditEntry[],
  executor: DbClientOrTx = db,
  existingRowId?: string | null
): Promise<void> {
  const bounded = enforceBoundedEntries(entries);
  const now = new Date();
  const payload = {
    entries: bounded,
    updatedAt: now.toISOString(),
  };

  let rowId = existingRowId ?? null;
  if (!rowId) {
    const [existing] = await executor
      .select({ id: platformSettings.id })
      .from(platformSettings)
      .where(eq(platformSettings.settingKey, PENDING_SECURITY_AUDIT_QUEUE_KEY))
      .limit(1);
    rowId = existing?.id ?? null;
  }

  if (rowId) {
    await executor
      .update(platformSettings)
      .set({ settingValue: payload, updatedAt: now })
      .where(eq(platformSettings.id, rowId));
  } else if (bounded.length > 0) {
    await executor.insert(platformSettings).values({
      settingKey: PENDING_SECURITY_AUDIT_QUEUE_KEY,
      settingValue: payload,
      category: "SECURITY",
      description:
        "Bounded durable retry queue for security-critical authentication and authorization audit events",
      updatedAt: now,
    });
  }
}

async function enqueueDurableSecurityAudit(
  entry: PendingSecurityAuditEntry
): Promise<"database" | "memory"> {
  try {
    await db.transaction(async (tx) => {
      if (typeof tx.execute === "function") {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(20261212, 4301)`);
      }
      const { rowId, entries } = await readDurableQueue(tx);
      const merged = enforceBoundedEntries([...entries, entry]);
      await writeDurableQueue(merged, tx, rowId);
    });
    return "database";
  } catch (queueErr) {
    // Database unreachable — hold sanitized secret-free event in bounded memory buffer
    // without recursively generating another audit event.
    addToMemoryBuffer(entry);
    console.error("[SecurityAudit] Durable queue persistence failed; buffered in bounded memory", {
      dedupeKey: entry.dedupeKey,
      action: entry.input.action,
      error: sanitizeErrorForServerLog(queueErr),
    });
    return "memory";
  }
}

async function auditDedupeKeyAlreadyPersisted(
  entry: PendingSecurityAuditEntry
): Promise<boolean> {
  const conditions = [eq(adminAuditLogs.action, entry.input.action)];
  if (entry.input.entityId) {
    conditions.push(eq(adminAuditLogs.entityId, entry.input.entityId));
  } else {
    conditions.push(isNull(adminAuditLogs.entityId));
  }

  const recentMatches = await db
    .select({
      id: adminAuditLogs.id,
      newState: adminAuditLogs.newState,
    })
    .from(adminAuditLogs)
    .where(and(...conditions))
    .orderBy(desc(adminAuditLogs.createdAt))
    .limit(50);

  return recentMatches.some((row) => {
    const state = row.newState as Record<string, unknown> | null;
    return state?.auditDedupeKey === entry.dedupeKey;
  });
}

/**
 * Records a security-critical audit event with bounded durable retry.
 *
 * Guarantees:
 * - Sanitizes all state upfront (zero plaintext OTPs, session tokens, or secrets).
 * - Never throws back to callers (so already-delivered OTP emails are never misreported
 *   as failed or resent, and committed OTP lockouts are never rolled back).
 * - Deduplicates via deterministic `auditDedupeKey` so retries never create duplicate logs.
 * - Never recursively creates failed audit records.
 */
export async function recordSecurityCriticalAuditWithRetry(params: {
  input: RecordAdminAuditInput;
  contextLabel: string;
  dedupeKey?: string;
  logger?: SecurityAuditWriter;
  executor?: DbClientOrTx;
}): Promise<{
  delivered: boolean;
  queuedForRetry: boolean;
  queueBackend: "none" | "database" | "memory";
  dedupeKey: string;
}> {
  const dedupeKey = params.dedupeKey?.trim() || `audit-${crypto.randomUUID()}`;
  const sanitizedInput = sanitizeAuditInputForQueue(params.input, dedupeKey);
  const writer: SecurityAuditWriter = params.logger ?? recordAdminAuditLog;

  try {
    await writer(sanitizedInput, params.executor);
    return {
      delivered: true,
      queuedForRetry: false,
      queueBackend: "none",
      dedupeKey,
    };
  } catch (err) {
    const safeError = sanitizeErrorForServerLog(err).slice(0, 200);
    console.error("[ProviderAuth] Noncritical audit write failed", {
      context: params.contextLabel,
      action: sanitizedInput.action,
      entityId: sanitizedInput.entityId ?? null,
      dedupeKey,
      error: safeError,
    });

    const nowIso = new Date().toISOString();
    const queueBackend = await enqueueDurableSecurityAudit({
      dedupeKey,
      contextLabel: params.contextLabel,
      input: sanitizedInput,
      attempts: 1,
      maxAttempts: DEFAULT_MAX_AUDIT_RETRY_ATTEMPTS,
      firstFailedAt: nowIso,
      lastFailedAt: nowIso,
      lastError: safeError,
    });

    return {
      delivered: false,
      queuedForRetry: true,
      queueBackend,
      dedupeKey,
    };
  }
}

/**
 * Drains pending security-critical audit events from both the bounded in-memory
 * recovery buffer and the durable PostgreSQL `platform_settings` queue.
 * Safe for concurrent invocation via advisory locking and `auditDedupeKey` checks.
 */
export async function flushPendingSecurityAudits(options?: {
  batchSize?: number;
  logger?: SecurityAuditWriter;
}): Promise<SecurityAuditFlushResult> {
  const batchSize = Math.min(200, Math.max(1, options?.batchSize ?? 50));
  const writer: SecurityAuditWriter = options?.logger ?? recordAdminAuditLog;

  let durableEntries: PendingSecurityAuditEntry[] = [];
  let durableRowId: string | null = null;
  try {
    const loaded = await readDurableQueue(db);
    durableRowId = loaded.rowId;
    durableEntries = loaded.entries;
  } catch (err) {
    console.error("[SecurityAudit] Unable to read durable security audit queue", {
      error: sanitizeErrorForServerLog(err),
    });
    return {
      attempted: 0,
      delivered: 0,
      skippedDuplicates: 0,
      remainingPending: memoryPendingAudits.size,
      droppedAfterMaxAttempts: 0,
    };
  }

  const combined = enforceBoundedEntries([
    ...durableEntries,
    ...Array.from(memoryPendingAudits.values()),
  ]);

  if (combined.length === 0) {
    return {
      attempted: 0,
      delivered: 0,
      skippedDuplicates: 0,
      remainingPending: 0,
      droppedAfterMaxAttempts: 0,
    };
  }

  const toProcess = combined.slice(0, batchSize);
  const untouched = combined.slice(batchSize);
  const retained: PendingSecurityAuditEntry[] = [];

  let attempted = 0;
  let delivered = 0;
  let skippedDuplicates = 0;
  let droppedAfterMaxAttempts = 0;

  for (const item of toProcess) {
    attempted++;
    try {
      const alreadyExists = await auditDedupeKeyAlreadyPersisted(item);
      if (alreadyExists) {
        skippedDuplicates++;
        memoryPendingAudits.delete(item.dedupeKey);
        continue;
      }

      await writer(item.input, db);
      delivered++;
      memoryPendingAudits.delete(item.dedupeKey);
    } catch (err) {
      const nextAttempts = item.attempts + 1;
      const safeError = sanitizeErrorForServerLog(err).slice(0, 200);
      if (nextAttempts >= item.maxAttempts) {
        droppedAfterMaxAttempts++;
        memoryPendingAudits.delete(item.dedupeKey);
        console.error(
          "[SecurityAudit] Dropped pending security audit after max retry attempts",
          {
            dedupeKey: item.dedupeKey,
            action: item.input.action,
            attempts: nextAttempts,
            error: safeError,
          }
        );
      } else {
        const updated: PendingSecurityAuditEntry = {
          ...item,
          attempts: nextAttempts,
          lastFailedAt: new Date().toISOString(),
          lastError: safeError,
        };
        retained.push(updated);
      }
    }
  }

  const nextQueue = enforceBoundedEntries([...retained, ...untouched]);
  try {
    await db.transaction(async (tx) => {
      if (typeof tx.execute === "function") {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(20261212, 4301)`);
      }
      await writeDurableQueue(nextQueue, tx, durableRowId);
    });
    // Clear memory buffer entries that are now safely persisted in DB
    for (const item of nextQueue) {
      memoryPendingAudits.delete(item.dedupeKey);
    }
  } catch (err) {
    // Keep retained items in bounded memory buffer for next recovery cycle
    for (const item of nextQueue) {
      addToMemoryBuffer(item);
    }
    console.error("[SecurityAudit] Failed to update durable queue after flush", {
      remaining: nextQueue.length,
      error: sanitizeErrorForServerLog(err),
    });
  }

  return {
    attempted,
    delivered,
    skippedDuplicates,
    remainingPending: nextQueue.length,
    droppedAfterMaxAttempts,
  };
}

export async function getPendingSecurityAuditCount(): Promise<number> {
  try {
    const { entries } = await readDurableQueue(db);
    return enforceBoundedEntries([
      ...entries,
      ...Array.from(memoryPendingAudits.values()),
    ]).length;
  } catch {
    return memoryPendingAudits.size;
  }
}
