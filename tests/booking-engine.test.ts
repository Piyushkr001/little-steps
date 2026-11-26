import assert from "node:assert/strict";
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { setDatabaseInstanceForTests } from "../config/db";
import {
  adminAuditLogs,
  adminProfiles,
  adminSessions,
  bookingAllocations,
  bookingNotificationOutbox,
  bookings,
  bookingStatusHistory,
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
import { checkInChild } from "../server/services/attendance.service";
import { setBookingEmailInterceptorForTests } from "../server/services/booking-notifications.service";
import {
  cancelBooking,
  confirmBooking,
  createBooking,
  getBookingQuote,
  rescheduleBooking,
} from "../server/services/booking.service";
import {
  inspectPhase3HistoricalBookingImpact,
  upsertCenterBookingPolicy,
} from "../server/services/capacity.service";
import { localWallTimeToUtc } from "../server/services/timezone.utils";
import {
  createPhase3MemoryDb,
  makeTestAdmin,
} from "./_helpers/phase3-memory-db";

async function runBookingEngineSuite() {
  console.log("==================================================================");
  console.log("Little Steps Phase 3 — Booking Engine, Pricing, Cancel, Reschedule & API Security Suite");
  console.log("==================================================================");

  process.env.ADMIN_OTP_HMAC_SECRET =
    "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
  process.env.ADMIN_SESSION_SECRET =
    "f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";

  const sentEmails: Array<{ to: string; eventType: string; bookingId: string }> = [];
  setBookingEmailInterceptorForTests((msg) => {
    sentEmails.push({
      to: msg.to,
      eventType: msg.eventType,
      bookingId: msg.bookingId,
    });
  });

  const { db, setFailNextInsertOn } = createPhase3MemoryDb();
  setDatabaseInstanceForTests(db);
  const admin = makeTestAdmin();

  try {
    // Seed users, parents, children, providers, centre, policy, rules, capacity, verified caregivers & shifts
    const [owner, parentA, parentB, readOnlyAdminUser, fullAdminUser] = await db
      .insert(users)
      .values([
        {
          email: "prov-owner@example.com",
          name: "Provider Owner",
          role: "PROVIDER",
          status: "ACTIVE",
          emailVerified: true,
        },
        {
          email: "parent.a@example.com",
          name: "Parent A",
          role: "PARENT",
          status: "ACTIVE",
          emailVerified: true,
        },
        {
          email: "parent.b@example.com",
          name: "Parent B",
          role: "PARENT",
          status: "ACTIVE",
          emailVerified: true,
        },
        {
          email: "readonly.admin@littlesteps.com",
          name: "Read Only Admin",
          role: "ADMIN",
          status: "ACTIVE",
          emailVerified: true,
        },
        {
          email: "ops.full.admin@littlesteps.com",
          name: "Full Ops Admin",
          role: "SUPER_ADMIN",
          status: "ACTIVE",
          emailVerified: true,
        },
      ])
      .returning();

    await db.insert(userRoles).values([
      { userId: readOnlyAdminUser.id, role: "ADMIN", isActive: true },
      { userId: fullAdminUser.id, role: "SUPER_ADMIN", isActive: true },
    ]);

    await db.insert(adminProfiles).values([
      {
        userId: readOnlyAdminUser.id,
        isApproved: true,
        permissions: ["bookings:read"], // NO bookings:manage, NO availability:read, NO attendance:manage
      },
      {
        userId: fullAdminUser.id,
        isApproved: true,
        permissions: admin.permissions,
      },
    ]);

    const readOnlyToken = "ro-session-token-phase3";
    const fullToken = "full-session-token-phase3";
    await db.insert(adminSessions).values([
      {
        userId: readOnlyAdminUser.id,
        sessionTokenHash: hashSessionToken(readOnlyToken),
        csrfToken: "csrf-ro",
        expiresAt: new Date(Date.now() + 3600_000),
      },
      {
        userId: fullAdminUser.id,
        sessionTokenHash: hashSessionToken(fullToken),
        csrfToken: "csrf-full",
        expiresAt: new Date(Date.now() + 3600_000),
      },
    ]);

    const [childA, childB] = await db
      .insert(children)
      .values([
        {
          parentId: parentA.id,
          firstName: "Nora",
          ageMonths: 20,
          ageGroup: "Toddler",
        },
        {
          parentId: parentB.id,
          firstName: "Leo",
          ageMonths: 22,
          ageGroup: "Toddler",
        },
      ])
      .returning();

    const [provider] = await db
      .insert(providers)
      .values({
        ownerUserId: owner.id,
        organizationName: "Little Oaks Org",
        registrationNumber: "REG-BK-1",
        contactEmail: "oaks@example.com",
        contactPhone: "555-0300",
        address: "10 Oak Rd",
        city: "Chicago",
        state: "IL",
        postalCode: "60601",
        verificationStatus: "APPROVED",
        subscriptionActive: true,
        isPublished: true,
      })
      .returning();

    const [center] = await db
      .insert(centers)
      .values({
        providerId: provider.id,
        name: "Little Oaks Downtown",
        slug: "little-oaks-downtown",
        address: "10 Oak Rd",
        city: "Chicago",
        state: "IL",
        postalCode: "60601",
        phone: "555-0301",
        email: "downtown@oaks.example",
        timezone: "America/Chicago",
        overnightEnabled: true,
        currency: "USD",
        approvedCapacity: 2,
        ageGroupsSupported: ["Toddler"],
        verificationStatus: "APPROVED",
        listingStatus: "ACTIVE",
      })
      .returning();

    await db.insert(centerBookingPolicies).values({
      centerId: center.id,
      policyVersion: 1,
      currency: "USD",
      hourlyRate: "19.99",
      fullDayRate: "125.50",
      overnightRate: "165.75",
      minimumCharge: "25.00",
      roundingIncrementMinutes: 15,
      fullDayWindowStart: "08:00",
      fullDayWindowEnd: "18:00",
      overnightWindowStart: "20:00",
      overnightWindowEnd: "08:00",
      cancellationCutoffMinutes: 60,
      modificationCutoffMinutes: 60,
      overnightSafetyPolicyVerified: true,
    });

    for (let d = 0; d <= 6; d++) {
      await db.insert(centerAvailabilityRules).values({
        centerId: center.id,
        dayOfWeek: d,
        openTime: "07:00",
        closeTime: "23:59",
        supportsOvernight: true,
        supportedCareTypes: ["HOURLY", "FULL_DAY", "OVERNIGHT"],
        minDurationMinutes: 60,
        maxDurationMinutes: 480,
        fullDayStartTime: "08:00",
        fullDayEndTime: "18:00",
        overnightStartTime: "20:00",
        overnightEndTime: "08:00",
      });
    }

    // Toddler capacity = 1 so we can test contention cleanly!
    await db.insert(capacityRules).values({
      centerId: center.id,
      ageGroup: "Toddler",
      maxChildren: 1,
      caregiverRatio: "1:4",
      staffCount: 1,
      childrenPerStaff: 4,
      isActive: true,
    });

    const [cg] = await db
      .insert(caregivers)
      .values({
        centerId: center.id,
        fullName: "Grace Caregiver",
        email: "grace@oaks.example",
        backgroundCheckStatus: "VERIFIED",
        isActive: true,
        verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
      })
      .returning();

    const day1Start = localWallTimeToUtc({
      year: 2027,
      month: 8,
      day: 10,
      hour: 9,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;
    const day1End = localWallTimeToUtc({
      year: 2027,
      month: 8,
      day: 10,
      hour: 11,
      minute: 30,
      timeZone: "America/Chicago",
    }).utcDate;

    const shift1Start = localWallTimeToUtc({
      year: 2027,
      month: 8,
      day: 10,
      hour: 7,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;
    const shift1End = localWallTimeToUtc({
      year: 2027,
      month: 8,
      day: 12,
      hour: 20,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;

    await db.insert(caregiverShifts).values({
      caregiverId: cg.id,
      centerId: center.id,
      shiftStart: shift1Start,
      shiftEnd: shift1End,
      status: "SCHEDULED",
      supportedAgeGroups: ["Toddler"],
      maxConcurrentChildren: 4,
      breaks: [],
    });

    console.log("B1. Testing Hourly, Full-Day, Overnight Creation, Decimal Pricing, Payment NOT Auto-PAID & Idempotency...");

    // 2.5 hours * $19.99 = $49.975 -> exact minor-unit half-up = $49.98!
    const createdHourly = await createBooking({
      parentId: parentA.id,
      childId: childA.id,
      centerId: center.id,
      careType: "HOURLY",
      startTime: day1Start,
      endTime: day1End,
      idempotencyKey: "idemp-hourly-001",
      admin,
    });
    assert.equal(createdHourly.idempotentReplay, false);
    assert.equal(createdHourly.booking.status, "REQUESTED");
    assert.equal(createdHourly.booking.totalAmount, "49.98");
    assert.equal(createdHourly.booking.currency, "USD");
    assert.equal(
      createdHourly.booking.paymentStatus,
      "PENDING",
      "Booking must NEVER automatically be marked PAID"
    );

    // Duplicate creation with identical idempotencyKey returns existing booking without duplicating
    const replayedHourly = await createBooking({
      parentId: parentA.id,
      childId: childA.id,
      centerId: center.id,
      careType: "HOURLY",
      startTime: day1Start,
      endTime: day1End,
      idempotencyKey: "idemp-hourly-001",
      admin,
    });
    assert.equal(replayedHourly.idempotentReplay, true);
    assert.equal(replayedHourly.booking.id, createdHourly.booking.id);

    // Cross-parent child ownership violation rejected 403
    await assert.rejects(
      () =>
        createBooking({
          parentId: parentA.id,
          childId: childB.id, // belongs to parentB!
          centerId: center.id,
          careType: "HOURLY",
          startTime: day1Start,
          endTime: day1End,
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "CHILD_OWNERSHIP_MISMATCH" &&
        (err as { statusCode?: number }).statusCode === 403
    );

    // Cross-provider access violation rejected 403
    await assert.rejects(
      () =>
        createBooking({
          parentId: parentA.id,
          childId: childA.id,
          centerId: center.id,
          careType: "HOURLY",
          startTime: day1Start,
          endTime: day1End,
          actingProviderId: crypto.randomUUID(),
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "CROSS_PROVIDER_ACCESS_DENIED" &&
        (err as { statusCode?: number }).statusCode === 403
    );

    // Invalid date range rejected 400
    await assert.rejects(
      () =>
        createBooking({
          parentId: parentA.id,
          childId: childA.id,
          centerId: center.id,
          careType: "HOURLY",
          startTime: day1End,
          endTime: day1Start,
          admin,
        }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 400
    );

    // Full-day booking creation on day 2
    const fdStart = localWallTimeToUtc({
      year: 2027,
      month: 8,
      day: 11,
      hour: 8,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;
    const fdEnd = localWallTimeToUtc({
      year: 2027,
      month: 8,
      day: 11,
      hour: 18,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;
    const createdFullDay = await createBooking({
      parentId: parentA.id,
      childId: childA.id,
      centerId: center.id,
      careType: "FULL_DAY",
      startTime: fdStart,
      endTime: fdEnd,
      confirmImmediately: true,
      admin,
    });
    assert.equal(createdFullDay.booking.status, "CONFIRMED");
    assert.equal(createdFullDay.booking.totalAmount, "125.50");
    assert.equal(createdFullDay.booking.paymentStatus, "PENDING");

    // Overnight booking (Aug 11 21:00 -> Aug 12 07:00)
    const ovStart = localWallTimeToUtc({
      year: 2027,
      month: 8,
      day: 11,
      hour: 21,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;
    const ovEnd = localWallTimeToUtc({
      year: 2027,
      month: 8,
      day: 12,
      hour: 7,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;
    const createdOv = await createBooking({
      parentId: parentB.id,
      childId: childB.id,
      centerId: center.id,
      careType: "OVERNIGHT",
      startTime: ovStart,
      endTime: ovEnd,
      confirmImmediately: true,
      admin,
    });
    assert.equal(createdOv.booking.status, "CONFIRMED");
    assert.equal(createdOv.booking.totalAmount, "165.75");

    // Mutate centre policy rate AFTER confirmation -> confirmed historical booking quote MUST NOT change!
    await upsertCenterBookingPolicy({
      centerId: center.id,
      currency: "USD",
      hourlyRate: "99.00",
      fullDayRate: "500.00",
      overnightRate: "600.00",
      fullDayWindowStart: "08:00",
      fullDayWindowEnd: "18:00",
      overnightWindowStart: "20:00",
      overnightWindowEnd: "08:00",
      overnightSafetyPolicyVerified: true,
      reason: "Annual rate increase test",
      admin,
    });
    const preservedQuote = await getBookingQuote(createdFullDay.booking.id);
    assert.equal(preservedQuote.lockedSnapshot, true);
    assert.equal(preservedQuote.quote.totalAmount, "125.50");
    assert.equal(preservedQuote.quote.policyVersion, 1);

    console.log("    [PASS] Hourly, full-day, overnight bookings, decimal pricing, snapshot immutability & idempotency verified.");

    console.log("B2. Testing Stale Availability Rejection, Cancellation & Atomic Reschedule Rollback...");

    // Create a second REQUESTED booking competing for the exact same day1 slot (Toddler max=1)
    const competingReq = await createBooking({
      parentId: parentB.id,
      childId: childB.id,
      centerId: center.id,
      careType: "HOURLY",
      startTime: day1Start,
      endTime: day1End,
      admin,
    });

    // Confirm first booking -> succeeds
    const conf1 = await confirmBooking({
      bookingId: createdHourly.booking.id,
      idempotencyKey: "confirm-bk-1",
      admin,
    });
    assert.equal(conf1.booking.status, "CONFIRMED");

    // Duplicate confirm with idempotencyKey replays without double-allocating
    const conf1Replay = await confirmBooking({
      bookingId: createdHourly.booking.id,
      idempotencyKey: "confirm-bk-1",
      admin,
    });
    assert.equal(conf1Replay.idempotentReplay, true);
    const activeAllocsBk1 = (
      await db
        .select()
        .from(bookingAllocations)
        .where(eq(bookingAllocations.bookingId, createdHourly.booking.id))
    ).filter((a) => a.status === "CONFIRMED");
    assert.equal(activeAllocsBk1.length, 1);

    // Competing booking cannot bypass transactional validation (409 conflict!)
    await assert.rejects(
      () =>
        confirmBooking({
          bookingId: competingReq.booking.id,
          admin,
        }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 409
    );

    // Atomic reschedule failure (simulated DB write error inside tx) MUST preserve original confirmed reservation!
    const day1AfternoonStart = localWallTimeToUtc({
      year: 2027,
      month: 8,
      day: 10,
      hour: 14,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;
    const day1AfternoonEnd = localWallTimeToUtc({
      year: 2027,
      month: 8,
      day: 10,
      hour: 16,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;

    setFailNextInsertOn(bookingStatusHistory);
    await assert.rejects(() =>
      rescheduleBooking({
        bookingId: createdHourly.booking.id,
        newStartTime: day1AfternoonStart,
        newEndTime: day1AfternoonEnd,
        reason: "Parent requested afternoon slot",
        admin,
      })
    );

    // Verify original startTime and CONFIRMED allocation are 100% preserved after rollback!
    const [afterFailedResched] = await db
      .select()
      .from(bookings)
      .where(eq(bookings.id, createdHourly.booking.id));
    assert.equal(afterFailedResched.startTime.getTime(), day1Start.getTime());
    const preservedAllocs = (
      await db
        .select()
        .from(bookingAllocations)
        .where(eq(bookingAllocations.bookingId, createdHourly.booking.id))
    ).filter((a) => a.status === "CONFIRMED");
    assert.equal(preservedAllocs.length, 1);
    assert.equal(preservedAllocs[0]!.allocationStart.getTime(), day1Start.getTime());

    // Now reschedule succeeds atomically and frees morning slot so competingReq CAN confirm!
    const rescheduled = await rescheduleBooking({
      bookingId: createdHourly.booking.id,
      newStartTime: day1AfternoonStart,
      newEndTime: day1AfternoonEnd,
      reason: "Parent requested afternoon slot",
      admin,
    });
    assert.equal(
      new Date(rescheduled.startTime).getTime(),
      day1AfternoonStart.getTime()
    );

    const conf2NowFree = await confirmBooking({
      bookingId: competingReq.booking.id,
      admin,
    });
    assert.equal(conf2NowFree.booking.status, "CONFIRMED");

    // Cancel confirmed booking -> releases allocation, preserves reason/history/audit, blocks check-in
    const cancelled = await cancelBooking({
      bookingId: competingReq.booking.id,
      reason: "Family travel plans changed",
      idempotencyKey: "cancel-bk-2",
      admin,
    });
    assert.equal(cancelled.booking.status, "CANCELLED");
    assert.equal(
      cancelled.booking.cancellationReason,
      "Family travel plans changed"
    );

    // Duplicate cancellation with same idempotencyKey handled safely
    const cancelledReplay = await cancelBooking({
      bookingId: competingReq.booking.id,
      reason: "Family travel plans changed",
      idempotencyKey: "cancel-bk-2",
      admin,
    });
    assert.equal(cancelledReplay.idempotentReplay, true);

    // Cancelled booking cannot be checked in!
    await assert.rejects(
      () =>
        checkInChild({
          bookingId: competingReq.booking.id,
          authorizedGuardianName: "Parent B",
          authorizedGuardianRelationship: "Parent",
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string }).code === "BOOKING_NOT_CONFIRMED_FOR_CHECK_IN"
    );

    // History and audit logs remain intact after cancellation
    const bk2History = await db
      .select()
      .from(bookingStatusHistory)
      .where(eq(bookingStatusHistory.bookingId, competingReq.booking.id));
    assert.ok(bk2History.length >= 3);
    const cancelAudit = (await db.select().from(adminAuditLogs)).filter(
      (a) => a.action === "BOOKING_CANCELLED" && a.entityId === competingReq.booking.id
    );
    assert.equal(cancelAudit.length, 1);

    // Post-commit outbox verification: rolled-back booking creation must NOT emit emails or outbox rows
    const beforeOutboxCount = (await db.select().from(bookingNotificationOutbox)).length;
    const beforeEmailsCount = sentEmails.length;
    setFailNextInsertOn(bookingStatusHistory);
    await assert.rejects(() =>
      createBooking({
        parentId: parentB.id,
        childId: childB.id,
        centerId: center.id,
        careType: "HOURLY",
        startTime: day1Start,
        endTime: day1End,
        admin,
      })
    );
    assert.equal(
      (await db.select().from(bookingNotificationOutbox)).length,
      beforeOutboxCount
    );
    assert.equal(sentEmails.length, beforeEmailsCount);

    console.log("    [PASS] Stale availability block, cancellation, atomic reschedule rollback, and post-commit outbox verified.");

    console.log("B3. Testing REST API Security (401, 403 RBAC, Zod 400, Invalid Transition 400, Migration Impact)...");

    // Unauthenticated request -> 401
    const unauthRes = await dispatchAdminApiRequest({
      method: "GET",
      segments: ["availability", "centers", center.id],
      query: {
        startTime: day1Start.toISOString(),
        endTime: day1End.toISOString(),
        careType: "HOURLY",
        ageGroup: "Toddler",
      },
      body: undefined,
      cookies: {},
      headers: {},
      ipAddress: "10.0.0.1",
      userAgent: "Phase3Test",
    });
    assert.equal(unauthRes.status, 401);

    // Read-only bookings admin CANNOT mutate bookings (403) or query availability without availability:read (403)
    const roCookies = {
      [ADMIN_SESSION_COOKIE_NAME]: readOnlyToken,
      [ADMIN_CSRF_COOKIE_NAME]: "csrf-ro",
    };
    const roHeaders = { [ADMIN_CSRF_HEADER_NAME]: "csrf-ro" };

    const deniedAvail = await dispatchAdminApiRequest({
      method: "GET",
      segments: ["availability", "centers", center.id],
      query: {
        startTime: day1Start.toISOString(),
        endTime: day1End.toISOString(),
        careType: "HOURLY",
        ageGroup: "Toddler",
      },
      body: undefined,
      cookies: roCookies,
      headers: roHeaders,
      ipAddress: "10.0.0.2",
      userAgent: "Phase3Test",
    });
    assert.equal(deniedAvail.status, 403);

    const deniedConfirm = await dispatchAdminApiRequest({
      method: "POST",
      segments: ["bookings", createdHourly.booking.id, "confirm"],
      query: {},
      body: { reason: "Unauthorized attempt" },
      cookies: roCookies,
      headers: roHeaders,
      ipAddress: "10.0.0.2",
      userAgent: "Phase3Test",
    });
    assert.equal(deniedConfirm.status, 403);

    // Invalid Zod payload rejected 400
    const fullCookies = {
      [ADMIN_SESSION_COOKIE_NAME]: fullToken,
      [ADMIN_CSRF_COOKIE_NAME]: "csrf-full",
    };
    const fullHeaders = { [ADMIN_CSRF_HEADER_NAME]: "csrf-full" };

    const badZodRes = await dispatchAdminApiRequest({
      method: "POST",
      segments: ["bookings"],
      query: {},
      body: {
        parentId: "not-a-uuid",
        childId: childA.id,
        centerId: center.id,
        careType: "INVALID_TYPE",
        startTime: "bad-date",
        endTime: "bad-date",
      },
      cookies: fullCookies,
      headers: fullHeaders,
      ipAddress: "10.0.0.3",
      userAgent: "Phase3Test",
    });
    assert.equal(badZodRes.status, 400);

    // Invalid state transition rejected 400 (cannot transition CANCELLED -> CONFIRMED)
    const badTransitionRes = await dispatchAdminApiRequest({
      method: "POST",
      segments: ["bookings", competingReq.booking.id, "confirm"],
      query: {},
      body: { reason: "Trying to resurrect cancelled booking" },
      cookies: fullCookies,
      headers: fullHeaders,
      ipAddress: "10.0.0.3",
      userAgent: "Phase3Test",
    });
    assert.equal(badTransitionRes.status, 400);

    // Read-only Phase 3 historical booking impact report works cleanly
    const impactReport = await inspectPhase3HistoricalBookingImpact();
    assert.equal(impactReport.readOnly, true);
    assert.equal(impactReport.centersMissingTimezoneCount, 0);

    console.log("    [PASS] API authentication, granular RBAC, Zod validation, state transitions & impact report verified.");
    console.log("==================================================================");
    console.log("ALL PHASE 3 BOOKING ENGINE & API SECURITY TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    setBookingEmailInterceptorForTests(null);
    setDatabaseInstanceForTests(null);
  }
}

runBookingEngineSuite().catch((err) => {
  console.error("Booking engine test suite failed:", err);
  process.exit(1);
});
