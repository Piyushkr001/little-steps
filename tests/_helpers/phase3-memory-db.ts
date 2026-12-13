import crypto from "node:crypto";
import { PgDialect } from "drizzle-orm/pg-core";
import type { AppDatabase } from "../../config/db";
import {
  adminAuditLogs,
  adminOtpChallenges,
  adminProfiles,
  adminSessions,
  attendanceEvents,
  authorizedPickups,
  bookingAllocations,
  bookingNotificationOutbox,
  bookingOperationIdempotency,
  bookings,
  bookingStatusHistory,
  capacityRules,
  caregiverAssignments,
  caregivers,
  caregiverShifts,
  centerAvailabilityExceptions,
  centerAvailabilityRules,
  centerBookingPolicies,
  centers,
  children,
  disputes,
  emergencyPickupApprovalRequests,
  guardianVerificationOutbox,
  notifications,
  platformSettings,
  providerOtpChallenges,
  providers,
  providerSessions,
  providerVerifications,
  securityAuditOutbox,
  userRoles,
  users,
  verificationDocuments,
  verificationReviewHistory,
} from "../../config/schema";
import type { AuthenticatedAdmin } from "../../lib/admin/types";
import { ALL_ADMIN_PERMISSIONS } from "../../server/security/permissions";

type Row = Record<string, unknown>;
const pgDialect = new PgDialect();

function buildColMap(table: object): Map<string, string> {
  const map = new Map<string, string>();
  for (const [jsKey, val] of Object.entries(table)) {
    if (
      val &&
      typeof val === "object" &&
      "name" in val &&
      typeof (val as { name?: unknown }).name === "string"
    ) {
      map.set((val as { name: string }).name, jsKey);
    }
  }
  return map;
}

function stripOuterParens(input: string): string {
  let s = input.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    let depth = 0;
    let wraps = true;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "(") depth++;
      else if (s[i] === ")") depth--;
      if (depth === 0 && i < s.length - 1) {
        wraps = false;
        break;
      }
    }
    if (!wraps) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function splitTopLevel(input: string, kw: "and" | "or"): string[] {
  const parts: string[] = [];
  let depth = 0;
  let last = 0;
  const lower = input.toLowerCase();
  const tok = ` ${kw} `;
  for (let i = 0; i < input.length; i++) {
    if (input[i] === "(") depth++;
    else if (input[i] === ")") depth--;
    else if (depth === 0 && lower.startsWith(tok, i)) {
      parts.push(input.slice(last, i).trim());
      i += tok.length - 1;
      last = i + 1;
    }
  }
  parts.push(input.slice(last).trim());
  return parts;
}

function toNum(v: unknown): number {
  if (v instanceof Date) return v.getTime();
  if (typeof v === "string" && !Number.isNaN(Date.parse(v))) return Date.parse(v);
  return Number(v);
}

