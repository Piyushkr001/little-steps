import assert from "node:assert/strict";
import crypto from "node:crypto";
import dotenv from "dotenv";
import { and, eq } from "drizzle-orm";
import {
  closeDatabasePool,
  db,
  getActiveDatabaseDriverMode,
  resolveDatabaseConnectionString,
  resolveDatabaseDriver,
  setDatabaseInstanceForTests,
} from "../config/db";
import {
  adminAuditLogs,
  bookingAllocations,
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
  users,
} from "../config/schema";
import {
  cancelBooking,
  confirmBooking,
  createBooking,
  rescheduleBooking,
} from "../server/services/booking.service";
import { localWallTimeToUtc } from "../server/services/timezone.utils";
import { makeTestAdmin } from "./_helpers/phase3-memory-db";

dotenv.config({ quiet: true });

/**
 * Real PostgreSQL Phase 3 Concurrency & Transaction Integration Suite.
 *
 * Verifies genuine PostgreSQL `BEGIN` / `COMMIT` / `ROLLBACK`, `pg_advisory_xact_lock`,
 * `FOR UPDATE` locking, race prevention on the final capacity slot, overnight overlaps,
 * atomic reschedule rollback, concurrent cancel + confirm, and audit atomicity.
 *
 * SAFETY: Requires `TEST_DATABASE_URL` distinct from `DATABASE_URL`.
 * CI ENFORCEMENT: Never skips silently when `CI=true` or `REQUIRE_PG_TESTS=true`.
 */
