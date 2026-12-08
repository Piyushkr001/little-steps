import { and, desc, eq, gt, inArray, lt, ne } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import {
  bookingAllocations,
  bookings,
  capacityRules,
  caregiverAssignments,
  caregivers,
  caregiverShifts,
  type CaregiverShiftBreak,
  centerBookingPolicies,
  centers,
} from "../../config/schema";
import type { CaregiverShiftStatus } from "../../lib/admin/types";
import {
  isProviderActor,
  type OperationalCaller,
  resolveOperationActorContext,
} from "../security/operation-actor";
import { AdminAuthError } from "./admin-auth.service";
import { recordAdminAuditLog } from "./audit.service";
import {
  enqueueBookingNotification,
  flushBookingNotificationOutbox,
} from "./booking-notifications.service";
import {
  acquireCenterCapacityLocks,
  type AllocationIntervalLike,
  CAPACITY_CONSUMING_ALLOCATION_STATUSES,
  type ParsedCaregiverRatio,
  parseCaregiverRatio,
} from "./capacity.service";
import { intervalsOverlap } from "./timezone.utils";

export const ACTIVE_SHIFT_STATUSES: readonly CaregiverShiftStatus[] = [
  "SCHEDULED",
  "ACTIVE",
];

export const ACTIVE_ASSIGNMENT_STATUSES = ["ASSIGNED", "ACTIVE"] as const;

export interface CaregiverEligibilityCheck {
  eligible: boolean;
  reasons: string[];
}

/**
 * Verifies strict caregiver eligibility for scheduling and booking supervision.
 * Never fabricates verification or waives expired screening.
 */
export function evaluateCaregiverEligibility(
  caregiver: {
    id: string;
    centerId: string;
    isActive: boolean;
    backgroundCheckStatus: string;
    verificationExpiresAt: Date | null;
    certifications?: string[] | null;
  },
  expectedCenterId: string,
  intervalEnd: Date,
  requiredCertifications?: string[]
): CaregiverEligibilityCheck {
  const reasons: string[] = [];

  if (caregiver.centerId !== expectedCenterId) {
    reasons.push("Caregiver does not belong to the specified daycare centre.");
  }
  if (!caregiver.isActive) {
    reasons.push("Caregiver profile is inactive or suspended.");
  }
  if (caregiver.backgroundCheckStatus !== "VERIFIED") {
    reasons.push(
      `Caregiver verification status is ${caregiver.backgroundCheckStatus} (must be VERIFIED).`
    );
  }
  if (
    caregiver.verificationExpiresAt &&
    caregiver.verificationExpiresAt.getTime() <= intervalEnd.getTime()
  ) {
    reasons.push(
      "Caregiver verification expires before the end of the requested childcare shift/interval."
    );
  }

  if (requiredCertifications && requiredCertifications.length > 0) {
    const held = new Set(
      (caregiver.certifications ?? []).map((c) => c.trim().toLowerCase())
    );
    for (const reqCert of requiredCertifications) {
      if (!held.has(reqCert.trim().toLowerCase())) {
        reasons.push(`Caregiver lacks required certification "${reqCert}".`);
      }
    }
  }

  return {
    eligible: reasons.length === 0,
    reasons,
  };
}

function validateBreaksInsideShift(
  shiftStart: Date,
  shiftEnd: Date,
  breaks: CaregiverShiftBreak[]
): void {
  for (const br of breaks) {
    const bStart = new Date(br.start);
    const bEnd = new Date(br.end);
    if (
      Number.isNaN(bStart.getTime()) ||
      Number.isNaN(bEnd.getTime()) ||
      bEnd.getTime() <= bStart.getTime()
    ) {
      throw new AdminAuthError(
        "INVALID_SHIFT_BREAK",
        "Each caregiver shift break must have a valid start and end timestamp with end > start.",
        400
      );
    }
    if (
      bStart.getTime() < shiftStart.getTime() ||
      bEnd.getTime() > shiftEnd.getTime()
    ) {
      throw new AdminAuthError(
        "SHIFT_BREAK_OUT_OF_BOUNDS",
        "Caregiver shift breaks must fall completely inside the shift window.",
        400
      );
    }
  }
}

function shiftCoversIntervalWithoutBreakGap(
  shift: {
    shiftStart: Date;
    shiftEnd: Date;
    breaks: CaregiverShiftBreak[];
  },
  intervalStart: Date,
  intervalEnd: Date
): boolean {
  if (
    shift.shiftStart.getTime() > intervalStart.getTime() ||
    shift.shiftEnd.getTime() < intervalEnd.getTime()
  ) {
    return false;
  }
  for (const br of shift.breaks ?? []) {
    const bStart = new Date(br.start);
    const bEnd = new Date(br.end);
    if (intervalsOverlap(intervalStart, intervalEnd, bStart, bEnd)) {
      return false;
    }
  }
  return true;
}

/**
 * Computes exact peak simultaneous assignments for one caregiver inside `[start, end)`.
 */
function computePeakCaregiverAssignments(
  assignments: Array<{
    bookingId: string;
    assignedStart: Date;
    assignedEnd: Date;
    status: string;
  }>,
  intervalStart: Date,
  intervalEnd: Date,
  excludeBookingId?: string
): number {
  const startMs = intervalStart.getTime();
  const endMs = intervalEnd.getTime();
  const events: Array<{ t: number; d: number }> = [];

  for (const a of assignments) {
    if (excludeBookingId && a.bookingId === excludeBookingId) continue;
    if (a.status !== "ASSIGNED" && a.status !== "ACTIVE") continue;
    const cStart = Math.max(startMs, a.assignedStart.getTime());
    const cEnd = Math.min(endMs, a.assignedEnd.getTime());
    if (cEnd <= cStart) continue;
    events.push({ t: cStart, d: 1 });
    events.push({ t: cEnd, d: -1 });
  }

  events.sort((a, b) => a.t - b.t || a.d - b.d);
  let running = 0;
  let peak = 0;
  for (const e of events) {
    running += e.d;
    if (running > peak) peak = running;
  }
  return peak;
}

export interface IntervalCaregiverCoverageResult {
  sufficient: boolean;
  eligibleCaregiversOnDuty: number;
  requiredCaregiversForDemand: number;
  remainingSupervisionSlots: number;
  availableCaregiverIds: string[];
  blockingReasons: string[];
}

/**
 * Evaluates verified caregiver shift coverage, supervision capacity, break gaps,
 * and configured age-group caregiver ratio compliance across every elementary subinterval
 * of `[startTime, endTime)`.
 */
