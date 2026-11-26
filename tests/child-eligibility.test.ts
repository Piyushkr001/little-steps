import assert from "node:assert/strict";
import { setDatabaseInstanceForTests } from "../config/db";
import {
  adminProfiles,
  adminSessions,
  bookingAllocations,
  capacityRules,
  caregivers,
  caregiverShifts,
  centerAvailabilityRules,
  centerBookingPolicies,
  centers,
  children,
  providers,
  userRoles,
  users,
} from "../config/schema";
import { dispatchAdminApiRequest } from "../server/dispatcher";
import {
  ADMIN_CSRF_COOKIE_NAME,
  ADMIN_CSRF_HEADER_NAME,
  ADMIN_SESSION_COOKIE_NAME,
  hashSessionToken,
} from "../server/security/crypto";
import {
  confirmBooking,
  createBooking,
  rescheduleBooking,
} from "../server/services/booking.service";
import {
  completedMonthsBetween,
  evaluateChildAgeEligibility,
  updateChildAgeVerification,
} from "../server/services/child-eligibility.service";
import { localWallTimeToUtc } from "../server/services/timezone.utils";
import {
  createPhase3MemoryDb,
  makeTestAdmin,
} from "./_helpers/phase3-memory-db";

async function runChildEligibilitySuite() {
  console.log("==================================================================");
  console.log("Little Steps Phase 3.1 — Child Age Eligibility & Safeguarding Suite");
  console.log("==================================================================");

  const mem = createPhase3MemoryDb();
  setDatabaseInstanceForTests(mem.db);

  try {
    const admin = makeTestAdmin();
    const rawToken = "phase31-elig-session-token";
    process.env.ADMIN_SESSION_SECRET =
      process.env.ADMIN_SESSION_SECRET ||
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    const [parent] = await mem.db
      .insert(users)
      .values({
        email: "parent.elig@example.com",
        name: "Meera Parent",
        role: "PARENT",
        status: "ACTIVE",
        emailVerified: true,
      })
      .returning();

    await mem.db.insert(users).values({
      id: admin.id,
      email: admin.email,
      name: admin.name,
      role: "SUPER_ADMIN",
      status: "ACTIVE",
      emailVerified: true,
    });
    await mem.db.insert(userRoles).values({
      userId: admin.id,
      role: "SUPER_ADMIN",
      isActive: true,
    });
    await mem.db.insert(adminProfiles).values({
      userId: admin.id,
      department: "Safeguarding",
      title: "Lead",
      isApproved: true,
      permissions: admin.permissions,
    });
    await mem.db.insert(adminSessions).values({
      userId: admin.id,
      sessionTokenHash: hashSessionToken(rawToken),
      csrfToken: admin.csrfToken,
      expiresAt: new Date(Date.now() + 3600_000),
    });

    const [provider] = await mem.db
      .insert(providers)
      .values({
        ownerUserId: parent.id,
        organizationName: "Sunshine Childcare Group",
        registrationNumber: "REG-ELIG-01",
        contactEmail: "ops@sunshine.example.com",
        contactPhone: "+15550109900",
        address: "100 Main St",
        city: "Seattle",
        state: "WA",
        postalCode: "98101",
        verificationStatus: "APPROVED",
        subscriptionActive: true,
        isPublished: true,
      })
      .returning();

    // Centre 1: Toddler-only centre (12 to 35 months)
    const [toddlerOnlyCenter] = await mem.db
      .insert(centers)
      .values({
        providerId: provider.id,
        name: "Sunshine Toddler House",
        slug: "sunshine-toddler-house",
        address: "101 Main St",
        city: "Seattle",
        state: "WA",
        postalCode: "98101",
        phone: "+15550109901",
        email: "toddler@sunshine.example.com",
        timezone: "America/Los_Angeles",
        ageGroupsSupported: ["Toddler"],
        approvedCapacity: 10,
        hourlyRate: "25.00",
        dailyRate: "150.00",
        currency: "USD",
        verificationStatus: "APPROVED",
        listingStatus: "ACTIVE",
      })
      .returning();

    // Centre 2: Multi-band centre supporting Infant (0-11m) and Toddler (12-35m)
    const [multiBandCenter] = await mem.db
      .insert(centers)
      .values({
        providerId: provider.id,
        name: "Sunshine Infant & Toddler Campus",
        slug: "sunshine-multi-campus",
        address: "102 Main St",
        city: "Seattle",
        state: "WA",
        postalCode: "98101",
        phone: "+15550109902",
        email: "campus@sunshine.example.com",
        timezone: "America/Los_Angeles",
        ageGroupsSupported: ["Infant", "Toddler"],
        approvedCapacity: 10,
        hourlyRate: "28.00",
        dailyRate: "170.00",
        currency: "USD",
        verificationStatus: "APPROVED",
        listingStatus: "ACTIVE",
      })
      .returning();

    for (const c of [toddlerOnlyCenter, multiBandCenter]) {
      await mem.db.insert(centerBookingPolicies).values({
        centerId: c.id,
        currency: "USD",
        hourlyRate: "25.00",
        fullDayRate: "150.00",
        overnightRate: "190.00",
        minimumCharge: "25.00",
      });
      for (let dow = 0; dow <= 6; dow++) {
        await mem.db.insert(centerAvailabilityRules).values({
          centerId: c.id,
          dayOfWeek: dow,
          openTime: "07:00",
          closeTime: "20:00",
          supportedCareTypes: ["HOURLY", "FULL_DAY"],
          isActive: true,
        });
      }
      const [cg] = await mem.db
        .insert(caregivers)
        .values({
          centerId: c.id,
          fullName: `Verified Staff ${c.slug}`,
          email: `staff@${c.slug}.example.com`,
          roleTitle: "Lead Educator",
          backgroundCheckStatus: "VERIFIED",
          isActive: true,
          verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
        })
        .returning();

      await mem.db.insert(caregiverShifts).values({
        caregiverId: cg.id,
        centerId: c.id,
        shiftStart: new Date("2027-09-01T00:00:00Z"),
        shiftEnd: new Date("2027-10-15T23:59:00Z"),
        supportedAgeGroups: ["Infant", "Toddler"],
        maxConcurrentChildren: 6,
        status: "SCHEDULED",
      });
    }

    await mem.db.insert(capacityRules).values([
      {
        centerId: toddlerOnlyCenter.id,
        ageGroup: "Toddler",
        minAgeMonths: 12,
        maxAgeMonths: 35,
        maxChildren: 8,
        caregiverRatio: "1:4",
        isActive: true,
      },
      {
        centerId: multiBandCenter.id,
        ageGroup: "Infant",
        minAgeMonths: 0,
        maxAgeMonths: 11,
        maxChildren: 4,
        caregiverRatio: "1:3",
        isActive: true,
      },
      {
        centerId: multiBandCenter.id,
        ageGroup: "Toddler",
        minAgeMonths: 12,
        maxAgeMonths: 35,
        maxChildren: 6,
        caregiverRatio: "1:4",
        isActive: true,
      },
    ]);

    console.log("E1. Testing Exact Completed Months Calculation & Valid DOB Booking...");
    assert.equal(
      completedMonthsBetween(
        { year: 2026, month: 9, day: 15 },
        { year: 2027, month: 9, day: 14 }
      ),
      11
    );
    assert.equal(
      completedMonthsBetween(
        { year: 2026, month: 9, day: 15 },
        { year: 2027, month: 9, day: 15 }
      ),
      12
    );

    const [validToddler] = await mem.db
      .insert(children)
      .values({
        parentId: parent.id,
        firstName: "Aarav",
        ageGroup: "Toddler",
        ageMonths: 20,
        dateOfBirth: "2026-01-10",
        ageVerifiedAt: new Date("2027-01-01T00:00:00Z"),
        ageVerificationSource: "DOCUMENT_VERIFIED",
      })
      .returning();

    const slotStart = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 10,
      hour: 9,
      minute: 0,
      timeZone: "America/Los_Angeles",
    }).utcDate;
    const slotEnd = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 10,
      hour: 13,
      minute: 0,
      timeZone: "America/Los_Angeles",
    }).utcDate;

    const okBk = await createBooking({
      parentId: parent.id,
      childId: validToddler.id,
      centerId: toddlerOnlyCenter.id,
      careType: "HOURLY",
      startTime: slotStart,
      endTime: slotEnd,
      confirmImmediately: true,
      admin,
    });
    assert.equal(okBk.booking.status, "CONFIRMED");
    assert.equal(okBk.booking.ageGroup, "Toddler");
    assert.equal(okBk.booking.ageEligibility?.calculatedAgeMonthsAtStart, 20);
    console.log("    [PASS] Valid DOB age calculation and centre age-band assignment verified.");

    console.log("E2. Testing Below Minimum Age, Above Maximum Age & Spoofed ageGroup String Rejection...");
    // Spoofed child: stored ageGroup claims "Toddler", but verified DOB is 5 months old!
    const [spoofedInfant] = await mem.db
      .insert(children)
      .values({
        parentId: parent.id,
        firstName: "Riya",
        ageGroup: "Toddler", // Spoofed/stale label!
        ageMonths: 24, // Contradictory stored ageMonths!
        dateOfBirth: "2027-04-05", // Actually 5 months old on 2027-09-10!
        ageVerifiedAt: new Date("2027-05-01T00:00:00Z"),
        ageVerificationSource: "DOCUMENT_VERIFIED",
      })
      .returning();

    await assert.rejects(
      () =>
        createBooking({
          parentId: parent.id,
          childId: spoofedInfant.id,
          centerId: toddlerOnlyCenter.id,
          careType: "HOURLY",
          startTime: slotStart,
          endTime: slotEnd,
          confirmImmediately: true,
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "CHILD_AGE_INELIGIBLE" &&
        (err as { statusCode?: number }).statusCode === 400
    );

    // Above maximum age (48 months old -> Preschooler at a Toddler-only centre)
    const [olderChild] = await mem.db
      .insert(children)
      .values({
        parentId: parent.id,
        firstName: "Kabir",
        ageGroup: "Toddler",
        ageMonths: 48,
        dateOfBirth: "2023-06-01",
        ageVerifiedAt: new Date("2027-01-01T00:00:00Z"),
        ageVerificationSource: "DOCUMENT_VERIFIED",
      })
      .returning();

    await assert.rejects(
      () =>
        createBooking({
          parentId: parent.id,
          childId: olderChild.id,
          centerId: toddlerOnlyCenter.id,
          careType: "HOURLY",
          startTime: slotStart,
          endTime: slotEnd,
          confirmImmediately: true,
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "CHILD_AGE_INELIGIBLE" &&
        (err as { statusCode?: number }).statusCode === 400
    );
    console.log("    [PASS] Below-minimum, above-maximum, and spoofed ageGroup label rejections verified.");

    console.log("E3. Testing Reschedule Across Age Threshold (11m Infant -> 12m Toddler)...");
    const [thresholdChild] = await mem.db
      .insert(children)
      .values({
        parentId: parent.id,
        firstName: "Zoya",
        ageGroup: "Infant",
        ageMonths: 11,
        dateOfBirth: "2026-09-15",
        ageVerifiedAt: new Date("2027-01-01T00:00:00Z"),
        ageVerificationSource: "DOCUMENT_VERIFIED",
      })
      .returning();

    const infantStart = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 10, // Child is 11 months old
      hour: 10,
      minute: 0,
      timeZone: "America/Los_Angeles",
    }).utcDate;
    const infantEnd = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 10,
      hour: 14,
      minute: 0,
      timeZone: "America/Los_Angeles",
    }).utcDate;

    const infantBk = await createBooking({
      parentId: parent.id,
      childId: thresholdChild.id,
      centerId: multiBandCenter.id,
      careType: "HOURLY",
      startTime: infantStart,
      endTime: infantEnd,
      confirmImmediately: true,
      admin,
    });
    assert.equal(infantBk.booking.ageGroup, "Infant");

    // Reschedule to 2027-09-20 (after 1st birthday -> 12 months old -> Toddler!)
    const toddlerStart = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 20,
      hour: 10,
      minute: 0,
      timeZone: "America/Los_Angeles",
    }).utcDate;
    const toddlerEnd = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 20,
      hour: 14,
      minute: 0,
      timeZone: "America/Los_Angeles",
    }).utcDate;

    const rescheduled = await rescheduleBooking({
      bookingId: infantBk.booking.id,
      newStartTime: toddlerStart,
      newEndTime: toddlerEnd,
      reason: "Parent requested date after child's first birthday",
      bypassCutoff: true,
      admin,
    });
    assert.equal(rescheduled.ageGroup, "Toddler");
    const activeAlloc = (await mem.db.select().from(bookingAllocations)).find(
      (a) => a.bookingId === infantBk.booking.id && a.status === "CONFIRMED"
    );
    assert.ok(activeAlloc);
    assert.equal(activeAlloc.ageGroup, "Toddler");
    console.log("    [PASS] Reschedule across age threshold dynamically updated booking & allocation age band.");

    console.log("E4. Testing Unreliable Stale Age Record Block & API Verification Endpoint...");
    const [staleChild] = await mem.db
      .insert(children)
      .values({
        parentId: parent.id,
        firstName: "StaleAge",
        ageGroup: "Infant",
        ageMonths: 5, // Created 6 months before Sept 2027 -> ~11m (right on 11/12m boundary without DOB!)
        dateOfBirth: null,
        ageVerifiedAt: null,
        ageVerificationSource: "UNVERIFIED",
        createdAt: new Date("2027-03-01T00:00:00Z"),
      })
      .returning();

    const staleEval = await evaluateChildAgeEligibility({
      childId: staleChild.id,
      centerId: multiBandCenter.id,
      bookingStartTime: infantStart,
      bookingEndTime: infantEnd,
      requireReliableForConfirmation: true,
    });
    assert.equal(staleEval.reliableForConfirmation, false);

    // Requested booking can be created, while confirmation is blocked until age verified
    const reqBk = await createBooking({
      parentId: parent.id,
      childId: staleChild.id,
      centerId: multiBandCenter.id,
      careType: "HOURLY",
      startTime: infantStart,
      endTime: infantEnd,
      confirmImmediately: false,
      admin,
    });
    await assert.rejects(
      () => confirmBooking({ bookingId: reqBk.booking.id, admin }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).statusCode === 400 &&
        /CHILD_AGE/i.test((err as { code?: string }).code ?? "")
    );

    // Verify DOB via API PATCH /children/:childId/age-verification
    const apiRes = await dispatchAdminApiRequest({
      method: "PATCH",
      segments: ["children", staleChild.id, "age-verification"],
      query: {},
      body: {
        dateOfBirth: "2026-11-01",
        verificationSource: "DOCUMENT_VERIFIED",
        reason: "Verified birth certificate at centre intake",
      },
      cookies: {
        [ADMIN_SESSION_COOKIE_NAME]: rawToken,
        [ADMIN_CSRF_COOKIE_NAME]: admin.csrfToken,
      },
      headers: { [ADMIN_CSRF_HEADER_NAME]: admin.csrfToken },
      ipAddress: "127.0.0.1",
      userAgent: "Phase31Test",
    });
    assert.equal(apiRes.status, 200);

    const confirmedAfterVerif = await confirmBooking({
      bookingId: reqBk.booking.id,
      admin,
    });
    assert.equal(confirmedAfterVerif.booking.status, "CONFIRMED");
    assert.equal(confirmedAfterVerif.booking.ageGroup, "Infant");

    // Also verify updateChildAgeVerification service helper directly
    const directVerif = await updateChildAgeVerification({
      childId: staleChild.id,
      dateOfBirth: "2026-11-01",
      verificationSource: "ADMIN_VERIFIED",
      reason: "Confirmed DOB during annual audit",
      admin,
    });
    assert.equal(directVerif.ageVerificationSource, "ADMIN_VERIFIED");
    console.log("    [PASS] Unreliable boundary age blocked until verified; API & service age verification passed.");

    console.log("==================================================================");
    console.log("ALL PHASE 3.1 CHILD AGE ELIGIBILITY TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    setDatabaseInstanceForTests(null);
  }
}

runChildEligibilitySuite().catch((err) => {
  console.error("Child eligibility test suite failed:", err);
  process.exit(1);
});