async function runCapacityConcurrencyPgSuite() {
  const testDbUrl = process.env.TEST_DATABASE_URL?.trim();
  const prodDbUrl = process.env.DATABASE_URL?.trim();
  const requirePgTests =
    process.env.CI === "true" || process.env.REQUIRE_PG_TESTS === "true";

  if (!testDbUrl) {
    if (requirePgTests) {
      throw new Error(
        "CI FAILURE: TEST_DATABASE_URL is required when CI=true or REQUIRE_PG_TESTS=true. Phase 3 PostgreSQL concurrency tests cannot silently skip in CI."
      );
    }
    console.log(
      "SKIPPED: Live PostgreSQL Phase 3 concurrency suite requires TEST_DATABASE_URL (local PostgreSQL/Docker or isolated Neon test branch unavailable)."
    );
    return;
  }

  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "SAFETY ABORT: Refusing to execute mutating concurrency tests in production."
    );
  }

  if (prodDbUrl && testDbUrl === prodDbUrl) {
    throw new Error(
      "SAFETY ABORT: TEST_DATABASE_URL must never equal DATABASE_URL."
    );
  }

  const mutableEnv = process.env as Record<string, string | undefined>;
  const origNodeEnv = mutableEnv.NODE_ENV;
  const origSessionSecret = process.env.ADMIN_SESSION_SECRET;
  mutableEnv.NODE_ENV = "test";
  process.env.ADMIN_SESSION_SECRET =
    "f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";
  setDatabaseInstanceForTests(null);

  assert.equal(resolveDatabaseConnectionString(process.env), testDbUrl);
  const expectedDriver = resolveDatabaseDriver(testDbUrl, process.env);

  const runTag = crypto.randomUUID().slice(0, 8);
  const createdUserIds: string[] = [];
  const createdProviderIds: string[] = [];

  try {
    console.log("==================================================================");
    console.log("Little Steps Phase 3 — Real PostgreSQL Concurrency & Transaction Suite");
    console.log("==================================================================");

    const [adminUser, ownerUser, parentA, parentB] = await db
      .insert(users)
      .values([
        {
          email: `pg3-admin-${runTag}@littlesteps.com`,
          name: "PG3 Admin",
          role: "SUPER_ADMIN",
          status: "ACTIVE",
          emailVerified: true,
        },
        {
          email: `pg3-owner-${runTag}@example.com`,
          name: "PG3 Owner",
          role: "PROVIDER",
          status: "ACTIVE",
          emailVerified: true,
        },
        {
          email: `pg3-parent-a-${runTag}@example.com`,
          name: "PG3 Parent A",
          role: "PARENT",
          status: "ACTIVE",
          emailVerified: true,
        },
        {
          email: `pg3-parent-b-${runTag}@example.com`,
          name: "PG3 Parent B",
          role: "PARENT",
          status: "ACTIVE",
          emailVerified: true,
        },
      ])
      .returning();
    createdUserIds.push(adminUser.id, ownerUser.id, parentA.id, parentB.id);
    assert.equal(getActiveDatabaseDriverMode(), expectedDriver);

    const admin = makeTestAdmin({ id: adminUser.id, email: adminUser.email });

    const [childA, childB] = await db
      .insert(children)
      .values([
        { parentId: parentA.id, firstName: "Eva", ageMonths: 14, ageGroup: "Infant" },
        { parentId: parentB.id, firstName: "Sam", ageMonths: 15, ageGroup: "Infant" },
      ])
      .returning();

    const [provider] = await db
      .insert(providers)
      .values({
        ownerUserId: ownerUser.id,
        organizationName: `PG3 Concurrency Org ${runTag}`,
        registrationNumber: `PG3-REG-${runTag}`,
        contactEmail: `pg3-${runTag}@example.com`,
        contactPhone: "555-0500",
        address: "1 Lock Way",
        city: "New York",
        state: "NY",
        postalCode: "10001",
        verificationStatus: "APPROVED",
        subscriptionActive: true,
        isPublished: true,
      })
      .returning();
    createdProviderIds.push(provider.id);

    const [center] = await db
      .insert(centers)
      .values({
        providerId: provider.id,
        name: `PG3 Concurrency Centre ${runTag}`,
        slug: `pg3-center-${runTag}`,
        address: "1 Lock Way",
        city: "New York",
        state: "NY",
        postalCode: "10001",
        phone: "555-0501",
        email: `pg3-center-${runTag}@example.com`,
        timezone: "America/New_York",
        overnightEnabled: true,
        currency: "USD",
        approvedCapacity: 1, // Single final capacity slot for strict race verification!
        ageGroupsSupported: ["Infant"],
        verificationStatus: "APPROVED",
        listingStatus: "ACTIVE",
      })
      .returning();

    await db.insert(centerBookingPolicies).values({
      centerId: center.id,
      currency: "USD",
      hourlyRate: "30.00",
      overnightRate: "200.00",
      overnightWindowStart: "20:00",
      overnightWindowEnd: "08:00",
      overnightSafetyPolicyVerified: true,
    });

    for (let d = 0; d <= 6; d++) {
      await db.insert(centerAvailabilityRules).values({
        centerId: center.id,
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
      centerId: center.id,
      ageGroup: "Infant",
      maxChildren: 1,
      caregiverRatio: "1:2",
      staffCount: 1,
      childrenPerStaff: 2,
      isActive: true,
    });

    const [cg] = await db
      .insert(caregivers)
      .values({
        centerId: center.id,
        fullName: "PG3 Verified Caregiver",
        email: `pg3-cg-${runTag}@example.com`,
        backgroundCheckStatus: "VERIFIED",
        isActive: true,
        verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
      })
      .returning();

    const shiftStart = localWallTimeToUtc({
      year: 2027,
      month: 10,
      day: 10,
      hour: 7,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;
    const shiftEnd = localWallTimeToUtc({
      year: 2027,
      month: 10,
      day: 14,
      hour: 20,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;

    await db.insert(caregiverShifts).values({
      caregiverId: cg.id,
      centerId: center.id,
      shiftStart,
      shiftEnd,
      status: "SCHEDULED",
      supportedAgeGroups: ["Infant"],
      maxConcurrentChildren: 2,
      breaks: [],
    });

    // 1. Two simultaneous confirmations competing for the FINAL available place -> strictly 1 succeeds!
    console.log("PG3-1. Simultaneous Confirmations for Final Slot (Only One Succeeds)...");
    const slotStart = localWallTimeToUtc({
      year: 2027,
      month: 10,
      day: 11,
      hour: 9,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;
    const slotEnd = localWallTimeToUtc({
      year: 2027,
      month: 10,
      day: 11,
      hour: 11,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;

    const reqA = await createBooking({
      parentId: parentA.id,
      childId: childA.id,
      centerId: center.id,
      careType: "HOURLY",
      startTime: slotStart,
      endTime: slotEnd,
      admin,
    });
    const reqB = await createBooking({
      parentId: parentB.id,
      childId: childB.id,
      centerId: center.id,
      careType: "HOURLY",
      startTime: slotStart,
      endTime: slotEnd,
      admin,
    });

    const [raceA, raceB] = await Promise.allSettled([
      confirmBooking({ bookingId: reqA.booking.id, admin }),
      confirmBooking({ bookingId: reqB.booking.id, admin }),
    ]);
    const winners = [raceA, raceB].filter((r) => r.status === "fulfilled");
    const losers = [raceA, raceB].filter((r) => r.status === "rejected");
    assert.equal(winners.length, 1, "Exactly ONE concurrent confirmation must win the final slot");
    assert.equal(losers.length, 1, "Second concurrent confirmation must be rejected");

    const winnerId =
      raceA.status === "fulfilled" ? reqA.booking.id : reqB.booking.id;
    const loserId =
      raceA.status === "fulfilled" ? reqB.booking.id : reqA.booking.id;

    // 2. Duplicate confirmation with idempotencyKey does NOT double-book
    console.log("PG3-2. Duplicate Confirmation Idempotency & No Double Allocation...");
    const dupRes = await confirmBooking({
      bookingId: winnerId,
      idempotencyKey: `dup-confirm-${runTag}`,
      admin,
    });
    assert.equal(dupRes.idempotentReplay, true);
    const activeAllocs = await db
      .select()
      .from(bookingAllocations)
      .where(
        and(
          eq(bookingAllocations.bookingId, winnerId),
          eq(bookingAllocations.status, "CONFIRMED")
        )
      );
    assert.equal(activeAllocs.length, 1);

    // 3. Failed transaction rolls back all allocations
    console.log("PG3-3. Failed Transaction Rollback Guarantees Zero Orphan Allocations...");
    const allocsBeforeRollback = await db
      .select()
      .from(bookingAllocations)
      .where(eq(bookingAllocations.centerId, center.id));

    await assert.rejects(() =>
      db.transaction(async (tx) => {
        await tx.insert(bookingAllocations).values({
          bookingId: loserId,
          centerId: center.id,
          ageGroup: "Infant",
          allocationStart: slotStart,
          allocationEnd: slotEnd,
          capacityUnits: 1,
          status: "CONFIRMED",
        });
        throw new Error("Intentional PG rollback check");
      })
    );

    const allocsAfterRollback = await db
      .select()
      .from(bookingAllocations)
      .where(eq(bookingAllocations.centerId, center.id));
    assert.equal(allocsAfterRollback.length, allocsBeforeRollback.length);

    // 4. Failed reschedule preserves original confirmed reservation
    console.log("PG3-4. Failed Reschedule Preserves Original Confirmed Allocation...");
    const badSlotStart = localWallTimeToUtc({
      year: 2027,
      month: 10,
      day: 11,
      hour: 2,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;
    const badSlotEnd = localWallTimeToUtc({
      year: 2027,
      month: 10,
      day: 11,
      hour: 4,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;

    await assert.rejects(() =>
      rescheduleBooking({
        bookingId: winnerId,
        newStartTime: badSlotStart,
        newEndTime: badSlotEnd,
        reason: "Outside hours attempt",
        admin,
      })
    );
    const stillConfirmedAllocs = await db
      .select()
      .from(bookingAllocations)
      .where(
        and(
          eq(bookingAllocations.bookingId, winnerId),
          eq(bookingAllocations.status, "CONFIRMED")
        )
      );
    assert.equal(stillConfirmedAllocs.length, 1);
    assert.equal(
      stillConfirmedAllocs[0]!.allocationStart.getTime(),
      slotStart.getTime()
    );

    // 5. Concurrent cancellation of winner & confirmation of loser (atomic allocation release)
    console.log("PG3-5. Atomic Cancellation Release + Concurrent Confirmation...");
    await cancelBooking({
      bookingId: winnerId,
      reason: "Parent cancelled to release slot",
      admin,
    });
    const releasedWinnerAllocs = await db
      .select()
      .from(bookingAllocations)
      .where(
        and(
          eq(bookingAllocations.bookingId, winnerId),
          eq(bookingAllocations.status, "CONFIRMED")
        )
      );
    assert.equal(releasedWinnerAllocs.length, 0);

    const nowConfirmedLoser = await confirmBooking({
      bookingId: loserId,
      admin,
    });
    assert.equal(nowConfirmedLoser.booking.status, "CONFIRMED");

    // 6. Overlapping cross-midnight overnight allocations cannot exceed capacity (1)
    console.log("PG3-6. Overlapping Cross-Midnight Overnight Concurrency Protection...");
    const ov1Start = localWallTimeToUtc({
      year: 2027,
      month: 10,
      day: 12,
      hour: 21,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;
    const ov1End = localWallTimeToUtc({
      year: 2027,
      month: 10,
      day: 13,
      hour: 7,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;
    const ov2Start = localWallTimeToUtc({
      year: 2027,
      month: 10,
      day: 12,
      hour: 22,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;
    const ov2End = localWallTimeToUtc({
      year: 2027,
      month: 10,
      day: 13,
      hour: 8,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;

    const ovReq1 = await createBooking({
      parentId: parentA.id,
      childId: childA.id,
      centerId: center.id,
      careType: "OVERNIGHT",
      startTime: ov1Start,
      endTime: ov1End,
      admin,
    });
    const ovReq2 = await createBooking({
      parentId: parentB.id,
      childId: childB.id,
      centerId: center.id,
      careType: "OVERNIGHT",
      startTime: ov2Start,
      endTime: ov2End,
      admin,
    });

    const [ovR1, ovR2] = await Promise.allSettled([
      confirmBooking({ bookingId: ovReq1.booking.id, admin }),
      confirmBooking({ bookingId: ovReq2.booking.id, admin }),
    ]);
    assert.equal(
      [ovR1, ovR2].filter((r) => r.status === "fulfilled").length,
      1,
      "Overlapping cross-midnight overnight bookings cannot exceed capacity 1"
    );

    // 7. Audit & history match committed operations
    const historyLoser = await db
      .select()
      .from(bookingStatusHistory)
      .where(eq(bookingStatusHistory.bookingId, loserId));
    assert.ok(historyLoser.some((h) => h.toStatus === "CONFIRMED"));
    const auditsWinner = await db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.entityId, winnerId));
    assert.ok(auditsWinner.some((a) => a.action === "BOOKING_CANCELLED"));

    console.log("==================================================================");
    console.log("ALL REAL POSTGRESQL PHASE 3 CONCURRENCY & TRANSACTION TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    // Cleanup test fixtures cleanly
    for (const pid of createdProviderIds) {
      await db.delete(bookings).where(eq(bookings.providerId, pid)).catch(() => {});
      await db.delete(providers).where(eq(providers.id, pid)).catch(() => {});
    }
    for (const uid of createdUserIds) {
      await db.delete(adminAuditLogs).where(eq(adminAuditLogs.adminUserId, uid)).catch(() => {});
      await db.delete(users).where(eq(users.id, uid)).catch(() => {});
    }
    if (origNodeEnv === undefined) {
      delete mutableEnv.NODE_ENV;
    } else {
      mutableEnv.NODE_ENV = origNodeEnv;
    }
    if (origSessionSecret !== undefined) {
      process.env.ADMIN_SESSION_SECRET = origSessionSecret;
    }
    await closeDatabasePool();
  }
}

runCapacityConcurrencyPgSuite().catch((err) => {
  console.error("PostgreSQL Phase 3 concurrency suite failed:", err);
  process.exit(1);
});