export async function evaluateCaregiverCoverageForInterval(
  params: {
    centerId: string;
    ageGroup: string;
    startTime: Date;
    endTime: Date;
    existingAgeGroupPeakChildren: number;
    overlappingAllocations?: readonly AllocationIntervalLike[];
    requestedChildrenCount: number;
    ratio: ParsedCaregiverRatio | null;
    requiredCertifications?: string[];
    requestedCaregiverIds?: string[];
    excludeBookingId?: string;
    now?: Date;
  },
  executor: DbClientOrTx = db
): Promise<IntervalCaregiverCoverageResult> {
  const blockingReasons: string[] = [];
  const nowMs = (params.now ?? new Date()).getTime();

  if (!params.ratio) {
    return {
      sufficient: false,
      eligibleCaregiversOnDuty: 0,
      requiredCaregiversForDemand: 1,
      remainingSupervisionSlots: 0,
      availableCaregiverIds: [],
      blockingReasons: [
        `Required caregiver-to-child ratio is missing for age group "${params.ageGroup}".`,
      ],
    };
  }

  const [centerCaregivers, shifts, activeAssignments] = await Promise.all([
    executor
      .select()
      .from(caregivers)
      .where(eq(caregivers.centerId, params.centerId)),
    executor
      .select()
      .from(caregiverShifts)
      .where(
        and(
          eq(caregiverShifts.centerId, params.centerId),
          inArray(caregiverShifts.status, [...ACTIVE_SHIFT_STATUSES]),
          lt(caregiverShifts.shiftStart, params.endTime),
          gt(caregiverShifts.shiftEnd, params.startTime)
        )
      ),
    executor
      .select()
      .from(caregiverAssignments)
      .where(
        and(
          eq(caregiverAssignments.centerId, params.centerId),
          inArray(caregiverAssignments.status, [...ACTIVE_ASSIGNMENT_STATUSES]),
          lt(caregiverAssignments.assignedStart, params.endTime),
          gt(caregiverAssignments.assignedEnd, params.startTime)
        )
      ),
  ]);

  const caregiverMap = new Map(centerCaregivers.map((c) => [c.id, c]));
  const assignmentsByCaregiver = new Map<string, typeof activeAssignments>();
  for (const a of activeAssignments) {
    const list = assignmentsByCaregiver.get(a.caregiverId) ?? [];
    list.push(a);
    assignmentsByCaregiver.set(a.caregiverId, list);
  }

  const normalizedAgeGroup = params.ageGroup.trim().toLowerCase();
  const qStartMs = params.startTime.getTime();
  const qEndMs = params.endTime.getTime();

  // Filter shifts to only eligible caregivers & matching age group
  const qualifiedShifts = shifts.filter((shift) => {
    const cg = caregiverMap.get(shift.caregiverId);
    if (!cg) return false;
    const eligibility = evaluateCaregiverEligibility(
      cg,
      params.centerId,
      params.endTime,
      params.requiredCertifications
    );
    if (!eligibility.eligible) return false;
    return (shift.supportedAgeGroups ?? []).some(
      (ag) => ag.trim().toLowerCase() === normalizedAgeGroup
    );
  });

  // Collect event boundaries across [startTime, endTime)
  const bounds = new Set<number>([qStartMs, qEndMs]);
  for (const s of qualifiedShifts) {
    const sStart = Math.max(qStartMs, s.shiftStart.getTime());
    const sEnd = Math.min(qEndMs, s.shiftEnd.getTime());
    if (sEnd > sStart) {
      bounds.add(sStart);
      bounds.add(sEnd);
    }
    for (const br of s.breaks ?? []) {
      const bStart = Math.max(qStartMs, new Date(br.start).getTime());
      const bEnd = Math.min(qEndMs, new Date(br.end).getTime());
      if (bEnd > bStart) {
        bounds.add(bStart);
        bounds.add(bEnd);
      }
    }
  }
  for (const a of activeAssignments) {
    if (params.excludeBookingId && a.bookingId === params.excludeBookingId) {
      continue;
    }
    const aStart = Math.max(qStartMs, a.assignedStart.getTime());
    const aEnd = Math.min(qEndMs, a.assignedEnd.getTime());
    if (aEnd > aStart) {
      bounds.add(aStart);
      bounds.add(aEnd);
    }
  }
  if (params.overlappingAllocations) {
    for (const al of params.overlappingAllocations) {
      if (params.excludeBookingId && al.bookingId === params.excludeBookingId) {
        continue;
      }
      if (
        al.status === "HELD" &&
        (!al.holdExpiresAt || al.holdExpiresAt.getTime() <= nowMs)
      ) {
        continue;
      }
      if (al.ageGroup.trim().toLowerCase() !== normalizedAgeGroup) continue;
      const alStart = Math.max(qStartMs, al.allocationStart.getTime());
      const alEnd = Math.min(qEndMs, al.allocationEnd.getTime());
      if (alEnd > alStart) {
        bounds.add(alStart);
        bounds.add(alEnd);
      }
    }
  }

  const sortedBounds = Array.from(bounds).sort((a, b) => a - b);

  // Also compute full-interval uninterrupted shift capacity per caregiver (needed for named single-shift assignments)
  const fullIntervalCaregiverSlotMap = new Map<string, number>();
  for (const shift of qualifiedShifts) {
    if (
      !shiftCoversIntervalWithoutBreakGap(shift, params.startTime, params.endTime)
    ) {
      continue;
    }
    const cgAssignments = assignmentsByCaregiver.get(shift.caregiverId) ?? [];
    const peakAssigned = computePeakCaregiverAssignments(
      cgAssignments,
      params.startTime,
      params.endTime,
      params.excludeBookingId
    );
    const maxSupervision = Math.min(
      shift.maxConcurrentChildren,
      params.ratio.childrenPerStaff
    );
    const remainingSlots = Math.max(0, maxSupervision - peakAssigned);
    const prev = fullIntervalCaregiverSlotMap.get(shift.caregiverId) ?? 0;
    fullIntervalCaregiverSlotMap.set(
      shift.caregiverId,
      Math.max(prev, remainingSlots)
    );
  }

  let minEligibleCaregiversOnDuty = Number.POSITIVE_INFINITY;
  let maxRequiredCaregiversForDemand = 1;
  let minRemainingSupervisionSlots = Number.POSITIVE_INFINITY;
  let subintervalShortageMsg: string | null = null;

  for (let i = 0; i < sortedBounds.length - 1; i++) {
    const segStartMs = sortedBounds[i]!;
    const segEndMs = sortedBounds[i + 1]!;
    if (segEndMs <= segStartMs) continue;
    const segStart = new Date(segStartMs);
    const segEnd = new Date(segEndMs);

    // Demand in this subinterval
    let existingInSeg = params.existingAgeGroupPeakChildren;
    if (params.overlappingAllocations) {
      existingInSeg = 0;
      for (const al of params.overlappingAllocations) {
        if (
          params.excludeBookingId &&
          al.bookingId === params.excludeBookingId
        ) {
          continue;
        }
        if (
          al.status !== "CONFIRMED" &&
          al.status !== "CHECKED_IN" &&
          al.status !== "HELD"
        ) {
          continue;
        }
        if (
          al.status === "HELD" &&
          (!al.holdExpiresAt || al.holdExpiresAt.getTime() <= nowMs)
        ) {
          continue;
        }
        if (al.ageGroup.trim().toLowerCase() !== normalizedAgeGroup) continue;
        if (
          al.allocationStart.getTime() <= segStartMs &&
          al.allocationEnd.getTime() >= segEndMs
        ) {
          existingInSeg += al.capacityUnits;
        }
      }
    }

    const totalDemandInSeg = existingInSeg + params.requestedChildrenCount;
    const requiredInSeg = Math.ceil(
      (totalDemandInSeg * params.ratio.staffCount) /
        params.ratio.childrenPerStaff
    );

    const segCaregiverSlots = new Map<string, number>();
    for (const shift of qualifiedShifts) {
      if (!shiftCoversIntervalWithoutBreakGap(shift, segStart, segEnd)) {
        continue;
      }
      const cgAssignments = assignmentsByCaregiver.get(shift.caregiverId) ?? [];
      const peakAssignedInSeg = computePeakCaregiverAssignments(
        cgAssignments,
        segStart,
        segEnd,
        params.excludeBookingId
      );
      const maxSupervision = Math.min(
        shift.maxConcurrentChildren,
        params.ratio.childrenPerStaff
      );
      const rem = Math.max(0, maxSupervision - peakAssignedInSeg);
      const prev = segCaregiverSlots.get(shift.caregiverId) ?? 0;
      segCaregiverSlots.set(shift.caregiverId, Math.max(prev, rem));
    }

    const onDutyInSeg = segCaregiverSlots.size;
    // Aggregate remaining supervision capacity across eligible caregivers in this subinterval:
    // Also subtract unnamed allocated children (`existingInSeg` minus already-named assignments in this subinterval)
    let namedAssignedInSeg = 0;
    for (const a of activeAssignments) {
      if (params.excludeBookingId && a.bookingId === params.excludeBookingId) {
        continue;
      }
      if (a.ageGroup.trim().toLowerCase() !== normalizedAgeGroup) continue;
      if (
        a.assignedStart.getTime() <= segStartMs &&
        a.assignedEnd.getTime() >= segEndMs
      ) {
        namedAssignedInSeg += 1;
      }
    }
    const unnamedExistingDemand = Math.max(0, existingInSeg - namedAssignedInSeg);

    let rawSlotsSum = 0;
    for (const slots of segCaregiverSlots.values()) {
      rawSlotsSum += slots;
    }
    const netRemainingInSeg = Math.max(0, rawSlotsSum - unnamedExistingDemand);

    if (onDutyInSeg < minEligibleCaregiversOnDuty) {
      minEligibleCaregiversOnDuty = onDutyInSeg;
    }
    if (requiredInSeg > maxRequiredCaregiversForDemand) {
      maxRequiredCaregiversForDemand = requiredInSeg;
    }
    if (netRemainingInSeg < minRemainingSupervisionSlots) {
      minRemainingSupervisionSlots = netRemainingInSeg;
    }

    if (!subintervalShortageMsg) {
      if (onDutyInSeg === 0) {
        subintervalShortageMsg = `No verified, active caregiver is scheduled without break gaps for age group "${params.ageGroup}" during ${segStart.toISOString()}–${segEnd.toISOString()}.`;
      } else if (onDutyInSeg < requiredInSeg) {
        subintervalShortageMsg = `Insufficient verified caregiver coverage for ratio ${params.ratio.formatted}: ${onDutyInSeg} eligible caregiver(s) on duty, ${requiredInSeg} required for ${totalDemandInSeg} child(ren).`;
      } else if (netRemainingInSeg < params.requestedChildrenCount) {
        subintervalShortageMsg = `Scheduled caregivers do not have sufficient remaining supervision capacity (${netRemainingInSeg} remaining, ${params.requestedChildrenCount} requested).`;
      }
    }
  }

  const eligibleCaregiversOnDuty = Number.isFinite(minEligibleCaregiversOnDuty)
    ? minEligibleCaregiversOnDuty
    : 0;
  const remainingSupervisionSlots = Number.isFinite(
    minRemainingSupervisionSlots
  )
    ? minRemainingSupervisionSlots
    : 0;

  if (subintervalShortageMsg) {
    blockingReasons.push(subintervalShortageMsg);
  }

  const availableCaregiverIds: string[] = [];
  for (const [cgId, slots] of fullIntervalCaregiverSlotMap.entries()) {
    if (slots >= 1) {
      availableCaregiverIds.push(cgId);
    }
  }

  // If specific named caregiverIds were explicitly requested, verify each one strictly
  if (params.requestedCaregiverIds && params.requestedCaregiverIds.length > 0) {
    for (const reqCgId of Array.from(new Set(params.requestedCaregiverIds))) {
      const cg = caregiverMap.get(reqCgId);
      if (!cg) {
        blockingReasons.push(
          `Requested caregiver (${reqCgId}) does not belong to this daycare centre.`
        );
        continue;
      }
      const elig = evaluateCaregiverEligibility(
        cg,
        params.centerId,
        params.endTime,
        params.requiredCertifications
      );
      if (!elig.eligible) {
        blockingReasons.push(...elig.reasons);
        continue;
      }
      const remaining = fullIntervalCaregiverSlotMap.get(reqCgId);
      if (remaining === undefined) {
        blockingReasons.push(
          `Caregiver ${cg.fullName} does not have an active uninterrupted shift supporting "${params.ageGroup}" for the requested interval.`
        );
      } else if (remaining < 1) {
        blockingReasons.push(
          `Caregiver ${cg.fullName} has reached maximum simultaneous supervision capacity during this interval.`
        );
      }
    }
  }

  return {
    sufficient: blockingReasons.length === 0,
    eligibleCaregiversOnDuty,
    requiredCaregiversForDemand: maxRequiredCaregiversForDemand,
    remainingSupervisionSlots,
    availableCaregiverIds,
    blockingReasons,
  };
}

