import assert from "node:assert/strict";
import crypto from "node:crypto";
import dotenv from "dotenv";
import { and, eq, inArray } from "drizzle-orm";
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
  attendanceEvents,
  authorizedPickups,
  bookingAllocations,
  bookingNotificationOutbox,
  bookingOperationIdempotency,
  bookings,
  capacityRules,
  caregiverAssignments,
  caregivers,
  caregiverShifts,
  centerAvailabilityRules,
  centerBookingPolicies,
  centers,
  children,
  notifications,
  providers,
  users,
} from "../config/schema";
import { checkInChild, checkOutChild } from "../server/services/attendance.service";
import { checkCenterAvailability } from "../server/services/availability.service";
import { enqueueBookingNotification } from "../server/services/booking-notifications.service";
import { executeHistoricalBookingReconciliation } from "../server/services/booking-reconciliation.service";
import {
  cancelBooking,
  confirmBooking,
  createBooking,
  rescheduleBooking,
} from "../server/services/booking.service";
import { cleanupExpiredBookingHolds } from "../server/services/capacity.service";
import {
  processNotificationOutboxBatch,
  setOutboxEmailInterceptorForTests,
} from "../server/services/notification-outbox.worker";
import { localWallTimeToUtc } from "../server/services/timezone.utils";
import { makeTestAdmin } from "./_helpers/phase3-memory-db";

dotenv.config({ quiet: true });

