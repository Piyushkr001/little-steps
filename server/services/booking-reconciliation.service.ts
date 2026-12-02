import { and, eq, gt, inArray, lt } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import {
  attendanceEvents,
  bookingAllocations,
  bookings,
  capacityRules,
  caregiverAssignments,
  caregivers,
  caregiverShifts,
  centerAvailabilityExceptions,
  centerBookingPolicies,
  centers,
  children,
  providers,
} from "../../config/schema";
import type { AuthenticatedAdmin } from "../../lib/admin/types";
import { AdminAuthError } from "./admin-auth.service";
import { recordAdminAuditLog } from "./audit.service";
import {
  acquireCenterCapacityLocks,
  CAPACITY_CONSUMING_ALLOCATION_STATUSES,
  computePeakAllocatedUnits,
  evaluateSubintervalCapacityTimeline,
  parseCaregiverRatio,
} from "./capacity.service";
import {
  ACTIVE_SHIFT_STATUSES,
  evaluateCaregiverCoverageForInterval,
  evaluateCaregiverEligibility,
} from "./caregiver-scheduling.service";
import { evaluateChildAgeEligibility } from "./child-eligibility.service";
import { intervalsOverlap, isValidIanaTimeZone } from "./timezone.utils";

async function lockRowForUpdate<T>(queryBuilder: {
  for?: (strength: "update") => Promise<T[]>;
  then: PromiseLike<T[]>["then"];
}): Promise<T[]> {
  if (typeof queryBuilder.for === "function") {
    return queryBuilder.for("update");
  }
  return queryBuilder as unknown as Promise<T[]>;
}

export type ReconciliationProposedActionType =
  | "CREATE_MISSING_ALLOCATION"
  | "DEDUPLICATE_EXTRA_ALLOCATIONS"
  | "SYNC_ALLOCATION_STATUS"
  | "RELEASE_ORPHANED_ASSIGNMENT"
  | "MANUAL_REVIEW_REQUIRED";

export interface ReconciliationPlanItem {
  bookingId: string;
  bookingReference: string;
  centerId: string;
  status: string;
  action: ReconciliationProposedActionType;
  safeToExecuteAutomatically: boolean;
  proposedAgeGroup: string | null;
  proposedAllocationStatus: "CONFIRMED" | "CHECKED_IN" | "RELEASED" | "CANCELLED" | null;
  details: string;
  blockingReasons: string[];
}

export interface HistoricalBookingReconciliationReport {
  generatedAt: string;
  readOnly: true;
  totalExistingBookings: number;
  historicalBookingsPreservedWithoutFabricatedAllocations: number;
  // Backward-compatible Phase 3 summary counters:
  centersMissingTimezoneCount: number;
  centersMissingTimezone: Array<{ centerId: string; name: string }>;
  centersMissingBookingPolicyCount: number;
  centersMissingBookingPolicy: Array<{ centerId: string; name: string }>;
  futureActiveBookingsMissingAllocationCount: number;
  safeToBackfillCount: number;
  safeToBackfill: Array<{
    bookingId: string;
    bookingReference: string;
    centerId: string;
    ageGroup: string;
    startTime: string;
    endTime: string;
  }>;
  conflictingOrInvalidCount: number;
  conflictingOrInvalid: Array<{
    bookingId: string;
    bookingReference: string;
    centerId: string;
    reasons: string[];
  }>;
  // Expanded Phase 3.1 12-point reconciliation diagnostics:
  diagnostics: {
    futureConfirmedWithoutAllocationsIds: string[];
    checkedInWithoutAllocationsIds: string[];
    duplicateActiveAllocationsBookingIds: string[];
    invalidTimeIntervalIds: string[];
    centersMissingAgeGroupRules: Array<{ centerId: string; name: string }>;
    missingCaregiverCoverageBookingIds: string[];
    potentialCapacityConflictBookingIds: string[];
    orphanedAssignmentIds: string[];
    allocationStatusMismatchBookingIds: string[];
    manualReviewRequiredBookingIds: string[];
  };
  proposedPlan: ReconciliationPlanItem[];
  retentionSafeguards: {
    attendanceEventsBookingDeleteRule: "RESTRICT";
    bookingsChildDeleteRule: "RESTRICT";
    bookingsParentDeleteRule: "RESTRICT";
    routineBookingDeletionPermitted: false;
    operatorPolicyDecisionsRequired: string[];
  };
  remediationGuidance: string[];
}

/**
 * Step 1 & Step 2 — Strictly read-only historical booking impact analysis & safe backfill planner.
 * Never fabricates past allocations, check-ins, caregiver attendance, or child birth dates.
 */