export {
  computePeakCaregiverAssignments,
  shiftCoversIntervalWithoutBreakGap,
};

export async function listCaregiverShifts(params: {
  caregiverId: string;
  startTime?: Date;
  endTime?: Date;
}) {
  const [cg] = await db
    .select()
    .from(caregivers)
    .where(eq(caregivers.id, params.caregiverId))
    .limit(1);

  if (!cg) {
    throw new AdminAuthError("CAREGIVER_NOT_FOUND", "Caregiver not found.", 404);
  }

  const conditions = [eq(caregiverShifts.caregiverId, cg.id)];
  if (params.startTime && params.endTime) {
    conditions.push(lt(caregiverShifts.shiftStart, params.endTime));
    conditions.push(gt(caregiverShifts.shiftEnd, params.startTime));
  }

  const rows = await db
    .select()
    .from(caregiverShifts)
    .where(and(...conditions))
    .orderBy(desc(caregiverShifts.shiftStart));

  return {
    caregiver: {
      id: cg.id,
      centerId: cg.centerId,
      fullName: cg.fullName,
      roleTitle: cg.roleTitle,
      backgroundCheckStatus: cg.backgroundCheckStatus,
      isActive: cg.isActive,
      verificationExpiresAt: cg.verificationExpiresAt?.toISOString() ?? null,
    },
    shifts: rows.map((s) => ({
      ...s,
      shiftStart: s.shiftStart.toISOString(),
      shiftEnd: s.shiftEnd.toISOString(),
      createdAt: s.createdAt.toISOString(),
      updatedAt: s.updatedAt.toISOString(),
    })),
  };
}

