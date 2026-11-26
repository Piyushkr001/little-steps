import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { setDatabaseInstanceForTests } from "../config/db";
import {
  attendanceEvents,
  bookingAllocations,
  bookings,
  capacityRules,
  caregiverAssignments,
  caregivers,
  caregiverShifts,
  centerBookingPolicies,
  centers,
  children,
  providers,
  users,
} from "../config/schema";
import {
  checkBookingRetentionSafeguard,
  executeHistoricalBookingReconciliation,
  inspectHistoricalBookingReconciliation,
} from "../server/services/booking-reconciliation.service";
import {
  createPhase3MemoryDb,
  makeTestAdmin,
} from "./_helpers/phase3-memory-db";

async function runBookingReconciliationSuite() {
  console.log("==================================================================");
  console.log("Little Steps Phase 3.1 — Historical Booking Reconciliation & Retention Suite");
  console.log("==================================================================");

  const mem = createPhase3MemoryDb();
  setDatabaseInstanceForTests(mem.db);

  try {
    const admin = makeTestAdmin();
    const now = new Date("2027-09-10T12:00:00Z");

    const [parent] = await mem.db
      .insert(users)
      .values({
        email: "parent.recon@example.com",
        name: "Vikram Parent",
        role: "PARENT",
        status: "ACTIVE",
        emailVerified: true,
      })
      .returning();

    const [child] = await mem.db
      .insert(children)
      .values({
        parentId: parent.id,
        firstName: "Aarohi",
        ageGroup: "Toddler",
        ageMonths: 24,
        dateOfBirth: "2025-07-01",
        ageVerifiedAt: new Date("2027-01-01T00:00:00Z"),
        ageVerificationSource: "DOCUMENT_VERIFIED",
      })
      .returning();

    const [provider] = await mem.db
      .insert(providers)
      .values({
        ownerUserId: parent.id,
        organizationName: "Heritage Childcare",
        registrationNumber: "REG-REC-01",
        contactEmail: "ops@heritage.example.com",
        contactPhone: "+15550166600",
        address: "12 Heritage Rd",
        city: "Portland",
        state: "OR",
        postalCode: "97201",
        verificationStatus: "APPROVED",
        subscriptionActive: true,
        isPublished: true,
      })
      .returning();

    const [openCenter, fullCenter] = await mem.db
      .insert(centers)
      .values([
        {
          providerId: provider.id,
          name: "Heritage Main",
          slug: "heritage-main",
          address: "12 Heritage Rd",
          city: "Portland",
          state: "OR",
          postalCode: "97201",
          phone: "+15550166601",
          email: "main@heritage.example.com",
          timezone: "America/Los_Angeles",
          ageGroupsSupported: ["Toddler"],
          approvedCapacity: 10,
          hourlyRate: "22.00",
          dailyRate: "140.00",
          currency: "USD",
          verificationStatus: "APPROVED",
          listingStatus: "ACTIVE",
        },
        {
          providerId: provider.id,
          name: "Heritage Boutique (Cap 1)",
          slug: "heritage-boutique",
          address: "14 Heritage Rd",
          city: "Portland",
          state: "OR",
          postalCode: "97202",
          phone: "+15550166602",
          email: "boutique@heritage.example.com",
          timezone: "America/Los_Angeles",
          ageGroupsSupported: ["Toddler"],
          approvedCapacity: 1,
          hourlyRate: "22.00",
          dailyRate: "140.00",
          currency: "USD",
          verificationStatus: "APPROVED",
          listingStatus: "ACTIVE",
        },
      ])
      .returning();

    for (const c of [openCenter!, fullCenter!]) {
      await mem.db.insert(centerBookingPolicies).values({
        centerId: c.id,
        currency: "USD",
        hourlyRate: "22.00",
        fullDayRate: "140.00",
        overnightRate: "180.00",
      });
      await mem.db.insert(capacityRules).values({
        centerId: c.id,
        ageGroup: "Toddler",
        minAgeMonths: 12,
        maxAgeMonths: 35,
        maxChildren: c.approvedCapacity,
        caregiverRatio: "1:5",
        isActive: true,
      });
      const [cg] = await mem.db
        .insert(caregivers)
        .values({
          centerId: c.id,
          fullName: `Caregiver ${c.slug}`,
          email: `cg@${c.slug}.example.com`,
          roleTitle: "Educator",
          backgroundCheckStatus: "VERIFIED",
          isActive: true,
          verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
        })
        .returning();
      await mem.db.insert(caregiverShifts).values({
        caregiverId: cg.id,
        centerId: c.id,
        shiftStart: new Date("2027-09-01T00:00:00Z"),
        shiftEnd: new Date("2027-10-01T00:00:00Z"),
        supportedAgeGroups: ["Toddler"],
        maxConcurrentChildren: 5,
        status: "SCHEDULED",
      });
    }

    // 1. Past historical COMPLETED booking without allocation (MUST NEVER be backfilled!)
    const [pastCompleted] = await mem.db
      .insert(bookings)
      .values({
        bookingReference: "LS-HIST-PAST",
        parentId: parent.id,
        childId: child.id,
        providerId: provider.id,
        centerId: openCenter!.id,
        status: "COMPLETED",
        careType: "HOURLY",
        ageGroup: "Toddler",
        startTime: new Date("2027-08-01T16:00:00Z"),
        endTime: new Date("2027-08-01T19:00:00Z"),
        totalAmount: "66.00",
        currency: "USD",
        paymentStatus: "PAID",
      })
      .returning();

    // 2. Future CONFIRMED booking missing allocation (safe to backfill!)
    const [futureMissingAlloc] = await mem.db
      .insert(bookings)
      .values({
        bookingReference: "LS-FUT-MISSING",
        parentId: parent.id,
        childId: child.id,
        providerId: provider.id,
        centerId: openCenter!.id,
        status: "CONFIRMED",
        careType: "HOURLY",
        ageGroup: "Toddler",
        startTime: new Date("2027-09-15T16:00:00Z"),
        endTime: new Date("2027-09-15T19:00:00Z"),
        totalAmount: "66.00",
        currency: "USD",
        paymentStatus: "PENDING",
      })
      .returning();

    // 3. Currently CHECKED_IN booking missing allocation (safe to backfill as CHECKED_IN!)
    const [checkedInMissingAlloc] = await mem.db
      .insert(bookings)
      .values({
        bookingReference: "LS-CHKIN-MISSING",
        parentId: parent.id,
        childId: child.id,
        providerId: provider.id,
        centerId: openCenter!.id,
        status: "CHECKED_IN",
        careType: "HOURLY",
        ageGroup: "Toddler",
        startTime: new Date("2027-09-10T10:00:00Z"),
        endTime: new Date("2027-09-10T15:00:00Z"),
        checkedInAt: new Date("2027-09-10T10:05:00Z"),
        totalAmount: "110.00",
        currency: "USD",
        paymentStatus: "PENDING",
      })
      .returning();

    // 4. Duplicate active allocations on a CONFIRMED booking
    const [dupAllocBk] = await mem.db
      .insert(bookings)
      .values({
        bookingReference: "LS-DUP-ALLOC",
        parentId: parent.id,
        childId: child.id,
        providerId: provider.id,
        centerId: openCenter!.id,
        status: "CONFIRMED",
        careType: "HOURLY",
        ageGroup: "Toddler",
        startTime: new Date("2027-09-16T16:00:00Z"),
        endTime: new Date("2027-09-16T19:00:00Z"),
        totalAmount: "66.00",
        currency: "USD",
        paymentStatus: "PENDING",
      })
      .returning();
    await mem.db.insert(bookingAllocations).values([
      {
        bookingId: dupAllocBk.id,
        centerId: openCenter!.id,
        ageGroup: "Toddler",
        allocationStart: new Date("2027-09-16T16:00:00Z"),
        allocationEnd: new Date("2027-09-16T19:00:00Z"),
        capacityUnits: 1,
        status: "CONFIRMED",
      },
      {
        bookingId: dupAllocBk.id,
        centerId: openCenter!.id,
        ageGroup: "Toddler",
        allocationStart: new Date("2027-09-16T16:00:00Z"),
        allocationEnd: new Date("2027-09-16T19:00:00Z"),
        capacityUnits: 1,
        status: "CONFIRMED",
      },
    ]);

    // 5. Orphaned ASSIGNED caregiver assignment on a CANCELLED booking
    const [cancelledBk] = await mem.db
      .insert(bookings)
      .values({
        bookingReference: "LS-ORPHAN-CG",
        parentId: parent.id,
        childId: child.id,
        providerId: provider.id,
        centerId: openCenter!.id,
        status: "CANCELLED",
        careType: "HOURLY",
        ageGroup: "Toddler",
        startTime: new Date("2027-09-17T16:00:00Z"),
        endTime: new Date("2027-09-17T19:00:00Z"),
        totalAmount: "66.00",
        currency: "USD",
        paymentStatus: "PENDING",
      })
      .returning();
    const [anyCaregiver] = await mem.db.select().from(caregivers);
    await mem.db.insert(caregiverAssignments).values({
      bookingId: cancelledBk.id,
      caregiverId: anyCaregiver!.id,
      centerId: openCenter!.id,
      ageGroup: "Toddler",
      assignedStart: new Date("2027-09-17T16:00:00Z"),
      assignedEnd: new Date("2027-09-17T19:00:00Z"),
      status: "ASSIGNED",
    });

    // 6. Capacity-conflicting unallocated booking at fullCenter (cap=1, already has 1 allocated booking)
    const [existingFullBk] = await mem.db
      .insert(bookings)
      .values({
        bookingReference: "LS-FULL-1",
        parentId: parent.id,
        childId: child.id,
        providerId: provider.id,
        centerId: fullCenter!.id,
        status: "CONFIRMED",
        careType: "HOURLY",
        ageGroup: "Toddler",
        startTime: new Date("2027-09-18T16:00:00Z"),
        endTime: new Date("2027-09-18T19:00:00Z"),
        totalAmount: "66.00",
        currency: "USD",
        paymentStatus: "PENDING",
      })
      .returning();
    await mem.db.insert(bookingAllocations).values({
      bookingId: existingFullBk.id,
      centerId: fullCenter!.id,
      ageGroup: "Toddler",
      allocationStart: new Date("2027-09-18T16:00:00Z"),
      allocationEnd: new Date("2027-09-18T19:00:00Z"),
      capacityUnits: 1,
      status: "CONFIRMED",
    });
    const [conflictMissingBk] = await mem.db
      .insert(bookings)
      .values({
        bookingReference: "LS-FULL-CONFLICT",
        parentId: parent.id,
        childId: child.id,
        providerId: provider.id,
        centerId: fullCenter!.id,
        status: "CONFIRMED",
        careType: "HOURLY",
        ageGroup: "Toddler",
        startTime: new Date("2027-09-18T16:00:00Z"),
        endTime: new Date("2027-09-18T19:00:00Z"),
        totalAmount: "66.00",
        currency: "USD",
        paymentStatus: "PENDING",
      })
      .returning();

    console.log("R1. Testing Read-Only Impact Report & Dry-Run Default...");
    const report = await inspectHistoricalBookingReconciliation(now);
    assert.equal(report.readOnly, true);
    assert.equal(
      report.diagnostics.futureConfirmedWithoutAllocationsIds.includes(
        futureMissingAlloc.id
      ),
      true
    );
    assert.equal(
      report.diagnostics.checkedInWithoutAllocationsIds.includes(
        checkedInMissingAlloc.id
      ),
      true
    );
    assert.equal(
      report.diagnostics.duplicateActiveAllocationsBookingIds.includes(
        dupAllocBk.id
      ),
      true
    );
    assert.equal(
      report.diagnostics.manualReviewRequiredBookingIds.includes(
        conflictMissingBk.id
      ),
      true
    );

    // Dry-run writes 0 rows
    const dryRes = await executeHistoricalBookingReconciliation({
      dryRun: true,
      reason: "Dry-run inspection before live backfill",
      admin,
      now,
    });
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.appliedAllocationsCreated, 0);

    // dryRun: false without confirmOperatorAuthorization -> 400
    await assert.rejects(
      () =>
        executeHistoricalBookingReconciliation({
          dryRun: false,
          confirmOperatorAuthorization: false,
          reason: "Missing explicit operator authorization flag",
          admin,
          now,
        }),
      (err: unknown) =>
        (err as { code?: string }).code === "OPERATOR_AUTHORIZATION_REQUIRED"
    );
    console.log("    [PASS] Read-only report, dry-run safety, and operator authorization gate verified.");

    console.log("R2. Testing Controlled Backfill Execution, Idempotency & Historical Preservation...");
    const execRes = await executeHistoricalBookingReconciliation({
      dryRun: false,
      confirmOperatorAuthorization: true,
      reason: "Approved Phase 3.1 reconciliation window",
      admin,
      now,
    });
    assert.equal(execRes.dryRun, false);
    assert.equal(execRes.appliedAllocationsCreated, 2); // futureMissingAlloc + checkedInMissingAlloc
    assert.equal(execRes.appliedDuplicatesReleased, 1);
    assert.equal(execRes.appliedOrphanAssignmentsReleased, 1);

    // Past historical COMPLETED booking STILL has 0 fabricated allocations!
    const pastAllocs = (await mem.db.select().from(bookingAllocations)).filter(
      (a) => a.bookingId === pastCompleted.id
    );
    assert.equal(pastAllocs.length, 0);

    // Conflicting booking at fullCenter was NOT force-allocated!
    const conflictAllocs = (
      await mem.db.select().from(bookingAllocations)
    ).filter((a) => a.bookingId === conflictMissingBk.id);
    assert.equal(conflictAllocs.length, 0);

    // Running reconciliation a second time is 100% idempotent (0 new changes)
    const secondRun = await executeHistoricalBookingReconciliation({
      dryRun: false,
      confirmOperatorAuthorization: true,
      reason: "Verify idempotent re-run",
      admin,
      now,
    });
    assert.equal(secondRun.appliedAllocationsCreated, 0);
    assert.equal(secondRun.appliedDuplicatesReleased, 0);
    assert.equal(secondRun.appliedOrphanAssignmentsReleased, 0);
    console.log("    [PASS] Controlled backfill, historical preservation, conflict skip, and idempotency verified.");

    console.log("R3. Testing Attendance Evidence Retention Safeguard (ON DELETE RESTRICT)...");
    await mem.db.insert(attendanceEvents).values({
      bookingId: pastCompleted.id,
      childId: child.id,
      centerId: openCenter!.id,
      eventType: "CHECK_IN",
      eventTimestamp: new Date("2027-08-01T16:02:00Z"),
      performedBy: admin.id,
      performedByRole: "SUPER_ADMIN",
      authorizedGuardianName: "Vikram Parent",
      authorizedGuardianRelationship: "Father",
      pickupVerified: false,
    });

    const retention = await checkBookingRetentionSafeguard(pastCompleted.id);
    assert.equal(retention.deletionBlockedBySafeguardingEvidence, true);

    await assert.rejects(
      () =>
        mem.db.delete(bookings).where(eq(bookings.id, pastCompleted.id)),
      (err: unknown) => (err as { code?: string }).code === "23503"
    );
    console.log("    [PASS] ON DELETE RESTRICT prevents destroying child attendance safeguarding evidence.");

    console.log("==================================================================");
    console.log("ALL PHASE 3.1 HISTORICAL RECONCILIATION & RETENTION TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    setDatabaseInstanceForTests(null);
  }
}

runBookingReconciliationSuite().catch((err) => {
  console.error("Booking reconciliation test suite failed:", err);
  process.exit(1);
});
