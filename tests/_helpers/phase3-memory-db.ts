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
  notifications,
  providers,
  userRoles,
  users,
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
  const inM = expr.match(/^"[^"]+"\."([^"]+)"\s+in\s+\(([^)]+)\)$/i);
  if (inM) {
    const k = colMap.get(inM[1]!) ?? inM[1]!;
    const allowed = inM[2]!
      .split(",")
      .map((p) => params[Number(p.trim().replace("$", "")) - 1]);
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
    [providers, []],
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
    [bookingOperationIdempotency, []],
    [bookingNotificationOutbox, []],
    [disputes, []],
    [notifications, []],
    [adminAuditLogs, []],
  ]);

  let failNextInsertOn: object | null = null;
  let failNextUpdateOn: object | null = null;
  let activeTxDepth = 0;
  const activeLockedRowIds = new Map<object, Set<string>>();

  const getLockedSet = (t: object): Set<string> => {
    if (!activeLockedRowIds.has(t)) activeLockedRowIds.set(t, new Set());
    return activeLockedRowIds.get(t)!;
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

  const mockDb = {
    select(projection?: Record<string, { name?: string }>) {
      return {
        from(table: object) {
          let whereCond: unknown = null;
          let maxRows: number | null = null;
          const colMap = buildColMap(table);

          const exec = async (forOpts?: { skipLocked?: boolean; lock?: boolean }) => {
            const lockedSet = getLockedSet(table);
            let rows = getRows(table).filter((r) => {
              if (
                forOpts?.skipLocked &&
                typeof r.id === "string" &&
                lockedSet.has(r.id)
              ) {
                return false;
              }
              return matchRow(table, r, whereCond);
            });
            if (maxRows !== null) rows = rows.slice(0, maxRows);
            if (forOpts?.lock && activeTxDepth > 0) {
              for (const r of rows) {
                if (typeof r.id === "string") {
                  lockedSet.add(r.id);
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
          };

          const builder = {
            where(c: unknown) {
              whereCond = c;
              return builder;
            },
            orderBy() {
              return builder;
            },
            limit(n: number) {
              maxRows = n;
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
          if (failNextInsertOn === table) {
            failNextInsertOn = null;
            const err = new Error("Simulated Phase 3 DB insert failure inside transaction");
            return {
              returning: () => Promise.reject(err),
              then: (_ok: unknown, fail?: (e: unknown) => unknown) =>
                Promise.reject(err).then(undefined, fail),
            };
          }
          const items = Array.isArray(raw) ? raw : [raw];
          const now = new Date();
          const created: Row[] = [];
          for (const item of items) {
            const rec: Row = {
              id: (item.id as string) || crypto.randomUUID(),
              createdAt: (item.createdAt as Date) || now,
              updatedAt: (item.updatedAt as Date) || now,
              ...item,
            };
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
              rec.overrideReason ??= null;
              rec.correctsEventId ??= null;
              rec.correctionMetadata ??= null;
              rec.idempotencyKey ??= null;
            } else if (table === authorizedPickups) {
              rec.centerId ??= null;
              rec.contactPhone ??= null;
              rec.pinHash ??= null;
              rec.guardianChallengeHash ??= null;
              rec.guardianChallengeExpiresAt ??= null;
              rec.guardianConfirmedAt ??= null;
              rec.expiresAt ??= null;
              rec.revokedAt ??= null;
              rec.revokedBy ??= null;
              rec.revokedReason ??= null;
            } else if (table === bookingOperationIdempotency) {
              const dup = getRows(bookingOperationIdempotency).some(
                (r) =>
                  r.actorId === rec.actorId &&
                  r.idempotencyKey === rec.idempotencyKey
              );
              if (dup) {
                const pgErr = Object.assign(
                  new Error("duplicate key value violates unique constraint booking_op_idemp_actor_key_idx"),
                  { code: "23505" }
                );
                return {
                  returning: () => Promise.reject(pgErr),
                  then: (_ok: unknown, fail?: (e: unknown) => unknown) =>
                    Promise.reject(pgErr).then(undefined, fail),
                };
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
            } else if (table === notifications) {
              rec.sourceOutboxId ??= null;
              if (rec.sourceOutboxId) {
                const dup = getRows(notifications).some(
                  (r) => r.sourceOutboxId === rec.sourceOutboxId
                );
                if (dup) {
                  const pgErr = Object.assign(
                    new Error("duplicate key value violates unique constraint notifications_source_outbox_unique_idx"),
                    { code: "23505" }
                  );
                  return {
                    returning: () => Promise.reject(pgErr),
                    then: (_ok: unknown, fail?: (e: unknown) => unknown) =>
                      Promise.reject(pgErr).then(undefined, fail),
                  };
                }
              }
            }
            getRows(table).push(rec);
            created.push({ ...rec });
          }
          return {
            returning: () => Promise.resolve(created),
            then: <T1 = Row[]>(ok?: ((v: Row[]) => T1 | PromiseLike<T1>) | null) =>
              Promise.resolve(created).then(ok),
          };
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
            const changed: Row[] = [];
            for (const row of rows) {
              if (matchRow(table, row, whereCond)) {
                Object.assign(row, updates);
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
          tables.set(
            table,
            getRows(table).filter((r) => !matchRow(table, r, c))
          );
          return Promise.resolve();
        },
      };
    },
    async transaction<T>(fn: (tx: AppDatabase) => Promise<T>): Promise<T> {
      const snap = new Map<object, Row[]>();
      for (const [t, rows] of tables.entries()) {
        snap.set(
          t,
          rows.map((r) => structuredClone(r))
        );
      }
      const newlyLockedByTable = new Map<object, string[]>();
      const prevLocks = new Map<object, Set<string>>();
      for (const [t, s] of activeLockedRowIds.entries()) {
        prevLocks.set(t, new Set(s));
      }
      activeTxDepth++;
      try {
        const res = await fn(mockDb as unknown as AppDatabase);
        return res;
      } catch (err) {
        for (const [t, rows] of snap.entries()) {
          tables.set(t, rows);
        }
        throw err;
      } finally {
        activeTxDepth--;
        // Release row locks acquired strictly within this transaction
        for (const [t, currentSet] of activeLockedRowIds.entries()) {
          const prior = prevLocks.get(t);
          if (!prior) {
            currentSet.clear();
          } else {
            for (const id of Array.from(currentSet)) {
              if (!prior.has(id)) {
                currentSet.delete(id);
                newlyLockedByTable.set(t, [
                  ...(newlyLockedByTable.get(t) ?? []),
                  id,
                ]);
              }
            }
          }
        }
      }
    },
    async execute() {
      return { rows: [] };
    },
  };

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
