import { and, desc, eq, gt, inArray, lt, ne } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import {
  bookings,
  caregiverAssignments,
  caregivers,
  caregiverShifts,
  type CaregiverShiftBreak,
  centers,
} from "../../config/schema";
import type {
  AuthenticatedAdmin,
  CaregiverShiftStatus,
} from "../../lib/admin/types";
import { AdminAuthError } from "./admin-auth.service";
import { recordAdminAuditLog } from "./audit.service";
import {
  enqueueBookingNotification,
  flushBookingNotificationOutbox,
} from "./booking-notifications.service";
import {
  acquireCenterCapacityLocks,
  type AllocationIntervalLike,
  type ParsedCaregiverRatio,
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
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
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
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  const txResult = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(caregiverShifts)
      .where(eq(caregiverShifts.id, params.shiftId))
      .limit(1);

    if (!existing) {
      throw new AdminAuthError("SHIFT_NOT_FOUND", "Caregiver shift not found.", 404);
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
  admin: AuthenticatedAdmin;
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

export async function assignCaregiverToBooking(params: {
  bookingId: string;
  caregiverId: string;
  shiftId?: string;
  reason?: string;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
}) {
  return db.transaction(async (tx) => {
    const [booking] = await tx
      .select()
      .from(bookings)
      .where(eq(bookings.id, params.bookingId))
      .limit(1);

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

    await acquireCenterCapacityLocks(tx, [booking.centerId]);

    const [cg] = await tx
      .select()
      .from(caregivers)
      .where(eq(caregivers.id, params.caregiverId))
      .limit(1);

    if (!cg) {
      throw new AdminAuthError("CAREGIVER_NOT_FOUND", "Caregiver not found.", 404);
    }

    const elig = evaluateCaregiverEligibility(
      cg,
      booking.centerId,
      booking.endTime
    );
    if (!elig.eligible) {
      throw new AdminAuthError(
        "CAREGIVER_INELIGIBLE",
        elig.reasons.join(" "),
        400
      );
    }

    const shifts = await tx
      .select()
      .from(caregiverShifts)
      .where(
        and(
          eq(caregiverShifts.caregiverId, cg.id),
          eq(caregiverShifts.centerId, booking.centerId),
          inArray(caregiverShifts.status, [...ACTIVE_SHIFT_STATUSES]),
          lt(caregiverShifts.shiftStart, booking.endTime),
          gt(caregiverShifts.shiftEnd, booking.startTime)
        )
      );

    const ageGroup = booking.ageGroup || "General";
    const coveringShift = shifts.find((s) => {
      if (params.shiftId && s.id !== params.shiftId) return false;
      const supportsGroup =
        !booking.ageGroup ||
        (s.supportedAgeGroups ?? []).some(
          (g) => g.trim().toLowerCase() === ageGroup.trim().toLowerCase()
        );
      return (
        supportsGroup &&
        shiftCoversIntervalWithoutBreakGap(s, booking.startTime, booking.endTime)
      );
    });

    if (!coveringShift) {
      throw new AdminAuthError(
        "CAREGIVER_SHIFT_COVERAGE_MISSING",
        `Caregiver ${cg.fullName} does not have an active uninterrupted shift covering this booking interval and age group.`,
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
          lt(caregiverAssignments.assignedStart, booking.endTime),
          gt(caregiverAssignments.assignedEnd, booking.startTime)
        )
      );

    const peakAssigned = computePeakCaregiverAssignments(
      existingAssignments,
      booking.startTime,
      booking.endTime,
      booking.id
    );

    if (peakAssigned >= coveringShift.maxConcurrentChildren) {
      throw new AdminAuthError(
        "CAREGIVER_SUPERVISION_CAPACITY_EXCEEDED",
        `Caregiver ${cg.fullName} is already at maximum supervision capacity (${peakAssigned}/${coveringShift.maxConcurrentChildren}) during this interval.`,
        409
      );
    }

    const now = new Date();
    const [created] = await tx
      .insert(caregiverAssignments)
      .values({
        bookingId: booking.id,
        caregiverId: cg.id,
        centerId: booking.centerId,
        shiftId: coveringShift.id,
        ageGroup,
        assignedStart: booking.startTime,
        assignedEnd: booking.endTime,
        status: booking.status === "CHECKED_IN" ? "ACTIVE" : "ASSIGNED",
        assignedBy: params.admin.id,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    if (booking.staffingFlagged) {
      await tx
        .update(bookings)
        .set({
          staffingFlagged: false,
          staffingFlagReason: null,
          updatedAt: now,
        })
        .where(eq(bookings.id, booking.id));
    }

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "CAREGIVER_ASSIGNED_TO_BOOKING",
        entityType: "BOOKING",
        entityId: booking.id,
        summary: `Assigned verified caregiver ${cg.fullName} to booking ${booking.bookingReference}`,
        newState: {
          assignmentId: created.id,
          caregiverId: cg.id,
          shiftId: coveringShift.id,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return {
      ...created,
      assignedStart: created.assignedStart.toISOString(),
      assignedEnd: created.assignedEnd.toISOString(),
      createdAt: created.createdAt.toISOString(),
      updatedAt: created.updatedAt.toISOString(),
    };
  });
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
