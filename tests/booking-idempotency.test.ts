import assert from "node:assert/strict";
import { setDatabaseInstanceForTests } from "../config/db";
import {
  adminProfiles,
  adminSessions,
  bookings,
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
  cancelBooking,
  confirmBooking,
  createBooking,
  rescheduleBooking,
} from "../server/services/booking.service";
import { localWallTimeToUtc } from "../server/services/timezone.utils";
import {
  createPhase3MemoryDb,
  makeTestAdmin,
} from "./_helpers/phase3-memory-db";

async function runBookingIdempotencySuite() {
  console.log("==================================================================");
  console.log("Little Steps Phase 3.1 — Scoped Booking Operation Idempotency Suite");
  console.log("==================================================================");

  const mem = createPhase3MemoryDb();
  setDatabaseInstanceForTests(mem.db);

  try {
    process.env.ADMIN_SESSION_SECRET =
      process.env.ADMIN_SESSION_SECRET ||
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    const adminA = makeTestAdmin({ email: "admin.a@littlesteps.com" });
    const adminB = makeTestAdmin({ email: "admin.b@littlesteps.com" });
    const rawTokenA = "idemp-session-token-a";

    for (const adm of [adminA, adminB]) {
      await mem.db.insert(users).values({
        id: adm.id,
        email: adm.email,
        name: adm.name,
        role: "SUPER_ADMIN",
        status: "ACTIVE",
        emailVerified: true,
      });
      await mem.db.insert(userRoles).values({
        userId: adm.id,
        role: "SUPER_ADMIN",
        isActive: true,
      });
      await mem.db.insert(adminProfiles).values({
        userId: adm.id,
        department: "Bookings",
        title: "Lead",
        isApproved: true,
        permissions: adm.permissions,
      });
    }
    await mem.db.insert(adminSessions).values({
      userId: adminA.id,
      sessionTokenHash: hashSessionToken(rawTokenA),
      csrfToken: adminA.csrfToken,
      expiresAt: new Date(Date.now() + 3600_000),
    });

    const [parent] = await mem.db
      .insert(users)
      .values({
        email: "parent.idemp@example.com",
        name: "Neha Parent",
        role: "PARENT",
        status: "ACTIVE",
        emailVerified: true,
      })
      .returning();

    const [child1, child2] = await mem.db
      .insert(children)
      .values([
        {
          parentId: parent.id,
          firstName: "Aryan",
          ageGroup: "Toddler",
          ageMonths: 24,
          dateOfBirth: "2025-07-01",
          ageVerifiedAt: new Date("2027-01-01T00:00:00Z"),
          ageVerificationSource: "DOCUMENT_VERIFIED",
        },
        {
          parentId: parent.id,
          firstName: "Diya",
          ageGroup: "Toddler",
          ageMonths: 26,
          dateOfBirth: "2025-05-01",
          ageVerifiedAt: new Date("2027-01-01T00:00:00Z"),
          ageVerificationSource: "DOCUMENT_VERIFIED",
        },
      ])
      .returning();

    const [provider] = await mem.db
      .insert(providers)
      .values({
        ownerUserId: parent.id,
        organizationName: "BrightSteps Group",
        registrationNumber: "REG-IDEMP-01",
        contactEmail: "ops@brightsteps.example.com",
        contactPhone: "+15550199911",
        address: "1 Center Plaza",
        city: "Denver",
        state: "CO",
        postalCode: "80202",
        verificationStatus: "APPROVED",
        subscriptionActive: true,
        isPublished: true,
      })
      .returning();

    const [center1, center2] = await mem.db
      .insert(centers)
      .values([
        {
          providerId: provider.id,
          name: "BrightSteps Downtown",
          slug: "brightsteps-downtown",
          address: "1 Center Plaza",
          city: "Denver",
          state: "CO",
          postalCode: "80202",
          phone: "+15550199911",
          email: "dt@brightsteps.example.com",
          timezone: "America/Denver",
          ageGroupsSupported: ["Toddler"],
          approvedCapacity: 15,
          hourlyRate: "24.00",
          dailyRate: "145.00",
          currency: "USD",
          verificationStatus: "APPROVED",
          listingStatus: "ACTIVE",
        },
        {
          providerId: provider.id,
          name: "BrightSteps Midtown",
          slug: "brightsteps-midtown",
          address: "2 Center Plaza",
          city: "Denver",
          state: "CO",
          postalCode: "80203",
          phone: "+15550199912",
          email: "mt@brightsteps.example.com",
          timezone: "America/Denver",
          ageGroupsSupported: ["Toddler"],
          approvedCapacity: 15,
          hourlyRate: "24.00",
          dailyRate: "145.00",
          currency: "USD",
          verificationStatus: "APPROVED",
          listingStatus: "ACTIVE",
        },
      ])
      .returning();

    for (const c of [center1!, center2!]) {
      await mem.db.insert(centerBookingPolicies).values({
        centerId: c.id,
        currency: "USD",
        hourlyRate: "24.00",
        fullDayRate: "145.00",
        overnightRate: "190.00",
        minimumCharge: "24.00",
      });
      await mem.db.insert(capacityRules).values({
        centerId: c.id,
        ageGroup: "Toddler",
        minAgeMonths: 12,
        maxAgeMonths: 35,
        maxChildren: 10,
        caregiverRatio: "1:5",
        isActive: true,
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
          fullName: `Educator ${c.slug}`,
          email: `ed@${c.slug}.example.com`,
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
        maxConcurrentChildren: 8,
        status: "SCHEDULED",
      });
    }

    const t1Start = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 14,
      hour: 9,
      minute: 0,
      timeZone: "America/Denver",
    }).utcDate;
    const t1End = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 14,
      hour: 12,
      minute: 0,
      timeZone: "America/Denver",
    }).utcDate;
    const t2Start = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 15,
      hour: 9,
      minute: 0,
      timeZone: "America/Denver",
    }).utcDate;
    const t2End = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 15,
      hour: 12,
      minute: 0,
      timeZone: "America/Denver",
    }).utcDate;

    console.log("I1. Testing Identical Duplicate Replay vs Different Dates/Child/Centre (409)...");
    const first = await createBooking({
      parentId: parent.id,
      childId: child1!.id,
      centerId: center1!.id,
      careType: "HOURLY",
      startTime: t1Start,
      endTime: t1End,
      idempotencyKey: "client-key-alpha",
      admin: adminA,
    });
    assert.equal(first.idempotentReplay, false);

    // Exact same actor + key + payload -> safe replay, 1 booking row total
    const replay = await createBooking({
      parentId: parent.id,
      childId: child1!.id,
      centerId: center1!.id,
      careType: "HOURLY",
      startTime: t1Start,
      endTime: t1End,
      idempotencyKey: "client-key-alpha",
      admin: adminA,
    });
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.booking.id, first.booking.id);
    assert.equal((await mem.db.select().from(bookings)).length, 1);

    // Same key + different dates -> 409 IDEMPOTENCY_KEY_CONFLICT!
    await assert.rejects(
      () =>
        createBooking({
          parentId: parent.id,
          childId: child1!.id,
          centerId: center1!.id,
          careType: "HOURLY",
          startTime: t2Start,
          endTime: t2End,
          idempotencyKey: "client-key-alpha",
          admin: adminA,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "IDEMPOTENCY_KEY_CONFLICT" &&
        (err as { statusCode?: number }).statusCode === 409
    );

    // Same key + different child -> 409 IDEMPOTENCY_KEY_CONFLICT!
    await assert.rejects(
      () =>
        createBooking({
          parentId: parent.id,
          childId: child2!.id,
          centerId: center1!.id,
          careType: "HOURLY",
          startTime: t1Start,
          endTime: t1End,
          idempotencyKey: "client-key-alpha",
          admin: adminA,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "IDEMPOTENCY_KEY_CONFLICT" &&
        (err as { statusCode?: number }).statusCode === 409
    );

    // Same key + different centre -> 409 IDEMPOTENCY_KEY_CONFLICT!
    await assert.rejects(
      () =>
        createBooking({
          parentId: parent.id,
          childId: child1!.id,
          centerId: center2!.id,
          careType: "HOURLY",
          startTime: t1Start,
          endTime: t1End,
          idempotencyKey: "client-key-alpha",
          admin: adminA,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "IDEMPOTENCY_KEY_CONFLICT" &&
        (err as { statusCode?: number }).statusCode === 409
    );
    console.log("    [PASS] Identical replay succeeded; mismatched dates, child, and centre all rejected with 409.");

    console.log("I2. Testing Cross-Actor Isolation & Cross-Operation Conflict (409)...");
    // Different actor (adminB) using the SAME key string "client-key-alpha" MUST NOT see or replay adminA's booking!
    const actorBResult = await createBooking({
      parentId: parent.id,
      childId: child2!.id,
      centerId: center2!.id,
      careType: "HOURLY",
      startTime: t2Start,
      endTime: t2End,
      idempotencyKey: "client-key-alpha",
      admin: adminB,
    });
    assert.equal(actorBResult.idempotentReplay, false);
    assert.notEqual(actorBResult.booking.id, first.booking.id);

    // Reusing adminA's "client-key-alpha" (bound to CREATE_BOOKING) on CONFIRM_BOOKING -> 409!
    await assert.rejects(
      () =>
        confirmBooking({
          bookingId: first.booking.id,
          idempotencyKey: "client-key-alpha",
          admin: adminA,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "IDEMPOTENCY_KEY_CONFLICT" &&
        (err as { statusCode?: number }).statusCode === 409
    );

    // Confirm with dedicated key, then test reschedule & cancel idempotency + cross-op conflict
    const conf = await confirmBooking({
      bookingId: first.booking.id,
      idempotencyKey: "confirm-key-1",
      admin: adminA,
    });
    assert.equal(conf.idempotentReplay, false);
    const confReplay = await confirmBooking({
      bookingId: first.booking.id,
      idempotencyKey: "confirm-key-1",
      admin: adminA,
    });
    assert.equal(confReplay.idempotentReplay, true);

    const resched1 = await rescheduleBooking({
      bookingId: first.booking.id,
      newStartTime: t2Start,
      newEndTime: t2End,
      reason: "Move to Wednesday morning",
      bypassCutoff: true,
      idempotencyKey: "resched-key-1",
      admin: adminA,
    });
    assert.equal(new Date(resched1.startTime).getTime(), t2Start.getTime());

    // Replay same reschedule key -> returns cleanly without error
    const reschedReplay = await rescheduleBooking({
      bookingId: first.booking.id,
      newStartTime: t2Start,
      newEndTime: t2End,
      reason: "Move to Wednesday morning",
      bypassCutoff: true,
      idempotencyKey: "resched-key-1",
      admin: adminA,
    });
    assert.equal(reschedReplay.id, first.booking.id);

    // Reuse reschedule key on cancelBooking -> 409!
    await assert.rejects(
      () =>
        cancelBooking({
          bookingId: first.booking.id,
          reason: "Try reusing reschedule key",
          bypassCutoff: true,
          idempotencyKey: "resched-key-1",
          admin: adminA,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "IDEMPOTENCY_KEY_CONFLICT" &&
        (err as { statusCode?: number }).statusCode === 409
    );
    console.log("    [PASS] Cross-actor isolation and cross-operation 409 conflict verified.");

    console.log("I3. Testing Failed Request Rollback Followed by Clean Retry & HTTP Header Conflict...");
    // Invalid interval (endTime before startTime) with "retry-key-99" fails and rolls back
    await assert.rejects(() =>
      createBooking({
        parentId: parent.id,
        childId: child1!.id,
        centerId: center1!.id,
        careType: "HOURLY",
        startTime: t1End,
        endTime: t1Start, // Invalid!
        idempotencyKey: "retry-key-99",
        admin: adminA,
      })
    );

    // Retrying "retry-key-99" with corrected valid interval succeeds cleanly!
    const recovered = await createBooking({
      parentId: parent.id,
      childId: child1!.id,
      centerId: center1!.id,
      careType: "HOURLY",
      startTime: t1Start,
      endTime: t1End,
      idempotencyKey: "retry-key-99",
      admin: adminA,
    });
    assert.equal(recovered.idempotentReplay, false);

    // Dispatcher HTTP header `Idempotency-Key` replay (200) vs payload conflict (409)
    const apiCreate1 = await dispatchAdminApiRequest({
      method: "POST",
      segments: ["bookings"],
      query: {},
      body: {
        parentId: parent.id,
        childId: child2!.id,
        centerId: center1!.id,
        careType: "HOURLY",
        startTime: t1Start.toISOString(),
        endTime: t1End.toISOString(),
      },
      cookies: {
        [ADMIN_SESSION_COOKIE_NAME]: rawTokenA,
        [ADMIN_CSRF_COOKIE_NAME]: adminA.csrfToken,
      },
      headers: {
        [ADMIN_CSRF_HEADER_NAME]: adminA.csrfToken,
        "idempotency-key": "http-hdr-key-1",
      },
      ipAddress: "127.0.0.1",
      userAgent: "IdempTest",
    });
    assert.equal(apiCreate1.status, 201);

    const apiCreateReplay = await dispatchAdminApiRequest({
      method: "POST",
      segments: ["bookings"],
      query: {},
      body: {
        parentId: parent.id,
        childId: child2!.id,
        centerId: center1!.id,
        careType: "HOURLY",
        startTime: t1Start.toISOString(),
        endTime: t1End.toISOString(),
      },
      cookies: {
        [ADMIN_SESSION_COOKIE_NAME]: rawTokenA,
        [ADMIN_CSRF_COOKIE_NAME]: adminA.csrfToken,
      },
      headers: {
        [ADMIN_CSRF_HEADER_NAME]: adminA.csrfToken,
        "idempotency-key": "http-hdr-key-1",
      },
      ipAddress: "127.0.0.1",
      userAgent: "IdempTest",
    });
    assert.equal(apiCreateReplay.status, 200);

    const apiCreateConflict = await dispatchAdminApiRequest({
      method: "POST",
      segments: ["bookings"],
      query: {},
      body: {
        parentId: parent.id,
        childId: child2!.id,
        centerId: center2!.id, // Different centre with same Idempotency-Key header!
        careType: "HOURLY",
        startTime: t1Start.toISOString(),
        endTime: t1End.toISOString(),
      },
      cookies: {
        [ADMIN_SESSION_COOKIE_NAME]: rawTokenA,
        [ADMIN_CSRF_COOKIE_NAME]: adminA.csrfToken,
      },
      headers: {
        [ADMIN_CSRF_HEADER_NAME]: adminA.csrfToken,
        "idempotency-key": "http-hdr-key-1",
      },
      ipAddress: "127.0.0.1",
      userAgent: "IdempTest",
    });
    assert.equal(apiCreateConflict.status, 409);
    console.log("    [PASS] Rolled-back retry and HTTP header Idempotency-Key 201 -> 200 -> 409 verified.");

    console.log("==================================================================");
    console.log("ALL PHASE 3.1 BOOKING IDEMPOTENCY TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    setDatabaseInstanceForTests(null);
  }
}

runBookingIdempotencySuite().catch((err) => {
  console.error("Booking idempotency test suite failed:", err);
  process.exit(1);
});