export async function inspectHistoricalBookingReconciliation(
  now = new Date()
): Promise<HistoricalBookingReconciliationReport> {
  const [
    allCenters,
    allBookings,
    allChildren,
    allAllocations,
    allPolicies,
    allRules,
    allCaregivers,
    allShifts,
    allAssignments,
  ] = await Promise.all([
    db.select().from(centers),
    db.select().from(bookings),
    db.select().from(children),
    db.select().from(bookingAllocations),
    db.select().from(centerBookingPolicies),
    db.select().from(capacityRules),
    db.select().from(caregivers),
    db.select().from(caregiverShifts),
    db.select().from(caregiverAssignments),
  ]);

  const centerMap = new Map(allCenters.map((c) => [c.id, c]));
  const childMap = new Map(allChildren.map((ch) => [ch.id, ch]));
  const bookingMap = new Map(allBookings.map((b) => [b.id, b]));
  const caregiverMap = new Map(allCaregivers.map((c) => [c.id, c]));
  const shiftMap = new Map(allShifts.map((s) => [s.id, s]));
  const policyCenterIds = new Set(allPolicies.map((p) => p.centerId));

  const activeAllocsByBooking = new Map<
    string,
    Array<(typeof allAllocations)[number]>
  >();
  for (const alloc of allAllocations) {
    if (
      (CAPACITY_CONSUMING_ALLOCATION_STATUSES as readonly string[]).includes(
        alloc.status
      )
    ) {
      const list = activeAllocsByBooking.get(alloc.bookingId) ?? [];
      list.push(alloc);
      activeAllocsByBooking.set(alloc.bookingId, list);
    }
  }

  const centersMissingTimezone = allCenters
    .filter((c) => !isValidIanaTimeZone(c.timezone))
    .map((c) => ({ centerId: c.id, name: c.name }));

  const centersMissingBookingPolicy = allCenters
    .filter((c) => !policyCenterIds.has(c.id))
    .map((c) => ({ centerId: c.id, name: c.name }));

  const activeRuleCenterIds = new Set(
    allRules.filter((r) => r.isActive).map((r) => r.centerId)
  );
  const centersMissingAgeGroupRules = allCenters
    .filter((c) => !activeRuleCenterIds.has(c.id))
    .map((c) => ({ centerId: c.id, name: c.name }));

  const futureConfirmedWithoutAllocationsIds: string[] = [];
  const checkedInWithoutAllocationsIds: string[] = [];
  const duplicateActiveAllocationsBookingIds: string[] = [];
  const invalidTimeIntervalIds: string[] = [];
  const missingCaregiverCoverageBookingIds: string[] = [];
  const potentialCapacityConflictBookingIds: string[] = [];
  const orphanedAssignmentIds: string[] = [];
  const allocationStatusMismatchBookingIds: string[] = [];
  const manualReviewRequiredBookingIds: string[] = [];

  const safeToBackfill: HistoricalBookingReconciliationReport["safeToBackfill"] =
    [];
  const conflictingOrInvalid: HistoricalBookingReconciliationReport["conflictingOrInvalid"] =
    [];
  const proposedPlan: ReconciliationPlanItem[] = [];

  // Detect invalid intervals on bookings
  for (const bk of allBookings) {
    if (bk.endTime.getTime() <= bk.startTime.getTime()) {
      invalidTimeIntervalIds.push(bk.id);
    }
  }

  // Detect orphaned caregiver assignments (terminal booking or missing/cancelled shift while still ASSIGNED/ACTIVE)
  for (const assign of allAssignments) {
    if (assign.status !== "ASSIGNED" && assign.status !== "ACTIVE") continue;
    const bk = bookingMap.get(assign.bookingId);
    const shift = assign.shiftId ? shiftMap.get(assign.shiftId) : null;
    const cg = caregiverMap.get(assign.caregiverId);

    const terminalBooking =
      !bk ||
      ["CANCELLED", "REJECTED", "EXPIRED", "COMPLETED", "NO_SHOW"].includes(
        bk.status
      );
    const brokenShift =
      !assign.shiftId ||
      !shift ||
      shift.status === "CANCELLED" ||
      shift.status === "ABSENT" ||
      !cg ||
      !cg.isActive;

    if (terminalBooking || brokenShift) {
      orphanedAssignmentIds.push(assign.id);
      if (bk && terminalBooking) {
        proposedPlan.push({
          bookingId: bk.id,
          bookingReference: bk.bookingReference,
          centerId: bk.centerId,
          status: bk.status,
          action: "RELEASE_ORPHANED_ASSIGNMENT",
          safeToExecuteAutomatically: true,
          proposedAgeGroup: bk.ageGroup ?? null,
          proposedAllocationStatus: null,
          details: `Release active caregiver assignment (${assign.id}) left on terminal ${bk.status} booking.`,
          blockingReasons: [],
        });
      }
    }
  }

  // Inspect each booking for missing allocations, duplicate allocations, status mismatches, staffing & capacity
  for (const bk of allBookings) {
    const activeAllocs = activeAllocsByBooking.get(bk.id) ?? [];
    const isFutureConfirmed =
      bk.status === "CONFIRMED" && bk.endTime.getTime() > now.getTime();
    const isCheckedIn = bk.status === "CHECKED_IN";

    if (isFutureConfirmed && activeAllocs.length === 0) {
      futureConfirmedWithoutAllocationsIds.push(bk.id);
    }
    if (isCheckedIn && activeAllocs.length === 0) {
      checkedInWithoutAllocationsIds.push(bk.id);
    }
    if (activeAllocs.length > 1) {
      duplicateActiveAllocationsBookingIds.push(bk.id);
      proposedPlan.push({
        bookingId: bk.id,
        bookingReference: bk.bookingReference,
        centerId: bk.centerId,
        status: bk.status,
        action: "DEDUPLICATE_EXTRA_ALLOCATIONS",
        safeToExecuteAutomatically: true,
        proposedAgeGroup: bk.ageGroup ?? null,
        proposedAllocationStatus: null,
        details: `Release ${activeAllocs.length - 1} duplicate active allocation(s) while preserving primary allocation.`,
        blockingReasons: [],
      });
    }

    // Terminal bookings still holding active capacity allocations
    if (
      ["CANCELLED", "REJECTED", "EXPIRED", "COMPLETED", "NO_SHOW"].includes(
        bk.status
      ) &&
      activeAllocs.length > 0
    ) {
      allocationStatusMismatchBookingIds.push(bk.id);
      proposedPlan.push({
        bookingId: bk.id,
        bookingReference: bk.bookingReference,
        centerId: bk.centerId,
        status: bk.status,
        action: "SYNC_ALLOCATION_STATUS",
        safeToExecuteAutomatically: true,
        proposedAgeGroup: bk.ageGroup ?? null,
        proposedAllocationStatus:
          bk.status === "CANCELLED" ? "CANCELLED" : "RELEASED",
        details: `Release ${activeAllocs.length} lingering active allocation(s) on terminal ${bk.status} booking.`,
        blockingReasons: [],
      });
    } else if (
      isCheckedIn &&
      activeAllocs.length === 1 &&
      activeAllocs[0]!.status !== "CHECKED_IN"
    ) {
      allocationStatusMismatchBookingIds.push(bk.id);
      proposedPlan.push({
        bookingId: bk.id,
        bookingReference: bk.bookingReference,
        centerId: bk.centerId,
        status: bk.status,
        action: "SYNC_ALLOCATION_STATUS",
        safeToExecuteAutomatically: true,
        proposedAgeGroup: activeAllocs[0]!.ageGroup,
        proposedAllocationStatus: "CHECKED_IN",
        details: "Synchronize allocation status to CHECKED_IN to match active physical attendance.",
        blockingReasons: [],
      });
    }

    // Check caregiver coverage on future confirmed or currently checked-in bookings
    if (isFutureConfirmed || isCheckedIn) {
      const coveringShifts = allShifts.filter((s) => {
        if (s.centerId !== bk.centerId) return false;
        if (!(ACTIVE_SHIFT_STATUSES as readonly string[]).includes(s.status)) {
          return false;
        }
        const cg = caregiverMap.get(s.caregiverId);
        if (!cg) return false;
        const elig = evaluateCaregiverEligibility(cg, bk.centerId, bk.endTime);
        if (!elig.eligible) return false;
        return (
          s.shiftStart.getTime() <= bk.startTime.getTime() &&
          s.shiftEnd.getTime() >= bk.endTime.getTime()
        );
      });
      if (coveringShifts.length === 0 || bk.staffingFlagged) {
        missingCaregiverCoverageBookingIds.push(bk.id);
      }
    }

    // Plan backfill for future CONFIRMED or currently CHECKED_IN bookings missing allocations
    if ((isFutureConfirmed || isCheckedIn) && activeAllocs.length === 0) {
      const reasons: string[] = [];
      const center = centerMap.get(bk.centerId);
      const child = childMap.get(bk.childId);

      if (!center) reasons.push("Associated centre record missing.");
      if (!child) reasons.push("Associated child record missing.");
      if (bk.endTime.getTime() <= bk.startTime.getTime()) {
        reasons.push("Invalid booking time interval (endTime <= startTime).");
      }

      let resolvedAgeGroup: string | null = bk.ageGroup || child?.ageGroup || null;

      if (center && child && bk.endTime.getTime() > bk.startTime.getTime()) {
        const ageEval = await evaluateChildAgeEligibility({
          childId: child.id,
          centerId: center.id,
          bookingStartTime: bk.startTime,
          bookingEndTime: bk.endTime,
          requestedAgeGroup: bk.ageGroup,
          requireReliableForConfirmation: false,
        });
        if (!ageEval.eligible || !ageEval.matchedAgeGroup) {
          reasons.push(...ageEval.reasons);
        } else {
          resolvedAgeGroup = ageEval.matchedAgeGroup;
        }
      }

      if (center && resolvedAgeGroup) {
        const centerRules = allRules.filter(
          (r) =>
            r.centerId === center.id &&
            r.isActive &&
            r.ageGroup.trim().toLowerCase() ===
              resolvedAgeGroup!.trim().toLowerCase()
        );
        const rule = centerRules[0];
        if (!rule) {
          reasons.push(
            `No active capacity rule for age group "${resolvedAgeGroup}" at ${center.name}.`
          );
        } else {
          // Check combined capacity of existing allocations + unallocated active bookings in this interval
          const centerAllocs = allAllocations.filter(
            (a) => a.centerId === center.id
          );
          const existingCenterPeak = computePeakAllocatedUnits(
            centerAllocs,
            bk.startTime,
            bk.endTime,
            { now }
          );
          const overlappingUnallocatedCount = allBookings.filter(
            (other) =>
              other.centerId === bk.centerId &&
              (other.status === "CONFIRMED" || other.status === "CHECKED_IN") &&
              other.endTime > now &&
              (activeAllocsByBooking.get(other.id)?.length ?? 0) === 0 &&
              intervalsOverlap(
                bk.startTime,
                bk.endTime,
                other.startTime,
                other.endTime
              )
          ).length;

          if (
            existingCenterPeak + overlappingUnallocatedCount >
            center.approvedCapacity
          ) {
            potentialCapacityConflictBookingIds.push(bk.id);
            reasons.push(
              `Combined allocated (${existingCenterPeak}) and unallocated (${overlappingUnallocatedCount}) bookings exceed approved centre capacity (${center.approvedCapacity}).`
            );
          }

          const existingAgePeak = computePeakAllocatedUnits(
            centerAllocs,
            bk.startTime,
            bk.endTime,
            { ageGroup: resolvedAgeGroup, now }
          );
          const overlappingSameAgeUnallocated = allBookings.filter((other) => {
            const oGroup =
              other.ageGroup || childMap.get(other.childId)?.ageGroup || "";
            return (
              other.centerId === bk.centerId &&
              (other.status === "CONFIRMED" || other.status === "CHECKED_IN") &&
              other.endTime > now &&
              (activeAllocsByBooking.get(other.id)?.length ?? 0) === 0 &&
              oGroup.trim().toLowerCase() ===
                resolvedAgeGroup!.trim().toLowerCase() &&
              intervalsOverlap(
                bk.startTime,
                bk.endTime,
                other.startTime,
                other.endTime
              )
            );
          }).length;

          if (existingAgePeak + overlappingSameAgeUnallocated > rule.maxChildren) {
            if (!potentialCapacityConflictBookingIds.includes(bk.id)) {
              potentialCapacityConflictBookingIds.push(bk.id);
            }
            reasons.push(
              `Combined age-group "${resolvedAgeGroup}" demand (${existingAgePeak + overlappingSameAgeUnallocated}) exceeds configured limit (${rule.maxChildren}).`
            );
          }
        }
      }

      if (reasons.length > 0 || !resolvedAgeGroup) {
        manualReviewRequiredBookingIds.push(bk.id);
        conflictingOrInvalid.push({
          bookingId: bk.id,
          bookingReference: bk.bookingReference,
          centerId: bk.centerId,
          reasons,
        });
        proposedPlan.push({
          bookingId: bk.id,
          bookingReference: bk.bookingReference,
          centerId: bk.centerId,
          status: bk.status,
          action: "MANUAL_REVIEW_REQUIRED",
          safeToExecuteAutomatically: false,
          proposedAgeGroup: resolvedAgeGroup,
          proposedAllocationStatus: null,
          details:
            "Automatic backfill blocked due to capacity conflict or configuration ambiguity; operator review required.",
          blockingReasons: reasons,
        });
      } else {
        const targetStatus = isCheckedIn ? "CHECKED_IN" : "CONFIRMED";
        safeToBackfill.push({
          bookingId: bk.id,
          bookingReference: bk.bookingReference,
          centerId: bk.centerId,
          ageGroup: resolvedAgeGroup,
          startTime: bk.startTime.toISOString(),
          endTime: bk.endTime.toISOString(),
        });
        proposedPlan.push({
          bookingId: bk.id,
          bookingReference: bk.bookingReference,
          centerId: bk.centerId,
          status: bk.status,
          action: "CREATE_MISSING_ALLOCATION",
          safeToExecuteAutomatically: true,
          proposedAgeGroup: resolvedAgeGroup,
          proposedAllocationStatus: targetStatus,
          details: `Create verified ${targetStatus} capacity allocation under "${resolvedAgeGroup}".`,
          blockingReasons: [],
        });
      }
    }
  }

  return {
    generatedAt: now.toISOString(),
    readOnly: true,
    totalExistingBookings: allBookings.length,
    historicalBookingsPreservedWithoutFabricatedAllocations: allBookings.filter(
      (b) => b.endTime <= now && b.status !== "CHECKED_IN"
    ).length,
    centersMissingTimezoneCount: centersMissingTimezone.length,
    centersMissingTimezone,
    centersMissingBookingPolicyCount: centersMissingBookingPolicy.length,
    centersMissingBookingPolicy,
    futureActiveBookingsMissingAllocationCount:
      futureConfirmedWithoutAllocationsIds.length +
      checkedInWithoutAllocationsIds.length,
    safeToBackfillCount: safeToBackfill.length,
    safeToBackfill,
    conflictingOrInvalidCount: conflictingOrInvalid.length,
    conflictingOrInvalid,
    diagnostics: {
      futureConfirmedWithoutAllocationsIds,
      checkedInWithoutAllocationsIds,
      duplicateActiveAllocationsBookingIds,
      invalidTimeIntervalIds,
      centersMissingAgeGroupRules,
      missingCaregiverCoverageBookingIds: Array.from(
        new Set(missingCaregiverCoverageBookingIds)
      ),
      potentialCapacityConflictBookingIds: Array.from(
        new Set(potentialCapacityConflictBookingIds)
      ),
      orphanedAssignmentIds,
      allocationStatusMismatchBookingIds: Array.from(
        new Set(allocationStatusMismatchBookingIds)
      ),
      manualReviewRequiredBookingIds: Array.from(
        new Set(manualReviewRequiredBookingIds)
      ),
    },
    proposedPlan,
    retentionSafeguards: {
      attendanceEventsBookingDeleteRule: "RESTRICT",
      bookingsChildDeleteRule: "RESTRICT",
      bookingsParentDeleteRule: "RESTRICT",
      routineBookingDeletionPermitted: false,
      operatorPolicyDecisionsRequired: [
        "Statutory retention duration for child attendance and pickup logs in each operating jurisdiction.",
        "Archival and pseudonymization workflow for closed parent/child accounts once statutory safeguarding retention expires.",
        "Escalation SLA for resolving manual-review historical capacity conflicts prior to live Parent Portal launch.",
      ],
    },
    remediationGuidance: [
      "Configure explicit IANA timezones, age-bounded capacity rules, and approved booking policies on every centre.",
      "Never fabricate past allocations, historical check-ins, or child birth dates.",
      "Review manualReviewRequiredBookingIds before running controlled execution (dryRun=false).",
    ],
  };
}

