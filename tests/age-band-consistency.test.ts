import assert from "node:assert/strict";
import { setDatabaseInstanceForTests } from "../config/db";
import {
  capacityRules,
  caregivers,
  caregiverShifts,
  centerAvailabilityRules,
  centerBookingPolicies,
  centers,
  children,
  providers,
  users,
} from "../config/schema";
import { checkCenterAvailability } from "../server/services/availability.service";
import {
  confirmBooking,
  createBooking,
  rescheduleBooking,
} from "../server/services/booking.service";
import { evaluateChildAgeEligibility } from "../server/services/child-eligibility.service";
import { localWallTimeToUtc } from "../server/services/timezone.utils";
import {
  createPhase3MemoryDb,
  makeTestAdmin,
} from "./_helpers/phase3-memory-db";

async function runAgeBandConsistencySuite() {
  console.log("==================================================================");
  console.log("Little Steps Phase 3.2 — Child Age-Band Consistency Suite");
  console.log("==================================================================");

  const mem = createPhase3MemoryDb();
  setDatabaseInstanceForTests(mem.db);

  try {
    const admin = makeTestAdmin();
    const [parent] = await mem.db
      .insert(users)
      .values({
        email: "parent.ageband@example.com",
        name: "Maya Parent",
        role: "PARENT",
        status: "ACTIVE",
        emailVerified: true,
      })
      .returning();

    const [provider] = await mem.db
      .insert(providers)
      .values({
        ownerUserId: parent!.id,
        organizationName: "GlobalCare Kids",
        registrationNumber: "REG-AGE-32",
        contactEmail: "ops@globalcare.example.com",
        contactPhone: "+15550170001",
        address: "100 Global Way",
        city: "Honolulu",
        state: "HI",
        postalCode: "96813",
        verificationStatus: "APPROVED",
        subscriptionActive: true,
        isPublished: true,
      })
      .returning();

    const [hawaiiCenter, tokyoCenter] = await mem.db
      .insert(centers)
      .values([
        {
          providerId: provider!.id,
          name: "GlobalCare Honolulu",
          slug: "globalcare-hnl",
          address: "100 Global Way",
          city: "Honolulu",
          state: "HI",
          postalCode: "96813",
          phone: "+15550170001",
          email: "hnl@globalcare.example.com",
          timezone: "Pacific/Honolulu",
          overnightEnabled: true,
          is24x7: true,
          ageGroupsSupported: ["Infant", "Toddler"],
          approvedCapacity: 10,
          hourlyRate: "25.00",
          dailyRate: "150.00",
          currency: "USD",
          verificationStatus: "APPROVED",
          listingStatus: "ACTIVE",
        },
        {
          providerId: provider!.id,
          name: "GlobalCare Tokyo",
          slug: "globalcare-tyo",
          address: "200 Global Way",
          city: "Tokyo",
          state: "JP",
          postalCode: "100-0001",
          phone: "+81355501700",
          email: "tyo@globalcare.example.com",
          timezone: "Asia/Tokyo",
          overnightEnabled: true,
          is24x7: true,
          ageGroupsSupported: ["Infant", "Toddler"],
          approvedCapacity: 10,
          hourlyRate: "25.00",
          dailyRate: "150.00",
          currency: "USD",
          verificationStatus: "APPROVED",
          listingStatus: "ACTIVE",
        },
      ])
      .returning();

    for (const c of [hawaiiCenter!, tokyoCenter!]) {
      await mem.db.insert(centerBookingPolicies).values({
        centerId: c.id,
        currency: "USD",
        hourlyRate: "25.00",
        fullDayRate: "150.00",
        overnightRate: "190.00",
        minimumCharge: "25.00",
        overnightSafetyPolicyVerified: true,
      });
      await mem.db.insert(capacityRules).values([
        {
          centerId: c.id,
          ageGroup: "Infant",
          minAgeMonths: 0,
          maxAgeMonths: 11,
          maxChildren: 5,
          caregiverRatio: "1:3",
          isActive: true,
        },
        {
          centerId: c.id,
          ageGroup: "Toddler",
          minAgeMonths: 12,
          maxAgeMonths: 35,
          maxChildren: 8,
          caregiverRatio: "1:4",
          isActive: true,
        },
      ]);
      for (let dow = 0; dow <= 6; dow++) {
        await mem.db.insert(centerAvailabilityRules).values({
          centerId: c.id,
          dayOfWeek: dow,
          openTime: "00:00",
          closeTime: "23:59",
          supportsOvernight: true,
          supportedCareTypes: ["HOURLY", "FULL_DAY", "OVERNIGHT"],
          isActive: true,
        });
      }
      const [cg] = await mem.db
        .insert(caregivers)
        .values({
          centerId: c.id,
          fullName: `Staff ${c.slug}`,
          email: `staff@${c.slug}.example.com`,
          roleTitle: "Educator",
          backgroundCheckStatus: "VERIFIED",
          isActive: true,
          verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
        })
        .returning();
      await mem.db.insert(caregiverShifts).values({
        caregiverId: cg!.id,
        centerId: c.id,
        shiftStart: new Date("2027-09-01T00:00:00Z"),
        shiftEnd: new Date("2027-10-01T00:00:00Z"),
        supportedAgeGroups: ["Infant", "Toddler"],
        maxConcurrentChildren: 6,
        status: "SCHEDULED",
      });
    }

    // Child born 2026-09-15 -> turns 12 months (Infant -> Toddler) on 2027-09-15!
    const [birthdayChild] = await mem.db
      .insert(children)
      .values({
        parentId: parent!.id,
        firstName: "Nila",
        ageGroup: "Infant",
        ageMonths: 11,
        dateOfBirth: "2026-09-15",
        ageVerifiedAt: new Date("2027-01-01T00:00:00Z"),
        ageVerificationSource: "DOCUMENT_VERIFIED",
      })
      .returning();

    console.log("AB1. Testing Exact Age Boundary & Birthday During Overnight Booking Rejection...");
    // Day before 1st birthday (all within Infant 11m): ELIGIBLE
    const beforeStart = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 14,
      hour: 9,
      minute: 0,
      timeZone: "Pacific/Honolulu",
    }).utcDate;
    const beforeEnd = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 14,
      hour: 13,
      minute: 0,
      timeZone: "Pacific/Honolulu",
    }).utcDate;
    const beforeEval = await evaluateChildAgeEligibility({
      childId: birthdayChild!.id,
      centerId: hawaiiCenter!.id,
      bookingStartTime: beforeStart,
      bookingEndTime: beforeEnd,
    });
    assert.equal(beforeEval.eligible, true);
    assert.equal(beforeEval.matchedAgeGroup, "Infant");

    // Overnight crossing midnight of 1st birthday (2027-09-14 19:00 -> 2027-09-15 07:00 HNL):
    // MUST be rejected (NOT silently allocated as Toddler)!
    const ovStart = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 14,
      hour: 19,
      minute: 0,
      timeZone: "Pacific/Honolulu",
    }).utcDate;
    const ovEnd = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 15,
      hour: 7,
      minute: 0,
      timeZone: "Pacific/Honolulu",
    }).utcDate;

    const ovEval = await evaluateChildAgeEligibility({
      childId: birthdayChild!.id,
      centerId: hawaiiCenter!.id,
      bookingStartTime: ovStart,
      bookingEndTime: ovEnd,
    });
    assert.equal(ovEval.eligible, false);
    assert.equal(ovEval.matchedAgeGroup, null);
    assert.equal(ovEval.crossedAgeGroupThreshold, true);
    assert.ok(ovEval.reasons.some((r) => /crosses an age-band boundary/i.test(r)));

    // Availability engine & createBooking MUST BOTH reject the same cross-band overnight interval!
    const ovAvail = await checkCenterAvailability({
      centerId: hawaiiCenter!.id,
      startTime: ovStart,
      endTime: ovEnd,
      careType: "OVERNIGHT",
      ageGroup: "Infant",
      childId: birthdayChild!.id,
    });
    assert.equal(ovAvail.available, false);

    await assert.rejects(
      () =>
        createBooking({
          parentId: parent!.id,
          childId: birthdayChild!.id,
          centerId: hawaiiCenter!.id,
          careType: "OVERNIGHT",
          startTime: ovStart,
          endTime: ovEnd,
          confirmImmediately: true,
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "CHILD_AGE_INELIGIBLE" &&
        (err as { statusCode?: number }).statusCode === 400
    );
    console.log("    [PASS] Cross-band overnight birthday booking consistently rejected across eligibility, availability, and booking creation.");

    console.log("AB2. Testing Multi-Day Transition Rejection & Valid Post-Birthday Reschedule...");
    const multiStart = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 13,
      hour: 9,
      minute: 0,
      timeZone: "Pacific/Honolulu",
    }).utcDate;
    const multiEnd = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 16,
      hour: 15,
      minute: 0,
      timeZone: "Pacific/Honolulu",
    }).utcDate;
    const multiEval = await evaluateChildAgeEligibility({
      childId: birthdayChild!.id,
      centerId: hawaiiCenter!.id,
      bookingStartTime: multiStart,
      bookingEndTime: multiEnd,
    });
    assert.equal(multiEval.eligible, false);
    assert.equal(multiEval.matchedAgeGroup, null);

    // Book within Infant band, then reschedule cleanly to 2027-09-16 (fully inside Toddler band)
    const infBk = await createBooking({
      parentId: parent!.id,
      childId: birthdayChild!.id,
      centerId: hawaiiCenter!.id,
      careType: "HOURLY",
      startTime: beforeStart,
      endTime: beforeEnd,
      confirmImmediately: true,
      admin,
    });
    assert.equal(infBk.booking.ageGroup, "Infant");

    const afterBdayStart = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 16,
      hour: 9,
      minute: 0,
      timeZone: "Pacific/Honolulu",
    }).utcDate;
    const afterBdayEnd = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 16,
      hour: 13,
      minute: 0,
      timeZone: "Pacific/Honolulu",
    }).utcDate;
    const resched = await rescheduleBooking({
      bookingId: infBk.booking.id,
      newStartTime: afterBdayStart,
      newEndTime: afterBdayEnd,
      reason: "Moved booking after child turned 12 months",
      bypassCutoff: true,
      admin,
    });
    assert.equal(resched.ageGroup, "Toddler");
    console.log("    [PASS] Multi-day transition rejected; single-band post-birthday reschedule succeeded cleanly.");

    console.log("AB3. Testing Timezone Sensitivity (Honolulu vs Tokyo) & Guardian-Attested Snapshot Non-Verification...");
    // UTC instant 2027-09-14T20:00:00Z:
    // - In Pacific/Honolulu (UTC-10): 2027-09-14 10:00 (still 11m -> Infant!)
    // - In Asia/Tokyo (UTC+9):       2027-09-15 05:00 (already 12m -> Toddler!)
    const tzStart = new Date("2027-09-14T20:00:00Z");
    const tzEnd = new Date("2027-09-14T22:00:00Z");
    const hnlEval = await evaluateChildAgeEligibility({
      childId: birthdayChild!.id,
      centerId: hawaiiCenter!.id,
      bookingStartTime: tzStart,
      bookingEndTime: tzEnd,
    });
    const tyoEval = await evaluateChildAgeEligibility({
      childId: birthdayChild!.id,
      centerId: tokyoCenter!.id,
      bookingStartTime: tzStart,
      bookingEndTime: tzEnd,
    });
    assert.equal(hnlEval.matchedAgeGroup, "Infant");
    assert.equal(tyoEval.matchedAgeGroup, "Toddler");

    // Recent guardian-attested snapshot WITHOUT DOB must NOT be treated as independently verified!
    const [guardianAttestedChild] = await mem.db
      .insert(children)
      .values({
        parentId: parent!.id,
        firstName: "RecentSnapshot",
        ageGroup: "Toddler",
        ageMonths: 20,
        dateOfBirth: null,
        ageVerifiedAt: new Date("2027-09-09T00:00:00Z"),
        ageVerificationSource: "GUARDIAN_ATTESTED",
      })
      .returning();

    const gaEval = await evaluateChildAgeEligibility({
      childId: guardianAttestedChild!.id,
      centerId: hawaiiCenter!.id,
      bookingStartTime: afterBdayStart,
      bookingEndTime: afterBdayEnd,
      requireReliableForConfirmation: true,
    });
    assert.equal(gaEval.reliableForConfirmation, false);
    assert.equal(gaEval.ageVerificationClassification, "UNVERIFIED_AGE");

    const reqBk = await createBooking({
      parentId: parent!.id,
      childId: guardianAttestedChild!.id,
      centerId: hawaiiCenter!.id,
      careType: "HOURLY",
      startTime: afterBdayStart,
      endTime: afterBdayEnd,
      confirmImmediately: false,
      admin,
    });
    await assert.rejects(
      () => confirmBooking({ bookingId: reqBk.booking.id, admin }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).statusCode === 400 &&
        /CHILD_AGE/i.test((err as { code?: string }).code ?? "")
    );
    console.log("    [PASS] Multi-timezone calendar boundary and non-independent guardian snapshot classification verified.");

    console.log("==================================================================");
    console.log("ALL PHASE 3.2 AGE-BAND CONSISTENCY TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    setDatabaseInstanceForTests(null);
  }
}

runAgeBandConsistencySuite().catch((err) => {
  console.error("Age-band consistency suite failed:", err);
  process.exit(1);
});