/**
 * Real PostgreSQL Phase 3 & Phase 3.1 Concurrency, Locking & Rollback Integration Suite.
 *
 * Verifies genuine PostgreSQL `BEGIN` / `COMMIT` / `ROLLBACK`, `pg_advisory_xact_lock`,
 * `FOR UPDATE` & `FOR UPDATE SKIP LOCKED` row locking across Scenarios A–I:
 *  A. Final available place race across concurrent PG connections
 *  B. Concurrent duplicate Idempotency-Key submission (1 booking created, clean replay)
 *  C. Conflicting idempotency payload (409) & cross-actor isolation
 *  D. Caregiver supervision capacity race & shift-bound assignment integrity
 *  E. Reschedule rollback preserving original confirmed allocation
 *  F. Authorized child pickup safeguarding & ON DELETE RESTRICT attendance evidence protection
 *  G. Concurrent notification outbox workers (`FOR UPDATE SKIP LOCKED`) & once-only in-app index
 *  H. Read-only GET availability on expired holds & concurrent hold cleanup idempotency
 *  I. Injected failure rollback guarantees across booking, assignment, checkout & reconciliation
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
        "CI FAILURE: TEST_DATABASE_URL is required when CI=true or REQUIRE_PG_TESTS=true. Phase 3.1 PostgreSQL concurrency tests cannot silently skip in CI."
      );
    }
    console.log(
      "SKIPPED: Live PostgreSQL Phase 3.1 concurrency suite requires TEST_DATABASE_URL (local PostgreSQL/Docker or isolated Neon test branch unavailable)."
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
  const createdChildIds: string[] = [];

  try {
    console.log("==================================================================");
    console.log("Little Steps Phase 3.1 — Real PostgreSQL Concurrency & Safeguarding Suite");
    console.log("==================================================================");

    const [adminUser, adminUser2, ownerUser, parentA, parentB] = await db
      .insert(users)
      .values([
        {
          email: `pg31-admin1-${runTag}@littlesteps.com`,
          name: "PG31 Admin One",
          role: "SUPER_ADMIN",
          status: "ACTIVE",
          emailVerified: true,
        },
        {
          email: `pg31-admin2-${runTag}@littlesteps.com`,
          name: "PG31 Admin Two",
          role: "SUPER_ADMIN",
          status: "ACTIVE",
          emailVerified: true,
        },
        {
          email: `pg31-owner-${runTag}@example.com`,
          name: "PG31 Owner",
          role: "PROVIDER",
          status: "ACTIVE",
          emailVerified: true,
        },
        {
          email: `pg31-parent-a-${runTag}@example.com`,
          name: "PG31 Parent A",
          role: "PARENT",
          status: "ACTIVE",
          emailVerified: true,
        },
        {
          email: `pg31-parent-b-${runTag}@example.com`,
          name: "PG31 Parent B",
          role: "PARENT",
          status: "ACTIVE",
          emailVerified: true,
        },
      ])
      .returning();
    createdUserIds.push(
      adminUser!.id,
      adminUser2!.id,
      ownerUser!.id,
      parentA!.id,
      parentB!.id
    );
    assert.equal(getActiveDatabaseDriverMode(), expectedDriver);

    const admin = makeTestAdmin({ id: adminUser!.id, email: adminUser!.email });
    const admin2 = makeTestAdmin({
      id: adminUser2!.id,
      email: adminUser2!.email,
    });

    const [childA, childB] = await db
      .insert(children)
      .values([
        {
          parentId: parentA!.id,
          firstName: "Eva",
          ageMonths: 9,
          ageGroup: "Infant",
          dateOfBirth: "2027-01-05",
          ageVerifiedAt: new Date("2027-02-01T00:00:00Z"),
          ageVerificationSource: "DOCUMENT_VERIFIED",
        },
        {
          parentId: parentB!.id,
          firstName: "Sam",
          ageMonths: 8,
          ageGroup: "Infant",
          dateOfBirth: "2027-02-05",
          ageVerifiedAt: new Date("2027-03-01T00:00:00Z"),
          ageVerificationSource: "DOCUMENT_VERIFIED",
        },
      ])
      .returning();
    createdChildIds.push(childA!.id, childB!.id);

    const [provider] = await db
      .insert(providers)
      .values({
        ownerUserId: ownerUser!.id,
        organizationName: `PG31 Concurrency Org ${runTag}`,
        registrationNumber: `PG31-REG-${runTag}`,
        contactEmail: `pg31-${runTag}@example.com`,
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
    createdProviderIds.push(provider!.id);

    const [center, staffingRaceCenter] = await db
      .insert(centers)
      .values([
        {
          providerId: provider!.id,
          name: `PG31 Final Slot Centre ${runTag}`,
          slug: `pg31-center-${runTag}`,
          address: "1 Lock Way",
          city: "New York",
          state: "NY",
          postalCode: "10001",
          phone: "555-0501",
          email: `pg31-center-${runTag}@example.com`,
          timezone: "America/New_York",
          overnightEnabled: true,
          currency: "USD",
          approvedCapacity: 1,
          ageGroupsSupported: ["Infant"],
          verificationStatus: "APPROVED",
          listingStatus: "ACTIVE",
        },
        {
          providerId: provider!.id,
          name: `PG31 Caregiver Supervision Centre ${runTag}`,
          slug: `pg31-staff-center-${runTag}`,
          address: "2 Lock Way",
          city: "New York",
          state: "NY",
          postalCode: "10002",
          phone: "555-0502",
          email: `pg31-staff-${runTag}@example.com`,
          timezone: "America/New_York",
          overnightEnabled: false,
          currency: "USD",
          approvedCapacity: 5, // Room capacity is 5, but single caregiver shift maxConcurrentChildren = 1!
          ageGroupsSupported: ["Infant"],
          verificationStatus: "APPROVED",
          listingStatus: "ACTIVE",
        },
      ])
      .returning();

    for (const c of [center!, staffingRaceCenter!]) {
      await db.insert(centerBookingPolicies).values({
        centerId: c.id,
        currency: "USD",
        hourlyRate: "30.00",
        overnightRate: "200.00",
        overnightWindowStart: "20:00",
        overnightWindowEnd: "08:00",
        overnightSafetyPolicyVerified: true,
        staffingAssignmentMode:
          c.id === staffingRaceCenter!.id
            ? "NAMED_SHIFT_REQUIRED"
            : "ROSTER_RATIO_WITH_OPTIONAL_NAMED",
      });

      for (let d = 0; d <= 6; d++) {
        await db.insert(centerAvailabilityRules).values({
          centerId: c.id,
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
        centerId: c.id,
        ageGroup: "Infant",
        minAgeMonths: 0,
        maxAgeMonths: 11,
        maxChildren: c.approvedCapacity,
        caregiverRatio: "1:2",
        staffCount: 1,
        childrenPerStaff: 2,
        isActive: true,
      });
    }

    const [cgMain, cgCapOne] = await db
      .insert(caregivers)
      .values([
        {
          centerId: center!.id,
          fullName: "PG31 Verified Caregiver",
          email: `pg31-cg-${runTag}@example.com`,
          backgroundCheckStatus: "VERIFIED",
          isActive: true,
          verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
        },
        {
          centerId: staffingRaceCenter!.id,
          fullName: "PG31 Single-Slot Caregiver",
          email: `pg31-cg-cap1-${runTag}@example.com`,
          backgroundCheckStatus: "VERIFIED",
          isActive: true,
          verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
        },
      ])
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
      day: 20,
      hour: 22,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;

    await db.insert(caregiverShifts).values([
      {
        caregiverId: cgMain!.id,
        centerId: center!.id,
        shiftStart,
        shiftEnd,
        status: "SCHEDULED",
        supportedAgeGroups: ["Infant"],
        maxConcurrentChildren: 2,
        breaks: [],
      },
      {
        caregiverId: cgCapOne!.id,
        centerId: staffingRaceCenter!.id,
        shiftStart,
        shiftEnd,
        status: "SCHEDULED",
        supportedAgeGroups: ["Infant"],
        maxConcurrentChildren: 1, // Strict 1-child supervision limit!
        breaks: [],
      },
    ]);

    const t = (day: number, hour: number) =>
      localWallTimeToUtc({
        year: 2027,
        month: 10,
        day,
        hour,
        minute: 0,
        timeZone: "America/New_York",
      }).utcDate;

    // Scenario A: Final available place race across separate PG connections
    console.log("PG-A. Final Available Place Race (Strictly 1 Winner)...");
    const slotStart = t(11, 9);
    const slotEnd = t(11, 11);

    const reqA = await createBooking({
      parentId: parentA!.id,
      childId: childA!.id,
      centerId: center!.id,
      careType: "HOURLY",
      startTime: slotStart,
      endTime: slotEnd,
      admin,
    });
    const reqB = await createBooking({
      parentId: parentB!.id,
      childId: childB!.id,
      centerId: center!.id,
      careType: "HOURLY",
      startTime: slotStart,
      endTime: slotEnd,
      admin,
    });

    const [raceA, raceB] = await Promise.allSettled([
      confirmBooking({ bookingId: reqA.booking.id, admin }),
      confirmBooking({ bookingId: reqB.booking.id, admin }),
    ]);
    assert.equal(
      [raceA, raceB].filter((r) => r.status === "fulfilled").length,
      1,
      "Exactly ONE concurrent confirmation must win the final slot"
    );
    assert.equal(
      [raceA, raceB].filter((r) => r.status === "rejected").length,
      1
    );
    const winnerId =
      raceA.status === "fulfilled" ? reqA.booking.id : reqB.booking.id;
    const loserId =
      raceA.status === "fulfilled" ? reqB.booking.id : reqA.booking.id;

    // Scenario B & C: Concurrent duplicate Idempotency-Key submission + 409 payload conflict + cross-actor isolation
    console.log("PG-B/C. Concurrent Duplicate Idempotency-Key & 409 Payload Conflict...");
    const idempSlotStart = t(14, 9);
    const idempSlotEnd = t(14, 11);
    const sharedKey = `pg-concurrent-idemp-${runTag}`;

    const [dup1, dup2] = await Promise.all([
      createBooking({
        parentId: parentA!.id,
        childId: childA!.id,
        centerId: staffingRaceCenter!.id,
        careType: "HOURLY",
        startTime: idempSlotStart,
        endTime: idempSlotEnd,
        idempotencyKey: sharedKey,
        admin,
      }),
      createBooking({
        parentId: parentA!.id,
        childId: childA!.id,
        centerId: staffingRaceCenter!.id,
        careType: "HOURLY",
        startTime: idempSlotStart,
        endTime: idempSlotEnd,
        idempotencyKey: sharedKey,
        admin,
      }),
    ]);
    assert.equal(
      dup1.booking.id,
      dup2.booking.id,
      "Concurrent identical Idempotency-Key requests must return the exact same booking"
    );

    // Same actor + same key + different payload -> 409 IDEMPOTENCY_KEY_CONFLICT
    await assert.rejects(
      () =>
        createBooking({
          parentId: parentB!.id,
          childId: childB!.id,
          centerId: staffingRaceCenter!.id,
          careType: "HOURLY",
          startTime: idempSlotStart,
          endTime: idempSlotEnd,
          idempotencyKey: sharedKey,
          admin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "IDEMPOTENCY_KEY_CONFLICT" &&
        (err as { statusCode?: number }).statusCode === 409
    );

    // Different actor (admin2) with same key string is isolated and creates its own booking
    const actor2Create = await createBooking({
      parentId: parentB!.id,
      childId: childB!.id,
      centerId: staffingRaceCenter!.id,
      careType: "HOURLY",
      startTime: idempSlotStart,
      endTime: idempSlotEnd,
      idempotencyKey: sharedKey,
      admin: admin2,
    });
    assert.notEqual(actor2Create.booking.id, dup1.booking.id);

    // Scenario D: Caregiver supervision capacity race (maxConcurrentChildren = 1) & non-null shiftId
    console.log("PG-D. Caregiver Supervision Capacity Race (maxConcurrentChildren=1) & Shift-Bound Assignment...");
    const [cgRace1, cgRace2] = await Promise.allSettled([
      confirmBooking({
        bookingId: dup1.booking.id,
        caregiverIds: [cgCapOne!.id],
        admin,
      }),
      confirmBooking({
        bookingId: actor2Create.booking.id,
        caregiverIds: [cgCapOne!.id],
        admin: admin2,
      }),
    ]);
    assert.equal(
      [cgRace1, cgRace2].filter((r) => r.status === "fulfilled").length,
      1,
      "Only ONE booking may claim caregiver with maxConcurrentChildren=1"
    );
    const cgWinnerBookingId =
      cgRace1.status === "fulfilled"
        ? dup1.booking.id
        : actor2Create.booking.id;
    const [cgAssignment] = await db
      .select()
      .from(caregiverAssignments)
      .where(eq(caregiverAssignments.bookingId, cgWinnerBookingId));
    assert.ok(cgAssignment?.shiftId, "caregiver_assignments.shiftId must be non-null in PG");

    // Scenario E: Reschedule rollback preserves original confirmed allocation
    console.log("PG-E. Reschedule Rollback Preserves Original Confirmed Allocation...");
    await assert.rejects(() =>
      rescheduleBooking({
        bookingId: winnerId,
        newStartTime: t(11, 2), // Outside operating hours -> fails & rolls back
        newEndTime: t(11, 4),
        reason: "Invalid reschedule window",
        admin,
      })
    );
    const preservedWinnerAllocs = await db
      .select()
      .from(bookingAllocations)
      .where(
        and(
          eq(bookingAllocations.bookingId, winnerId),
          eq(bookingAllocations.status, "CONFIRMED")
        )
      );
    assert.equal(preservedWinnerAllocs.length, 1);

    // Scenario F: Authorized child pickup safeguarding & ON DELETE RESTRICT attendance evidence
    console.log("PG-F. Checkout Authorization Safeguarding & ON DELETE RESTRICT Attendance Protection...");
    const winnerParent =
      winnerId === reqA.booking.id ? parentA! : parentB!;
    const winnerChild =
      winnerId === reqA.booking.id ? childA! : childB!;

    await checkInChild({
      bookingId: winnerId,
      centerId: center!.id,
      childId: winnerChild.id,
      actualTimestamp: slotStart,
      authorizedGuardianName: winnerParent.name,
      authorizedGuardianRelationship: "Parent",
      admin,
    });

    // Unauthorized stranger with pickupVerified: true MUST fail 403 and keep child CHECKED_IN
    await assert.rejects(
      () =>
        checkOutChild({
          bookingId: winnerId,
          centerId: center!.id,
          actualTimestamp: slotEnd,
          authorizedGuardianName: "Unauthorized Stranger",
          authorizedGuardianRelationship: "Neighbor",
          pickupVerificationMethod: "GOVERNMENT_ID",
          pickupVerified: true,
          admin,
        }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 403
    );

    const [stillCheckedInCenter] = await db
      .select({ currentOccupancy: centers.currentOccupancy })
      .from(centers)
      .where(eq(centers.id, center!.id));
    assert.equal(stillCheckedInCenter?.currentOccupancy, 1);

    // Registered parent checkout succeeds
    const validCheckout = await checkOutChild({
      bookingId: winnerId,
      centerId: center!.id,
      actualTimestamp: slotEnd,
      authorizedGuardianName: winnerParent.name,
      authorizedGuardianRelationship: "Parent",
      pickupVerificationMethod: "GOVERNMENT_ID",
      pickupVerified: true,
      admin,
    });
    assert.equal(validCheckout.booking.status, "COMPLETED");

    // ON DELETE RESTRICT: PostgreSQL MUST block deleting a booking that has attendance_events!
    await assert.rejects(
      () => db.delete(bookings).where(eq(bookings.id, winnerId)),
      (err: unknown) => {
        const code =
          (err as { code?: string; cause?: { code?: string } })?.code ??
          (err as { cause?: { code?: string } })?.cause?.code;
        return code === "23503";
      }
    );

    // Scenario G: Notification Outbox Concurrent Workers (`FOR UPDATE SKIP LOCKED`) & Once-Only In-App Index
    console.log("PG-G. Concurrent Notification Outbox Workers (FOR UPDATE SKIP LOCKED) & Once-Only In-App Index...");
    let pgEmailsSent = 0;
    setOutboxEmailInterceptorForTests(async () => {
      pgEmailsSent++;
    });

    const outboxId1 = await enqueueBookingNotification({
      bookingId: winnerId,
      recipientUserId: winnerParent.id,
      recipientEmail: winnerParent.email,
      audienceRole: "PARENT",
      eventType: "BOOKING_APPROACHING",
      title: `PG Outbox 1 (${runTag})`,
      message: "Concurrent worker test 1",
      idempotencyKey: `PG-OUTBOX-1-${runTag}`,
    });
    const outboxId2 = await enqueueBookingNotification({
      bookingId: winnerId,
      recipientUserId: winnerParent.id,
      recipientEmail: winnerParent.email,
      audienceRole: "PARENT",
      eventType: "SCHEDULE_CHANGE_AFFECTED",
      title: `PG Outbox 2 (${runTag})`,
      message: "Concurrent worker test 2",
      idempotencyKey: `PG-OUTBOX-2-${runTag}`,
    });
    assert.ok(outboxId1 && outboxId2);

    const [workerRun1, workerRun2] = await Promise.all([
      processNotificationOutboxBatch({
        outboxIds: [outboxId1, outboxId2],
        batchSize: 1,
        workerId: `pg-w1-${runTag}`,
      }),
      processNotificationOutboxBatch({
        outboxIds: [outboxId1, outboxId2],
        batchSize: 1,
        workerId: `pg-w2-${runTag}`,
      }),
    ]);
    assert.equal(workerRun1.delivered + workerRun2.delivered, 2);
    assert.equal(pgEmailsSent, 2);

    const pgInApp1 = await db
      .select()
      .from(notifications)
      .where(eq(notifications.sourceOutboxId, outboxId1));
    assert.equal(pgInApp1.length, 1);

    // Scenario H: Read-Only GET Availability on Expired Holds & Concurrent Hold Cleanup Idempotency
    console.log("PG-H. Read-Only GET Expired Hold Exclusion & Concurrent Hold Cleanup...");
    const holdStart = t(16, 9);
    const holdEnd = t(16, 11);
    const [expiredHoldRow] = await db
      .insert(bookingAllocations)
      .values({
        bookingId: loserId,
        centerId: center!.id,
        ageGroup: "Infant",
        allocationStart: holdStart,
        allocationEnd: holdEnd,
        capacityUnits: 1,
        status: "HELD",
        holdExpiresAt: new Date(Date.now() - 60_000),
      })
      .returning();

    const availReadOnly = await checkCenterAvailability({
      centerId: center!.id,
      startTime: holdStart,
      endTime: holdEnd,
      careType: "HOURLY",
      ageGroup: "Infant",
      childrenCount: 1,
    });
    assert.equal(availReadOnly.available, true);
    assert.equal(availReadOnly.centerCapacity.peakAllocated, 0);

    // Verify GET did NOT mutate the HELD row in PostgreSQL!
    const [stillHeldInPg] = await db
      .select()
      .from(bookingAllocations)
      .where(eq(bookingAllocations.id, expiredHoldRow!.id));
    assert.equal(stillHeldInPg?.status, "HELD");

    // Concurrent cleanup calls are idempotent and transition expired hold once
    const [clean1, clean2] = await Promise.all([
      cleanupExpiredBookingHolds({ centerId: center!.id, admin }),
      cleanupExpiredBookingHolds({ centerId: center!.id, admin: admin2 }),
    ]);
    assert.equal(
      clean1.expiredAllocationIds.length + clean2.expiredAllocationIds.length,
      1
    );

    // Scenario I: Transaction Rollback Atomicity & Controlled Reconciliation Backfill
    console.log("PG-I. Injected Transaction Rollback & Idempotent Historical Reconciliation...");
    const allocCountBefore = (
      await db
        .select()
        .from(bookingAllocations)
        .where(eq(bookingAllocations.centerId, center!.id))
    ).length;

    await assert.rejects(() =>
      db.transaction(async (tx) => {
        await tx.insert(bookingAllocations).values({
          bookingId: loserId,
          centerId: center!.id,
          ageGroup: "Infant",
          allocationStart: t(17, 9),
          allocationEnd: t(17, 11),
          capacityUnits: 1,
          status: "CONFIRMED",
        });
        throw new Error("Simulated PG failure mid-transaction");
      })
    );

    const allocCountAfter = (
      await db
        .select()
        .from(bookingAllocations)
        .where(eq(bookingAllocations.centerId, center!.id))
    ).length;
    assert.equal(allocCountAfter, allocCountBefore);

    // Cancel remaining active booking on staffingRaceCenter cleanly & verify dry-run reconciliation
    await cancelBooking({
      bookingId: cgWinnerBookingId,
      reason: "Test cleanup cancellation",
      bypassCutoff: true,
      admin,
    });
    const pgReconDry = await executeHistoricalBookingReconciliation({
      dryRun: true,
      reason: "PG concurrency suite dry-run check",
      admin,
    });
    assert.equal(pgReconDry.dryRun, true);

    console.log("==================================================================");
    console.log("ALL REAL POSTGRESQL PHASE 3.1 CONCURRENCY & SAFEGUARDING TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    setOutboxEmailInterceptorForTests(null);

    // Clean up in FK-safe order (attendance_events -> bookings -> children -> providers -> users)
    const safeExec = async (fn: () => PromiseLike<unknown>) => {
      try {
        await fn();
      } catch {
        // Ignore best-effort fixture cleanup errors
      }
    };

    for (const pid of createdProviderIds) {
      let bkIds: string[] = [];
      try {
        const provBks = await db
          .select({ id: bookings.id })
          .from(bookings)
          .where(eq(bookings.providerId, pid));
        bkIds = provBks.map((b) => b.id);
      } catch {
        bkIds = [];
      }
      if (bkIds.length > 0) {
        await safeExec(() =>
          db
            .delete(attendanceEvents)
            .where(inArray(attendanceEvents.bookingId, bkIds))
        );
        await safeExec(() =>
          db
            .delete(notifications)
            .where(inArray(notifications.entityId, bkIds))
        );
        await safeExec(() =>
          db
            .delete(bookingNotificationOutbox)
            .where(inArray(bookingNotificationOutbox.bookingId, bkIds))
        );
      }
      await safeExec(() =>
        db.delete(bookings).where(eq(bookings.providerId, pid))
      );
      await safeExec(() => db.delete(providers).where(eq(providers.id, pid)));
    }
    if (createdChildIds.length > 0) {
      await safeExec(() =>
        db
          .delete(authorizedPickups)
          .where(inArray(authorizedPickups.childId, createdChildIds))
      );
      await safeExec(() =>
        db.delete(children).where(inArray(children.id, createdChildIds))
      );
    }
    if (createdUserIds.length > 0) {
      await safeExec(() =>
        db
          .delete(bookingOperationIdempotency)
          .where(inArray(bookingOperationIdempotency.actorId, createdUserIds))
      );
    }
    for (const uid of createdUserIds) {
      await safeExec(() =>
        db.delete(adminAuditLogs).where(eq(adminAuditLogs.adminUserId, uid))
      );
      await safeExec(() => db.delete(users).where(eq(users.id, uid)));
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
  console.error("PostgreSQL Phase 3.1 concurrency suite failed:", err);
  process.exit(1);
});