export async function createCaregiverShift(params: {
  caregiverId: string;
  centerId?: string;
  shiftStart: Date;
  shiftEnd: Date;
  supportedAgeGroups: string[];
  maxConcurrentChildren: number;
  breaks?: CaregiverShiftBreak[];
  notes?: string;
  admin: OperationalCaller;
  ipAddress?: string;
  userAgent?: string;
}) {
  const actorCtx = resolveOperationActorContext(params.admin);
  if (params.shiftEnd.getTime() <= params.shiftStart.getTime()) {
    throw new AdminAuthError(
      "INVALID_SHIFT_INTERVAL",
      "Shift end time must be strictly after shift start time.",
      400
    );
  }

  const breaks = params.breaks ?? [];
  validateBreaksInsideShift(params.shiftStart, params.shiftEnd, breaks);

  const [cg] = await db
    .select()
    .from(caregivers)
    .where(eq(caregivers.id, params.caregiverId))
    .limit(1);

  if (!cg) {
    throw new AdminAuthError("CAREGIVER_NOT_FOUND", "Caregiver not found.", 404);
  }

  const targetCenterId = params.centerId ?? cg.centerId;
  if (isProviderActor(params.admin)) {
    const [targetCenter] = await db
      .select({ id: centers.id, providerId: centers.providerId })
      .from(centers)
      .where(eq(centers.id, targetCenterId))
      .limit(1);
    if (!targetCenter || targetCenter.providerId !== params.admin.providerId) {
      throw new AdminAuthError(
        "CROSS_PROVIDER_ACCESS_DENIED",
        "Providers cannot schedule caregiver shifts for another provider's centre.",
        403
      );
    }
  }
  const elig = evaluateCaregiverEligibility(cg, targetCenterId, params.shiftEnd);
  if (!elig.eligible) {
    throw new AdminAuthError(
      "CAREGIVER_INELIGIBLE_FOR_SHIFT",
      elig.reasons.join(" "),
      400
    );
  }

  return db.transaction(async (tx) => {
    await acquireCenterCapacityLocks(tx, [targetCenterId]);

    const overlapping = await tx
      .select()
      .from(caregiverShifts)
      .where(
        and(
          eq(caregiverShifts.caregiverId, cg.id),
          inArray(caregiverShifts.status, [...ACTIVE_SHIFT_STATUSES]),
          lt(caregiverShifts.shiftStart, params.shiftEnd),
          gt(caregiverShifts.shiftEnd, params.shiftStart)
        )
      );

    if (overlapping.length > 0) {
      throw new AdminAuthError(
        "CAREGIVER_SHIFT_CONFLICT",
        `Caregiver ${cg.fullName} already has an overlapping active shift during this interval.`,
        409
      );
    }

    const now = new Date();
    const [created] = await tx
      .insert(caregiverShifts)
      .values({
        caregiverId: cg.id,
        centerId: targetCenterId,
        shiftStart: params.shiftStart,
        shiftEnd: params.shiftEnd,
        status: "SCHEDULED",
        supportedAgeGroups: params.supportedAgeGroups,
        maxConcurrentChildren: params.maxConcurrentChildren,
        breaks,
        notes: params.notes ?? null,
        createdBy: params.admin.id,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "CAREGIVER_SHIFT_CREATED",
        entityType: "CAREGIVER_SHIFT",
        entityId: created.id,
        summary: `Scheduled shift for verified caregiver ${cg.fullName} (${params.shiftStart.toISOString()} – ${params.shiftEnd.toISOString()})`,
        newState: {
          ...actorCtx.auditFields,
          caregiverId: cg.id,
          centerId: targetCenterId,
          supportedAgeGroups: params.supportedAgeGroups,
          maxConcurrentChildren: params.maxConcurrentChildren,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return {
      ...created,
      shiftStart: created.shiftStart.toISOString(),
      shiftEnd: created.shiftEnd.toISOString(),
      createdAt: created.createdAt.toISOString(),
      updatedAt: created.updatedAt.toISOString(),
    };
  });
}

/**
 * Flags confirmed/checked-in bookings impacted by a caregiver shift change/cancellation/absence
 * WITHOUT ever silently cancelling confirmed bookings.
 */
async function flagAffectedBookingsForShiftChange(
  tx: DbClientOrTx,
  params: {
    shiftId: string;
    caregiverId: string;
    centerId: string;
    oldStart: Date;
    oldEnd: Date;
    newStart?: Date;
    newEnd?: Date;
    newStatus: string;
    newBreaks?: CaregiverShiftBreak[];
    reason: string;
    now: Date;
  }
): Promise<{ affectedBookingIds: string[]; outboxIds: string[] }> {
  const [ assignments, centerCaregivers, candidateShifts ] = await Promise.all([
    tx
      .select()
      .from(caregiverAssignments)
      .where(
        and(
          eq(caregiverAssignments.caregiverId, params.caregiverId),
          eq(caregiverAssignments.centerId, params.centerId),
          inArray(caregiverAssignments.status, [...ACTIVE_ASSIGNMENT_STATUSES]),
          lt(caregiverAssignments.assignedStart, params.oldEnd),
          gt(caregiverAssignments.assignedEnd, params.oldStart)
        )
      ),
    tx
      .select()
      .from(caregivers)
      .where(eq(caregivers.centerId, params.centerId)),
    tx
      .select()
      .from(caregiverShifts)
      .where(
        and(
          eq(caregiverShifts.centerId, params.centerId),
          ne(caregiverShifts.caregiverId, params.caregiverId),
          inArray(caregiverShifts.status, [...ACTIVE_SHIFT_STATUSES]),
          lt(caregiverShifts.shiftStart, params.oldEnd),
          gt(caregiverShifts.shiftEnd, params.oldStart)
        )
      ),
  ]);

  const cgById = new Map(centerCaregivers.map((c) => [c.id, c]));
  const affectedBookingIds: string[] = [];
  const outboxIds: string[] = [];

  for (const assign of assignments) {
    const lostCoverage =
      params.newStatus === "CANCELLED" ||
      params.newStatus === "ABSENT" ||
      !params.newStart ||
      !params.newEnd ||
      !shiftCoversIntervalWithoutBreakGap(
        {
          shiftStart: params.newStart,
          shiftEnd: params.newEnd,
          breaks: params.newBreaks ?? [],
        },
        assign.assignedStart,
        assign.assignedEnd
      );

    if (!lostCoverage) continue;

    await tx
      .update(caregiverAssignments)
      .set({
        status: "REASSIGNMENT_REQUIRED",
        updatedAt: params.now,
      })
      .where(eq(caregiverAssignments.id, assign.id));

    const [bk] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, assign.bookingId))
      .limit(1);

    if (bk && (bk.status === "CONFIRMED" || bk.status === "CHECKED_IN")) {
      affectedBookingIds.push(bk.id);

      // Compute verified replacement caregiver suggestions at the same centre
      const suggestedReplacements: Array<{
        caregiverId: string;
        fullName: string;
        shiftId: string;
      }> = [];
      for (const cs of candidateShifts) {
        const candCg = cgById.get(cs.caregiverId);
        if (!candCg) continue;
        const elig = evaluateCaregiverEligibility(
          candCg,
          params.centerId,
          assign.assignedEnd
        );
        if (!elig.eligible) continue;
        const supportsGroup = (cs.supportedAgeGroups ?? []).some(
          (g) => g.trim().toLowerCase() === assign.ageGroup.trim().toLowerCase()
        );
        if (
          supportsGroup &&
          shiftCoversIntervalWithoutBreakGap(
            cs,
            assign.assignedStart,
            assign.assignedEnd
          )
        ) {
          suggestedReplacements.push({
            caregiverId: candCg.id,
            fullName: candCg.fullName,
            shiftId: cs.id,
          });
        }
      }

      const suggestionNote =
        suggestedReplacements.length > 0
          ? ` Suggested verified replacement(s): ${suggestedReplacements.map((s) => s.fullName).join(", ")}.`
          : " No uninterrupted replacement shift currently scheduled; schedule a verified caregiver.";

      await tx
        .update(bookings)
        .set({
          hasConflict: true,
          staffingFlagged: true,
          staffingFlagReason: `Assigned caregiver unavailable (${params.newStatus}): ${params.reason}. Reassignment required.${suggestionNote}`,
          updatedAt: params.now,
        })
        .where(eq(bookings.id, bk.id));

      const outboxId = await enqueueBookingNotification(
        {
          bookingId: bk.id,
          audienceRole: "ADMIN",
          eventType: "SCHEDULE_CHANGE_AFFECTED",
          title: `Caregiver Reassignment Required (${bk.bookingReference})`,
          message: `A caregiver shift change (${params.newStatus}) affected booking ${bk.bookingReference}. The reservation remains ${bk.status} and requires caregiver reassignment.${suggestionNote}`,
          metadata: {
            shiftId: params.shiftId,
            caregiverId: params.caregiverId,
            suggestedReplacements,
          },
        },
        tx
      );
      if (outboxId) outboxIds.push(outboxId);
    }
  }

  return { affectedBookingIds, outboxIds };
}

export async function updateCaregiverShift(params: {
  shiftId: string;
  shiftStart?: Date;
  shiftEnd?: Date;
  status?: CaregiverShiftStatus;
  supportedAgeGroups?: string[];
  maxConcurrentChildren?: number;
  breaks?: CaregiverShiftBreak[];
  notes?: string;
  reason?: string;
  admin: OperationalCaller;
  ipAddress?: string;
  userAgent?: string;
}) {
  const actorCtx = resolveOperationActorContext(params.admin);
  const txResult = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(caregiverShifts)
      .where(eq(caregiverShifts.id, params.shiftId))
      .limit(1);

    if (!existing) {
      throw new AdminAuthError("SHIFT_NOT_FOUND", "Caregiver shift not found.", 404);
    }
    if (isProviderActor(params.admin)) {
      const [shiftCenter] = await tx
        .select({ id: centers.id, providerId: centers.providerId })
        .from(centers)
        .where(eq(centers.id, existing.centerId))
        .limit(1);
      if (!shiftCenter || shiftCenter.providerId !== params.admin.providerId) {
        throw new AdminAuthError(
          "CROSS_PROVIDER_ACCESS_DENIED",
          "Providers cannot modify caregiver shifts belonging to another provider.",
          403
        );
      }
    }

    await acquireCenterCapacityLocks(tx, [existing.centerId]);

    const nextStart = params.shiftStart ?? existing.shiftStart;
    const nextEnd = params.shiftEnd ?? existing.shiftEnd;
    const nextStatus = params.status ?? (existing.status as CaregiverShiftStatus);
    const nextBreaks = params.breaks ?? existing.breaks ?? [];

    if (nextEnd.getTime() <= nextStart.getTime()) {
      throw new AdminAuthError(
        "INVALID_SHIFT_INTERVAL",
        "Updated shiftEnd must be strictly after shiftStart.",
        400
      );
    }

    validateBreaksInsideShift(nextStart, nextEnd, nextBreaks);

    if (nextStatus === "SCHEDULED" || nextStatus === "ACTIVE") {
      const overlapping = await tx
        .select()
        .from(caregiverShifts)
        .where(
          and(
            eq(caregiverShifts.caregiverId, existing.caregiverId),
            ne(caregiverShifts.id, existing.id),
            inArray(caregiverShifts.status, [...ACTIVE_SHIFT_STATUSES]),
            lt(caregiverShifts.shiftStart, nextEnd),
            gt(caregiverShifts.shiftEnd, nextStart)
          )
        );
      if (overlapping.length > 0) {
        throw new AdminAuthError(
          "CAREGIVER_SHIFT_CONFLICT",
          "Updated shift window overlaps with another active shift for this caregiver.",
          409
        );
      }
    }

    const now = new Date();
    const [updated] = await tx
      .update(caregiverShifts)
      .set({
        shiftStart: nextStart,
        shiftEnd: nextEnd,
        status: nextStatus,
        supportedAgeGroups:
          params.supportedAgeGroups ?? existing.supportedAgeGroups,
        maxConcurrentChildren:
          params.maxConcurrentChildren ?? existing.maxConcurrentChildren,
        breaks: nextBreaks,
        notes: params.notes !== undefined ? params.notes : existing.notes,
        updatedAt: now,
      })
      .where(eq(caregiverShifts.id, existing.id))
      .returning();

    const { affectedBookingIds, outboxIds } =
      await flagAffectedBookingsForShiftChange(tx, {
        shiftId: existing.id,
        caregiverId: existing.caregiverId,
        centerId: existing.centerId,
        oldStart: existing.shiftStart,
        oldEnd: existing.shiftEnd,
        newStart: nextStart,
        newEnd: nextEnd,
        newStatus: nextStatus,
        newBreaks: nextBreaks,
        reason: params.reason ?? "Caregiver schedule updated",
        now,
      });

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "CAREGIVER_SHIFT_UPDATED",
        entityType: "CAREGIVER_SHIFT",
        entityId: updated.id,
        summary: `Updated caregiver shift (${existing.status} -> ${nextStatus}). Affected bookings flagged: ${affectedBookingIds.length}`,
        previousState: {
          status: existing.status,
          shiftStart: existing.shiftStart.toISOString(),
          shiftEnd: existing.shiftEnd.toISOString(),
        },
        newState: {
          ...actorCtx.auditFields,
          status: nextStatus,
          shiftStart: nextStart.toISOString(),
          shiftEnd: nextEnd.toISOString(),
          affectedBookingIds,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return {
      shift: {
        ...updated,
        shiftStart: updated.shiftStart.toISOString(),
        shiftEnd: updated.shiftEnd.toISOString(),
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      },
      affectedBookingIds,
      outboxIds,
    };
  });

  await flushBookingNotificationOutbox(txResult.outboxIds);
  return {
    shift: txResult.shift,
    affectedBookingIds: txResult.affectedBookingIds,
  };
}

