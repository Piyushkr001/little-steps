import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { setDatabaseInstanceForTests } from "../config/db";
import {
  adminAuditLogs,
  adminProfiles,
  adminSessions,
  attendanceEvents,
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
  checkInChild,
  checkOutChild,
  getBookingAttendanceHistory,
  getCenterAttendanceSummary,
  recordAttendanceCorrection,
} from "../server/services/attendance.service";
import { createBooking } from "../server/services/booking.service";
import { localWallTimeToUtc } from "../server/services/timezone.utils";
import {
  createPhase3MemoryDb,
  makeTestAdmin,
} from "./_helpers/phase3-memory-db";

async function runAttendanceSuite() {
  console.log("==================================================================");
  console.log("Little Steps Phase 3 — Attendance, Check-In, Checkout & Physical Occupancy Suite");
  console.log("==================================================================");

  process.env.ADMIN_SESSION_SECRET =
    "f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";

  const { db } = createPhase3MemoryDb();
  setDatabaseInstanceForTests(db);
  const admin = makeTestAdmin();

  try {
    const [owner, parent, noAttendAdmin] = await db
      .insert(users)
      .values([
        {
          email: "att-owner@example.com",
          name: "Owner",
          role: "PROVIDER",
          status: "ACTIVE",
          emailVerified: true,
        },
        {
          email: "att-parent@example.com",
          name: "Priya Parent",
          role: "PARENT",
          status: "ACTIVE",
          emailVerified: true,
        },
        {
          email: "no-attend.admin@littlesteps.com",
          name: "No Attend Admin",
          role: "ADMIN",
          status: "ACTIVE",
          emailVerified: true,
        },
      ])
      .returning();

    await db.insert(userRoles).values({
      userId: noAttendAdmin.id,
      role: "ADMIN",
      isActive: true,
    });
    await db.insert(adminProfiles).values({
      userId: noAttendAdmin.id,
      isApproved: true,
      permissions: ["bookings:read"], // Missing attendance:manage!
    });
    const noAttendTok = "no-attend-session-tok";
    await db.insert(adminSessions).values({
      userId: noAttendAdmin.id,
      sessionTokenHash: hashSessionToken(noAttendTok),
      csrfToken: "csrf-no-att",
      expiresAt: new Date(Date.now() + 3600_000),
    });

    const [child] = await db
      .insert(children)
      .values({
        parentId: parent.id,
        firstName: "Diya",
        ageMonths: 30,
        ageGroup: "Toddler",
      })
      .returning();

    const [provider] = await db
      .insert(providers)
      .values({
        ownerUserId: owner.id,
        organizationName: "SafeHaven Org",
        registrationNumber: "REG-ATT-1",
        contactEmail: "safe@example.com",
        contactPhone: "555-0400",
        address: "1 Safe St",
        city: "Seattle",
        state: "WA",
        postalCode: "98101",
        verificationStatus: "APPROVED",
        subscriptionActive: true,
        isPublished: true,
      })
      .returning();

    const [centerA, centerB] = await db
      .insert(centers)
      .values([
        {
          providerId: provider.id,
          name: "SafeHaven North",
          slug: "safehaven-north",
          address: "1 Safe St",
          city: "Seattle",
          state: "WA",
          postalCode: "98101",
          phone: "555-0401",
          email: "north@safe.example",
          timezone: "America/Los_Angeles",
          overnightEnabled: true,
          currency: "USD",
          approvedCapacity: 5,
          currentOccupancy: 0,
          ageGroupsSupported: ["Toddler"],
          verificationStatus: "APPROVED",
          listingStatus: "ACTIVE",
        },
        {
          providerId: provider.id,
          name: "SafeHaven South",
          slug: "safehaven-south",
          address: "2 Safe St",
          city: "Seattle",
          state: "WA",
          postalCode: "98102",
          phone: "555-0402",
          email: "south@safe.example",
          timezone: "America/Los_Angeles",
          overnightEnabled: false,
          currency: "USD",
          approvedCapacity: 5,
          currentOccupancy: 0,
          ageGroupsSupported: ["Toddler"],
          verificationStatus: "APPROVED",
          listingStatus: "ACTIVE",
        },
      ])
      .returning();

    await db.insert(centerBookingPolicies).values({
      centerId: centerA.id,
      currency: "USD",
      hourlyRate: "22.00",
      overnightRate: "170.00",
      checkInEarlyGraceMinutes: 15,
      checkInLateGraceMinutes: 30,
      checkOutGraceMinutes: 15,
      overnightWindowStart: "20:00",
      overnightWindowEnd: "08:00",
      overnightSafetyPolicyVerified: true,
    });

    for (let d = 0; d <= 6; d++) {
      await db.insert(centerAvailabilityRules).values({
        centerId: centerA.id,
        dayOfWeek: d,
        openTime: "07:00",
        closeTime: "23:59",
        supportsOvernight: true,
        supportedCareTypes: ["HOURLY", "OVERNIGHT"],
        minDurationMinutes: 60,
        maxDurationMinutes: 720,
        overnightStartTime: "20:00",
        overnightEndTime: "08:00",
      });
    }

    await db.insert(capacityRules).values({
      centerId: centerA.id,
      ageGroup: "Toddler",
      maxChildren: 4,
      caregiverRatio: "1:4",
      staffCount: 1,
      childrenPerStaff: 4,
      isActive: true,
    });

    const [cg] = await db
      .insert(caregivers)
      .values({
        centerId: centerA.id,
        fullName: "Hannah Lead",
        email: "hannah@safe.example",
        backgroundCheckStatus: "VERIFIED",
        isActive: true,
        verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
      })
      .returning();

    const shiftStart = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 15,
      hour: 7,
      minute: 0,
      timeZone: "America/Los_Angeles",
    }).utcDate;
    const shiftEnd = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 16,
      hour: 10,
      minute: 0,
      timeZone: "America/Los_Angeles",
    }).utcDate;

    await db.insert(caregiverShifts).values({
      caregiverId: cg.id,
      centerId: centerA.id,
      shiftStart,
      shiftEnd,
      status: "SCHEDULED",
      supportedAgeGroups: ["Toddler"],
      maxConcurrentChildren: 4,
      breaks: [],
    });

    const bkStart = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 15,
      hour: 9,
      minute: 0,
      timeZone: "America/Los_Angeles",
    }).utcDate;
    const bkEnd = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 15,
      hour: 12,
      minute: 0,
      timeZone: "America/Los_Angeles",
    }).utcDate;

    const bk1 = await createBooking({
      parentId: parent.id,
      childId: child.id,
      centerId: centerA.id,
      careType: "HOURLY",
      startTime: bkStart,
      endTime: bkEnd,
      confirmImmediately: true,
      admin,
    });

    console.log("AT1. Testing Check-In Authorization, Wrong Centre Rejection, Idempotency & Duplicate Rejection...");

    // Unauthorized role via API rejected 403
    const unauthCheckIn = await dispatchAdminApiRequest({
      method: "POST",
      segments: ["bookings", bk1.booking.id, "check-in"],
      query: {},
      body: {
        authorizedGuardianName: "Priya Parent",
        authorizedGuardianRelationship: "Mother",
      },
      cookies: {
        [ADMIN_SESSION_COOKIE_NAME]: noAttendTok,
        [ADMIN_CSRF_COOKIE_NAME]: "csrf-no-att",
      },
      headers: { [ADMIN_CSRF_HEADER_NAME]: "csrf-no-att" },
      ipAddress: "10.0.0.5",
      userAgent: "Phase3AttTest",
    });
    assert.equal(unauthCheckIn.status, 403);

    // Wrong centre rejected 403
    await assert.rejects(
      () =>
        checkInChild({
          bookingId: bk1.booking.id,
          centerId: centerB.id, // Wrong centre!
          actualTimestamp: bkStart,
          authorizedGuardianName: "Priya Parent",
          authorizedGuardianRelationship: "Mother",
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "BOOKING_CENTER_MISMATCH" &&
        (err as { statusCode?: number }).statusCode === 403
    );

    // Valid check-in succeeds
    const checkedIn = await checkInChild({
      bookingId: bk1.booking.id,
      centerId: centerA.id,
      childId: child.id,
      actualTimestamp: bkStart,
      authorizedGuardianName: "Priya Parent",
      authorizedGuardianRelationship: "Mother",
      idempotencyKey: "checkin-bk1",
      admin,
    });
    assert.equal(checkedIn.booking.status, "CHECKED_IN");
    assert.equal(checkedIn.eventType, "CHECK_IN");

    // Idempotent replay returns cleanly without duplicating events
    const checkedInReplay = await checkInChild({
      bookingId: bk1.booking.id,
      centerId: centerA.id,
      actualTimestamp: bkStart,
      authorizedGuardianName: "Priya Parent",
      authorizedGuardianRelationship: "Mother",
      idempotencyKey: "checkin-bk1",
      admin,
    });
    assert.equal(checkedInReplay.idempotentReplay, true);

    // Duplicate check-in without matching idempotencyKey rejected 409
    await assert.rejects(
      () =>
        checkInChild({
          bookingId: bk1.booking.id,
          centerId: centerA.id,
          actualTimestamp: bkStart,
          authorizedGuardianName: "Priya Parent",
          authorizedGuardianRelationship: "Mother",
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "ALREADY_CHECKED_IN" &&
        (err as { statusCode?: number }).statusCode === 409
    );

    console.log("    [PASS] Check-in auth, centre check, idempotency, and duplicate prevention verified.");

    console.log("AT2. Testing Overdue Physical Occupancy Persistence, Unauthorized Pickup Block, Late Pickup & Corrections...");

    // Safety invariant: even 1 hour AFTER scheduled bkEnd, child MUST remain physically present (occupancy = 1)!
    const overdueNow = new Date(bkEnd.getTime() + 60 * 60_000);
    const summaryWhileOverdue = await getCenterAttendanceSummary({
      centerId: centerA.id,
      now: overdueNow,
    });
    assert.equal(summaryWhileOverdue.physicalOccupancy, 1);
    assert.equal(summaryWhileOverdue.overdueCheckoutsCount, 1);

    // Unauthorized pickup (`pickupVerified: false`) MUST be rejected 403
    await assert.rejects(
      () =>
        checkOutChild({
          bookingId: bk1.booking.id,
          centerId: centerA.id,
          actualTimestamp: overdueNow,
          authorizedGuardianName: "Unknown Person",
          authorizedGuardianRelationship: "Neighbor",
          pickupVerificationMethod: "GOVERNMENT_ID",
          pickupVerified: false,
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "UNAUTHORIZED_PICKUP" &&
        (err as { statusCode?: number }).statusCode === 403
    );

    // Authorized late pickup succeeds, records LATE_PICKUP, completes booking & decrements physical occupancy
    const checkedOut = await checkOutChild({
      bookingId: bk1.booking.id,
      centerId: centerA.id,
      actualTimestamp: overdueNow,
      authorizedGuardianName: "Priya Parent",
      authorizedGuardianRelationship: "Mother",
      pickupVerificationMethod: "GOVERNMENT_ID",
      pickupVerified: true,
      idempotencyKey: "checkout-bk1",
      admin,
    });
    assert.equal(checkedOut.booking.status, "COMPLETED");
    assert.equal(checkedOut.latePickup, true);
    assert.equal(checkedOut.lateMinutes, 60);

    // Duplicate checkout rejected 409
    await assert.rejects(
      () =>
        checkOutChild({
          bookingId: bk1.booking.id,
          centerId: centerA.id,
          actualTimestamp: overdueNow,
          authorizedGuardianName: "Priya Parent",
          authorizedGuardianRelationship: "Mother",
          pickupVerificationMethod: "GOVERNMENT_ID",
          pickupVerified: true,
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "ALREADY_CHECKED_OUT" &&
        (err as { statusCode?: number }).statusCode === 409
    );

    const summaryAfterCheckout = await getCenterAttendanceSummary({
      centerId: centerA.id,
      now: overdueNow,
    });
    assert.equal(summaryAfterCheckout.physicalOccupancy, 0);
    assert.equal(summaryAfterCheckout.latePickups.length, 1);

    // Append-only audited correction NEVER modifies original event!
    const eventsBefore = await db
      .select()
      .from(attendanceEvents)
      .where(eq(attendanceEvents.bookingId, bk1.booking.id));
    const origCheckoutEvent = eventsBefore.find(
      (e) => e.eventType === "LATE_PICKUP"
    )!;
    const origTimestampMs = origCheckoutEvent.eventTimestamp.getTime();

    const correctedTime = new Date(bkEnd.getTime() + 45 * 60_000);
    const correction = await recordAttendanceCorrection({
      bookingId: bk1.booking.id,
      correctsEventId: origCheckoutEvent.id,
      correctedEventType: "LATE_PICKUP",
      correctedTimestamp: correctedTime,
      reason: "Front-desk tablet logged checkout 15 minutes after physical departure",
      authorizedGuardianName: "Priya Parent",
      admin,
    });
    assert.equal(correction.eventType, "ATTENDANCE_CORRECTION");
    assert.equal(correction.correctsEventId, origCheckoutEvent.id);

    const historyAfter = await getBookingAttendanceHistory(bk1.booking.id);
    assert.equal(historyAfter.events.length, eventsBefore.length + 1);
    const stillUnmodified = historyAfter.events.find(
      (e) => e.id === origCheckoutEvent.id
    )!;
    assert.equal(
      new Date(stillUnmodified.eventTimestamp).getTime(),
      origTimestampMs
    );

    const correctionAudit = (await db.select().from(adminAuditLogs)).filter(
      (a) => a.action === "ATTENDANCE_CORRECTION_RECORDED"
    );
    assert.equal(correctionAudit.length, 1);

    console.log("AT3. Testing Overnight Cross-Midnight Check-In & Next-Morning Checkout...");
    const ovStart = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 15,
      hour: 22,
      minute: 0,
      timeZone: "America/Los_Angeles",
    }).utcDate;
    const ovEnd = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 16,
      hour: 7,
      minute: 0,
      timeZone: "America/Los_Angeles",
    }).utcDate;

    const ovBk = await createBooking({
      parentId: parent.id,
      childId: child.id,
      centerId: centerA.id,
      careType: "OVERNIGHT",
      startTime: ovStart,
      endTime: ovEnd,
      confirmImmediately: true,
      admin,
    });

    await checkInChild({
      bookingId: ovBk.booking.id,
      centerId: centerA.id,
      actualTimestamp: ovStart,
      authorizedGuardianName: "Priya Parent",
      authorizedGuardianRelationship: "Mother",
      admin,
    });

    const ovOut = await checkOutChild({
      bookingId: ovBk.booking.id,
      centerId: centerA.id,
      actualTimestamp: ovEnd,
      authorizedGuardianName: "Priya Parent",
      authorizedGuardianRelationship: "Mother",
      pickupVerificationMethod: "GUARDIAN_PIN",
      pickupVerified: true,
      admin,
    });
    assert.equal(ovOut.booking.status, "COMPLETED");
    assert.equal(ovOut.latePickup, false);

    console.log("    [PASS] Physical occupancy safety, unauthorized pickup block, late pickup, overnight checkout & audited corrections verified.");
    console.log("==================================================================");
    console.log("ALL PHASE 3 ATTENDANCE TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    setDatabaseInstanceForTests(null);
  }
}

runAttendanceSuite().catch((err) => {
  console.error("Attendance test suite failed:", err);
  process.exit(1);
});
