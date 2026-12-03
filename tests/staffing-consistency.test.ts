import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { setDatabaseInstanceForTests } from "../config/db";
import {
  bookings,
  capacityRules,
  caregivers,
  centerAvailabilityRules,
  centerBookingPolicies,
  centers,
  children,
  providers,
  users,
} from "../config/schema";
import { createBooking } from "../server/services/booking.service";
import {
  assignCaregiverToBooking,
  cancelCaregiverShift,
  createCaregiverShift,
} from "../server/services/caregiver-scheduling.service";
import { localWallTimeToUtc } from "../server/services/timezone.utils";
import {
  createPhase3MemoryDb,
  makeTestAdmin,
} from "./_helpers/phase3-memory-db";

async function runStaffingConsistencySuite() {
  console.log("==================================================================");
  console.log("Little Steps Phase 3.2 — Caregiver Assignment & Staffing Consistency Suite");
  console.log("==================================================================");

  const mem = createPhase3MemoryDb();
  setDatabaseInstanceForTests(mem.db);

  try {
    const admin = makeTestAdmin();
    const [parent] = await mem.db
      .insert(users)
      .values({
        email: "parent.staff32@example.com",
        name: "Kiran Parent",
        role: "PARENT",
        status: "ACTIVE",
        emailVerified: true,
      })
      .returning();

    const childRows = await mem.db
      .insert(children)
      .values([
        {
          parentId: parent!.id,
          firstName: "C1",
          ageGroup: "Toddler",
          ageMonths: 24,
          dateOfBirth: "2025-07-01",
          ageVerificationSource: "DOCUMENT_VERIFIED",
        },
        {
          parentId: parent!.id,
          firstName: "C2",
          ageGroup: "Toddler",
          ageMonths: 24,
          dateOfBirth: "2025-07-01",
          ageVerificationSource: "DOCUMENT_VERIFIED",
        },
        {
          parentId: parent!.id,
          firstName: "C3",
          ageGroup: "Toddler",
          ageMonths: 24,
          dateOfBirth: "2025-07-01",
          ageVerificationSource: "DOCUMENT_VERIFIED",
        },
        {
          parentId: parent!.id,
          firstName: "C4",
          ageGroup: "Toddler",
          ageMonths: 24,
          dateOfBirth: "2025-07-01",
          ageVerificationSource: "DOCUMENT_VERIFIED",
        },
      ])
      .returning();

    const [provider] = await mem.db
      .insert(providers)
      .values({
        ownerUserId: parent!.id,
        organizationName: "RatioSafe Care",
        registrationNumber: "REG-STF-32",
        contactEmail: "ops@ratiosafe.example.com",
        contactPhone: "+15550155555",
        address: "55 Ratio Ave",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        verificationStatus: "APPROVED",
        subscriptionActive: true,
        isPublished: true,
      })
      .returning();

    const [center] = await mem.db
      .insert(centers)
      .values({
        providerId: provider!.id,
        name: "RatioSafe Central",
        slug: "ratiosafe-central",
        address: "55 Ratio Ave",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        phone: "+15550155555",
        email: "central@ratiosafe.example.com",
        timezone: "America/Chicago",
        ageGroupsSupported: ["Toddler"],
        approvedCapacity: 12,
        hourlyRate: "20.00",
        dailyRate: "120.00",
        currency: "USD",
        verificationStatus: "APPROVED",
        listingStatus: "ACTIVE",
      })
      .returning();

    await mem.db.insert(centerBookingPolicies).values({
      centerId: center!.id,
      currency: "USD",
      hourlyRate: "20.00",
      fullDayRate: "120.00",
      minimumCharge: "20.00",
    });

    // Strict Toddler ratio 1:2 (even though shift.maxConcurrentChildren may be 6!)
    await mem.db.insert(capacityRules).values({
      centerId: center!.id,
      ageGroup: "Toddler",
      minAgeMonths: 12,
      maxAgeMonths: 35,
      maxChildren: 10,
      caregiverRatio: "1:2",
      isActive: true,
    });

    for (let dow = 0; dow <= 6; dow++) {
      await mem.db.insert(centerAvailabilityRules).values({
        centerId: center!.id,
        dayOfWeek: dow,
        openTime: "07:00",
        closeTime: "20:00",
        supportedCareTypes: ["HOURLY", "FULL_DAY"],
        isActive: true,
      });
    }

    const [cg1, cg2, cg3, cg4, unverifiedCg, expiredCg] = await mem.db
      .insert(caregivers)
      .values([
        {
          centerId: center!.id,
          fullName: "Verified Lead 1",
          email: "cg1@ratiosafe.example.com",
          roleTitle: "Lead",
          backgroundCheckStatus: "VERIFIED",
          isActive: true,
          verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
        },
        {
          centerId: center!.id,
          fullName: "Verified Lead 2",
          email: "cg2@ratiosafe.example.com",
          roleTitle: "Lead",
          backgroundCheckStatus: "VERIFIED",
          isActive: true,
          verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
        },
        {
          centerId: center!.id,
          fullName: "Replacement Caregiver 3",
          email: "cg3@ratiosafe.example.com",
          roleTitle: "Educator",
          backgroundCheckStatus: "VERIFIED",
          isActive: true,
          verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
        },
        {
          centerId: center!.id,
          fullName: "Replacement Caregiver 4",
          email: "cg4@ratiosafe.example.com",
          roleTitle: "Educator",
          backgroundCheckStatus: "VERIFIED",
          isActive: true,
          verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
        },
        {
          centerId: center!.id,
          fullName: "Pending Caregiver",
          email: "pending@ratiosafe.example.com",
          roleTitle: "Assistant",
          backgroundCheckStatus: "PENDING",
          isActive: true,
        },
        {
          centerId: center!.id,
          fullName: "Expired Caregiver",
          email: "expired@ratiosafe.example.com",
          roleTitle: "Assistant",
          backgroundCheckStatus: "VERIFIED",
          isActive: true,
          verificationExpiresAt: new Date("2026-01-01T00:00:00Z"),
        },
      ])
      .returning();

    const dayStart = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 12,
      hour: 8,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;
    const dayEnd = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 12,
      hour: 18,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;

    const bkStart = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 12,
      hour: 9,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;
    const bkEnd = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 12,
      hour: 13,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;

    // Shift maxConcurrentChildren = 6, but Toddler ratio is 1:2 -> stricter limit MUST be 2!
    const shift1 = await createCaregiverShift({
      caregiverId: cg1!.id,
      shiftStart: dayStart,
      shiftEnd: dayEnd,
      supportedAgeGroups: ["Toddler"],
      maxConcurrentChildren: 6,
      admin,
    });
    const shift2 = await createCaregiverShift({
      caregiverId: cg2!.id,
      shiftStart: dayStart,
      shiftEnd: dayEnd,
      supportedAgeGroups: ["Toddler"],
      maxConcurrentChildren: 6,
      admin,
    });

    console.log("S1. Testing Manual assignCaregiverToBooking Enforces Stricter Ratio Limit (1:2 vs Shift Cap 6)...");
    // Create 3 confirmed overlapping bookings (2 caregivers on duty -> total capacity 4 children at 1:2)
    const b1 = await createBooking({
      parentId: parent!.id,
      childId: childRows[0]!.id,
      centerId: center!.id,
      careType: "HOURLY",
      startTime: bkStart,
      endTime: bkEnd,
      confirmImmediately: true,
      caregiverIds: [cg1!.id],
      admin,
    });
    const b2 = await createBooking({
      parentId: parent!.id,
      childId: childRows[1]!.id,
      centerId: center!.id,
      careType: "HOURLY",
      startTime: bkStart,
      endTime: bkEnd,
      confirmImmediately: true,
      caregiverIds: [cg1!.id],
      admin,
    });
    const b3 = await createBooking({
      parentId: parent!.id,
      childId: childRows[2]!.id,
      centerId: center!.id,
      careType: "HOURLY",
      startTime: bkStart,
      endTime: bkEnd,
      confirmImmediately: true,
      caregiverIds: [cg2!.id],
      admin,
    });

    // cg1 already supervises 2 children (b1 & b2). Even though shift1.maxConcurrentChildren=6,
    // Toddler ratio 1:2 caps cg1 at 2 concurrent children -> assigning cg1 to b3 MUST fail 409!
    await assert.rejects(
      () =>
        assignCaregiverToBooking({
          bookingId: b3.booking.id,
          caregiverId: cg1!.id,
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "CAREGIVER_SUPERVISION_CAPACITY_EXCEEDED" &&
        (err as { statusCode?: number }).statusCode === 409
    );

    // Duplicate assignment of cg1 to b1 MUST fail 409
    await assert.rejects(
      () =>
        assignCaregiverToBooking({
          bookingId: b1.booking.id,
          caregiverId: cg1!.id,
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "CAREGIVER_ALREADY_ASSIGNED" &&
        (err as { statusCode?: number }).statusCode === 409
    );

    // Unverified and expired caregivers MUST fail 400
    await assert.rejects(
      () =>
        assignCaregiverToBooking({
          bookingId: b3.booking.id,
          caregiverId: unverifiedCg!.id,
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "CAREGIVER_INELIGIBLE" &&
        (err as { statusCode?: number }).statusCode === 400
    );
    await assert.rejects(
      () =>
        assignCaregiverToBooking({
          bookingId: b3.booking.id,
          caregiverId: expiredCg!.id,
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "CAREGIVER_INELIGIBLE" &&
        (err as { statusCode?: number }).statusCode === 400
    );
    console.log("    [PASS] Stricter ratio cap (1:2 over shift cap 6), duplicate assignment, and unverified/expired guards verified.");

    console.log("S2. Testing Shift Break Overlap Rejection & Partial vs Full Staffing Flag Recovery...");
    // Schedule cg3 with a break right inside [09:00, 13:00) -> assignment MUST be blocked!
    const breakStart = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 12,
      hour: 11,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;
    const breakEnd = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 12,
      hour: 11,
      minute: 30,
      timeZone: "America/Chicago",
    }).utcDate;

    const cg3BreakShift = await createCaregiverShift({
      caregiverId: cg3!.id,
      shiftStart: dayStart,
      shiftEnd: dayEnd,
      supportedAgeGroups: ["Toddler"],
      maxConcurrentChildren: 4,
      breaks: [
        {
          start: breakStart.toISOString(),
          end: breakEnd.toISOString(),
          reason: "Midday break",
        },
      ],
      admin,
    });
    await assert.rejects(
      () =>
        assignCaregiverToBooking({
          bookingId: b3.booking.id,
          caregiverId: cg3!.id,
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "CAREGIVER_SHIFT_COVERAGE_MISSING" &&
        (err as { statusCode?: number }).statusCode === 409
    );
    await cancelCaregiverShift({ shiftId: cg3BreakShift.id, admin });

    // Cancel BOTH shift1 and shift2 -> all 3 confirmed bookings become staffingFlagged=true!
    await cancelCaregiverShift({
      shiftId: shift1.id,
      reason: "Shift 1 cancelled",
      admin,
    });
    await cancelCaregiverShift({
      shiftId: shift2.id,
      reason: "Shift 2 cancelled",
      admin,
    });

    const [b1Flagged] = await mem.db
      .select()
      .from(bookings)
      .where(eq(bookings.id, b1.booking.id));
    assert.equal(b1Flagged?.staffingFlagged, true);

    // Partial recovery: schedule ONLY 1 replacement caregiver (cg3, max 2 children under 1:2 ratio),
    // while 3 confirmed Toddler children overlap [09:00, 13:00) (2 caregivers required!).
    await createCaregiverShift({
      caregiverId: cg3!.id,
      shiftStart: dayStart,
      shiftEnd: dayEnd,
      supportedAgeGroups: ["Toddler"],
      maxConcurrentChildren: 4,
      admin,
    });

    const partialAssign = await assignCaregiverToBooking({
      bookingId: b1.booking.id,
      caregiverId: cg3!.id,
      reason: "Assigning first replacement caregiver",
      admin,
    });
    // CRITICAL: staffingFlagged MUST STAY TRUE because 3 children at 1:2 still need 2 caregivers!
    assert.equal(partialAssign.staffingFlagged, true);
    assert.ok(partialAssign.remainingCoverageGaps.length > 0);
    const [b1AfterPartial] = await mem.db
      .select()
      .from(bookings)
      .where(eq(bookings.id, b1.booking.id));
    assert.equal(b1AfterPartial?.staffingFlagged, true);
    assert.ok(b1AfterPartial?.staffingFlagReason?.includes("Remaining staffing gap"));

    // Full recovery: schedule 2nd replacement caregiver (cg4) and assign remaining bookings!
    await createCaregiverShift({
      caregiverId: cg4!.id,
      shiftStart: dayStart,
      shiftEnd: dayEnd,
      supportedAgeGroups: ["Toddler"],
      maxConcurrentChildren: 4,
      admin,
    });
    await assignCaregiverToBooking({
      bookingId: b2.booking.id,
      caregiverId: cg3!.id,
      admin,
    });
    const fullAssign = await assignCaregiverToBooking({
      bookingId: b3.booking.id,
      caregiverId: cg4!.id,
      reason: "Second replacement caregiver restores full 1:2 ratio coverage",
      admin,
    });
    assert.equal(fullAssign.staffingFlagged, false);
    assert.equal(fullAssign.remainingCoverageGaps.length, 0);

    for (const bkId of [b1.booking.id, b2.booking.id, b3.booking.id]) {
      const [row] = await mem.db
        .select()
        .from(bookings)
        .where(eq(bookings.id, bkId));
      assert.equal(row?.staffingFlagged, false);
      assert.equal(row?.staffingFlagReason, null);
    }
    console.log("    [PASS] Break overlap rejection, partial staffing flag preservation, and full staffing recovery verified.");

    console.log("S3. Testing Concurrent Manual Caregiver Assignments (1 Remaining Slot -> 1 Winner)...");
    // cg4 currently has 1 assignment (b3) out of 2 max under 1:2 ratio -> 1 remaining slot!
    const [bExtra1, bExtra2] = await mem.db
      .insert(bookings)
      .values([
        {
          bookingReference: "BK-CONC-CG-1",
          parentId: parent!.id,
          childId: childRows[3]!.id,
          providerId: provider!.id,
          centerId: center!.id,
          status: "REQUESTED",
          careType: "HOURLY",
          ageGroup: "Toddler",
          startTime: bkStart,
          endTime: bkEnd,
          totalAmount: "80.00",
          paymentStatus: "PENDING",
        },
        {
          bookingReference: "BK-CONC-CG-2",
          parentId: parent!.id,
          childId: childRows[0]!.id,
          providerId: provider!.id,
          centerId: center!.id,
          status: "REQUESTED",
          careType: "HOURLY",
          ageGroup: "Toddler",
          startTime: bkStart,
          endTime: bkEnd,
          totalAmount: "80.00",
          paymentStatus: "PENDING",
        },
      ])
      .returning();

    const [a1, a2] = await Promise.allSettled([
      assignCaregiverToBooking({
        bookingId: bExtra1!.id,
        caregiverId: cg4!.id,
        admin,
      }),
      assignCaregiverToBooking({
        bookingId: bExtra2!.id,
        caregiverId: cg4!.id,
        admin,
      }),
    ]);
    assert.equal(
      [a1, a2].filter((r) => r.status === "fulfilled").length,
      1
    );
    assert.equal(
      [a1, a2].filter((r) => r.status === "rejected").length,
      1
    );
    console.log("    [PASS] Concurrent manual caregiver assignment enforced 1 remaining slot atomically.");

    console.log("==================================================================");
    console.log("ALL PHASE 3.2 STAFFING CONSISTENCY TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    setDatabaseInstanceForTests(null);
  }
}

runStaffingConsistencySuite().catch((err) => {
  console.error("Staffing consistency suite failed:", err);
  process.exit(1);
});