export async function cancelCaregiverShift(params: {
  shiftId: string;
  reason?: string;
  admin: OperationalCaller;
  ipAddress?: string;
  userAgent?: string;
}) {
  return updateCaregiverShift({
    shiftId: params.shiftId,
    status: "CANCELLED",
    reason: params.reason ?? "Caregiver shift cancelled by administrator",
    admin: params.admin,
    ipAddress: params.ipAddress,
    userAgent: params.userAgent,
  });
}

async function lockRowForUpdate<T>(queryBuilder: {
  for?: (strength: "update") => Promise<T[]>;
  then: PromiseLike<T[]>["then"];
}): Promise<T[]> {
  if (typeof queryBuilder.for === "function") {
    return queryBuilder.for("update");
  }
  return queryBuilder as unknown as Promise<T[]>;
}

/**
 * Authoritative, single-source caregiver assignment validator & writer inside an active
 * PostgreSQL transaction (`tx`). Shared across booking confirmation, rescheduling,
 * manual caregiver assignment, and reassignment recovery.
 *
 * Enforces:
 * 1. Caregiver belongs to `centerId`, is `isActive`, `VERIFIED` (not `SUSPENDED`), and non-expired.
 * 2. Active uninterrupted shift (`SCHEDULED` or `ACTIVE`) covers `[startTime, endTime)` without break overlap.
 * 3. Shift supports `ageGroup`.
 * 4. Prevents duplicate active assignment of the same caregiver to the same booking.
 * 5. Enforces the most restrictive applicable supervision limit:
 *    `Math.min(coveringShift.maxConcurrentChildren, parsedRatio.childrenPerStaff)`.
 */