function evalClause(
  raw: string,
  row: Row,
  colMap: Map<string, string>,
  params: unknown[]
): boolean {
  const expr = stripOuterParens(raw);
  if (!expr) return true;

  const orParts = splitTopLevel(expr, "or");
  if (orParts.length > 1) return orParts.some((p) => evalClause(p, row, colMap, params));

  const andParts = splitTopLevel(expr, "and");
  if (andParts.length > 1) return andParts.every((p) => evalClause(p, row, colMap, params));

  const isNullM = expr.match(/^"[^"]+"\."([^"]+)"\s+is\s+null$/i);
  if (isNullM) {
    const k = colMap.get(isNullM[1]!) ?? isNullM[1]!;
    return row[k] === null || row[k] === undefined;
  }
  const isNotNullM = expr.match(/^"[^"]+"\."([^"]+)"\s+is\s+not\s+null$/i);
  if (isNotNullM) {
    const k = colMap.get(isNotNullM[1]!) ?? isNotNullM[1]!;
    return row[k] !== null && row[k] !== undefined;
  }
  const eqBoolM = expr.match(/^"[^"]+"\."([^"]+)"\s*=\s*(true|false)$/i);
  if (eqBoolM) {
    const k = colMap.get(eqBoolM[1]!) ?? eqBoolM[1]!;
    return row[k] === (eqBoolM[2]!.toLowerCase() === "true");
  }
  const eqLitM = expr.match(/^"[^"]+"\."([^"]+)"\s*=\s*'([^']*)'$/i);
  if (eqLitM) {
    const k = colMap.get(eqLitM[1]!) ?? eqLitM[1]!;
    return row[k] === eqLitM[2]!;
  }
  const eqM = expr.match(/^"[^"]+"\."([^"]+)"\s*=\s*\$(\d+)$/i);
  if (eqM) {
    const k = colMap.get(eqM[1]!) ?? eqM[1]!;
    return row[k] === params[Number(eqM[2]) - 1];
  }
  const neM = expr.match(/^"[^"]+"\."([^"]+)"\s*(?:<>|!=)\s*\$(\d+)$/i);
  if (neM) {
    const k = colMap.get(neM[1]!) ?? neM[1]!;
    return row[k] !== params[Number(neM[2]) - 1];
  }
  const gteM = expr.match(/^"[^"]+"\."([^"]+)"\s*>=\s*\$(\d+)$/i);
  if (gteM) {
    const k = colMap.get(gteM[1]!) ?? gteM[1]!;
    if (row[k] === null || row[k] === undefined) return false;
    return toNum(row[k]) >= toNum(params[Number(gteM[2]) - 1]);
  }
  const lteM = expr.match(/^"[^"]+"\."([^"]+)"\s*<=\s*\$(\d+)$/i);
  if (lteM) {
    const k = colMap.get(lteM[1]!) ?? lteM[1]!;
    if (row[k] === null || row[k] === undefined) return false;
    return toNum(row[k]) <= toNum(params[Number(lteM[2]) - 1]);
  }
  const gtM = expr.match(/^"[^"]+"\."([^"]+)"\s*>\s*\$(\d+)$/i);
  if (gtM) {
    const k = colMap.get(gtM[1]!) ?? gtM[1]!;
    if (row[k] === null || row[k] === undefined) return false;
    return toNum(row[k]) > toNum(params[Number(gtM[2]) - 1]);
  }
  const ltColM = expr.match(
    /^"[^"]+"\."([^"]+)"\s*<\s*"[^"]+"\."([^"]+)"$/i
  );
  if (ltColM) {
    const kLeft = colMap.get(ltColM[1]!) ?? ltColM[1]!;
    const kRight = colMap.get(ltColM[2]!) ?? ltColM[2]!;
    if (
      row[kLeft] === null ||
      row[kLeft] === undefined ||
      row[kRight] === null ||
      row[kRight] === undefined
    ) {
      return false;
    }
    return toNum(row[kLeft]) < toNum(row[kRight]);
  }
  const ltM = expr.match(/^"[^"]+"\."([^"]+)"\s*<\s*\$(\d+)$/i);
  if (ltM) {
    const k = colMap.get(ltM[1]!) ?? ltM[1]!;
    if (row[k] === null || row[k] === undefined) return false;
    return toNum(row[k]) < toNum(params[Number(ltM[2]) - 1]);
  }
  const likeM = expr.match(/^"[^"]+"\."([^"]+)"\s+(i?like)\s+\$(\d+)$/i);
  if (likeM) {
    const k = colMap.get(likeM[1]!) ?? likeM[1]!;
    const rawVal = row[k];
    if (typeof rawVal !== "string") return false;
    const rawPat = String(params[Number(likeM[3]) - 1] ?? "");
    const caseInsensitive = likeM[2]!.toLowerCase() === "ilike";
    // Convert SQL LIKE pattern (with backslash escape) to RegExp
    let regexSrc = "^";
    for (let i = 0; i < rawPat.length; i++) {
      const ch = rawPat[i]!;
      if (ch === "\\" && i + 1 < rawPat.length) {
        i++;
        regexSrc += rawPat[i]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      } else if (ch === "%") {
        regexSrc += "[\\s\\S]*";
      } else if (ch === "_") {
        regexSrc += "[\\s\\S]";
      } else {
        regexSrc += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      }
    }
    regexSrc += "$";
    return new RegExp(regexSrc, caseInsensitive ? "i" : "").test(rawVal);
  }
  const inM = expr.match(/^"[^"]+"\."([^"]+)"\s+in\s+\(([^)]+)\)$/i);
  if (inM) {
    const k = colMap.get(inM[1]!) ?? inM[1]!;
    const allowed = inM[2]!
      .split(",")
      .map((p) => {
        const trimmed = p.trim();
        if (trimmed.startsWith("$")) {
          return params[Number(trimmed.slice(1)) - 1];
        }
        if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
          return trimmed.slice(1, -1);
        }
        return trimmed;
      });
    return allowed.includes(row[k]);
  }
  return true;
}

export function createPhase3MemoryDb() {
  // Provide isolated test-only cryptographic secrets when running unit suites without .env
  process.env.ADMIN_SESSION_SECRET ||=
    "f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";
  process.env.ADMIN_OTP_HMAC_SECRET ||=
    "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

  const tables = new Map<object, Row[]>([
    [users, []],
    [userRoles, []],
    [adminProfiles, []],
    [adminOtpChallenges, []],
    [adminSessions, []],
    [providerOtpChallenges, []],
    [providerSessions, []],
    [providers, []],
    [providerVerifications, []],
    [verificationDocuments, []],
    [verificationReviewHistory, []],
    [centers, []],
    [caregivers, []],
    [children, []],
    [bookings, []],
    [bookingStatusHistory, []],
    [capacityRules, []],
    [centerAvailabilityRules, []],
    [centerAvailabilityExceptions, []],
    [centerBookingPolicies, []],
    [caregiverShifts, []],
    [caregiverAssignments, []],
    [bookingAllocations, []],
    [attendanceEvents, []],
    [authorizedPickups, []],
    [guardianVerificationOutbox, []],
    [emergencyPickupApprovalRequests, []],
    [bookingOperationIdempotency, []],
    [bookingNotificationOutbox, []],
    [disputes, []],
    [notifications, []],
    [adminAuditLogs, []],
    [securityAuditOutbox, []],
    [platformSettings, []],
  ]);

  let failNextInsertOn: object | null = null;
  let failNextUpdateOn: object | null = null;
  let nextTxId = 1;
  const rowLockOwners = new Map<object, Map<string, number>>();
  const rowLockWaiters = new Map<object, Map<string, Array<() => void>>>();

  const getOwnerMap = (t: object): Map<string, number> => {
    if (!rowLockOwners.has(t)) rowLockOwners.set(t, new Map());
    return rowLockOwners.get(t)!;
  };

  const getWaiterMap = (t: object): Map<string, Array<() => void>> => {
    if (!rowLockWaiters.has(t)) rowLockWaiters.set(t, new Map());
    return rowLockWaiters.get(t)!;
  };

  const waitForRowUnlock = (t: object, id: string): Promise<void> =>
    new Promise((resolve) => {
      const wm = getWaiterMap(t);
      const list = wm.get(id) ?? [];
      list.push(resolve);
      wm.set(id, list);
    });

  const releaseTxLocks = (
    txId: number,
    heldLocks: Array<{ table: object; id: string }>
  ) => {
    for (const { table, id } of heldLocks) {
      const om = getOwnerMap(table);
      if (om.get(id) === txId) {
        om.delete(id);
        const wm = getWaiterMap(table);
        const waiters = wm.get(id);
        if (waiters && waiters.length > 0) {
          wm.delete(id);
          for (const wake of waiters) wake();
        }
      }
    }
  };

  const getRows = (t: object): Row[] => {
    if (!tables.has(t)) tables.set(t, []);
    return tables.get(t)!;
  };

  const matchRow = (table: object, row: Row, whereCond: unknown): boolean => {
    if (!whereCond) return true;
    const colMap = buildColMap(table);
    const { sql: rawSql, params } = pgDialect.sqlToQuery(
      whereCond as Parameters<typeof pgDialect.sqlToQuery>[0]
    );
    return evalClause(rawSql, row, colMap, params);
  };

  interface TxContext {
    txId: number;
    undoLog: Array<() => void>;
    heldLocks: Array<{ table: object; id: string }>;
  }

  const createClient = (txCtx: TxContext | null) => ({
    select(projection?: Record<string, { name?: string; queryChunks?: unknown[] }>) {
      return {
        from(table: object) {
          let whereCond: unknown = null;
          let maxRows: number | null = null;
          let skipRows = 0;
          let orderSpecs: Array<{ col: string; dir: "asc" | "desc" }> = [];
          let groupByCol: { name?: string } | null = null;
          const colMap = buildColMap(table);

          const evalAggregateProjection = (bucketRows: Row[]): Row => {
            const out: Row = {};
            for (const [alias, col] of Object.entries(projection ?? {})) {
              if (col && Array.isArray(col.queryChunks)) {
                const { sql: exprSql, params: exprParams } = pgDialect.sqlToQuery(
                  col as Parameters<typeof pgDialect.sqlToQuery>[0]
                );
                const filterM = exprSql.match(
                  /^count\(\*\)\s+filter\s*\(\s*where\s+([\s\S]+)\)\s*(?:::\s*int(?:eger)?)?$/i
                );
                if (filterM) {
                  const pred = filterM[1]!.trim();
                  out[alias] = bucketRows.filter((r) =>
                    evalClause(pred, r, colMap, exprParams)
                  ).length;
                  continue;
                }
                if (/^count\(\*\)\s*(?:::\s*int(?:eger)?)?$/i.test(exprSql.trim())) {
                  out[alias] = bucketRows.length;
                  continue;
                }
              }
              const jsKey = col?.name ? (colMap.get(col.name) ?? col.name) : alias;
              out[alias] = bucketRows[0]?.[jsKey];
            }
            return out;
          };

          const hasAggregateProjection = Boolean(
            projection &&
              Object.values(projection).some(
                (col) => col && Array.isArray(col.queryChunks)
              )
          );

          const exec = async (forOpts?: { skipLocked?: boolean; lock?: boolean }) => {
            const ownerMap = getOwnerMap(table);
            while (true) {
              let rows = getRows(table).filter((r) => {
                if (forOpts?.skipLocked && typeof r.id === "string") {
                  const owner = ownerMap.get(r.id);
                  if (owner !== undefined && owner !== txCtx?.txId) {
                    return false;
                  }
                }
                return matchRow(table, r, whereCond);
              });

              if (groupByCol && projection) {
                const gk = groupByCol.name
                  ? (colMap.get(groupByCol.name) ?? groupByCol.name)
                  : "id";
                const buckets = new Map<unknown, Row[]>();
                for (const r of rows) {
                  const key = r[gk];
                  const list = buckets.get(key) ?? [];
                  list.push(r);
                  buckets.set(key, list);
                }
                let grouped = Array.from(buckets.values()).map((bucket) =>
                  evalAggregateProjection(bucket)
                );
                if (maxRows !== null) grouped = grouped.slice(0, maxRows);
                return grouped;
              }

              if (hasAggregateProjection && projection) {
                return [evalAggregateProjection(rows)];
              }

              if (orderSpecs.length > 0) {
                rows = [...rows].sort((a, b) => {
                  for (const spec of orderSpecs) {
                    const av = a[spec.col];
                    const bv = b[spec.col];
                    if (av === bv) continue;
                    if (av === null || av === undefined) return spec.dir === "asc" ? 1 : -1;
                    if (bv === null || bv === undefined) return spec.dir === "asc" ? -1 : 1;
                    let cmp = 0;
                    if (av instanceof Date || bv instanceof Date) {
                      cmp = toNum(av) - toNum(bv);
                    } else if (typeof av === "number" && typeof bv === "number") {
                      cmp = av - bv;
                    } else {
                      cmp = String(av).localeCompare(String(bv));
                    }
                    if (cmp !== 0) return spec.dir === "asc" ? cmp : -cmp;
                  }
                  return 0;
                });
              }

              if (skipRows > 0 || maxRows !== null) {
                const end = maxRows !== null ? skipRows + maxRows : undefined;
                rows = rows.slice(skipRows, end);
              }

              if (forOpts?.lock && txCtx) {
                const blocked = rows.find((r) => {
                  if (typeof r.id !== "string") return false;
                  const owner = ownerMap.get(r.id);
                  return owner !== undefined && owner !== txCtx.txId;
                });
                if (blocked && typeof blocked.id === "string") {
                  await waitForRowUnlock(table, blocked.id);
                  continue;
                }
                for (const r of rows) {
                  if (typeof r.id === "string" && ownerMap.get(r.id) !== txCtx.txId) {
                    ownerMap.set(r.id, txCtx.txId);
                    txCtx.heldLocks.push({ table, id: r.id });
                  }
                }
              }

              return rows.map((r) => {
                if (!projection) return { ...r };
                const out: Row = {};
                for (const [alias, col] of Object.entries(projection)) {
                  const jsKey = col?.name ? (colMap.get(col.name) ?? col.name) : alias;
                  out[alias] = r[jsKey];
                }
                return out;
              });
            }
          };

          const builder = {
            where(c: unknown) {
              whereCond = c;
              return builder;
            },
            groupBy(col: { name?: string }) {
              groupByCol = col;
              return builder;
            },
            orderBy(...cols: unknown[]) {
              const parsed: Array<{ col: string; dir: "asc" | "desc" }> = [];
              for (const c of cols) {
                if (!c) continue;
                try {
                  const { sql: ordSql } = pgDialect.sqlToQuery(
                    c as Parameters<typeof pgDialect.sqlToQuery>[0]
                  );
                  const m = ordSql.match(/"[^"]+"\."([^"]+)"(?:\s+(asc|desc))?/i);
                  if (m) {
                    const jsKey = colMap.get(m[1]!) ?? m[1]!;
                    const dir = (m[2]?.toLowerCase() === "desc" ? "desc" : "asc") as
                      | "asc"
                      | "desc";
                    parsed.push({ col: jsKey, dir });
                  }
                } catch {
                  // Ignore unparseable order expression
                }
              }
              orderSpecs = parsed;
              return builder;
            },
            limit(n: number) {
              maxRows = n;
              return builder;
            },
            offset(n: number) {
              skipRows = Math.max(0, n);
              return builder;
            },
            for(_strength?: string, config?: { skipLocked?: boolean }) {
              return exec({ lock: true, skipLocked: Boolean(config?.skipLocked) });
            },
            then<T1 = Row[], T2 = never>(
              ok?: ((v: Row[]) => T1 | PromiseLike<T1>) | null,
              fail?: ((r: unknown) => T2 | PromiseLike<T2>) | null
            ) {
              return exec().then(ok, fail);
            },
          };
          return builder;
        },
      };
    },
    insert(table: object) {
      return {
        values(raw: Row | Row[]) {
          const items = Array.isArray(raw) ? raw : [raw];
          let executed = false;
          let cachedPromise: Promise<Row[]> | null = null;

          const runInsert = (ignoreConflict: boolean): Promise<Row[]> => {
            if (executed && cachedPromise) {
              return cachedPromise;
            }
            executed = true;

            if (failNextInsertOn === table) {
              failNextInsertOn = null;
              const err = new Error(
                "Simulated Phase 3 DB insert failure inside transaction"
              );
              cachedPromise = Promise.reject(err);
              return cachedPromise;
            }

            const now = new Date();
            const created: Row[] = [];
            const targetRows = getRows(table);

            for (const item of items) {
              const rec: Row = {
                id: (item.id as string) || crypto.randomUUID(),
                createdAt: (item.createdAt as Date) || now,
                updatedAt: (item.updatedAt as Date) || now,
                ...item,
              };
              let conflictMsg: string | null = null;

              // Default nullable schema fields to null if omitted so match/select work accurately
              if (table === bookings) {
                rec.hasConflict ??= false;
                rec.staffingFlagged ??= false;
                rec.staffingFlagReason ??= null;
                rec.cancellationReason ??= null;
                rec.cancelledAt ??= null;
                rec.expiredAt ??= null;
                rec.checkedInAt ??= null;
                rec.checkedOutAt ??= null;
                rec.notes ??= null;
                rec.pricingSnapshot ??= null;
                rec.currency ??= null;
                rec.ageGroup ??= null;
                rec.idempotencyKey ??= null;
                rec.paymentStatus ??= "PENDING";
              } else if (table === centers) {
                rec.timezone ??= null;
                rec.overnightEnabled ??= false;
                rec.is24x7 ??= false;
                rec.currency ??= null;
                rec.currentOccupancy ??= 0;
                rec.approvedCapacity ??= 20;
                rec.verificationExpiresAt ??= null;
                rec.operatingHours ??= {};
                rec.ageGroupsSupported ??= [];
              } else if (table === caregivers) {
                rec.isActive ??= true;
                rec.backgroundCheckStatus ??= "NOT_VERIFIED";
                rec.verificationExpiresAt ??= null;
                rec.certifications ??= [];
              } else if (table === bookingAllocations) {
                rec.capacityUnits ??= 1;
                rec.holdExpiresAt ??= null;
                rec.releasedAt ??= null;
                rec.releaseReason ??= null;
              } else if (table === centerAvailabilityExceptions) {
                rec.isActive ??= true;
                rec.reducedCapacity ??= null;
                rec.specialOpenTime ??= null;
                rec.specialCloseTime ??= null;
                rec.blocksOvernight ??= false;
                rec.overrideMetadata ??= {};
              } else if (table === centerAvailabilityRules) {
                rec.isClosed ??= false;
                rec.supportsOvernight ??= false;
                rec.supportedCareTypes ??= [];
                rec.minAdvanceMinutes ??= 0;
                rec.bookingCutoffMinutes ??= 0;
                rec.isActive ??= true;
              } else if (table === children) {
                rec.dateOfBirth ??= null;
                rec.ageVerifiedAt ??= null;
                rec.ageVerificationSource ??= null;
                rec.medicalNotes ??= null;
                rec.allergies ??= null;
                rec.specialNeeds ??= null;
              } else if (table === centerBookingPolicies) {
                rec.policyVersion ??= 1;
                rec.minimumCharge ??= "0.00";
                rec.roundingIncrementMinutes ??= 15;
                rec.checkInEarlyGraceMinutes ??= 15;
                rec.checkInLateGraceMinutes ??= 30;
                rec.checkOutGraceMinutes ??= 15;
                rec.noShowCutoffMinutes ??= 60;
                rec.cancellationCutoffMinutes ??= 120;
                rec.modificationCutoffMinutes ??= 120;
                rec.holdDurationMinutes ??= 15;
                rec.staffingAssignmentMode ??= "ROSTER_RATIO_WITH_OPTIONAL_NAMED";
                rec.overnightSafetyPolicyVerified ??= false;
              } else if (table === caregiverShifts) {
                rec.status ??= "SCHEDULED";
                rec.breaks ??= [];
                rec.supportedAgeGroups ??= [];
              } else if (table === caregiverAssignments) {
                rec.shiftId ??= null;
              } else if (table === attendanceEvents) {
                rec.pickupVerified ??= false;
                rec.authorizedPickupId ??= null;
                rec.overrideApprovedBy ??= null;
                rec.emergencyApprovalRequestId ??= null;
                rec.overrideReason ??= null;
                rec.correctsEventId ??= null;
                rec.correctionMetadata ??= null;
                rec.idempotencyKey ??= null;
                if (
                  rec.emergencyApprovalRequestId &&
                  targetRows.some(
                    (r) =>
                      r.emergencyApprovalRequestId ===
                      rec.emergencyApprovalRequestId
                  )
                ) {
                  conflictMsg =
                    "duplicate key value violates unique constraint attendance_events_emerg_req_unique_idx";
                }
              } else if (table === authorizedPickups) {
                rec.centerId ??= null;
                rec.contactPhone ??= null;
                rec.pinHash ??= null;
                rec.guardianChallengeHash ??= null;
                rec.guardianChallengeExpiresAt ??= null;
                rec.challengeVersion ??= 1;
                rec.guardianChallengeAttempts ??= 0;
                rec.guardianChallengeMaxAttempts ??= 5;
                rec.guardianChallengeLockedAt ??= null;
                rec.guardianChallengeLastSentAt ??= null;
                rec.guardianOtpDeliveryStatus ??= "NONE";
                rec.guardianOtpDeliveryError ??= null;
                rec.guardianConfirmedAt ??= null;
                rec.expiresAt ??= null;
                rec.revokedAt ??= null;
                rec.revokedBy ??= null;
                rec.revokedReason ??= null;
              } else if (table === guardianVerificationOutbox) {
                rec.deliveryStatus ??= "PENDING";
                rec.attempts ??= 0;
                rec.lastAttemptAt ??= null;
                rec.sentAt ??= null;
                rec.lastError ??= null;
                rec.requestedByUserId ??= null;
              } else if (table === emergencyPickupApprovalRequests) {
                rec.verificationMethod ??= "GOVERNMENT_ID";
                rec.identityDocumentVerified ??= false;
                rec.status ??= "PENDING_SECOND_APPROVAL";
                rec.secondAdminId ??= null;
                rec.reviewDecision ??= null;
                rec.reviewNotes ??= null;
                rec.secondAdminStepUpVerified ??= false;
                rec.reviewedAt ??= null;
                rec.consumedAt ??= null;
                rec.consumedByAdminId ??= null;
              } else if (table === bookingOperationIdempotency) {
                rec.providerId ??= null;
                rec.centerId ??= null;
                if (
                  targetRows.some(
                    (r) =>
                      r.actorId === rec.actorId &&
                      r.idempotencyKey === rec.idempotencyKey
                  )
                ) {
                  conflictMsg =
                    "duplicate key value violates unique constraint booking_op_idemp_actor_key_idx";
                }
              } else if (table === bookingNotificationOutbox) {
                rec.status ??= "PENDING";
                rec.inAppStatus ??= "PENDING";
                rec.inAppDeliveredAt ??= null;
                rec.emailStatus ??= "PENDING";
                rec.attempts ??= 0;
                rec.emailAttempts ??= 0;
                rec.maxAttempts ??= 5;
                rec.nextAttemptAt ??= now;
                rec.claimedByWorkerId ??= null;
                rec.claimedAt ??= null;
                rec.leaseExpiresAt ??= null;
                rec.deliveredAt ??= null;
                rec.lastError ??= null;
              } else if (table === providerOtpChallenges) {
                rec.attempts ??= 0;
                rec.maxAttempts ??= 5;
                rec.resendCount ??= 0;
                rec.consumedAt ??= null;
                rec.invalidatedAt ??= null;
                rec.ipAddress ??= null;
                rec.userAgent ??= null;
              } else if (table === providerSessions) {
                rec.revokedAt ??= null;
                rec.revokedReason ??= null;
                rec.ipAddress ??= null;
                rec.userAgent ??= null;
                rec.lastActiveAt ??= now;
                if (
                  targetRows.some(
                    (r) => r.sessionTokenHash === rec.sessionTokenHash
                  )
                ) {
                  conflictMsg =
                    "duplicate key value violates unique constraint provider_sessions_token_hash_idx";
                }
              } else if (table === notifications) {
                rec.sourceOutboxId ??= null;
                if (
                  rec.sourceOutboxId &&
                  targetRows.some((r) => r.sourceOutboxId === rec.sourceOutboxId)
                ) {
                  conflictMsg =
                    "duplicate key value violates unique constraint notifications_source_outbox_unique_idx";
                }
              } else if (table === adminAuditLogs) {
                rec.eventDedupeKey ??= null;
                if (
                  rec.eventDedupeKey &&
                  targetRows.some((r) => r.eventDedupeKey === rec.eventDedupeKey)
                ) {
                  conflictMsg =
                    "duplicate key value violates unique constraint admin_audit_logs_event_dedupe_key_unique_idx";
                }
              } else if (table === securityAuditOutbox) {
                rec.entityId ??= null;
                rec.actorUserId ??= null;
                rec.actorType ??= "SYSTEM";
                rec.contextLabel ??= "security_audit";
                rec.status ??= "PENDING";
                rec.attemptCount ??= 0;
                rec.maxAttempts ??= 5;
                rec.nextAttemptAt ??= now;
                rec.claimedByWorkerId ??= null;
                rec.claimedAt ??= null;
                rec.leaseExpiresAt ??= null;
                rec.lastError ??= null;
                rec.alertedAt ??= null;
                rec.deliveredAt ??= null;
                if (
                  targetRows.some(
                    (r) =>
                      r.dedupeKey === rec.dedupeKey || r.eventId === rec.eventId
                  )
                ) {
                  conflictMsg =
                    "duplicate key value violates unique constraint security_audit_outbox_dedupe_key_unique_idx";
                }
              }

              if (conflictMsg) {
                if (ignoreConflict) {
                  continue;
                }
                const pgErr = Object.assign(new Error(conflictMsg), {
                  code: "23505",
                });
                cachedPromise = Promise.reject(pgErr);
                return cachedPromise;
              }

              targetRows.push(rec);
              if (txCtx) {
                txCtx.undoLog.push(() => {
                  const idx = targetRows.indexOf(rec);
                  if (idx !== -1) targetRows.splice(idx, 1);
                });
              }
              created.push({ ...rec });
            }

            cachedPromise = Promise.resolve(created);
            return cachedPromise;
          };

          const makeBuilder = (ignoreConflict: boolean) => ({
            onConflictDoNothing() {
              return makeBuilder(true);
            },
            returning() {
              return runInsert(ignoreConflict);
            },
            then<T1 = Row[], T2 = never>(
              ok?: ((v: Row[]) => T1 | PromiseLike<T1>) | null,
              fail?: ((r: unknown) => T2 | PromiseLike<T2>) | null
            ) {
              return runInsert(ignoreConflict).then(ok, fail);
            },
          });

          return makeBuilder(false);
        },
      };
    },
    update(table: object) {
      return {
        set(updates: Row) {
          let whereCond: unknown = null;
          const run = async () => {
            if (failNextUpdateOn === table) {
              failNextUpdateOn = null;
              throw new Error("Simulated Phase 3 DB update failure inside transaction");
            }
            const rows = getRows(table);
            const colMap = buildColMap(table);
            const changed: Row[] = [];
            for (const row of rows) {
              if (matchRow(table, row, whereCond)) {
                const resolvedUpdates: Row = {};
                for (const [k, v] of Object.entries(updates)) {
                  if (
                    v &&
                    typeof v === "object" &&
                    "queryChunks" in v &&
                    Array.isArray((v as { queryChunks?: unknown[] }).queryChunks)
                  ) {
                    const { sql: exprSql, params: exprParams } =
                      pgDialect.sqlToQuery(
                        v as Parameters<typeof pgDialect.sqlToQuery>[0]
                      );
                    const incM = exprSql.match(
                      /"[^"]+"\."([^"]+)"\s*\+\s*(\d+|\$\d+)/i
                    );
                    if (incM) {
                      const colJsKey = colMap.get(incM[1]!) ?? incM[1]!;
                      const delta = incM[2]!.startsWith("$")
                        ? Number(exprParams[Number(incM[2]!.slice(1)) - 1])
                        : Number(incM[2]!);
                      resolvedUpdates[k] = (Number(row[colJsKey]) || 0) + delta;
                      continue;
                    }
                  }
                  resolvedUpdates[k] = v;
                }
                if (txCtx) {
                  const prev = structuredClone(row);
                  txCtx.undoLog.push(() => {
                    for (const key of Object.keys(row)) {
                      delete row[key];
                    }
                    Object.assign(row, prev);
                  });
                }
                Object.assign(row, resolvedUpdates);
                changed.push({ ...row });
              }
            }
            return changed;
          };
          const builder = {
            where(c: unknown) {
              whereCond = c;
              return builder;
            },
            returning() {
              return run();
            },
            then<T1 = Row[], T2 = never>(
              ok?: ((v: Row[]) => T1 | PromiseLike<T1>) | null,
              fail?: ((r: unknown) => T2 | PromiseLike<T2>) | null
            ) {
              return run().then(ok, fail);
            },
          };
          return builder;
        },
      };
    },
    delete(table: object) {
      return {
        where(c: unknown) {
          const toDelete = getRows(table).filter((r) => matchRow(table, r, c));
          if (table === bookings && toDelete.length > 0) {
            const eventRows = getRows(attendanceEvents);
            for (const bk of toDelete) {
              if (eventRows.some((ev) => ev.bookingId === bk.id)) {
                const fkErr = Object.assign(
                  new Error(
                    "update or delete on table \"bookings\" violates foreign key constraint \"attendance_events_booking_id_bookings_id_fk\""
                  ),
                  { code: "23503" }
                );
                return Promise.reject(fkErr);
              }
            }
          }
          const rows = getRows(table);
          const kept = rows.filter((r) => !matchRow(table, r, c));
          rows.length = 0;
          rows.push(...kept);
          if (txCtx && toDelete.length > 0) {
            txCtx.undoLog.push(() => {
              rows.push(...toDelete);
            });
          }
          return Promise.resolve();
        },
      };
    },
    async transaction<T>(fn: (tx: AppDatabase) => Promise<T>): Promise<T> {
      const childTx: TxContext = {
        txId: txCtx ? txCtx.txId : nextTxId++,
        undoLog: [],
        heldLocks: [],
      };
      try {
        const res = await fn(createClient(childTx) as unknown as AppDatabase);
        if (txCtx) {
          txCtx.undoLog.push(...childTx.undoLog);
          txCtx.heldLocks.push(...childTx.heldLocks);
        }
        return res;
      } catch (err) {
        for (let i = childTx.undoLog.length - 1; i >= 0; i--) {
          childTx.undoLog[i]!();
        }
        throw err;
      } finally {
        if (!txCtx) {
          releaseTxLocks(childTx.txId, childTx.heldLocks);
        }
      }
    },
    async execute() {
      return { rows: [] };
    },
  });

  const mockDb = createClient(null);

  return {
    db: mockDb as unknown as AppDatabase,
    tables,
    setFailNextInsertOn(t: object | null) {
      failNextInsertOn = t;
    },
    setFailNextUpdateOn(t: object | null) {
      failNextUpdateOn = t;
    },
  };
}

export function makeTestAdmin(
  overrides?: Partial<AuthenticatedAdmin>
): AuthenticatedAdmin {
  return {
    id: crypto.randomUUID(),
    email: "ops.admin@littlesteps.com",
    name: "Phase 3 Ops Admin",
    role: "SUPER_ADMIN",
    status: "ACTIVE",
    department: "Childcare Operations",
    title: "Operations Lead",
    permissions: [...ALL_ADMIN_PERMISSIONS],
    sessionId: crypto.randomUUID(),
    csrfToken: "csrf-phase3-token",
    lastLoginAt: null,
    sessionExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    ...overrides,
  };
}
