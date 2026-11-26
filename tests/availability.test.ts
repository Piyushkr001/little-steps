import assert from "node:assert/strict";
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { setDatabaseInstanceForTests } from "../config/db";
import {
  bookingAllocations,
  bookings,
  capacityRules,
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
import { computePeakAllocatedUnits } from "../server/services/capacity.service";
import {
  decomposeIntervalAcrossLocalDays,
  isValidIanaTimeZone,
  localWallTimeToUtc,
} from "../server/services/timezone.utils";
import { createPhase3MemoryDb } from "./_helpers/phase3-memory-db";

async function runAvailabilitySuite() {
  console.log("==================================================================");
  console.log("Little Steps Phase 3 — Availability, Timezone & DST Test Suite");
  console.log("==================================================================");

  process.env.ADMIN_SESSION_SECRET =
    "f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";

  const { db } = createPhase3MemoryDb();
  setDatabaseInstanceForTests(db);

  try {
    // 1. Timezone & DST Edge Cases (America/New_York spring-forward + fall-back + year rollover)
    console.log("A1. Testing IANA Timezone Validation, DST Gaps, Ambiguous Fall-Back & Year Rollover...");

    assert.equal(isValidIanaTimeZone("America/New_York"), true);
    assert.equal(isValidIanaTimeZone("Asia/Kolkata"), true);
    assert.equal(isValidIanaTimeZone("UTC"), true);
    assert.equal(isValidIanaTimeZone("+05:30"), false);
    assert.equal(isValidIanaTimeZone("Invalid/Zone"), false);

    // 2027-03-14 02:30 in America/New_York does NOT exist (spring-forward skips 02:00 -> 03:00)
    assert.throws(
      () =>
        localWallTimeToUtc({
          year: 2027,
          month: 3,
          day: 14,
          hour: 2,
          minute: 30,
          timeZone: "America/New_York",
        }),
      (err: unknown) =>
        (err as { code?: string }).code === "INVALID_LOCAL_TIME_DST_GAP"
    );

    // 2027-11-07 01:30 in America/New_York occurs TWICE (fall-back EDT & EST)
    const ambiguous = localWallTimeToUtc({
      year: 2027,
      month: 11,
      day: 7,
      hour: 1,
      minute: 30,
      timeZone: "America/New_York",
      onAmbiguous: "earlier",
    });
    assert.equal(ambiguous.ambiguous, true);
    assert.equal(ambiguous.alternativeUtcDates.length, 2);
    assert.equal(
      ambiguous.alternativeUtcDates[1]!.getTime() -
        ambiguous.alternativeUtcDates[0]!.getTime(),
      3600_000
    );

    assert.throws(
      () =>
        localWallTimeToUtc({
          year: 2027,
          month: 11,
          day: 7,
          hour: 1,
          minute: 30,
          timeZone: "America/New_York",
          onAmbiguous: "reject",
        }),
      (err: unknown) =>
        (err as { code?: string }).code === "AMBIGUOUS_LOCAL_TIME_DST_FALLBACK"
    );

    // Year-end cross-midnight overnight interval: Dec 31 2027 22:00 -> Jan 1 2028 07:00 America/New_York
    const nyeStart = localWallTimeToUtc({
      year: 2027,
      month: 12,
      day: 31,
      hour: 22,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;
    const nyeEnd = localWallTimeToUtc({
      year: 2028,
      month: 1,
      day: 1,
      hour: 7,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;
    const nyeSegments = decomposeIntervalAcrossLocalDays(
      nyeStart,
      nyeEnd,
      "America/New_York"
    );
    assert.equal(nyeSegments.length, 2);
    assert.equal(nyeSegments[0]!.dateKey, "2027-12-31");
    assert.equal(nyeSegments[0]!.localStartMinutes, 22 * 60);
    assert.equal(nyeSegments[0]!.localEndMinutes, 1440);
    assert.equal(nyeSegments[1]!.dateKey, "2028-01-01");
    assert.equal(nyeSegments[1]!.localStartMinutes, 0);
    assert.equal(nyeSegments[1]!.localEndMinutes, 7 * 60);

    console.log("    [PASS] Timezone validation, DST spring-forward/fall-back, and year-end overnight splits verified.");

    // 2. Sweep-line half-open [start, end) back-to-back vs partial overlap tests
    console.log("A2. Testing Sweep-Line Half-Open Interval Concurrency...");
    const t0 = new Date("2027-06-10T10:00:00Z");
    const t1 = new Date("2027-06-10T12:00:00Z");
    const t2 = new Date("2027-06-10T14:00:00Z");
    const tMid = new Date("2027-06-10T11:00:00Z");
    const tMid2 = new Date("2027-06-10T13:00:00Z");

    // Adjacent [10:00, 12:00) and [12:00, 14:00) must have peak = 1, NOT 2
    const peakAdjacent = computePeakAllocatedUnits(
      [
        {
          bookingId: "b1",
          ageGroup: "Infant",
          allocationStart: t0,
          allocationEnd: t1,
          capacityUnits: 1,
          status: "CONFIRMED",
          holdExpiresAt: null,
        },
        {
          bookingId: "b2",
          ageGroup: "Infant",
          allocationStart: t1,
          allocationEnd: t2,
          capacityUnits: 1,
          status: "CONFIRMED",
          holdExpiresAt: null,
        },
      ],
      t0,
      t2
    );
    assert.equal(peakAdjacent, 1);

    // Partial overlap [10:00, 12:00) + [11:00, 13:00) must have peak = 2
    const peakOverlap = computePeakAllocatedUnits(
      [
        {
          bookingId: "b1",
          ageGroup: "Infant",
          allocationStart: t0,
          allocationEnd: t1,
          capacityUnits: 1,
          status: "CONFIRMED",
          holdExpiresAt: null,
        },
        {
          bookingId: "b2",
          ageGroup: "Infant",
          allocationStart: tMid,
          allocationEnd: tMid2,
          capacityUnits: 1,
          status: "CONFIRMED",
          holdExpiresAt: null,
        },
      ],
      t0,
      t2
    );
    assert.equal(peakOverlap, 2);
    console.log("    [PASS] Half-open [start, end) sweep-line peak concurrency verified.");

    // Seed approved provider, centre, policy, rules, capacity, verified caregivers & shifts
    const [owner] = await db
      .insert(users)
      .values({
        email: "owner@example.com",
        name: "Owner",
        role: "PROVIDER",
        status: "ACTIVE",
        emailVerified: true,
      })
      .returning();

    const [parent] = await db
      .insert(users)
      .values({
        email: "parent@example.com",
        name: "Parent One",
        role: "PARENT",
        status: "ACTIVE",
        emailVerified: true,
      })
      .returning();

    const [child] = await db
      .insert(children)
      .values({
        parentId: parent.id,
        firstName: "Aarav",
        ageMonths: 10,
        ageGroup: "Infant",
        hasMedicalNotes: true,
      })
      .returning();

    const [provider] = await db
      .insert(providers)
      .values({
        ownerUserId: owner.id,
        organizationName: "Sunrise Childcare",
        registrationNumber: "REG-AVAIL-1",
        contactEmail: "contact@sunrise.example",
        contactPhone: "555-0100",
        address: "100 Main St",
        city: "New York",
        state: "NY",
        postalCode: "10001",
        verificationStatus: "APPROVED",
        subscriptionActive: true,
        isPublished: true,
      })
      .returning();

    const [center] = await db
      .insert(centers)
      .values({
        providerId: provider.id,
        name: "Sunrise Midtown Centre",
        slug: "sunrise-midtown",
        address: "100 Main St",
        city: "New York",
        state: "NY",
        postalCode: "10001",
        phone: "555-0101",
        email: "midtown@sunrise.example",
        timezone: "America/New_York",
        overnightEnabled: true,
        is24x7: true,
        currency: "USD",
        approvedCapacity: 4,
        currentOccupancy: 0,
        ageGroupsSupported: ["Infant", "Toddler"],
        verificationStatus: "APPROVED",
        listingStatus: "ACTIVE",
      })
      .returning();

    await db.insert(centerBookingPolicies).values({
      centerId: center.id,
      policyVersion: 1,
      currency: "USD",
      hourlyRate: "25.00",
      fullDayRate: "150.00",
      overnightRate: "180.00",
      minimumCharge: "25.00",
      roundingIncrementMinutes: 15,
      fullDayWindowStart: "08:00",
      fullDayWindowEnd: "18:00",
      overnightWindowStart: "20:00",
      overnightWindowEnd: "08:00",
      overnightSafetyPolicyVerified: true,
    });

    // Open Monday..Saturday (1..6), CLOSED Sunday (0)
    for (let day = 0; day <= 6; day++) {
      await db.insert(centerAvailabilityRules).values({
        centerId: center.id,
        dayOfWeek: day,
        openTime: "07:00",
        closeTime: "23:59",
        isClosed: day === 0,
        supportsOvernight: day !== 0,
        supportedCareTypes: ["HOURLY", "FULL_DAY", "OVERNIGHT"],
        minDurationMinutes: 60,
        maxDurationMinutes: 480,
        fullDayStartTime: "08:00",
        fullDayEndTime: "18:00",
        overnightStartTime: "20:00",
        overnightEndTime: "08:00",
        minAdvanceMinutes: 30,
        bookingCutoffMinutes: 30,
      });
    }

    // Infant cap = 2 (ratio 1:2), Toddler cap = 4 (ratio 1:4)
    await db.insert(capacityRules).values([
      {
        centerId: center.id,
        ageGroup: "Infant",
        maxChildren: 2,
        caregiverRatio: "1:2",
        staffCount: 1,
        childrenPerStaff: 2,
        isActive: true,
      },
      {
        centerId: center.id,
        ageGroup: "Toddler",
        maxChildren: 4,
        caregiverRatio: "1:4",
        staffCount: 1,
        childrenPerStaff: 4,
        isActive: true,
      },
    ]);

    const [cg1] = await db
      .insert(caregivers)
      .values({
        centerId: center.id,
        fullName: "Verified Caregiver Maya",
        email: "maya@sunrise.example",
        roleTitle: "Infant Specialist",
        backgroundCheckStatus: "VERIFIED",
        isActive: true,
        verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
        certifications: ["CPR", "FIRST_AID"],
      })
      .returning();

    // Target Monday: 2027-06-14 (weekday=1)
    const monStart = localWallTimeToUtc({
      year: 2027,
      month: 6,
      day: 14,
      hour: 9,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;
    const monEnd = localWallTimeToUtc({
      year: 2027,
      month: 6,
      day: 14,
      hour: 12,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;

    // Schedule verified caregiver covering Monday daytime & overnight into Tuesday
    const shiftStart = localWallTimeToUtc({
      year: 2027,
      month: 6,
      day: 14,
      hour: 7,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;
    const shiftEnd = localWallTimeToUtc({
      year: 2027,
      month: 6,
      day: 15,
      hour: 9,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;

    await db.insert(caregiverShifts).values({
      caregiverId: cg1.id,
      centerId: center.id,
      shiftStart,
      shiftEnd,
      status: "SCHEDULED",
      supportedAgeGroups: ["Infant", "Toddler"],
      maxConcurrentChildren: 2,
      breaks: [],
    });

    console.log("A3. Testing Available Slot, Privacy, Closed Day, Unapproved Centre, Blackout, Age-Group Limits & Overnight...");

    const availOk = await checkCenterAvailability({
      centerId: center.id,
      startTime: monStart,
      endTime: monEnd,
      careType: "HOURLY",
      ageGroup: "Infant",
      childrenCount: 1,
    });
    assert.equal(availOk.available, true);
    assert.equal(availOk.remainingEligibleCapacity, 2);
    assert.equal(availOk.quotePreview?.totalAmount, "75.00");
    assert.equal(availOk.quotePreview?.currency, "USD");
    // Privacy: response must NOT leak child name, medical notes, or caregiver personal email/name
    const serialized = JSON.stringify(availOk);
    assert.equal(serialized.includes("Aarav"), false);
    assert.equal(serialized.includes("maya@sunrise.example"), false);
    assert.equal(serialized.includes("Verified Caregiver Maya"), false);

    // Closed day (Sunday 2027-06-13) returns unavailable
    const sunStart = localWallTimeToUtc({
      year: 2027,
      month: 6,
      day: 13,
      hour: 9,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;
    const sunEnd = localWallTimeToUtc({
      year: 2027,
      month: 6,
      day: 13,
      hour: 11,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;
    const availClosed = await checkCenterAvailability({
      centerId: center.id,
      startTime: sunStart,
      endTime: sunEnd,
      careType: "HOURLY",
      ageGroup: "Infant",
    });
    assert.equal(availClosed.available, false);
    assert.ok(availClosed.unavailabilityReasons.some((r) => /closed/i.test(r)));

    // Overnight availability (Mon 22:00 -> Tue 07:00) succeeds when enabled & staffed
    const ovStart = localWallTimeToUtc({
      year: 2027,
      month: 6,
      day: 14,
      hour: 22,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;
    const ovEnd = localWallTimeToUtc({
      year: 2027,
      month: 6,
      day: 15,
      hour: 7,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;
    const ovOk = await checkCenterAvailability({
      centerId: center.id,
      startTime: ovStart,
      endTime: ovEnd,
      careType: "OVERNIGHT",
      ageGroup: "Infant",
    });
    assert.equal(ovOk.available, true);
    assert.equal(ovOk.quotePreview?.totalAmount, "180.00");

    // Age-group limit enforced even when overall centre capacity has free slots (Infant cap=2, Center cap=4)
    const [dummyBk1] = await db
      .insert(bookings)
      .values({
        bookingReference: "BK-CAP-1",
        parentId: parent.id,
        childId: child.id,
        providerId: provider.id,
        centerId: center.id,
        status: "CONFIRMED",
        careType: "HOURLY",
        ageGroup: "Infant",
        startTime: monStart,
        endTime: monEnd,
        totalAmount: "75.00",
        paymentStatus: "PENDING",
      })
      .returning();

    await db.insert(bookingAllocations).values([
      {
        bookingId: dummyBk1.id,
        centerId: center.id,
        ageGroup: "Infant",
        allocationStart: monStart,
        allocationEnd: monEnd,
        capacityUnits: 2,
        status: "CONFIRMED",
      },
    ]);

    const infantFull = await checkCenterAvailability({
      centerId: center.id,
      startTime: monStart,
      endTime: monEnd,
      careType: "HOURLY",
      ageGroup: "Infant",
    });
    assert.equal(infantFull.available, false);
    assert.equal(infantFull.centerCapacity.remainingCapacity, 2); // Centre still has 2 spots!
    assert.equal(infantFull.ageGroupCapacity.remainingCapacity, 0); // Infant is FULL!

    // Blackout exception blocks Toddler booking during Monday
    await db.insert(centerAvailabilityExceptions).values({
      centerId: center.id,
      startTime: monStart,
      endTime: monEnd,
      exceptionType: "BLACKOUT",
      reason: "Scheduled deep sanitization",
      isActive: true,
    });
    const blackoutRes = await checkCenterAvailability({
      centerId: center.id,
      startTime: monStart,
      endTime: monEnd,
      careType: "HOURLY",
      ageGroup: "Toddler",
    });
    assert.equal(blackoutRes.available, false);
    assert.ok(
      blackoutRes.unavailabilityReasons.some((r) => /BLACKOUT/i.test(r))
    );

    // Unapproved / suspended centre returns unavailable
    const [unapprovedCenter] = await db
      .insert(centers)
      .values({
        providerId: provider.id,
        name: "Pending Centre",
        slug: `pending-${crypto.randomUUID().slice(0, 6)}`,
        address: "200 Main St",
        city: "New York",
        state: "NY",
        postalCode: "10002",
        phone: "555-0102",
        email: "pending@sunrise.example",
        timezone: "America/New_York",
        approvedCapacity: 10,
        verificationStatus: "PENDING",
        listingStatus: "PENDING_APPROVAL",
      })
      .returning();

    const unapprovedRes = await checkCenterAvailability({
      centerId: unapprovedCenter.id,
      startTime: monStart,
      endTime: monEnd,
      careType: "HOURLY",
      ageGroup: "Infant",
    });
    assert.equal(unapprovedRes.available, false);

    // Staffing shortage blocks booking when no verified caregiver shift covers requested interval
    const tueNoStaffStart = localWallTimeToUtc({
      year: 2027,
      month: 6,
      day: 15,
      hour: 13,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;
    const tueNoStaffEnd = localWallTimeToUtc({
      year: 2027,
      month: 6,
      day: 15,
      hour: 15,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;
    const noStaffRes = await checkCenterAvailability({
      centerId: center.id,
      startTime: tueNoStaffStart,
      endTime: tueNoStaffEnd,
      careType: "HOURLY",
      ageGroup: "Infant",
    });
    assert.equal(noStaffRes.available, false);
    assert.equal(noStaffRes.staffingCoverage.sufficient, false);

    // Explicitly disabling overnight blocks OVERNIGHT even when is24x7 === true
    await db
      .update(centers)
      .set({ overnightEnabled: false })
      .where(eq(centers.id, center.id));
    const ovDisabled = await checkCenterAvailability({
      centerId: center.id,
      startTime: ovStart,
      endTime: ovEnd,
      careType: "OVERNIGHT",
      ageGroup: "Infant",
    });
    assert.equal(ovDisabled.available, false);
    assert.ok(
      ovDisabled.unavailabilityReasons.some((r) => /not explicitly enabled for overnight/i.test(r))
    );

    console.log("    [PASS] All availability, blackout, age-group, overnight, privacy, and staffing checks passed.");
    console.log("==================================================================");
    console.log("ALL PHASE 3 AVAILABILITY & TIMEZONE TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    setDatabaseInstanceForTests(null);
  }
}

runAvailabilitySuite().catch((err) => {
  console.error("Availability test suite failed:", err);
  process.exit(1);
});