export async function validateAndCreateCaregiverAssignmentInsideTx(
  tx: DbClientOrTx,
  params: {
    bookingId: string;
    centerId: string;
    ageGroup: string;
    startTime: Date;
    endTime: Date;
    caregiverId: string;
    shiftId?: string;
    assignmentStatus?: "ASSIGNED" | "ACTIVE";
    assignedBy: string;
    now: Date;
  }
) {
  const [cgRows, activeRules] = await Promise.all([
    tx
      .select()
      .from(caregivers)
      .where(eq(caregivers.id, params.caregiverId))
      .limit(1),
    tx
      .select()
      .from(capacityRules)
      .where(
        and(
          eq(capacityRules.centerId, params.centerId),
          eq(capacityRules.isActive, true)
        )
      ),
  ]);

  const cg = cgRows[0];
  if (!cg) {
    throw new AdminAuthError(
      "CAREGIVER_NOT_FOUND",
      "Caregiver not found.",
      404
    );
  }

  if (cg.centerId !== params.centerId) {
    throw new AdminAuthError(
      "CAREGIVER_INELIGIBLE",
      `Caregiver ${cg.fullName} does not belong to this daycare centre.`,
      400
    );
  }

  const elig = evaluateCaregiverEligibility(
    cg,
    params.centerId,
    params.endTime
  );
  if (!elig.eligible) {
    throw new AdminAuthError(
      "CAREGIVER_INELIGIBLE",
      elig.reasons.join(" "),
      400
    );
  }

  const normAgeGroup = params.ageGroup.trim().toLowerCase();
  const matchedRule = activeRules.find(
    (r) => r.ageGroup.trim().toLowerCase() === normAgeGroup
  );
  const parsedRatio = matchedRule ? parseCaregiverRatio(matchedRule) : null;

  const shifts = await tx
    .select()
    .from(caregiverShifts)
    .where(
      and(
        eq(caregiverShifts.caregiverId, cg.id),
        eq(caregiverShifts.centerId, params.centerId),
        inArray(caregiverShifts.status, [...ACTIVE_SHIFT_STATUSES]),
        lt(caregiverShifts.shiftStart, params.endTime),
        gt(caregiverShifts.shiftEnd, params.startTime)
      )
    );

  const coveringShift = shifts.find((s) => {
    if (params.shiftId && s.id !== params.shiftId) return false;
    const supportsGroup =
      normAgeGroup === "general" ||
      (s.supportedAgeGroups ?? []).some(
        (g) => g.trim().toLowerCase() === normAgeGroup
      );
    return (
      supportsGroup &&
      shiftCoversIntervalWithoutBreakGap(s, params.startTime, params.endTime)
    );
  });

  if (!coveringShift) {
    throw new AdminAuthError(
      "CAREGIVER_SHIFT_COVERAGE_MISSING",
      `Caregiver ${cg.fullName} does not have an active uninterrupted shift (without scheduled break gaps) covering this booking interval and age group "${params.ageGroup}".`,
      409
    );
  }

  const existingAssignments = await tx
    .select()
    .from(caregiverAssignments)
    .where(
      and(
        eq(caregiverAssignments.caregiverId, cg.id),
        inArray(caregiverAssignments.status, [...ACTIVE_ASSIGNMENT_STATUSES]),
        lt(caregiverAssignments.assignedStart, params.endTime),
        gt(caregiverAssignments.assignedEnd, params.startTime)
      )
    );

  if (existingAssignments.some((a) => a.bookingId === params.bookingId)) {
    throw new AdminAuthError(
      "CAREGIVER_ALREADY_ASSIGNED",
      `Caregiver ${cg.fullName} is already actively assigned to this booking.`,
      409
    );
  }

  const peakAssigned = computePeakCaregiverAssignments(
    existingAssignments,
    params.startTime,
    params.endTime,
    params.bookingId
  );

  const maxAllowed = parsedRatio
    ? Math.min(
        coveringShift.maxConcurrentChildren,
        parsedRatio.childrenPerStaff
      )
    : coveringShift.maxConcurrentChildren;

  if (peakAssigned >= maxAllowed) {
    throw new AdminAuthError(
      "CAREGIVER_SUPERVISION_CAPACITY_EXCEEDED",
      `Caregiver ${cg.fullName} is already at maximum simultaneous supervision capacity (${peakAssigned}/${maxAllowed}${parsedRatio ? ` under ratio ${parsedRatio.formatted} and shift limit ${coveringShift.maxConcurrentChildren}` : ""}) during this interval.`,
      409
    );
  }

  const [created] = await tx
    .insert(caregiverAssignments)
    .values({
      bookingId: params.bookingId,
      caregiverId: cg.id,
      centerId: params.centerId,
      shiftId: coveringShift.id,
      ageGroup: params.ageGroup,
      assignedStart: params.startTime,
      assignedEnd: params.endTime,
      status: params.assignmentStatus ?? "ASSIGNED",
      assignedBy: params.assignedBy,
      createdAt: params.now,
      updatedAt: params.now,
    })
    .returning();

  return { created, caregiver: cg, coveringShift, maxAllowed };
}

/**
 * Recalculates complete interval caregiver & ratio coverage for a booking (and any
 * overlapping flagged bookings at the same centre) BEFORE clearing `staffingFlagged`.
 *
 * `staffingFlagged` is cleared ONLY when:
 * 1. Every `REASSIGNMENT_REQUIRED` assignment on the booking has been replaced,
 * 2. Centre `staffingAssignmentMode` (`NAMED_SHIFT_REQUIRED` vs roster) is satisfied, AND
 * 3. `evaluateCaregiverCoverageForInterval` confirms zero ratio or break subinterval gaps
 *    across the entire `[booking.startTime, booking.endTime)` window.
 */