/**
 * Step 3 — Controlled, transactional, idempotent reconciliation execution.
 *
 * Defaults to `dryRun = true`. Executing real writes (`dryRun = false`) requires
 * `confirmOperatorAuthorization === true` and a recorded audit `reason`.
 * Acquires centre advisory locks, never overwrites `booking_status_history`, and
 * never cancels conflicting bookings.
 */
export async function executeHistoricalBookingReconciliation(params: {
  dryRun?: boolean;
  confirmOperatorAuthorization?: boolean;
  bookingIds?: string[];
  reason: string;
  admin: AuthenticatedAdmin;
  ipAddress?: string;
  userAgent?: string;
  now?: Date;
}) {
  const dryRun = params.dryRun ?? true;
  const now = params.now ?? new Date();

  if (!dryRun && params.confirmOperatorAuthorization !== true) {
    throw new AdminAuthError(
      "OPERATOR_AUTHORIZATION_REQUIRED",
      "Executing historical booking reconciliation with dryRun=false requires confirmOperatorAuthorization=true.",
      400
    );
  }

  const report = await inspectHistoricalBookingReconciliation(now);
  const filterSet =
    params.bookingIds && params.bookingIds.length > 0
      ? new Set(params.bookingIds)
      : null;

  const executableItems = report.proposedPlan.filter(
    (item) =>
      item.safeToExecuteAutomatically &&
      (!filterSet || filterSet.has(item.bookingId))
  );
  const skippedManualItems = report.proposedPlan.filter(
    (item) =>
      !item.safeToExecuteAutomatically &&
      (!filterSet || filterSet.has(item.bookingId))
  );

  if (dryRun) {
    return {
      dryRun: true,
      executedAt: now.toISOString(),
      plannedActionsCount: executableItems.length,
      manualReviewCount: skippedManualItems.length,
      appliedAllocationsCreated: 0,
      appliedAllocationsSynced: 0,
      appliedDuplicatesReleased: 0,
      appliedOrphanAssignmentsReleased: 0,
      staleOrConflictingSkippedCount: 0,
      skippedStaleOrConflicting: [] as Array<{
        bookingId: string;
        bookingReference: string;
        action: string;
        reasons: string[];
      }>,
      plannedActions: executableItems,
      manualReviewItems: skippedManualItems,
    };
  }

  const affectedCenterIds = Array.from(
    new Set(executableItems.map((i) => i.centerId))
  );

  return db.transaction(async (tx) => {
    if (affectedCenterIds.length > 0) {
      await acquireCenterCapacityLocks(tx, affectedCenterIds);
    }

    let appliedAllocationsCreated = 0;
    let appliedAllocationsSynced = 0;
    let appliedDuplicatesReleased = 0;
    let appliedOrphanAssignmentsReleased = 0;
    const skippedStaleOrConflicting: Array<{
      bookingId: string;
      bookingReference: string;
      action: string;
      reasons: string[];
    }> = [];

    for (const planItem of executableItems) {
      // Reload booking with FOR UPDATE lock inside the transaction
      const [bk] = await lockRowForUpdate(
        tx
          .select()
          .from(bookings)
          .where(eq(bookings.id, planItem.bookingId))
          .limit(1)
      );
      if (!bk) continue;

      const currentActiveAllocs = await tx
        .select()
        .from(bookingAllocations)
        .where(
          and(
            eq(bookingAllocations.bookingId, bk.id),
            inArray(bookingAllocations.status, [
              ...CAPACITY_CONSUMING_ALLOCATION_STATUSES,
            ])
          )
        );

      if (planItem.action === "CREATE_MISSING_ALLOCATION") {
        const recheckReasons: string[] = [];

        // 1. Check for existing or concurrent allocations (idempotency inside tx)
        if (currentActiveAllocs.length > 0) {
          continue;
        }

        // 2. Revalidate booking status & future/active attendance window
        const stillEligibleStatus =
          (bk.status === "CONFIRMED" && bk.endTime.getTime() > now.getTime()) ||
          bk.status === "CHECKED_IN";
        if (!stillEligibleStatus) {
          recheckReasons.push(
            `Booking status transitioned to ${bk.status} (or ended) before execution.`
          );
        }

        // 3. Revalidate booking interval
        if (bk.endTime.getTime() <= bk.startTime.getTime()) {
          recheckReasons.push(
            "Invalid booking interval (endTime <= startTime)."
          );
        }

        // 4. Reload and validate centre & provider operational eligibility
        const [center] = await tx
          .select()
          .from(centers)
          .where(eq(centers.id, bk.centerId))
          .limit(1);

        if (
          !center ||
          center.verificationStatus !== "APPROVED" ||
          center.listingStatus !== "ACTIVE" ||
          !isValidIanaTimeZone(center.timezone)
        ) {
          recheckReasons.push(
            "Daycare centre is no longer approved, active, or configured with a valid IANA timezone."
          );
        }

        if (center) {
          const [provider] = await tx
            .select()
            .from(providers)
            .where(eq(providers.id, center.providerId))
            .limit(1);
          if (
            !provider ||
            provider.verificationStatus !== "APPROVED" ||
            !provider.subscriptionActive
          ) {
            recheckReasons.push(
              "Parent provider organization is no longer approved and subscription-active."
            );
          }
        }

        // 5. Revalidate child age & age-band eligibility inside tx
        let verifiedAgeGroup: string | null = null;
        if (center && recheckReasons.length === 0) {
          const ageEval = await evaluateChildAgeEligibility(
            {
              childId: bk.childId,
              centerId: center.id,
              bookingStartTime: bk.startTime,
              bookingEndTime: bk.endTime,
              requestedAgeGroup: bk.ageGroup,
              requireReliableForConfirmation: bk.status === "CONFIRMED",
            },
            tx
          );
          if (!ageEval.eligible || !ageEval.matchedAgeGroup) {
            recheckReasons.push(...ageEval.reasons);
          } else {
            verifiedAgeGroup = ageEval.matchedAgeGroup;
          }
        }

        // 6. Recalculate active capacity rules, current allocations, capacity exceptions, and staffing inside tx
        if (center && verifiedAgeGroup && recheckReasons.length === 0) {
          const [activeRules, overlappingAllocs, overlappingExceptions] =
            await Promise.all([
              tx
                .select()
                .from(capacityRules)
                .where(
                  and(
                    eq(capacityRules.centerId, center.id),
                    eq(capacityRules.isActive, true)
                  )
                ),
              tx
                .select()
                .from(bookingAllocations)
                .where(
                  and(
                    eq(bookingAllocations.centerId, center.id),
                    inArray(bookingAllocations.status, [
                      ...CAPACITY_CONSUMING_ALLOCATION_STATUSES,
                    ]),
                    lt(bookingAllocations.allocationStart, bk.endTime),
                    gt(bookingAllocations.allocationEnd, bk.startTime)
                  )
                ),
              tx
                .select()
                .from(centerAvailabilityExceptions)
                .where(
                  and(
                    eq(centerAvailabilityExceptions.centerId, center.id),
                    eq(centerAvailabilityExceptions.isActive, true),
                    lt(centerAvailabilityExceptions.startTime, bk.endTime),
                    gt(centerAvailabilityExceptions.endTime, bk.startTime)
                  )
                ),
            ]);

          const rule = activeRules.find(
            (r) =>
              r.ageGroup.trim().toLowerCase() ===
              verifiedAgeGroup!.trim().toLowerCase()
          );

          if (!rule) {
            recheckReasons.push(
              `No active capacity rule found for age group "${verifiedAgeGroup}" at ${center.name}.`
            );
          } else {
            // Check closure/blackout/emergency exceptions
            const blockingClosure = overlappingExceptions.find((exc) =>
              ["CLOSURE", "BLACKOUT", "EMERGENCY"].includes(exc.exceptionType)
            );
            if (blockingClosure) {
              recheckReasons.push(
                `Operational ${blockingClosure.exceptionType} exception overlaps booking interval (${blockingClosure.reason}).`
              );
            }

            // Recalculate subinterval capacity including reduced-capacity exceptions
            const timeline = evaluateSubintervalCapacityTimeline({
              approvedCenterCapacity: center.approvedCapacity,
              ageGroup: verifiedAgeGroup,
              ageGroupMaxChildren: rule.maxChildren,
              startTime: bk.startTime,
              endTime: bk.endTime,
              allocations: overlappingAllocs,
              exceptions: overlappingExceptions,
              excludeBookingId: bk.id,
              now,
            });

            if (timeline.centerRemainingCapacity < 1) {
              recheckReasons.push(
                `Insufficient centre capacity during interval (remaining=${timeline.centerRemainingCapacity}, effectiveCap=${timeline.effectiveCenterCapacity}).`
              );
            }
            if (
              timeline.ageGroupMaxCapacity !== null &&
              timeline.ageGroupRemainingCapacity < 1
            ) {
              recheckReasons.push(
                `Insufficient "${verifiedAgeGroup}" age-group capacity during interval (remaining=${timeline.ageGroupRemainingCapacity}, effectiveCap=${timeline.ageGroupMaxCapacity}).`
              );
            }

            // Validate caregiver staffing & ratio requirements across interval
            const ratio = parseCaregiverRatio(rule);
            const staffing = await evaluateCaregiverCoverageForInterval(
              {
                centerId: center.id,
                ageGroup: verifiedAgeGroup,
                startTime: bk.startTime,
                endTime: bk.endTime,
                existingAgeGroupPeakChildren: 0,
                overlappingAllocations: overlappingAllocs,
                requestedChildrenCount: 1,
                ratio,
                excludeBookingId: bk.id,
                now,
              },
              tx
            );

            if (!staffing.sufficient) {
              recheckReasons.push(...staffing.blockingReasons);
            }
          }
        }

        if (recheckReasons.length > 0 || !verifiedAgeGroup) {
          skippedStaleOrConflicting.push({
            bookingId: bk.id,
            bookingReference: bk.bookingReference,
            action: planItem.action,
            reasons:
              recheckReasons.length > 0
                ? recheckReasons
                : ["Unable to verify target age group during transactional recheck."],
          });
          continue;
        }

        const allocStatus =
          bk.status === "CHECKED_IN" ? "CHECKED_IN" : "CONFIRMED";
        await tx.insert(bookingAllocations).values({
          bookingId: bk.id,
          centerId: bk.centerId,
          ageGroup: verifiedAgeGroup,
          allocationStart: bk.startTime,
          allocationEnd: bk.endTime,
          capacityUnits: 1,
          status: allocStatus,
          createdAt: now,
          updatedAt: now,
        });
        if (!bk.ageGroup || bk.ageGroup !== verifiedAgeGroup) {
          await tx
            .update(bookings)
            .set({ ageGroup: verifiedAgeGroup, updatedAt: now })
            .where(eq(bookings.id, bk.id));
        }
        appliedAllocationsCreated++;
      } else if (planItem.action === "DEDUPLICATE_EXTRA_ALLOCATIONS") {
        if (currentActiveAllocs.length <= 1) continue;
        for (const extra of currentActiveAllocs.slice(1)) {
          await tx
            .update(bookingAllocations)
            .set({
              status: "RELEASED",
              releasedAt: now,
              releaseReason: `Reconciliation deduplication: ${params.reason}`,
              updatedAt: now,
            })
            .where(eq(bookingAllocations.id, extra.id));
          appliedDuplicatesReleased++;
        }
      } else if (planItem.action === "SYNC_ALLOCATION_STATUS") {
        const isTerminal = [
          "CANCELLED",
          "REJECTED",
          "EXPIRED",
          "COMPLETED",
          "NO_SHOW",
        ].includes(bk.status);
        const expectedStatus = isTerminal
          ? bk.status === "CANCELLED"
            ? "CANCELLED"
            : "RELEASED"
          : bk.status === "CHECKED_IN"
            ? "CHECKED_IN"
            : null;
        if (!expectedStatus) {
          skippedStaleOrConflicting.push({
            bookingId: bk.id,
            bookingReference: bk.bookingReference,
            action: planItem.action,
            reasons: [
              `Booking status changed to ${bk.status}; status sync skipped.`,
            ],
          });
          continue;
        }
        for (const alloc of currentActiveAllocs) {
          if (alloc.status === expectedStatus) continue;
          const isRelease =
            expectedStatus === "RELEASED" || expectedStatus === "CANCELLED";
          await tx
            .update(bookingAllocations)
            .set({
              status: expectedStatus,
              ...(isRelease
                ? {
                    releasedAt: now,
                    releaseReason: `Reconciliation status sync (${bk.status}): ${params.reason}`,
                  }
                : {}),
              updatedAt: now,
            })
            .where(eq(bookingAllocations.id, alloc.id));
          appliedAllocationsSynced++;
        }
      } else if (planItem.action === "RELEASE_ORPHANED_ASSIGNMENT") {
        const isTerminal = [
          "CANCELLED",
          "REJECTED",
          "EXPIRED",
          "COMPLETED",
          "NO_SHOW",
        ].includes(bk.status);
        if (!isTerminal) {
          skippedStaleOrConflicting.push({
            bookingId: bk.id,
            bookingReference: bk.bookingReference,
            action: planItem.action,
            reasons: [`Booking status is ${bk.status} (not terminal).`],
          });
          continue;
        }
        const released = await tx
          .update(caregiverAssignments)
          .set({ status: "RELEASED", updatedAt: now })
          .where(
            and(
              eq(caregiverAssignments.bookingId, bk.id),
              inArray(caregiverAssignments.status, ["ASSIGNED", "ACTIVE"])
            )
          )
          .returning({ id: caregiverAssignments.id });
        appliedOrphanAssignmentsReleased += released.length;
      }
    }

    await recordAdminAuditLog(
      {
        adminUserId: params.admin.id,
        adminEmail: params.admin.email,
        action: "HISTORICAL_BOOKING_RECONCILIATION_EXECUTED",
        entityType: "BOOKING_RECONCILIATION",
        entityId: null,
        summary: `Executed controlled historical booking reconciliation (created=${appliedAllocationsCreated}, synced=${appliedAllocationsSynced}, deduped=${appliedDuplicatesReleased}, orphansReleased=${appliedOrphanAssignmentsReleased}, skippedStale=${skippedStaleOrConflicting.length}). Reason: ${params.reason}`,
        newState: {
          dryRun: false,
          reason: params.reason,
          appliedAllocationsCreated,
          appliedAllocationsSynced,
          appliedDuplicatesReleased,
          appliedOrphanAssignmentsReleased,
          staleOrConflictingSkippedCount: skippedStaleOrConflicting.length,
          skippedManualCount: skippedManualItems.length,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      tx
    );

    return {
      dryRun: false,
      executedAt: now.toISOString(),
      plannedActionsCount: executableItems.length,
      manualReviewCount:
        skippedManualItems.length + skippedStaleOrConflicting.length,
      appliedAllocationsCreated,
      appliedAllocationsSynced,
      appliedDuplicatesReleased,
      appliedOrphanAssignmentsReleased,
      staleOrConflictingSkippedCount: skippedStaleOrConflicting.length,
      skippedStaleOrConflicting,
      plannedActions: executableItems,
      manualReviewItems: skippedManualItems,
    };
  });
}

/**
 * Safeguard check verifying whether a booking has protected child-safeguarding
 * attendance evidence (`attendance_events`) that prohibits operational record deletion.
 */
export async function checkBookingRetentionSafeguard(bookingId: string) {
  const events = await db
    .select({ id: attendanceEvents.id, eventType: attendanceEvents.eventType })
    .from(attendanceEvents)
    .where(eq(attendanceEvents.bookingId, bookingId));

  return {
    bookingId,
    attendanceEventsCount: events.length,
    deletionBlockedBySafeguardingEvidence: events.length > 0,
    policyNote:
      "Routine operational deletion of bookings with recorded attendance evidence is prohibited (PostgreSQL ON DELETE RESTRICT). Use CANCELLATION for operational changes and operator-approved pseudonymization after statutory safeguarding retention expires.",
  };
}
