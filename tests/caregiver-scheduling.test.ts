import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { setDatabaseInstanceForTests } from "../config/db";
import {
  bookingNotificationOutbox,
  bookings,
  capacityRules,
  caregiverAssignments,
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
  evaluateCaregiverCoverageForInterval,
} from "../server/services/caregiver-scheduling.service";
import { localWallTimeToUtc } from "../server/services/timezone.utils";
import {
  createPhase3MemoryDb,
  makeTestAdmin,
} from "./_helpers/phase3-memory-db";

async function runCaregiverSchedulingSuite() {
  console.log("==================================================================");
  console.log("Little Steps Phase 3 — Caregiver Scheduling & Ratio Test Suite");
  console.log("==================================================================");

  process.env.ADMIN_SESSION_SECRET =
    "f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";

  const { db } = createPhase3MemoryDb();
  setDatabaseInstanceForTests(db);
  const admin = makeTestAdmin();

  try {
    const [owner] = await db
      .insert(users)
      .values({
        email: "cg-owner@example.com",
        name: "Owner",
        role: "PROVIDER",
        status: "ACTIVE",
        emailVerified: true,
      })
      .returning();

    const [parent] = await db
      .insert(users)
      .values({
        email: "cg-parent@example.com",
        name: "Parent",
        role: "PARENT",
        status: "ACTIVE",
        emailVerified: true,
      })
      .returning();

    const [child1] = await db
      .insert(children)
      .values({
        parentId: parent.id,
        firstName: "Liam",
        ageMonths: 24,
        ageGroup: "Toddler",
      })
      .returning();

    const [child2] = await db
      .insert(children)
      .values({
        parentId: parent.id,
        firstName: "Mia",
        ageMonths: 26,
        ageGroup: "Toddler",
      })
      .returning();

    const [provider] = await db
      .insert(providers)
      .values({
        ownerUserId: owner.id,
        organizationName: "Caregiver Test Org",
        registrationNumber: "REG-CG-1",
        contactEmail: "org@example.com",
        contactPhone: "555-0200",
        address: "10 Staff Ave",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        verificationStatus: "APPROVED",
        subscriptionActive: true,
        isPublished: true,
      })
      .returning();

    const [center] = await db
      .insert(centers)
      .values({
        providerId: provider.id,
        name: "Austin Care Centre",
        slug: "austin-care",
        address: "10 Staff Ave",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        phone: "555-0201",
        email: "austin@example.com",
        timezone: "America/Chicago",
        currency: "USD",
        approvedCapacity: 10,
        ageGroupsSupported: ["Toddler"],
        verificationStatus: "APPROVED",
        listingStatus: "ACTIVE",
      })
      .returning();

    await db.insert(centerBookingPolicies).values({
      centerId: center.id,
      currency: "USD",
      hourlyRate: "20.00",
      minimumCharge: "20.00",
    });

    for (let d = 0; d <= 6; d++) {
      await db.insert(centerAvailabilityRules).values({
        centerId: center.id,
        dayOfWeek: d,
        openTime: "07:00",
        closeTime: "20:00",
        supportedCareTypes: ["HOURLY"],
        minDurationMinutes: 60,
        maxDurationMinutes: 480,
      });
    }

    await db.insert(capacityRules).values({
      centerId: center.id,
      ageGroup: "Toddler",
      maxChildren: 5,
      caregiverRatio: "1:1",
      staffCount: 1,
      childrenPerStaff: 1,
      isActive: true,
    });

    const [verifiedCg, unverifiedCg, expiredCg, suspendedCg] = await db
      .insert(caregivers)
      .values([
        {
          centerId: center.id,
          fullName: "Elena Verified",
          email: "elena@example.com",
          backgroundCheckStatus: "VERIFIED",
          isActive: true,
          verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
        },
        {
          centerId: center.id,
          fullName: "Bob Unverified",
          email: "bob@example.com",
          backgroundCheckStatus: "PENDING",
          isActive: true,
        },
        {
          centerId: center.id,
          fullName: "Cara Expired",
          email: "cara@example.com",
          backgroundCheckStatus: "VERIFIED",
          isActive: true,
          verificationExpiresAt: new Date("2026-01-01T00:00:00Z"),
        },
        {
          centerId: center.id,
          fullName: "Dan Suspended",
          email: "dan@example.com",
          backgroundCheckStatus: "VERIFIED",
          isActive: false,
          verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
        },
      ])
      .returning();

    const sStart = localWallTimeToUtc({
      year: 2027,
      month: 7,
      day: 12,
      hour: 8,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;
    const sEnd = localWallTimeToUtc({
      year: 2027,
      month: 7,
      day: 12,
      hour: 16,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;

    console.log("C1. Testing Caregiver Eligibility Gates (Verified Accepted, Unverified/Expired/Suspended Rejected)...");

    // Unverified rejected
    await assert.rejects(
      () =>
        createCaregiverShift({
          caregiverId: unverifiedCg.id,
          shiftStart: sStart,
          shiftEnd: sEnd,
          supportedAgeGroups: ["Toddler"],
          maxConcurrentChildren: 1,
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string }).code === "CAREGIVER_INELIGIBLE_FOR_SHIFT"
    );

    // Expired verification rejected
    await assert.rejects(
      () =>
        createCaregiverShift({
          caregiverId: expiredCg.id,
          shiftStart: sStart,
          shiftEnd: sEnd,
          supportedAgeGroups: ["Toddler"],
          maxConcurrentChildren: 1,
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string }).code === "CAREGIVER_INELIGIBLE_FOR_SHIFT"
    );

    // Suspended/inactive rejected
    await assert.rejects(
      () =>
        createCaregiverShift({
          caregiverId: suspendedCg.id,
          shiftStart: sStart,
          shiftEnd: sEnd,
          supportedAgeGroups: ["Toddler"],
          maxConcurrentChildren: 1,
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string }).code === "CAREGIVER_INELIGIBLE_FOR_SHIFT"
    );

    // Verified caregiver accepted with lunch break [12:00, 12:30)
    const breakStart = localWallTimeToUtc({
      year: 2027,
      month: 7,
      day: 12,
      hour: 12,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;
    const breakEnd = localWallTimeToUtc({
      year: 2027,
      month: 7,
      day: 12,
      hour: 12,
      minute: 30,
      timeZone: "America/Chicago",
    }).utcDate;

    const shift = await createCaregiverShift({
      caregiverId: verifiedCg.id,
      shiftStart: sStart,
      shiftEnd: sEnd,
      supportedAgeGroups: ["Toddler"],
      maxConcurrentChildren: 1,
      breaks: [
        {
          start: breakStart.toISOString(),
          end: breakEnd.toISOString(),
          reason: "Scheduled break",
        },
      ],
      admin,
    });
    assert.ok(shift.id);

    // Overlapping shift for same caregiver rejected with 409
    await assert.rejects(
      () =>
        createCaregiverShift({
          caregiverId: verifiedCg.id,
          shiftStart: new Date(sStart.getTime() + 3600_000),
          shiftEnd: new Date(sEnd.getTime() + 3600_000),
          supportedAgeGroups: ["Toddler"],
          maxConcurrentChildren: 1,
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "CAREGIVER_SHIFT_CONFLICT" &&
        (err as { statusCode?: number }).statusCode === 409
    );

    console.log("    [PASS] Caregiver eligibility and shift overlap conflict guards verified.");

    console.log("C2. Testing Break Coverage Gap Detection, Ratio Enforcement & Supervision Cap...");
    // Interval overlapping caregiver break [11:30, 13:00) detects missing uninterrupted shift coverage
    const gapStart = localWallTimeToUtc({
      year: 2027,
      month: 7,
      day: 12,
      hour: 11,
      minute: 30,
      timeZone: "America/Chicago",
    }).utcDate;
    const gapEnd = localWallTimeToUtc({
      year: 2027,
      month: 7,
      day: 12,
      hour: 13,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;

    const gapCheck = await evaluateCaregiverCoverageForInterval({
      centerId: center.id,
      ageGroup: "Toddler",
      startTime: gapStart,
      endTime: gapEnd,
      existingAgeGroupPeakChildren: 0,
      requestedChildrenCount: 1,
      ratio: { staffCount: 1, childrenPerStaff: 1, formatted: "1:1" },
    });
    assert.equal(gapCheck.sufficient, false);

    // Morning booking [09:00, 11:00) with verified caregiver succeeds (ratio 1:1 -> 1st child fits)
    const bkStart = localWallTimeToUtc({
      year: 2027,
      month: 7,
      day: 12,
      hour: 9,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;
    const bkEnd = localWallTimeToUtc({
      year: 2027,
      month: 7,
      day: 12,
      hour: 11,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;

    const created1 = await createBooking({
      parentId: parent.id,
      childId: child1.id,
      centerId: center.id,
      careType: "HOURLY",
      startTime: bkStart,
      endTime: bkEnd,
      confirmImmediately: true,
      caregiverIds: [verifiedCg.id],
      admin,
    });
    assert.equal(created1.booking.status, "CONFIRMED");

    // 2nd overlapping Toddler booking blocked by 1:1 ratio & caregiver supervision cap!
    await assert.rejects(
      () =>
        createBooking({
          parentId: parent.id,
          childId: child2.id,
          centerId: center.id,
          careType: "HOURLY",
          startTime: bkStart,
          endTime: bkEnd,
          confirmImmediately: true,
          admin,
        }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 409
    );

    // Directly assigning already-maxed caregiver to another booking rejected 409
    const [otherBk] = await db
      .insert(bookings)
      .values({
        bookingReference: "BK-OVERLOAD-1",
        parentId: parent.id,
        childId: child2.id,
        providerId: provider.id,
        centerId: center.id,
        status: "REQUESTED",
        careType: "HOURLY",
        ageGroup: "Toddler",
        startTime: bkStart,
        endTime: bkEnd,
        totalAmount: "40.00",
        paymentStatus: "PENDING",
      })
      .returning();

    await assert.rejects(
      () =>
        assignCaregiverToBooking({
          bookingId: otherBk.id,
          caregiverId: verifiedCg.id,
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "CAREGIVER_SUPERVISION_CAPACITY_EXCEEDED" &&
        (err as { statusCode?: number }).statusCode === 409
    );

    console.log("    [PASS] Break gap detection, 1:1 ratio enforcement, and supervision cap verified.");

    console.log("C3. Testing Shift Cancellation Flags Affected Bookings WITHOUT Silently Cancelling Them...");
    const cancelRes = await cancelCaregiverShift({
      shiftId: shift.id,
      reason: "Caregiver reported sudden illness",
      admin,
    });

    assert.equal(cancelRes.affectedBookingIds.length, 1);
    assert.equal(cancelRes.affectedBookingIds[0], created1.booking.id);

    // Confirmed booking MUST stay CONFIRMED (never silently cancelled!), flagged for reassignment!
    const [reloadedBk] = await db
      .select()
      .from(bookings)
      .where(eq(bookings.id, created1.booking.id));
    assert.equal(reloadedBk.status, "CONFIRMED");
    assert.equal(reloadedBk.staffingFlagged, true);
    assert.ok(reloadedBk.staffingFlagReason?.includes("Reassignment required"));

    const [reloadedAssign] = await db
      .select()
      .from(caregiverAssignments)
      .where(eq(caregiverAssignments.bookingId, created1.booking.id));
    assert.equal(reloadedAssign.status, "REASSIGNMENT_REQUIRED");

    const scheduleAlerts = (
      await db.select().from(bookingNotificationOutbox)
    ).filter((n) => n.eventType === "SCHEDULE_CHANGE_AFFECTED");
    assert.equal(scheduleAlerts.length, 1);

    console.log("    [PASS] Shift cancellation preserves confirmed booking and flags it for operational reassignment.");
    console.log("==================================================================");
    console.log("ALL PHASE 3 CAREGIVER SCHEDULING TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    setDatabaseInstanceForTests(null);
  }
}

runCaregiverSchedulingSuite().catch((err) => {
  console.error("Caregiver scheduling test suite failed:", err);
  process.exit(1);
});