export async function recalculateBookingStaffingRecoveryInsideTx(
  tx: DbClientOrTx,
  params: {
    centerId: string;
    primaryBookingId: string;
    intervalStart: Date;
    intervalEnd: Date;
    now: Date;
  }
): Promise<{
  primaryStaffingFlagged: boolean;
  primaryStaffingFlagReason: string | null;
  remainingCoverageGaps: string[];
  outboxIds: string[];
}> {
  const [policyRows, activeRules, centerAllocs, candidateBookings, centerAssignments] =
    await Promise.all([
      tx
        .select()
        .from(centerBookingPolicies)
        .where(eq(centerBookingPolicies.centerId, params.centerId))
        .limit(1),
      tx
        .select()
        .from(capacityRules)
        .where(
          and(
            eq(capacityRules.centerId, params.centerId),
            eq(capacityRules.isActive, true)
          )
        ),
      tx
        .select()
        .from(bookingAllocations)
        .where(
          and(
            eq(bookingAllocations.centerId, params.centerId),
            inArray(bookingAllocations.status, [
              ...CAPACITY_CONSUMING_ALLOCATION_STATUSES,
            ]),
            lt(bookingAllocations.allocationStart, params.intervalEnd),
            gt(bookingAllocations.allocationEnd, params.intervalStart)
          )
        ),
      tx
        .select()
        .from(bookings)
        .where(
          and(
            eq(bookings.centerId, params.centerId),
            lt(bookings.startTime, params.intervalEnd),
            gt(bookings.endTime, params.intervalStart)
          )
        ),
      tx
        .select()
        .from(caregiverAssignments)
        .where(
          and(
            eq(caregiverAssignments.centerId, params.centerId),
            lt(caregiverAssignments.assignedStart, params.intervalEnd),
            gt(caregiverAssignments.assignedEnd, params.intervalStart)
          )
        ),
    ]);

  const policy = policyRows[0] ?? null;
  const outboxIds: string[] = [];
  let primaryStaffingFlagged = false;
  let primaryStaffingFlagReason: string | null = null;
  let primaryGaps: string[] = [];

  const bookingsToEvaluate = candidateBookings.filter(
    (b) =>
      b.id === params.primaryBookingId ||
      (b.staffingFlagged &&
        (b.status === "CONFIRMED" || b.status === "CHECKED_IN"))
  );

  for (const bk of bookingsToEvaluate) {
    const gaps: string[] = [];
    const bkAssignments = centerAssignments.filter((a) => a.bookingId === bk.id);
    const unresolvedReassignments = bkAssignments.filter(
      (a) => a.status === "REASSIGNMENT_REQUIRED"
    );
    const activeNamedAssignments = bkAssignments.filter(
      (a) => a.status === "ASSIGNED" || a.status === "ACTIVE"
    );

    if (unresolvedReassignments.length > 0) {
      gaps.push(
        `${unresolvedReassignments.length} caregiver assignment(s) still require verified replacement.`
      );
    }

    if (
      policy?.staffingAssignmentMode === "NAMED_SHIFT_REQUIRED" &&
      activeNamedAssignments.length === 0
    ) {
      gaps.push(
        "Centre policy requires at least one active named shift-verified caregiver assignment."
      );
    }

    const ageGroup = bk.ageGroup || "General";
    const matchedRule = activeRules.find(
      (r) => r.ageGroup.trim().toLowerCase() === ageGroup.trim().toLowerCase()
    );
    const ratio: ParsedCaregiverRatio = matchedRule
      ? parseCaregiverRatio(matchedRule)
      : { staffCount: 1, childrenPerStaff: 4, formatted: "1:4" };

    const coverage = await evaluateCaregiverCoverageForInterval(
      {
        centerId: bk.centerId,
        ageGroup,
        startTime: bk.startTime,
        endTime: bk.endTime,
        existingAgeGroupPeakChildren: 0,
        overlappingAllocations: centerAllocs,
        requestedChildrenCount: 1,
        ratio,
        excludeBookingId: bk.id,
        now: params.now,
      },
      tx
    );

    if (!coverage.sufficient) {
      gaps.push(...coverage.blockingReasons);
    }

    if (gaps.length === 0) {
      if (bk.staffingFlagged) {
        await tx
          .update(bookings)
          .set({
            staffingFlagged: false,
            staffingFlagReason: null,
            hasConflict: false,
            updatedAt: params.now,
          })
          .where(eq(bookings.id, bk.id));
      }
      if (bk.id === params.primaryBookingId) {
        primaryStaffingFlagged = false;
        primaryStaffingFlagReason = null;
        primaryGaps = [];
      }
    } else {
      const updatedReason = `Remaining staffing gap: ${gaps.join(" ")}`;
      const shouldKeepOrSetFlag =
        bk.staffingFlagged ||
        bk.status === "CONFIRMED" ||
        bk.status === "CHECKED_IN";

      if (shouldKeepOrSetFlag) {
        await tx
          .update(bookings)
          .set({
            staffingFlagged: true,
            hasConflict: true,
            staffingFlagReason: updatedReason,
            updatedAt: params.now,
          })
          .where(eq(bookings.id, bk.id));
      }

      if (bk.id === params.primaryBookingId) {
        primaryStaffingFlagged = shouldKeepOrSetFlag;
        primaryStaffingFlagReason = shouldKeepOrSetFlag ? updatedReason : null;
        primaryGaps = gaps;

        if (shouldKeepOrSetFlag) {
          const alertId = await enqueueBookingNotification(
            {
              bookingId: bk.id,
              audienceRole: "ADMIN",
              eventType: "SCHEDULE_CHANGE_AFFECTED",
              title: `Partial Staffing Coverage — Gap Remains (${bk.bookingReference})`,
              message: `A caregiver was assigned to booking ${bk.bookingReference}, but full interval ratio coverage is not yet satisfied. ${updatedReason}`,
              metadata: {
                remainingCoverageGaps: gaps,
              },
            },
            tx
          );
          if (alertId) outboxIds.push(alertId);
        }
      }
    }
  }

  return {
    primaryStaffingFlagged,
    primaryStaffingFlagReason,
    remainingCoverageGaps: primaryGaps,
    outboxIds,
  };
}

