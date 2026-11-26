import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { setDatabaseInstanceForTests } from "../config/db";
import {
  bookingAllocations,
  bookings,
  capacityRules,
  caregiverAssignments,
  caregivers,
  caregiverShifts,
  centerAvailabilityExceptions,
  centerAvailabilityRules,
  centerBookingPolicies,
  centers,
  children,
  providers,
  users,
} from "../config/schema";
import { checkCenterAvailability } from "../server/services/availability.service";
import { createBooking } from "../server/services/booking.service";
import {
  cleanupExpiredBookingHolds,
  createCenterAvailabilityException,
  getCenterCapacityUtilization,
  upsertCenterBookingPolicy,
} from "../server/services/capacity.service";
import { localWallTimeToUtc } from "../server/services/timezone.utils";
import {
  createPhase3MemoryDb,
  makeTestAdmin,
} from "./_helpers/phase3-memory-db";

async function runCapacityExceptionsSuite() {
  console.log("==================================================================");
  console.log("Little Steps Phase 3.1 — Subinterval Capacity Exceptions & Read-Only GET Suite");
  console.log("==================================================================");

  const mem = createPhase3MemoryDb();
  setDatabaseInstanceForTests(mem.db);

  try {
    const admin = makeTestAdmin();
    const [parent] = await mem.db
      .insert(users)
      .values({
        email: "parent.cap@example.com",
        name: "Sonia Parent",
        role: "PARENT",
        status: "ACTIVE",
        emailVerified: true,
      })
      .returning();

    const [provider] = await mem.db
      .insert(providers)
      .values({
        ownerUserId: parent.id,
        organizationName: "Horizon Childcare",
        registrationNumber: "REG-CAP-01",
        contactEmail: "ops@horizon.example.com",
        contactPhone: "+15550177700",
        address: "200 Park Blvd",
        city: "Chicago",
        state: "IL",
        postalCode: "60601",
        verificationStatus: "APPROVED",
        subscriptionActive: true,
        isPublished: true,
      })
      .returning();

    const [center] = await mem.db
      .insert(centers)
      .values({
        providerId: provider.id,
        name: "Horizon Loop Centre",
        slug: "horizon-loop",
        address: "200 Park Blvd",
        city: "Chicago",
        state: "IL",
        postalCode: "60601",
        phone: "+15550177701",
        email: "loop@horizon.example.com",
        timezone: "America/Chicago",
        overnightEnabled: true,
        is24x7: true,
        ageGroupsSupported: ["Infant", "Toddler"],
        approvedCapacity: 20,
        hourlyRate: "20.00",
        dailyRate: "130.00",
        currency: "USD",
        verificationStatus: "APPROVED",
        listingStatus: "ACTIVE",
      })
      .returning();

    await mem.db.insert(centerBookingPolicies).values({
      centerId: center.id,
      currency: "USD",
      hourlyRate: "20.00",
      fullDayRate: "130.00",
      overnightRate: "175.00",
      minimumCharge: "20.00",
      overnightWindowStart: "20:00",
      overnightWindowEnd: "08:00",
      overnightSafetyPolicyVerified: true,
    });

    await mem.db.insert(capacityRules).values([
      {
        centerId: center.id,
        ageGroup: "Toddler",
        minAgeMonths: 12,
        maxAgeMonths: 35,
        maxChildren: 20,
        caregiverRatio: "1:10",
        isActive: true,
      },
      {
        centerId: center.id,
        ageGroup: "Infant",
        minAgeMonths: 0,
        maxAgeMonths: 11,
        maxChildren: 6,
        caregiverRatio: "1:3",
        isActive: true,
      },
    ]);

    for (let dow = 0; dow <= 6; dow++) {
      await mem.db.insert(centerAvailabilityRules).values({
        centerId: center.id,
        dayOfWeek: dow,
        openTime: "00:00",
        closeTime: "23:59",
        supportsOvernight: true,
        supportedCareTypes: ["HOURLY", "FULL_DAY", "OVERNIGHT"],
        overnightStartTime: "20:00",
        overnightEndTime: "08:00",
        isActive: true,
      });
    }

    const [cg1, cg2] = await mem.db
      .insert(caregivers)
      .values([
        {
          centerId: center.id,
          fullName: "Educator One",
          email: "ed1@horizon.example.com",
          roleTitle: "Lead",
          backgroundCheckStatus: "VERIFIED",
          isActive: true,
          verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
        },
        {
          centerId: center.id,
          fullName: "Educator Two",
          email: "ed2@horizon.example.com",
          roleTitle: "Lead",
          backgroundCheckStatus: "VERIFIED",
          isActive: true,
          verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
        },
      ])
      .returning();

    await mem.db.insert(caregiverShifts).values([
      {
        caregiverId: cg1!.id,
        centerId: center.id,
        shiftStart: new Date("2027-09-01T00:00:00Z"),
        shiftEnd: new Date("2027-10-01T00:00:00Z"),
        supportedAgeGroups: ["Infant", "Toddler"],
        maxConcurrentChildren: 12,
        status: "SCHEDULED",
      },
      {
        caregiverId: cg2!.id,
        centerId: center.id,
        shiftStart: new Date("2027-09-01T00:00:00Z"),
        shiftEnd: new Date("2027-10-01T00:00:00Z"),
        supportedAgeGroups: ["Infant", "Toddler"],
        maxConcurrentChildren: 12,
        status: "SCHEDULED",
      },
    ]);

    const t = (day: number, hour: number, minute = 0) =>
      localWallTimeToUtc({
        year: 2027,
        month: 9,
        day,
        hour,
        minute,
        timeZone: "America/Chicago",
      }).utcDate;

    console.log("X1. Testing Partial-Day Exception Subinterval Evaluation (Cap 20, Exception 10 on 13:00-15:00)...");
    // Reject exception exceeding approvedCapacity (25 > 20)
    await assert.rejects(
      () =>
        createCenterAvailabilityException({
          centerId: center.id,
          startTime: t(15, 13),
          endTime: t(15, 15),
          exceptionType: "REDUCED_CAPACITY",
          reducedCapacity: 25,
          reason: "Invalid increase beyond approved license capacity",
          admin,
        }),
      (err: unknown) =>
        (err as { statusCode?: number; message?: string }).statusCode === 400 &&
        /cannot exceed/i.test((err as { message?: string }).message ?? "")
    );

    // Create partial-day REDUCED_CAPACITY = 10 from 13:00 to 15:00
    await createCenterAvailabilityException({
      centerId: center.id,
      startTime: t(15, 13),
      endTime: t(15, 15),
      exceptionType: "REDUCED_CAPACITY",
      reducedCapacity: 10,
      reason: "Afternoon playground maintenance",
      admin,
    });

    // Seed 10 confirmed bookings spanning 09:00–17:00
    for (let i = 0; i < 10; i++) {
      const [ch] = await mem.db
        .insert(children)
        .values({
          parentId: parent.id,
          firstName: `Child${i}`,
          ageGroup: "Toddler",
          ageMonths: 24,
          dateOfBirth: "2025-07-01",
          ageVerifiedAt: new Date("2027-01-01T00:00:00Z"),
          ageVerificationSource: "DOCUMENT_VERIFIED",
        })
        .returning();
      const [bk] = await mem.db
        .insert(bookings)
        .values({
          bookingReference: `LS-SUB-${i}`,
          parentId: parent.id,
          childId: ch.id,
          providerId: provider.id,
          centerId: center.id,
          status: "CONFIRMED",
          careType: "FULL_DAY",
          ageGroup: "Toddler",
          startTime: t(15, 9),
          endTime: t(15, 17),
          totalAmount: "130.00",
          currency: "USD",
          paymentStatus: "PENDING",
        })
        .returning();
      await mem.db.insert(bookingAllocations).values({
        bookingId: bk.id,
        centerId: center.id,
        ageGroup: "Toddler",
        allocationStart: t(15, 9),
        allocationEnd: t(15, 17),
        capacityUnits: 1,
        status: "CONFIRMED",
      });
    }

    // 1) Non-overlapping morning window 09:00–12:00 MUST see effectiveCapacity = 20 and 10 remaining!
    const morningAvail = await checkCenterAvailability({
      centerId: center.id,
      startTime: t(15, 9),
      endTime: t(15, 12),
      careType: "HOURLY",
      ageGroup: "Toddler",
      childrenCount: 1,
    });
    assert.equal(morningAvail.available, true);
    assert.equal(morningAvail.centerCapacity.effectiveCapacity, 20);
    assert.equal(morningAvail.centerCapacity.remainingCapacity, 10);

    // 2) Partially overlapping window 14:00–16:00 MUST see bottleneck effectiveCapacity = 10 and 0 remaining!
    const partialOverlapAvail = await checkCenterAvailability({
      centerId: center.id,
      startTime: t(15, 14),
      endTime: t(15, 16),
      careType: "HOURLY",
      ageGroup: "Toddler",
      childrenCount: 1,
    });
    assert.equal(partialOverlapAvail.available, false);
    assert.equal(partialOverlapAvail.centerCapacity.effectiveCapacity, 10);
    assert.equal(partialOverlapAvail.centerCapacity.remainingCapacity, 0);

    // 3) Multiple overlapping exceptions apply conservative min (add reducedCapacity = 6 on 14:00–15:30)
    await createCenterAvailabilityException({
      centerId: center.id,
      startTime: t(15, 14),
      endTime: t(15, 15, 30),
      exceptionType: "STAFFING_SHORTAGE",
      reducedCapacity: 6,
      reason: "Afternoon staff training overlap",
      admin,
    });
    const multiExcAvail = await checkCenterAvailability({
      centerId: center.id,
      startTime: t(15, 13),
      endTime: t(15, 16),
      careType: "HOURLY",
      ageGroup: "Toddler",
      childrenCount: 1,
    });
    assert.equal(multiExcAvail.centerCapacity.effectiveCapacity, 6);

    // 4) Age-group-scoped capacity reduction (`overrideMetadata.ageGroupLimits`) + overnight exception
    await mem.db.insert(centerAvailabilityExceptions).values({
      centerId: center.id,
      startTime: t(18, 22),
      endTime: t(19, 6),
      exceptionType: "REDUCED_CAPACITY",
      reducedCapacity: 12,
      overrideMetadata: { ageGroupLimits: { Infant: 2 } },
      reason: "Overnight infant nursery deep clean",
      isActive: true,
    });
    const overnightInfant = await checkCenterAvailability({
      centerId: center.id,
      startTime: t(18, 21),
      endTime: t(19, 7),
      careType: "OVERNIGHT",
      ageGroup: "Infant",
      childrenCount: 1,
    });
    assert.equal(overnightInfant.available, true);
    assert.equal(overnightInfant.ageGroupCapacity.maxCapacity, 2);
    console.log("    [PASS] Partial, multi-overlap, clamped, overnight, and age-group capacity exceptions verified.");

    console.log("X2. Testing NAMED_SHIFT_REQUIRED Staffing Mode & Non-Null shiftId Assignment...");
    await upsertCenterBookingPolicy({
      centerId: center.id,
      currency: "USD",
      hourlyRate: "20.00",
      fullDayRate: "130.00",
      overnightRate: "175.00",
      staffingAssignmentMode: "NAMED_SHIFT_REQUIRED",
      overnightSafetyPolicyVerified: true,
      reason: "Require named shift-backed caregiver on all confirmed bookings",
      admin,
    });

    const [namedChild] = await mem.db
      .insert(children)
      .values({
        parentId: parent.id,
        firstName: "NamedCareChild",
        ageGroup: "Toddler",
        ageMonths: 24,
        dateOfBirth: "2025-07-01",
        ageVerifiedAt: new Date("2027-01-01T00:00:00Z"),
        ageVerificationSource: "DOCUMENT_VERIFIED",
      })
      .returning();

    // Confirming WITHOUT caregiverIds when NAMED_SHIFT_REQUIRED -> rejected 400!
    await assert.rejects(
      () =>
        createBooking({
          parentId: parent.id,
          childId: namedChild.id,
          centerId: center.id,
          careType: "HOURLY",
          startTime: t(16, 9),
          endTime: t(16, 12),
          confirmImmediately: true,
          admin,
        }),
      (err: unknown) =>
        (err as { statusCode?: number; message?: string }).statusCode === 400 &&
        /named, shift-verified caregiver/i.test(
          (err as { message?: string }).message ?? ""
        )
    );

    // Confirming WITH verified shift-backed caregiverId succeeds AND stores non-null shiftId!
    const namedBk = await createBooking({
      parentId: parent.id,
      childId: namedChild.id,
      centerId: center.id,
      careType: "HOURLY",
      startTime: t(16, 9),
      endTime: t(16, 12),
      confirmImmediately: true,
      caregiverIds: [cg1!.id],
      admin,
    });
    const [createdAssign] = await mem.db
      .select()
      .from(caregiverAssignments)
      .where(eq(caregiverAssignments.bookingId, namedBk.booking.id));
    assert.ok(createdAssign?.shiftId, "caregiver_assignments.shiftId MUST be non-null");
    console.log("    [PASS] NAMED_SHIFT_REQUIRED enforcement and shiftId non-null guarantee verified.");

    console.log("X3. Testing Read-Only GET Availability (Zero Writes on Expired Holds) & Bounded Hold Cleanup...");
    // Insert a REQUESTED booking with an EXPIRED temporary hold on Sept 17 09:00–12:00
    const [holdBk] = await mem.db
      .insert(bookings)
      .values({
        bookingReference: "LS-EXPIRED-HOLD",
        parentId: parent.id,
        childId: namedChild.id,
        providerId: provider.id,
        centerId: center.id,
        status: "REQUESTED",
        careType: "HOURLY",
        ageGroup: "Toddler",
        startTime: t(17, 9),
        endTime: t(17, 12),
        totalAmount: "60.00",
        currency: "USD",
        paymentStatus: "PENDING",
      })
      .returning();

    const [expiredHoldAlloc] = await mem.db
      .insert(bookingAllocations)
      .values({
        bookingId: holdBk.id,
        centerId: center.id,
        ageGroup: "Toddler",
        allocationStart: t(17, 9),
        allocationEnd: t(17, 12),
        capacityUnits: 1,
        status: "HELD",
        holdExpiresAt: new Date(Date.now() - 60_000), // Already expired!
      })
      .returning();

    // Force any DB update on bookingAllocations to THROW — proving GET endpoints perform ZERO writes!
    mem.setFailNextUpdateOn(bookingAllocations);
    const readOnlyAvail = await checkCenterAvailability({
      centerId: center.id,
      startTime: t(17, 9),
      endTime: t(17, 12),
      careType: "HOURLY",
      ageGroup: "Toddler",
      childrenCount: 1,
    });
    const readOnlyUtil = await getCenterCapacityUtilization({
      centerId: center.id,
      startTime: t(17, 9),
      endTime: t(17, 12),
    });
    mem.setFailNextUpdateOn(null);

    // Expired hold excluded from reserved capacity in memory, while DB row remained untouched!
    assert.equal(readOnlyAvail.centerCapacity.peakAllocated, 0);
    assert.equal(readOnlyUtil.peakReservedUnits, 0);
    const [untouchedAlloc] = await mem.db
      .select()
      .from(bookingAllocations)
      .where(eq(bookingAllocations.id, expiredHoldAlloc.id));
    assert.equal(untouchedAlloc?.status, "HELD");

    // Now run bounded maintenance cleanup -> expires HELD allocation & never cancels CONFIRMED bookings!
    const cleanupRes = await cleanupExpiredBookingHolds({
      centerId: center.id,
      batchSize: 50,
      admin,
    });
    assert.equal(cleanupRes.expiredAllocationIds.includes(expiredHoldAlloc.id), true);

    const [afterCleanupAlloc] = await mem.db
      .select()
      .from(bookingAllocations)
      .where(eq(bookingAllocations.id, expiredHoldAlloc.id));
    assert.equal(afterCleanupAlloc?.status, "EXPIRED");

    // Confirmed booking on Sept 16 MUST still be CONFIRMED!
    const [confirmedStillIntact] = await mem.db
      .select()
      .from(bookings)
      .where(eq(bookings.id, namedBk.booking.id));
    assert.equal(confirmedStillIntact?.status, "CONFIRMED");
    console.log("    [PASS] Read-only GET zero-mutation guarantee and bounded hold cleanup verified.");

    console.log("==================================================================");
    console.log("ALL PHASE 3.1 CAPACITY EXCEPTIONS & READ-ONLY AVAILABILITY TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    setDatabaseInstanceForTests(null);
  }
}

runCapacityExceptionsSuite().catch((err) => {
  console.error("Capacity exceptions test suite failed:", err);
  process.exit(1);
});