export async function assignCaregiverToBooking(params: {
  bookingId: string;
  caregiverId: string;
  shiftId?: string;
  reason?: string;
  admin: OperationalCaller;
  ipAddress?: string;
  userAgent?: string;
}) {
  const actorCtx = resolveOperationActorContext(params.admin);
  const txResult = await db.transaction(async (tx) => {
    const [preBooking] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, params.bookingId))
      .limit(1);

    if (!preBooking) {
      throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
    }
    if (isProviderActor(params.admin) && preBooking.providerId !== params.admin.providerId) {
      throw new AdminAuthError(
        "CROSS_PROVIDER_ACCESS_DENIED",
        "Providers cannot assign caregivers to another provider's booking.",
        403
      );
    }

    await acquireCenterCapacityLocks(tx, [preBooking.centerId]);

    const [booking] = await lockRowForUpdate(
      tx
        .select()
        .from(bookings)
        .where(eq(bookings.id, params.bookingId))
        .limit(1)
    );

    if (!booking) {
      throw new AdminAuthError("BOOKING_NOT_FOUND", "Booking not found.", 404);
    }

    if (
      booking.status !== "CONFIRMED" &&
      booking.status !== "CHECKED_IN" &&
      booking.status !== "REQUESTED"
    ) {
      throw new AdminAuthError(
        "BOOKING_NOT_ASSIGNABLE",
        `Cannot assign a caregiver to a booking in status ${booking.status}.`,
        400
      );
    }

    const now = new Date();
    const ageGroup = booking.ageGroup || "General";

    const { created, caregiver: cg, coveringShift, maxAllowed } =
      await validateAndCreateCaregiverAssignmentInsideTx(tx, {
        bookingId: booking.id,
        centerId: booking.centerId,
        ageGroup,
        startTime: booking.startTime,
        endTime: booking.endTime,
        caregiverId: params.caregiverId,
        shiftId: params.shiftId,
        assignmentStatus:
          booking.status === "CHECKED_IN" ? "ACTIVE" : "ASSIGNED",
        assignedBy: params.admin.id,
        now,
      });

    // Replace at most ONE pending `REASSIGNMENT_REQUIRED` slot on this booking
    const pendingReassignments = await tx
      .select()
      .from(caregiverAssignments)
      .where(
        and(
          eq(caregiverAssignments.bookingId, booking.id),
          eq(caregiverAssignments.status, "REASSIGNMENT_REQUIRED")
        )
      );

    if (pendingReassignments.length > 0) {
      await tx
        .update(caregiverAssignments)
        .set({
          status: "RELEASED",
          updatedAt: now,
        })
        .where(eq(caregiverAssignments.id, pendingReassignments[0]!.id));
    }

    const recovery = await recalculateBookingStaffingRecoveryInsideTx(tx, {
      centerId: booking.centerId,
      primaryBookingId: booking.id,
      intervalStart: booking.startTime,
      intervalEnd: booking.endTime,
      now,
    });

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "CAREGIVER_ASSIGNED_TO_BOOKING",
        entityType: "BOOKING",
        entityId: booking.id,
        summary: `Assigned verified caregiver ${cg.fullName} to booking ${booking.bookingReference} (staffingFlagged=${recovery.primaryStaffingFlagged}).`,
        newState: {
          ...actorCtx.auditFields,
          assignmentId: created.id,
          caregiverId: cg.id,
          shiftId: coveringShift.id,
          maxAllowedSupervision: maxAllowed,
          staffingFlagged: recovery.primaryStaffingFlagged,
          remainingCoverageGaps: recovery.remainingCoverageGaps,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return {
      assignment: {
        ...created,
        assignedStart: created.assignedStart.toISOString(),
        assignedEnd: created.assignedEnd.toISOString(),
        createdAt: created.createdAt.toISOString(),
        updatedAt: created.updatedAt.toISOString(),
        staffingFlagged: recovery.primaryStaffingFlagged,
        staffingFlagReason: recovery.primaryStaffingFlagReason,
        remainingCoverageGaps: recovery.remainingCoverageGaps,
      },
      outboxIds: recovery.outboxIds,
    };
  });

  await flushBookingNotificationOutbox(txResult.outboxIds);
  return txResult.assignment;
}

export async function getCenterCaregiverCoverage(params: {
  centerId: string;
  startTime: Date;
  endTime: Date;
}) {
  const [center] = await db
    .select({ id: centers.id, name: centers.name, timezone: centers.timezone })
    .from(centers)
    .where(eq(centers.id, params.centerId))
    .limit(1);

  if (!center) {
    throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
  }

  const [centerCaregivers, shifts, assignments, flaggedBookings] =
    await Promise.all([
      db
        .select()
        .from(caregivers)
        .where(eq(caregivers.centerId, center.id)),
      db
        .select()
        .from(caregiverShifts)
        .where(
          and(
            eq(caregiverShifts.centerId, center.id),
            lt(caregiverShifts.shiftStart, params.endTime),
            gt(caregiverShifts.shiftEnd, params.startTime)
          )
        ),
      db
        .select()
        .from(caregiverAssignments)
        .where(
          and(
            eq(caregiverAssignments.centerId, center.id),
            lt(caregiverAssignments.assignedStart, params.endTime),
            gt(caregiverAssignments.assignedEnd, params.startTime)
          )
        ),
      db
        .select({
          id: bookings.id,
          bookingReference: bookings.bookingReference,
          status: bookings.status,
          startTime: bookings.startTime,
          endTime: bookings.endTime,
          staffingFlagReason: bookings.staffingFlagReason,
        })
        .from(bookings)
        .where(
          and(
            eq(bookings.centerId, center.id),
            eq(bookings.staffingFlagged, true)
          )
        ),
    ]);

  const roster = centerCaregivers.map((cg) => {
    const eligibility = evaluateCaregiverEligibility(
      cg,
      center.id,
      params.endTime
    );
    const cgShifts = shifts
      .filter((s) => s.caregiverId === cg.id)
      .map((s) => ({
        id: s.id,
        shiftStart: s.shiftStart.toISOString(),
        shiftEnd: s.shiftEnd.toISOString(),
        status: s.status,
        supportedAgeGroups: s.supportedAgeGroups,
        maxConcurrentChildren: s.maxConcurrentChildren,
        breaks: s.breaks,
      }));
    const cgAssignments = assignments.filter(
      (a) =>
        a.caregiverId === cg.id &&
        (a.status === "ASSIGNED" || a.status === "ACTIVE")
    );

    return {
      caregiverId: cg.id,
      fullName: cg.fullName,
      roleTitle: cg.roleTitle,
      backgroundCheckStatus: cg.backgroundCheckStatus,
      isActive: cg.isActive,
      verificationExpiresAt: cg.verificationExpiresAt?.toISOString() ?? null,
      eligibleForInterval: eligibility.eligible,
      ineligibilityReasons: eligibility.reasons,
      shifts: cgShifts,
      activeAssignmentsCount: cgAssignments.length,
    };
  });

  return {
    centerId: center.id,
    centerName: center.name,
    timezone: center.timezone,
    interval: {
      startTime: params.startTime.toISOString(),
      endTime: params.endTime.toISOString(),
    },
    eligibleCaregiversScheduledCount: roster.filter(
      (r) =>
        r.eligibleForInterval &&
        r.shifts.some((s) => s.status === "SCHEDULED" || s.status === "ACTIVE")
    ).length,
    roster,
    staffingFlaggedBookings: flaggedBookings.map((b) => ({
      ...b,
      startTime: b.startTime.toISOString(),
      endTime: b.endTime.toISOString(),
    })),
  };
}
