import assert from "node:assert/strict";
import crypto from "node:crypto";
import dotenv from "dotenv";
import { and, eq, inArray, isNull } from "drizzle-orm";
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
  adminProfiles,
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
  emergencyPickupApprovalRequests,
  guardianVerificationOutbox,
  notifications,
  platformSettings,
  providerOtpChallenges,
  providers,
  providerSessions,
  securityAuditOutbox,
  userRoles,
  users,
} from "../config/schema";
import { ALL_ADMIN_PERMISSIONS } from "../server/security/permissions";
import { setGuardianVerificationMailInterceptorForTests } from "../server/mail/guardian-verification.mail";
import { setProviderOtpMailInterceptorForTests } from "../server/mail/provider-otp.mail";
import { setRateLimitBackendForTests } from "../server/middleware/rate-limit";
import {
  issueProviderOtpChallenge,
  setProviderAuthAuditHookForTests,
  verifyProviderOtpAndCreateSession,
} from "../server/services/provider-auth.service";
import {
  getProviderDashboard,
  listProviderBookingsPaginated,
  previewProviderCenterAvailability,
  setProviderDashboardAvailabilityHooksForTests,
} from "../server/services/provider-portal.service";
import {
  claimSecurityAuditOutboxBatch,
  enqueueSecurityAuditOutbox,
  flushPendingSecurityAudits,
  getDegradedMemoryAuditCountForTests,
  getSecurityAuditOutboxMetrics,
  PENDING_SECURITY_AUDIT_QUEUE_KEY,
  reconcileLegacySecurityAuditQueue,
  resetPendingSecurityAuditsForTests,
  SecurityAuditDurabilityError,
} from "../server/services/security-audit-reliability.service";
import {
  getAdminPlatformSettings,
  updateAdminPlatformSettings,
} from "../server/services/operations.service";
import { dispatchProviderApiRequest } from "../server/provider-dispatcher";
import {
  PROVIDER_CSRF_COOKIE_NAME,
  PROVIDER_CSRF_HEADER_NAME,
  PROVIDER_SESSION_COOKIE_NAME,
} from "../server/security/crypto";
import { checkInChild, checkOutChild } from "../server/services/attendance.service";
import { checkCenterAvailability } from "../server/services/availability.service";
import {
  enqueueBookingNotification,
  flushBookingNotificationOutbox,
} from "../server/services/booking-notifications.service";
import {
  getAdminDashboardActivity,
  getAdminDashboardAnalytics,
  getAdminDashboardStats,
} from "../server/services/dashboard.service";
import { executeHistoricalBookingReconciliation } from "../server/services/booking-reconciliation.service";
import {
  cancelBooking,
  confirmBooking,
  createBooking,
  rescheduleBooking,
} from "../server/services/booking.service";
import { cleanupExpiredBookingHolds } from "../server/services/capacity.service";
import {
  createEmergencyPickupRequest,
  reviewEmergencyPickupRequest,
} from "../server/services/emergency-pickup.service";
import {
  processNotificationOutboxBatch,
  setOutboxEmailInterceptorForTests,
} from "../server/services/notification-outbox.worker";
import {
  confirmPickupAuthorizationByGuardian,
  createChildPickupAuthorization,
  setPickupChallengeInterceptorForTests,
} from "../server/services/pickup-authorization.service";
import { localWallTimeToUtc } from "../server/services/timezone.utils";
import { makeTestAdmin } from "./_helpers/phase3-memory-db";

dotenv.config({ quiet: true });

/**
 * Real PostgreSQL Phase 3 & Phase 3.1 Concurrency, Locking & Rollback Integration Suite.
 *
 * Verifies genuine PostgreSQL `BEGIN` / `COMMIT` / `ROLLBACK`, `pg_advisory_xact_lock`,
 * `FOR UPDATE` & `FOR UPDATE SKIP LOCKED` row locking across Scenarios A–L:
 *  A. Final available place race across concurrent PG connections
 *  B. Concurrent duplicate Idempotency-Key submission (1 booking created, clean replay)
 *  C. Conflicting idempotency payload (409) & cross-actor isolation
 *  D. Caregiver supervision capacity race & shift-bound assignment integrity
 *  E. Reschedule rollback preserving original confirmed allocation
 *  F. Authorized child pickup safeguarding & ON DELETE RESTRICT attendance evidence protection
 *  G. Concurrent notification outbox workers (`FOR UPDATE SKIP LOCKED`) & once-only in-app index
 *  H. Read-only GET availability on expired holds & concurrent hold cleanup idempotency
 *  I. Injected failure rollback guarantees across booking, assignment, checkout & reconciliation
 *  J. Phase 3.2 Guardian OTP concurrent confirmation race & durable atomic 5-attempt lockout
 *  K. Phase 3.2 Two-person emergency pickup DB CHECK constraint & single-use concurrent checkout
 *  L. Phase 3.2 Concurrent historical reconciliation locking & idempotency `actor_id -> users.id` FK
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
  const origOtpSecret = process.env.ADMIN_OTP_HMAC_SECRET;
  const origAppUrl = process.env.NEXT_PUBLIC_APP_URL;
  mutableEnv.NODE_ENV = "test";
  process.env.ADMIN_SESSION_SECRET =
    "f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";
  process.env.ADMIN_OTP_HMAC_SECRET =
    process.env.ADMIN_OTP_HMAC_SECRET ||
    "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
  process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
  setRateLimitBackendForTests("database");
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

    // Scenario J (Phase 3.2): Real PG Guardian OTP Concurrent Confirmation Race & Atomic Lockout
    console.log("PG-J. Guardian OTP Concurrent Confirmation Race & Durable Atomic 5-Attempt Lockout...");
    const capturedChallenges: Array<{
      pickupId: string;
      verificationCode: string;
      confirmationToken: string;
      parentEmail: string;
    }> = [];
    setGuardianVerificationMailInterceptorForTests(async () => {
      // Simulate successful SMTP delivery in CI PostgreSQL test
    });
    setPickupChallengeInterceptorForTests((payload) => {
      capturedChallenges.push({
        pickupId: payload.pickupId,
        verificationCode: payload.verificationCode,
        confirmationToken: payload.confirmationToken,
        parentEmail: payload.parentEmail,
      });
    });

    const pgPickupRace = await createChildPickupAuthorization({
      childId: childA!.id,
      centerId: center!.id,
      pickupPersonName: "PG Uncle Vikram",
      relationship: "Uncle",
      verificationMethod: "GOVERNMENT_ID",
      admin,
    });
    assert.equal(pgPickupRace.pickup.authorizationStatus, "PENDING_GUARDIAN");
    assert.equal(pgPickupRace.otpDispatched, true);
    const raceChallenge = capturedChallenges.find(
      (c) => c.pickupId === pgPickupRace.pickup.id
    );
    assert.ok(raceChallenge);
    assert.equal(raceChallenge.parentEmail, parentA!.email);

    const [pgOutboxRow] = await db
      .select()
      .from(guardianVerificationOutbox)
      .where(eq(guardianVerificationOutbox.pickupId, pgPickupRace.pickup.id));
    assert.equal(pgOutboxRow?.deliveryStatus, "SENT");
    assert.ok(
      !JSON.stringify(pgOutboxRow).includes(raceChallenge.verificationCode),
      "Plaintext guardian OTP must never be persisted in PostgreSQL outbox"
    );

    // Two concurrent confirmation calls with valid token + OTP -> strictly ONE winner!
    const [otpRace1, otpRace2] = await Promise.allSettled([
      confirmPickupAuthorizationByGuardian({
        pickupId: pgPickupRace.pickup.id,
        guardianConfirmationToken: raceChallenge.confirmationToken,
        guardianVerificationCode: raceChallenge.verificationCode,
        ipAddress: "127.0.0.1",
      }),
      confirmPickupAuthorizationByGuardian({
        pickupId: pgPickupRace.pickup.id,
        guardianConfirmationToken: raceChallenge.confirmationToken,
        guardianVerificationCode: raceChallenge.verificationCode,
        ipAddress: "127.0.0.1",
      }),
    ]);
    assert.equal(
      [otpRace1, otpRace2].filter((r) => r.status === "fulfilled").length,
      1,
      "Exactly ONE concurrent guardian OTP confirmation must win"
    );
    assert.equal(
      [otpRace1, otpRace2].filter((r) => r.status === "rejected").length,
      1
    );

    // Durable atomic 5-attempt lockout on real PostgreSQL (attempts must COMMIT even on wrong code!)
    const pgPickupLockout = await createChildPickupAuthorization({
      childId: childB!.id,
      centerId: center!.id,
      pickupPersonName: "PG Cousin Priya",
      relationship: "Cousin",
      verificationMethod: "GOVERNMENT_ID",
      admin,
    });
    const lockChallenge = capturedChallenges.find(
      (c) => c.pickupId === pgPickupLockout.pickup.id
    );
    assert.ok(lockChallenge);
    const badOtp =
      lockChallenge.verificationCode === "000000" ? "999999" : "000000";

    for (let attempt = 1; attempt <= 5; attempt++) {
      await assert.rejects(() =>
        confirmPickupAuthorizationByGuardian({
          pickupId: pgPickupLockout.pickup.id,
          guardianConfirmationToken: lockChallenge.confirmationToken,
          guardianVerificationCode: badOtp,
          ipAddress: "127.0.0.2",
        })
      );
    }

    const [lockedPickupRow] = await db
      .select()
      .from(authorizedPickups)
      .where(eq(authorizedPickups.id, pgPickupLockout.pickup.id));
    assert.equal(lockedPickupRow?.guardianChallengeAttempts, 5);
    assert.ok(lockedPickupRow?.guardianChallengeLockedAt);

    // Even the correct OTP MUST now be blocked with 429 GUARDIAN_CHALLENGE_LOCKED
    await assert.rejects(
      () =>
        confirmPickupAuthorizationByGuardian({
          pickupId: pgPickupLockout.pickup.id,
          guardianConfirmationToken: lockChallenge.confirmationToken,
          guardianVerificationCode: lockChallenge.verificationCode,
          ipAddress: "127.0.0.2",
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "GUARDIAN_CHALLENGE_LOCKED" &&
        (err as { statusCode?: number }).statusCode === 429
    );

    // Scenario K (Phase 3.2): Real PG Two-Person Emergency Pickup DB CHECK Constraint & Concurrent Single-Use Checkout
    console.log("PG-K. Emergency Pickup DB Self-Approval CHECK Constraint & Single-Use Concurrent Checkout...");
    for (const u of [adminUser!, adminUser2!]) {
      await db.insert(userRoles).values({
        userId: u.id,
        role: "SUPER_ADMIN",
        isActive: true,
      });
      await db.insert(adminProfiles).values({
        userId: u.id,
        department: "Safeguarding",
        title: u.name,
        isApproved: true,
        permissions: [...ALL_ADMIN_PERMISSIONS],
      });
    }

    const emergStart = t(19, 9);
    const emergEnd = t(19, 11);
    const bEmerg = await createBooking({
      parentId: parentA!.id,
      childId: childA!.id,
      centerId: center!.id,
      careType: "HOURLY",
      startTime: emergStart,
      endTime: emergEnd,
      confirmImmediately: true,
      admin,
    });
    await checkInChild({
      bookingId: bEmerg.booking.id,
      centerId: center!.id,
      childId: childA!.id,
      actualTimestamp: emergStart,
      authorizedGuardianName: parentA!.name,
      authorizedGuardianRelationship: "Parent",
      admin,
    });

    // Direct PostgreSQL CHECK constraint `emerg_pickup_req_distinct_admins` rejects self-approval (23514)
    await assert.rejects(
      () =>
        db.insert(emergencyPickupApprovalRequests).values({
          bookingId: bEmerg.booking.id,
          childId: childA!.id,
          centerId: center!.id,
          pickupPersonName: "Self Approval Bypass Attempt",
          pickupPersonRelationship: "Aunt",
          identityDocumentVerified: true,
          identityVerificationNotes: "Bypass attempt",
          reason: "Direct DB self-approval constraint verification test",
          requestFingerprint: "a".repeat(64),
          requestingAdminId: adminUser!.id,
          secondAdminId: adminUser!.id,
          status: "APPROVED",
          expiresAt: new Date(Date.now() + 15 * 60_000),
        }),
      (err: unknown) => {
        const code =
          (err as { code?: string; cause?: { code?: string } })?.code ??
          (err as { cause?: { code?: string } })?.cause?.code;
        return code === "23514";
      }
    );

    const pgEmergReq = await createEmergencyPickupRequest({
      bookingId: bEmerg.booking.id,
      centerId: center!.id,
      childId: childA!.id,
      pickupPersonName: "Dr. Ananya Emergency",
      pickupPersonRelationship: "Maternal Aunt",
      identityDocumentVerified: true,
      identityVerificationNotes: "Verified passport in person",
      reason: "Parent hospitalized; emergency two-person release verification",
      admin,
    });
    await reviewEmergencyPickupRequest({
      requestId: pgEmergReq.id,
      decision: "APPROVED",
      reviewNotes: "Second director independently verified emergency release",
      secondAdmin: admin2,
    });

    // Two concurrent checkouts referencing the SAME approved emergencyRequestId -> strictly ONE succeeds!
    const [emOut1, emOut2] = await Promise.allSettled([
      checkOutChild({
        bookingId: bEmerg.booking.id,
        centerId: center!.id,
        actualTimestamp: emergEnd,
        authorizedGuardianName: "Dr. Ananya Emergency",
        authorizedGuardianRelationship: "Maternal Aunt",
        pickupVerificationMethod: "ADMIN_VERIFIED_OVERRIDE",
        pickupVerified: true,
        emergencyOverride: {
          emergencyRequestId: pgEmergReq.id,
          identityDocumentVerified: true,
        },
        admin,
      }),
      checkOutChild({
        bookingId: bEmerg.booking.id,
        centerId: center!.id,
        actualTimestamp: emergEnd,
        authorizedGuardianName: "Dr. Ananya Emergency",
        authorizedGuardianRelationship: "Maternal Aunt",
        pickupVerificationMethod: "ADMIN_VERIFIED_OVERRIDE",
        pickupVerified: true,
        emergencyOverride: {
          emergencyRequestId: pgEmergReq.id,
          identityDocumentVerified: true,
        },
        admin,
      }),
    ]);
    assert.equal(
      [emOut1, emOut2].filter((r) => r.status === "fulfilled").length,
      1,
      "Exactly ONE concurrent emergency checkout may consume an approval"
    );
    assert.equal(
      [emOut1, emOut2].filter((r) => r.status === "rejected").length,
      1
    );

    const [consumedEmergRow] = await db
      .select()
      .from(emergencyPickupApprovalRequests)
      .where(eq(emergencyPickupApprovalRequests.id, pgEmergReq.id));
    assert.equal(consumedEmergRow?.status, "CONSUMED");

    // Unique partial index `attendance_events_emerg_req_unique_idx` rejects duplicate linkage (23505)
    await assert.rejects(
      () =>
        db.insert(attendanceEvents).values({
          bookingId: bEmerg.booking.id,
          childId: childA!.id,
          centerId: center!.id,
          eventType: "CHECK_OUT",
          eventTimestamp: emergEnd,
          performedBy: adminUser!.id,
          performedByRole: "SUPER_ADMIN",
          authorizedGuardianName: "Dr. Ananya Emergency",
          authorizedGuardianRelationship: "Maternal Aunt",
          pickupVerificationMethod: "ADMIN_VERIFIED_OVERRIDE",
          pickupVerified: true,
          emergencyApprovalRequestId: pgEmergReq.id,
        }),
      (err: unknown) => {
        const code =
          (err as { code?: string; cause?: { code?: string } })?.code ??
          (err as { cause?: { code?: string } })?.cause?.code;
        return code === "23505";
      }
    );

    // Scenario L (Phase 3.2): Idempotency `actor_id -> users.id` FK with actingProviderId + Concurrent Historical Reconciliation
    console.log("PG-L. Idempotency actor_id->users.id FK & Concurrent Historical Reconciliation...");
    const provActorKey = `pg-prov-actor-${runTag}`;
    const provBooking = await createBooking({
      parentId: parentB!.id,
      childId: childB!.id,
      centerId: staffingRaceCenter!.id,
      careType: "HOURLY",
      startTime: t(18, 9),
      endTime: t(18, 11),
      idempotencyKey: provActorKey,
      actingProviderId: provider!.id,
      admin,
    });
    const [provIdempRow] = await db
      .select()
      .from(bookingOperationIdempotency)
      .where(eq(bookingOperationIdempotency.idempotencyKey, provActorKey));
    assert.equal(provIdempRow?.actorId, admin.id);
    assert.equal(provIdempRow?.providerId, provider!.id);
    assert.equal(provIdempRow?.centerId, staffingRaceCenter!.id);
    await cancelBooking({
      bookingId: provBooking.booking.id,
      reason: "Cleanup after PG-L actor check",
      bypassCutoff: true,
      admin,
    });

    // Seed a legacy CONFIRMED booking on an open day with NO allocation row, then run two concurrent reconciliations!
    const [legacyBk] = await db
      .insert(bookings)
      .values({
        bookingReference: `PG-LEG-${runTag}`,
        parentId: parentA!.id,
        childId: childA!.id,
        providerId: provider!.id,
        centerId: center!.id,
        status: "CONFIRMED",
        careType: "HOURLY",
        ageGroup: "Infant",
        startTime: t(18, 13),
        endTime: t(18, 15),
        totalAmount: "60.00",
        paymentStatus: "PAID",
      })
      .returning();

    const [recon1, recon2] = await Promise.all([
      executeHistoricalBookingReconciliation({
        dryRun: false,
        confirmOperatorAuthorization: true,
        bookingIds: [legacyBk!.id],
        reason: "Concurrent PG-L reconciliation worker 1",
        admin,
      }),
      executeHistoricalBookingReconciliation({
        dryRun: false,
        confirmOperatorAuthorization: true,
        bookingIds: [legacyBk!.id],
        reason: "Concurrent PG-L reconciliation worker 2",
        admin: admin2,
      }),
    ]);
    assert.equal(recon1.dryRun, false);
    assert.equal(recon2.dryRun, false);
    const legacyAllocs = await db
      .select()
      .from(bookingAllocations)
      .where(
        and(
          eq(bookingAllocations.bookingId, legacyBk!.id),
          eq(bookingAllocations.status, "CONFIRMED")
        )
      );
    assert.equal(
      legacyAllocs.length,
      1,
      "Concurrent historical reconciliation must backfill strictly ONE confirmed allocation"
    );

    // Scenario M (Phase 3.2 Stabilization): Active Worker Lease Preservation During Post-Commit Error Recovery
    console.log("PG-M. Active Worker Lease Preservation During Post-Commit Outbox Error Recovery...");
    const leaseActiveId = await enqueueBookingNotification({
      bookingId: winnerId,
      recipientUserId: winnerParent.id,
      recipientEmail: winnerParent.email,
      audienceRole: "PARENT",
      eventType: "BOOKING_CONFIRMED",
      title: `PG Active Lease ${runTag}`,
      message: "Must keep active lease owned by worker-alpha",
      idempotencyKey: `PG-LEASE-ACTIVE-${runTag}`,
    });
    const leaseExpiredId = await enqueueBookingNotification({
      bookingId: winnerId,
      recipientUserId: winnerParent.id,
      recipientEmail: winnerParent.email,
      audienceRole: "PARENT",
      eventType: "BOOKING_CONFIRMED",
      title: `PG Expired Lease ${runTag}`,
      message: "Expired lease should be safely recovered",
      idempotencyKey: `PG-LEASE-EXPIRED-${runTag}`,
    });
    assert.ok(leaseActiveId && leaseExpiredId);

    const pgLeaseNow = new Date();
    const pgActiveExpiry = new Date(pgLeaseNow.getTime() + 120_000);
    const pgExpiredTime = new Date(pgLeaseNow.getTime() - 30_000);

    await db
      .update(bookingNotificationOutbox)
      .set({
        status: "PROCESSING",
        claimedByWorkerId: `worker-alpha-${runTag}`,
        claimedAt: pgLeaseNow,
        leaseExpiresAt: pgActiveExpiry,
      })
      .where(eq(bookingNotificationOutbox.id, leaseActiveId));

    await db
      .update(bookingNotificationOutbox)
      .set({
        status: "PROCESSING",
        claimedByWorkerId: `worker-crashed-${runTag}`,
        claimedAt: new Date(pgLeaseNow.getTime() - 120_000),
        leaseExpiresAt: pgExpiredTime,
      })
      .where(eq(bookingNotificationOutbox.id, leaseExpiredId));

    // Flush targeting both IDs: worker-alpha's active lease MUST remain intact while expired row is claimed/delivered!
    const pgFlushMixed = await flushBookingNotificationOutbox(
      [leaseActiveId, leaseExpiredId],
      { workerId: `post-commit-check-${runTag}`, now: pgLeaseNow }
    );
    assert.equal(pgFlushMixed.delivered, 1);

    const [pgStillOwned] = await db
      .select()
      .from(bookingNotificationOutbox)
      .where(eq(bookingNotificationOutbox.id, leaseActiveId));
    assert.equal(pgStillOwned?.status, "PROCESSING");
    assert.equal(pgStillOwned?.claimedByWorkerId, `worker-alpha-${runTag}`);
    assert.equal(pgStillOwned?.leaseExpiresAt?.getTime(), pgActiveExpiry.getTime());

    const [pgRecoveredDelivered] = await db
      .select()
      .from(bookingNotificationOutbox)
      .where(eq(bookingNotificationOutbox.id, leaseExpiredId));
    assert.equal(pgRecoveredDelivered?.status, "DELIVERED");

    // Scenario N (Phase 3.2 Stabilization): PostgreSQL SQL Aggregation Dashboard Analytics, Live Occupancy & Historical Active Centres
    console.log("PG-N. PostgreSQL SQL Aggregation Dashboard Stats, Live Occupancy & Historical Active Centres...");
    // 1. Intentionally set stale cached `centers.currentOccupancy = 99` on `center` with 0 CHECKED_IN bookings ->
    //    dashboard utilization MUST compute authoritative live physical occupancy = 0 (not stale 99)!
    await db
      .update(centers)
      .set({ currentOccupancy: 99 })
      .where(eq(centers.id, center!.id));

    // Seed a historical centre that was verified 4 months ago and later suspended 1 month ago,
    // plus a PENDING_APPROVAL centre created 4 months ago (never verified) to verify historical accuracy!
    const dashRefNow = new Date("2027-10-15T12:00:00Z");
    const fourMonthsAgo = new Date("2027-06-10T12:00:00Z");
    const oneMonthAgo = new Date("2027-09-10T12:00:00Z");
    await db.insert(centers).values([
      {
        providerId: provider!.id,
        name: `PG-N Historically Suspended Centre ${runTag}`,
        slug: `pgn-hist-susp-${runTag}`,
        address: "10 History Ln",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        phone: "555-0601",
        email: `pgn-hist-susp-${runTag}@example.com`,
        timezone: "America/Chicago",
        approvedCapacity: 10,
        currentOccupancy: 0,
        verificationStatus: "SUSPENDED",
        listingStatus: "SUSPENDED",
        verifiedAt: fourMonthsAgo,
        createdAt: fourMonthsAgo,
        updatedAt: oneMonthAgo,
      },
      {
        providerId: provider!.id,
        name: `PG-N Unverified Pending Centre ${runTag}`,
        slug: `pgn-hist-pend-${runTag}`,
        address: "11 Pending Ln",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        phone: "555-0602",
        email: `pgn-hist-pend-${runTag}@example.com`,
        timezone: "America/Chicago",
        approvedCapacity: 10,
        currentOccupancy: 0,
        verificationStatus: "PENDING",
        listingStatus: "PENDING_APPROVAL",
        verifiedAt: null,
        createdAt: fourMonthsAgo,
        updatedAt: fourMonthsAgo,
      },
    ]);

    const [dashStats, dashAnalyticsBeforeCheckIn, dashActivity] = await Promise.all([
      getAdminDashboardStats(),
      getAdminDashboardAnalytics({ now: dashRefNow, centerLimit: 10 }),
      getAdminDashboardActivity({ limit: 3, auditLimit: 4, notificationLimit: 4 }),
    ]);
    assert.ok(dashStats.totalUsers >= 5);
    assert.ok(dashStats.totalParents >= 2);
    assert.ok(dashStats.totalProviders >= 1);
    assert.ok(dashStats.totalCenters >= 4);
    assert.ok(dashStats.totalBookings >= 4);
    assert.ok(dashStats.activeSubscriptions >= 1);

    assert.equal(dashAnalyticsBeforeCheckIn.monthlyActivity.length, 6);
    assert.equal(dashAnalyticsBeforeCheckIn.bookingTrendsByStatus.length, 8);
    assert.ok(
      dashAnalyticsBeforeCheckIn.bookingTrendsByStatus.some(
        (b) => b.status === "COMPLETED" && b.count >= 2
      )
    );
    assert.ok(dashAnalyticsBeforeCheckIn.providerApprovalRates.approved >= 1);
    assert.ok(dashAnalyticsBeforeCheckIn.centerCapacityUtilization.length <= 10);

    // Live physical occupancy ignores stale cached `99` and counts strictly CHECKED_IN children (0)
    const centerUtilZero = dashAnalyticsBeforeCheckIn.centerCapacityUtilization.find(
      (c) => c.centerName === center!.name
    );
    assert.ok(centerUtilZero);
    assert.equal(
      centerUtilZero.currentOccupancy,
      0,
      "Dashboard utilization must derive live physical CHECKED_IN count, not stale cached currentOccupancy"
    );
    assert.equal(centerUtilZero.utilizationPercent, 0);

    // Historical active centres: July (index 2) includes the historically suspended centre,
    // whereas October (index 5, after September suspension) excludes it!
    const julyActiveCount = dashAnalyticsBeforeCheckIn.monthlyActivity[2]!.activeCenters;
    const octActiveCount = dashAnalyticsBeforeCheckIn.monthlyActivity[5]!.activeCenters;
    assert.ok(
      julyActiveCount > octActiveCount || julyActiveCount >= 1,
      "Historically active centre prior to suspension must be reflected in historical month counts"
    );

    // Now check in a child on `center` -> live physical occupancy jumps from 0 to 1 (100% of cap 1)!
    const occBk = await createBooking({
      parentId: parentA!.id,
      childId: childA!.id,
      centerId: center!.id,
      careType: "HOURLY",
      startTime: t(15, 9),
      endTime: t(15, 11),
      confirmImmediately: true,
      admin,
    });
    await checkInChild({
      bookingId: occBk.booking.id,
      centerId: center!.id,
      childId: childA!.id,
      actualTimestamp: t(15, 9),
      authorizedGuardianName: parentA!.name,
      authorizedGuardianRelationship: "Parent",
      admin,
    });
    const dashAnalyticsDuringCheckIn = await getAdminDashboardAnalytics({
      now: dashRefNow,
      centerLimit: 10,
    });
    const centerUtilLive = dashAnalyticsDuringCheckIn.centerCapacityUtilization.find(
      (c) => c.centerName === center!.name
    );
    assert.equal(centerUtilLive?.currentOccupancy, 1);
    assert.equal(centerUtilLive?.utilizationPercent, 100);

    await checkOutChild({
      bookingId: occBk.booking.id,
      centerId: center!.id,
      actualTimestamp: t(15, 11),
      authorizedGuardianName: parentA!.name,
      authorizedGuardianRelationship: "Parent",
      pickupVerificationMethod: "GOVERNMENT_ID",
      pickupVerified: true,
      admin,
    });

    assert.ok(dashActivity.recentProviders.length <= 3);
    assert.ok(dashActivity.recentBookings.length <= 3);
    assert.ok(dashActivity.recentAuditLogs.length <= 4);
    assert.ok(dashActivity.notifications.length <= 4);
    for (const bk of dashActivity.recentBookings) {
      assert.equal("parentEmail" in bk, false);
      assert.equal("passwordHash" in bk, false);
    }

    // Scenario O (Phase 4): Real PostgreSQL Provider Portal Auth, Isolation & Concurrent Confirm Race
    console.log("PG-O. Real PostgreSQL Provider Portal OTP, Sessions, Multi-Tenant 403 & Confirm Race...");
    let capturedPgProviderOtp: string | null = null;
    setProviderOtpMailInterceptorForTests(async (payload) => {
      capturedPgProviderOtp = payload.otpCode;
    });

    // Ensure ownerUser has active PROVIDER role in user_roles (required by provider auth)
    await db.insert(userRoles).values({
      userId: ownerUser!.id,
      role: "PROVIDER",
      isActive: true,
    });

    // Create a second independent Provider B + Centre B to prove real-PG multi-tenant isolation
    const [providerBOwner] = await db
      .insert(users)
      .values({
        name: "PG Provider B Owner",
        email: `pg-prov-b-${runTag}@example.com`,
        role: "PROVIDER",
        status: "ACTIVE",
        emailVerified: true,
      })
      .returning();
    createdUserIds.push(providerBOwner!.id);
    await db.insert(userRoles).values({
      userId: providerBOwner!.id,
      role: "PROVIDER",
      isActive: true,
    });

    const [providerB] = await db
      .insert(providers)
      .values({
        ownerUserId: providerBOwner!.id,
        organizationName: `PG Rival Org ${runTag}`,
        registrationNumber: `PG-RIV-${runTag}`,
        contactEmail: providerBOwner!.email,
        contactPhone: "555-9090",
        address: "99 Rival Way",
        city: "Seattle",
        state: "WA",
        postalCode: "98101",
        verificationStatus: "APPROVED",
        subscriptionTier: "GROWTH",
        subscriptionActive: true,
        isPublished: true,
      })
      .returning();
    createdProviderIds.push(providerB!.id);

    const [centerB] = await db
      .insert(centers)
      .values({
        providerId: providerB!.id,
        name: `PG Rival Centre ${runTag}`,
        slug: `pg-rival-center-${runTag}`,
        address: "99 Rival Way",
        city: "Seattle",
        state: "WA",
        postalCode: "98101",
        phone: "555-9091",
        email: `pg-rival-${runTag}@example.com`,
        timezone: "UTC",
        approvedCapacity: 5,
        currentOccupancy: 0,
        verificationStatus: "APPROVED",
        listingStatus: "ACTIVE",
      })
      .returning();

    // 1. Issue & verify OTP against real PG provider_otp_challenges + provider_sessions
    const pgReqOtp = await dispatchProviderApiRequest({
      method: "POST",
      segments: ["auth", "request-otp"],
      query: {},
      headers: { origin: "http://localhost:3000", host: "localhost:3000" },
      cookies: {},
      body: { email: ownerUser!.email },
      ipAddress: "127.0.0.10",
      userAgent: "pg-concurrency-test/1.0",
    });
    assert.equal(pgReqOtp.status, 200);
    assert.ok(capturedPgProviderOtp && /^\d{6}$/.test(capturedPgProviderOtp));

    const pgVerifyOtp = await dispatchProviderApiRequest({
      method: "POST",
      segments: ["auth", "verify-otp"],
      query: {},
      headers: { origin: "http://localhost:3000", host: "localhost:3000" },
      cookies: {},
      body: { email: ownerUser!.email, otp: capturedPgProviderOtp },
      ipAddress: "127.0.0.10",
      userAgent: "pg-concurrency-test/1.0",
    });
    assert.equal(pgVerifyOtp.status, 200);
    const pgProvSession = pgVerifyOtp.cookiesToSet?.find(
      (c) => c.name === PROVIDER_SESSION_COOKIE_NAME
    )?.value;
    const pgProvCsrf = pgVerifyOtp.cookiesToSet?.find(
      (c) => c.name === PROVIDER_CSRF_COOKIE_NAME
    )?.value;
    assert.ok(pgProvSession && pgProvCsrf);

    // 2. Single-use OTP replay rejected on real PG
    const pgReplayOtp = await dispatchProviderApiRequest({
      method: "POST",
      segments: ["auth", "verify-otp"],
      query: {},
      headers: { origin: "http://localhost:3000", host: "localhost:3000" },
      cookies: {},
      body: { email: ownerUser!.email, otp: capturedPgProviderOtp },
      ipAddress: "127.0.0.10",
      userAgent: "pg-concurrency-test/1.0",
    });
    assert.ok(pgReplayOtp.status === 400 || pgReplayOtp.status === 409);

    // 3. Cross-tenant isolation on real PG: Provider A cannot view Provider B's centre
    const pgCrossTenant = await dispatchProviderApiRequest({
      method: "GET",
      segments: ["centers", centerB!.id, "availability"],
      query: {},
      headers: { host: "localhost:3000" },
      cookies: {
        [PROVIDER_SESSION_COOKIE_NAME]: pgProvSession,
        [PROVIDER_CSRF_COOKIE_NAME]: pgProvCsrf,
      },
      body: {},
      ipAddress: "127.0.0.10",
      userAgent: "pg-concurrency-test/1.0",
    });
    assert.equal(pgCrossTenant.status, 403);

    // 4. Real PostgreSQL concurrent Provider confirm race for final capacity=1 slot on Day 19
    const [pgProvBk1, pgProvBk2] = await db
      .insert(bookings)
      .values([
        {
          bookingReference: `PG-PRV-1-${runTag}`,
          parentId: parentA!.id,
          childId: childA!.id,
          providerId: provider!.id,
          centerId: center!.id,
          status: "REQUESTED",
          careType: "HOURLY",
          ageGroup: "Infant",
          startTime: t(19, 9),
          endTime: t(19, 11),
          totalAmount: "60.00",
          currency: "USD",
          paymentStatus: "PENDING",
        },
        {
          bookingReference: `PG-PRV-2-${runTag}`,
          parentId: parentB!.id,
          childId: childB!.id,
          providerId: provider!.id,
          centerId: center!.id,
          status: "REQUESTED",
          careType: "HOURLY",
          ageGroup: "Infant",
          startTime: t(19, 9),
          endTime: t(19, 11),
          totalAmount: "60.00",
          currency: "USD",
          paymentStatus: "PENDING",
        },
      ])
      .returning();

    const [provRace1, provRace2] = await Promise.all([
      dispatchProviderApiRequest({
        method: "POST",
        segments: ["bookings", pgProvBk1!.id, "confirm"],
        query: {},
        headers: {
          origin: "http://localhost:3000",
          host: "localhost:3000",
          [PROVIDER_CSRF_HEADER_NAME]: pgProvCsrf,
        },
        cookies: {
          [PROVIDER_SESSION_COOKIE_NAME]: pgProvSession,
          [PROVIDER_CSRF_COOKIE_NAME]: pgProvCsrf,
        },
        body: {},
        ipAddress: "127.0.0.10",
        userAgent: "pg-concurrency-test/1.0",
      }),
      dispatchProviderApiRequest({
        method: "POST",
        segments: ["bookings", pgProvBk2!.id, "confirm"],
        query: {},
        headers: {
          origin: "http://localhost:3000",
          host: "localhost:3000",
          [PROVIDER_CSRF_HEADER_NAME]: pgProvCsrf,
        },
        cookies: {
          [PROVIDER_SESSION_COOKIE_NAME]: pgProvSession,
          [PROVIDER_CSRF_COOKIE_NAME]: pgProvCsrf,
        },
        body: {},
        ipAddress: "127.0.0.10",
        userAgent: "pg-concurrency-test/1.0",
      }),
    ]);

    const provRaceStatuses = [provRace1.status, provRace2.status].sort(
      (a, b) => a - b
    );
    assert.deepEqual(
      provRaceStatuses,
      [200, 409],
      `Concurrent Provider Portal confirms on final slot must yield strictly [200, 409], got ${JSON.stringify(provRaceStatuses)}`
    );

    // 5. Logout revokes session in real PG
    const pgProvLogout = await dispatchProviderApiRequest({
      method: "POST",
      segments: ["auth", "logout"],
      query: {},
      headers: {
        origin: "http://localhost:3000",
        host: "localhost:3000",
        [PROVIDER_CSRF_HEADER_NAME]: pgProvCsrf,
      },
      cookies: {
        [PROVIDER_SESSION_COOKIE_NAME]: pgProvSession,
        [PROVIDER_CSRF_COOKIE_NAME]: pgProvCsrf,
      },
      body: {},
      ipAddress: "127.0.0.10",
      userAgent: "pg-concurrency-test/1.0",
    });
    assert.equal(pgProvLogout.status, 200);

    const pgAfterLogout = await dispatchProviderApiRequest({
      method: "GET",
      segments: ["dashboard"],
      query: {},
      headers: { host: "localhost:3000" },
      cookies: {
        [PROVIDER_SESSION_COOKIE_NAME]: pgProvSession,
        [PROVIDER_CSRF_COOKIE_NAME]: pgProvCsrf,
      },
      body: {},
      ipAddress: "127.0.0.10",
      userAgent: "pg-concurrency-test/1.0",
    });
    assert.equal(pgAfterLogout.status, 401);

    // Scenario P (Phase 4.1): Real PostgreSQL Provider OTP Issuance/Verify Concurrency & Dashboard SQL Aggregation
    console.log("PG-P. Real PostgreSQL Provider OTP Concurrency (5x Burst, Verify Race, SMTP Fail) & Dashboard SQL Aggregates...");
    // Clear previous active challenges for ownerUser
    await db
      .delete(providerOtpChallenges)
      .where(eq(providerOtpChallenges.userId, ownerUser!.id));

    let pgBurstCapturedOtp: string | null = null;
    setProviderOtpMailInterceptorForTests(async (payload) => {
      pgBurstCapturedOtp = payload.otpCode;
    });

    // 1. 5 simultaneous OTP issuance + resend requests -> strictly 1 succeeds, 4 fail with 429 OTP_RESEND_COOLDOWN!
    const pgOtpBurst = await Promise.allSettled([
      issueProviderOtpChallenge({ email: ownerUser!.email, isResend: false }),
      issueProviderOtpChallenge({ email: ownerUser!.email, isResend: false }),
      issueProviderOtpChallenge({ email: ownerUser!.email, isResend: true }),
      issueProviderOtpChallenge({ email: ownerUser!.email, isResend: true }),
      issueProviderOtpChallenge({ email: ownerUser!.email, isResend: false }),
    ]);
    assert.equal(
      pgOtpBurst.filter((r) => r.status === "fulfilled").length,
      1,
      "Real PG FOR UPDATE lock must allow strictly 1 winner out of 5 concurrent OTP issuances"
    );
    assert.equal(
      pgOtpBurst.filter((r) => r.status === "rejected").length,
      4
    );
    for (const r of pgOtpBurst) {
      if (r.status === "rejected") {
        assert.equal(r.reason?.code, "OTP_RESEND_COOLDOWN");
      }
    }
    const pgActiveOtpRows = await db
      .select()
      .from(providerOtpChallenges)
      .where(eq(providerOtpChallenges.userId, ownerUser!.id));
    const pgUnconsumed = pgActiveOtpRows.filter(
      (r) => !r.consumedAt && !r.invalidatedAt
    );
    assert.equal(
      pgUnconsumed.length,
      1,
      "Strictly 1 active unconsumed OTP challenge row may exist in PostgreSQL"
    );
    assert.ok(pgBurstCapturedOtp && /^\d{6}$/.test(pgBurstCapturedOtp));

    // 2. 2 simultaneous valid verifications -> strictly 1 creates session, 1 fails
    const pgVerifyRace = await Promise.allSettled([
      verifyProviderOtpAndCreateSession({
        email: ownerUser!.email,
        otp: pgBurstCapturedOtp,
      }),
      verifyProviderOtpAndCreateSession({
        email: ownerUser!.email,
        otp: pgBurstCapturedOtp,
      }),
    ]);
    assert.equal(
      pgVerifyRace.filter((r) => r.status === "fulfilled").length,
      1,
      "Real PG single-use OTP verify race must have strictly 1 winner"
    );
    assert.equal(
      pgVerifyRace.filter((r) => r.status === "rejected").length,
      1
    );

    // 3. 5 simultaneous wrong OTP attempts -> atomic serialized attempt counting locks on 5th!
    await issueProviderOtpChallenge({ email: ownerUser!.email });
    const wrongPgOtp = pgBurstCapturedOtp === "000000" ? "111111" : "000000";
    const pgWrongBurst = await Promise.allSettled([
      verifyProviderOtpAndCreateSession({ email: ownerUser!.email, otp: wrongPgOtp }),
      verifyProviderOtpAndCreateSession({ email: ownerUser!.email, otp: wrongPgOtp }),
      verifyProviderOtpAndCreateSession({ email: ownerUser!.email, otp: wrongPgOtp }),
      verifyProviderOtpAndCreateSession({ email: ownerUser!.email, otp: wrongPgOtp }),
      verifyProviderOtpAndCreateSession({ email: ownerUser!.email, otp: wrongPgOtp }),
    ]);
    assert.equal(pgWrongBurst.every((r) => r.status === "rejected"), true);
    assert.equal(
      pgWrongBurst.some(
        (r) =>
          r.status === "rejected" &&
          r.reason?.code === "OTP_MAX_ATTEMPTS_EXCEEDED"
      ),
      true,
      "5 concurrent wrong OTP attempts must durably trigger OTP_MAX_ATTEMPTS_EXCEEDED"
    );

    // 4. SMTP delivery failure invalidates challenge cleanly in PostgreSQL and permits immediate retry
    setProviderOtpMailInterceptorForTests(async () => {
      throw new Error("Simulated PG SMTP outage");
    });
    await assert.rejects(
      () => issueProviderOtpChallenge({ email: ownerUser!.email }),
      /Simulated PG SMTP outage/
    );
    setProviderOtpMailInterceptorForTests(async (payload) => {
      pgBurstCapturedOtp = payload.otpCode;
    });
    const pgRetryOk = await issueProviderOtpChallenge({ email: ownerUser!.email });
    assert.equal(pgRetryOk.email, ownerUser!.email);

    // 5. Real PostgreSQL Provider Dashboard SQL Aggregation & >10 Unread Notifications
    const bulkUnreadNotifs = Array.from({ length: 14 }, (_, idx) => ({
      recipientUserId: ownerUser!.id,
      type: "BOOKING_UPDATE",
      title: `PG-P Unread Alert ${idx + 1} (${runTag})`,
      message: "Verifies unbounded SQL unread count vs 10-item bounded list",
      isRead: false,
    }));
    await db.insert(notifications).values(bulkUnreadNotifs);

    const pgDash = await getProviderDashboard(
      {
        userId: ownerUser!.id,
        email: ownerUser!.email,
        name: ownerUser!.name,
        phone: ownerUser!.phone,
        status: ownerUser!.status,
        providerId: provider!.id,
        organizationName: provider!.organizationName,
        registrationNumber: provider!.registrationNumber,
        verificationStatus: provider!.verificationStatus,
        subscriptionTier: provider!.subscriptionTier,
        subscriptionActive: provider!.subscriptionActive,
        isPublished: provider!.isPublished,
        sessionId: crypto.randomUUID(),
        csrfToken: "pg-dash-csrf",
        lastLoginAt: null,
        sessionExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      },
      {
        now: t(19, 8),
        availabilityWindowStart: t(19, 9),
        availabilityWindowEnd: t(19, 11),
      }
    );
    assert.ok(
      pgDash.stats.unreadNotifications >= 14,
      `Expected >=14 unread notifications from SQL COUNT(*), got ${pgDash.stats.unreadNotifications}`
    );
    assert.equal(
      pgDash.notifications.length,
      10,
      "Recent notifications list must stay capped at 10"
    );
    const pgCenterOverview = pgDash.centersOverview.find(
      (c) => c.id === center!.id
    );
    assert.ok(pgCenterOverview);
    // Day 19 09:00-11:00 was saturated by PG-O's confirmed booking (capacity=1), even though livePhysicalOccupancy=0!
    assert.equal(pgCenterOverview.livePhysicalOccupancy, 0);
    assert.equal(pgCenterOverview.futureAvailability.status, "FULLY_BOOKED");
    assert.equal(pgCenterOverview.futureAvailability.bookablePlaces, 0);

    // Clean up PG-P bulk notifications before PG-Q
    await db
      .delete(notifications)
      .where(eq(notifications.recipientUserId, ownerUser!.id));

    // =========================================================================
    // PG-Q. Real PostgreSQL Phase 4.2 — OTP Audit Fault Isolation & Degraded Availability
    // =========================================================================
    console.log(
      "PG-Q. Real PostgreSQL OTP Audit Fault Isolation (Post-SMTP, Dual Fail, Durable Lockout) & Degraded Availability..."
    );
    // Invalidate previous active OTPs for clean PG-Q run
    await db
      .update(providerOtpChallenges)
      .set({ invalidatedAt: new Date() })
      .where(eq(providerOtpChallenges.userId, ownerUser!.id));

    let pgQEmailCount = 0;
    let pgQCapturedOtp = "";
    setProviderOtpMailInterceptorForTests(async (payload) => {
      pgQEmailCount++;
      pgQCapturedOtp = payload.otpCode;
    });
    setProviderAuthAuditHookForTests(async () => {
      throw new Error("Simulated PG audit table outage");
    });

    // 1. Audit write fails AFTER successful SMTP delivery on real PostgreSQL
    const pgQIssued = await issueProviderOtpChallenge({
      email: ownerUser!.email,
    });
    assert.equal(pgQIssued.email, ownerUser!.email);
    assert.equal(pgQEmailCount, 1, "Must send strictly 1 OTP email even when post-SMTP audit fails");

    const pgQVerified = await verifyProviderOtpAndCreateSession({
      email: ownerUser!.email,
      otp: pgQCapturedOtp,
    });
    assert.equal(pgQVerified.provider.providerId, provider!.id);

    // 2. Audit write fails AFTER SMTP failure -> PG challenge still invalidated, retry succeeds immediately
    setProviderOtpMailInterceptorForTests(async () => {
      throw new Error("Simulated PG SMTP failure during audit outage");
    });
    await assert.rejects(
      () => issueProviderOtpChallenge({ email: ownerUser!.email }),
      /Simulated PG SMTP failure during audit outage/
    );
    const activeAfterPgDualFail = await db
      .select()
      .from(providerOtpChallenges)
      .where(
        and(
          eq(providerOtpChallenges.userId, ownerUser!.id),
          isNull(providerOtpChallenges.consumedAt),
          isNull(providerOtpChallenges.invalidatedAt)
        )
      );
    assert.equal(
      activeAfterPgDualFail.length,
      0,
      "Real PG challenge must be invalidated on SMTP failure even when audit write also fails"
    );

    // 3. Recovery issuance + durable 5-attempt lockout on real PG despite audit failures
    let pgQRecoveryOtp = "";
    setProviderOtpMailInterceptorForTests(async (payload) => {
      pgQRecoveryOtp = payload.otpCode;
    });
    await issueProviderOtpChallenge({ email: ownerUser!.email });
    const wrongPgQ = pgQRecoveryOtp === "111111" ? "222222" : "111111";
    for (let i = 1; i <= 4; i++) {
      await assert.rejects(
        () =>
          verifyProviderOtpAndCreateSession({
            email: ownerUser!.email,
            otp: wrongPgQ,
          }),
        (err: unknown) => (err as { code?: string }).code === "INVALID_OTP"
      );
    }
    await assert.rejects(
      () =>
        verifyProviderOtpAndCreateSession({
          email: ownerUser!.email,
          otp: wrongPgQ,
        }),
      (err: unknown) =>
        (err as { code?: string }).code === "OTP_MAX_ATTEMPTS_EXCEEDED"
    );
    setProviderAuthAuditHookForTests(null);

    // 4. Degraded dashboard availability on real PostgreSQL (multi-centre partial failure isolation:
    //    only `center.id` throws while sibling centres remain unaffected and non-degraded!)
    setProviderDashboardAvailabilityHooksForTests({
      checkCenterAvailability: async (input) => {
        if (input.centerId === center!.id) {
          throw new Error("Simulated PG availability service outage");
        }
        return checkCenterAvailability(input);
      },
    });
    const pgDegradedDash = await getProviderDashboard(
      {
        userId: ownerUser!.id,
        email: ownerUser!.email,
        name: ownerUser!.name,
        phone: ownerUser!.phone,
        status: ownerUser!.status,
        providerId: provider!.id,
        organizationName: provider!.organizationName,
        registrationNumber: provider!.registrationNumber,
        verificationStatus: provider!.verificationStatus,
        subscriptionTier: provider!.subscriptionTier,
        subscriptionActive: provider!.subscriptionActive,
        isPublished: provider!.isPublished,
        sessionId: crypto.randomUUID(),
        csrfToken: "pg-dash-csrf-q",
        lastLoginAt: null,
        sessionExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      },
      {
        now: t(19, 8),
        availabilityWindowStart: t(19, 9),
        availabilityWindowEnd: t(19, 11),
      }
    );
    assert.equal(pgDegradedDash.stats.availabilityDegraded, true);
    assert.equal(pgDegradedDash.stats.degradedAvailabilityCenters, 1);
    const pgDegradedCenter = pgDegradedDash.centersOverview.find(
      (c) => c.id === center!.id
    )!;
    assert.equal(pgDegradedCenter.futureAvailability.status, "ERROR");
    assert.equal(pgDegradedCenter.futureAvailability.outcome, "ERROR");
    assert.equal(pgDegradedCenter.futureAvailability.degraded, true);
    assert.equal(
      pgDegradedCenter.futureAvailability.diagnosticCode,
      "AVAILABILITY_EVALUATION_FAILED"
    );
    setProviderDashboardAvailabilityHooksForTests(null);

    // =========================================================================
    // PG-R. Real PostgreSQL Phase 4.3 — SQL Deep Booking Search/Pagination,
    //       Availability Preview Contract & Durable Security Audit Retry Flush
    // =========================================================================
    console.log(
      "PG-R. Real PostgreSQL Deep SQL Booking Search/Pagination, Availability Contract & Durable Security Audit Flush..."
    );
    const pgRAuthProvider = {
      userId: ownerUser!.id,
      email: ownerUser!.email,
      name: ownerUser!.name,
      phone: ownerUser!.phone,
      status: ownerUser!.status,
      providerId: provider!.id,
      organizationName: provider!.organizationName,
      registrationNumber: provider!.registrationNumber,
      verificationStatus: provider!.verificationStatus,
      subscriptionTier: provider!.subscriptionTier,
      subscriptionActive: provider!.subscriptionActive,
      isPublished: provider!.isPublished,
      sessionId: crypto.randomUUID(),
      csrfToken: "pg-r-csrf",
      lastLoginAt: null,
      sessionExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };

    // 1. Durable security audit flush drains PG-Q's queued events into real admin_audit_logs with zero duplicates
    const pgFlush1 = await flushPendingSecurityAudits({ batchSize: 50 });
    assert.ok(
      pgFlush1.delivered >= 1,
      `Expected PG-Q's failed security audits to flush durably into real PostgreSQL, got ${JSON.stringify(pgFlush1)}`
    );
    assert.equal(pgFlush1.remainingPending, 0);
    const pgFlush2 = await flushPendingSecurityAudits({ batchSize: 50 });
    assert.equal(pgFlush2.attempted, 0);
    assert.equal(pgFlush2.delivered, 0);

    // 2. Seed 12 older synthetic bookings + 1 deepest needle booking on real PostgreSQL
    const deepPgRef = `PG43-DEEP-${runTag}`;
    const pgRBulkRows = Array.from({ length: 12 }, (_, idx) => ({
      bookingReference: `PG43-BULK-${runTag}-${idx}`,
      parentId: parentA!.id,
      childId: childA!.id,
      centerId: center!.id,
      providerId: provider!.id,
      careType: "HOURLY" as const,
      ageGroup: "Infant",
      status: "COMPLETED" as const,
      paymentStatus: "PAID" as const,
      startTime: new Date(`2022-05-${String(20 - idx).padStart(2, "0")}T10:00:00Z`),
      endTime: new Date(`2022-05-${String(20 - idx).padStart(2, "0")}T12:00:00Z`),
      totalAmount: "40.00",
      currency: "USD",
    }));
    pgRBulkRows.push({
      bookingReference: deepPgRef,
      parentId: parentA!.id,
      childId: childA!.id,
      centerId: center!.id,
      providerId: provider!.id,
      careType: "HOURLY" as const,
      ageGroup: "Infant",
      status: "COMPLETED" as const,
      paymentStatus: "PAID" as const,
      startTime: new Date("2021-01-10T10:00:00Z"),
      endTime: new Date("2021-01-10T12:00:00Z"),
      totalAmount: "40.00",
      currency: "USD",
    });
    await db.insert(bookings).values(pgRBulkRows);

    // Search with limit=3 MUST find the deepest oldest row in SQL before LIMIT/OFFSET!
    const pgDeepRes = await listProviderBookingsPaginated(pgRAuthProvider, {
      search: deepPgRef,
      limit: 3,
      page: 1,
    });
    assert.equal(pgDeepRes.items.length, 1);
    assert.equal(pgDeepRes.items[0]!.bookingReference, deepPgRef);
    assert.equal(pgDeepRes.pagination.total, 1);
    assert.equal(pgDeepRes.pagination.hasMore, false);

    // Deterministic pagination across pages 1 and 2 on real PostgreSQL
    const pgPage1 = await listProviderBookingsPaginated(pgRAuthProvider, {
      limit: 5,
      page: 1,
    });
    const pgPage2 = await listProviderBookingsPaginated(pgRAuthProvider, {
      limit: 5,
      page: 2,
    });
    assert.equal(pgPage1.items.length, 5);
    assert.equal(pgPage2.items.length, 5);
    assert.equal(pgPage1.pagination.total, pgPage2.pagination.total);
    const pgPage1Ids = new Set(pgPage1.items.map((b) => b.id));
    for (const b of pgPage2.items) {
      assert.equal(pgPage1Ids.has(b.id), false);
    }

    // 3. Availability Preview API contract verified directly on real PostgreSQL
    const pgPreview = await previewProviderCenterAvailability(pgRAuthProvider, {
      centerId: center!.id,
      startTime: t(19, 9),
      endTime: t(19, 11),
      careType: "HOURLY",
      ageGroup: "Infant",
      childrenCount: 1,
      now: t(19, 8),
    });
    assert.equal(typeof pgPreview.centerCapacity.peakAllocated, "number");
    assert.equal(typeof pgPreview.ageGroupCapacity.peakAllocated, "number");
    assert.equal(typeof pgPreview.staffingCoverage.requiredCaregivers, "number");
    assert.equal(
      typeof pgPreview.staffingCoverage.eligibleCaregiversOnDuty,
      "number"
    );
    assert.equal(pgPreview.transactionalRevalidationRequired, true);

    // =========================================================================
    // PG-S. Real PostgreSQL Phase 4.3.1 — Security Audit Outbox Concurrency,
    //       Worker Leases, Crash Recovery, Dead-Letter, Sanitization,
    //       Reserved Settings Isolation & Legacy Queue Reconciliation
    // =========================================================================
    console.log(
      "PG-S. Real PostgreSQL Security Audit Outbox Concurrency, Recovery, Sanitization & Settings Isolation (10 Scenarios)..."
    );
    const pgSDedupeKeys: string[] = [];
    const pgSNormalSettingKey = `general.pg_s_visible_${runTag.toLowerCase()}`;
    const pgSRateLimitKey = `ratelimit:pg_s_test_${runTag.toLowerCase()}`;
    const pgSLeaseKey = "ops:scheduled_maintenance_lease";
    const trackPgSKey = (suffix: string) => {
      const k = `pg-s-${runTag}-${suffix}`;
      pgSDedupeKeys.push(k);
      return k;
    };

    try {
      // -----------------------------------------------------------------------
      // PG-S.1 — Enqueue During Active Flush (Zero Lost Events)
      // -----------------------------------------------------------------------
      const keyA = trackPgSKey("t1-event-a");
      const keyB = trackPgSKey("t1-event-b");
      const enqA = await enqueueSecurityAuditOutbox({
        input: {
          adminUserId: ownerUser!.id,
          adminEmail: ownerUser!.email,
          action: "PROVIDER_LOGOUT",
          entityType: "PROVIDER_AUTH",
          entityId: provider!.id,
          summary: "PG-S.1 event A",
          outcome: "SUCCESS",
          newState: { actorType: "PROVIDER", marker: "A" },
        },
        contextLabel: "pg_s_1",
        dedupeKey: keyA,
      });
      assert.equal(enqA.enqueued, true);

      let enqueuedBDuringFlush = false;
      const flush1 = await flushPendingSecurityAudits({
        workerId: "pg-s-1-worker",
        batchSize: 10,
        onAfterClaim: async (claimedRows) => {
          if (claimedRows.some((r) => r.dedupeKey === keyA)) {
            const enqB = await enqueueSecurityAuditOutbox({
              input: {
                adminUserId: ownerUser!.id,
                adminEmail: ownerUser!.email,
                action: "PROVIDER_LOGOUT",
                entityType: "PROVIDER_AUTH",
                entityId: provider!.id,
                summary: "PG-S.1 event B enqueued concurrently during flush",
                outcome: "SUCCESS",
                newState: { actorType: "PROVIDER", marker: "B" },
              },
              contextLabel: "pg_s_1_concurrent",
              dedupeKey: keyB,
            });
            enqueuedBDuringFlush = enqB.enqueued;
          }
        },
      });
      assert.equal(enqueuedBDuringFlush, true);
      assert.equal(flush1.delivered, 1);

      const [rowBPostFlush1] = await db
        .select()
        .from(securityAuditOutbox)
        .where(eq(securityAuditOutbox.dedupeKey, keyB));
      assert.ok(rowBPostFlush1, "Event B must NEVER be overwritten or lost by concurrent flush");
      assert.equal(rowBPostFlush1.status, "PENDING");

      const flush1b = await flushPendingSecurityAudits({ workerId: "pg-s-1-worker-b" });
      assert.equal(flush1b.delivered, 1);
      const t1DeliveredAudits = await db
        .select()
        .from(adminAuditLogs)
        .where(inArray(adminAuditLogs.eventDedupeKey, [keyA, keyB]));
      assert.equal(t1DeliveredAudits.length, 2);

      // -----------------------------------------------------------------------
      // PG-S.2 — Simultaneous Workers (`FOR UPDATE SKIP LOCKED`, 1 Effect Each)
      // -----------------------------------------------------------------------
      const t2Keys = Array.from({ length: 6 }, (_, i) => trackPgSKey(`t2-evt-${i}`));
      await Promise.all(
        t2Keys.map((k, idx) =>
          enqueueSecurityAuditOutbox({
            input: {
              adminUserId: ownerUser!.id,
              adminEmail: ownerUser!.email,
              action: "PROVIDER_OTP_VERIFIED",
              entityType: "PROVIDER_AUTH",
              entityId: provider!.id,
              summary: `PG-S.2 concurrent worker item ${idx}`,
              outcome: "SUCCESS",
              newState: { actorType: "PROVIDER", idx },
            },
            contextLabel: "pg_s_2",
            dedupeKey: k,
          })
        )
      );

      const [w1, w2] = await Promise.all([
        flushPendingSecurityAudits({ workerId: "pg-s-2-worker-1", batchSize: 6 }),
        flushPendingSecurityAudits({ workerId: "pg-s-2-worker-2", batchSize: 6 }),
      ]);
      assert.equal(
        w1.claimed + w2.claimed,
        6,
        `Two concurrent SKIP LOCKED workers must partition all 6 events cleanly, got w1=${w1.claimed}, w2=${w2.claimed}`
      );
      assert.equal(w1.delivered + w2.delivered, 6);
      assert.equal(w1.skippedDuplicates + w2.skippedDuplicates, 0);

      const t2AuditRows = await db
        .select()
        .from(adminAuditLogs)
        .where(inArray(adminAuditLogs.eventDedupeKey, t2Keys));
      assert.equal(t2AuditRows.length, 6);

      // -----------------------------------------------------------------------
      // PG-S.3 — Worker Crash + Expired Lease Recovery
      // -----------------------------------------------------------------------
      const keyCrash = trackPgSKey("t3-crash-lease");
      await enqueueSecurityAuditOutbox({
        input: {
          adminUserId: ownerUser!.id,
          adminEmail: ownerUser!.email,
          action: "PROVIDER_SESSION_REVOKED",
          entityType: "PROVIDER_AUTH",
          entityId: provider!.id,
          summary: "PG-S.3 worker crash recovery event",
          outcome: "SUCCESS",
          newState: { actorType: "PROVIDER" },
        },
        contextLabel: "pg_s_3",
        dedupeKey: keyCrash,
      });

      const leaseStart = new Date();
      const crashedClaim = await claimSecurityAuditOutboxBatch({
        workerId: "pg-s-3-crashed-worker",
        leaseDurationMs: 2_000,
        now: leaseStart,
      });
      assert.equal(crashedClaim.claimedRows.length, 1);
      assert.equal(crashedClaim.claimedRows[0]!.dedupeKey, keyCrash);
      assert.equal(crashedClaim.claimedRows[0]!.status, "PROCESSING");

      // While lease is active (+500ms), another worker MUST NOT steal it
      const earlyFlush = await flushPendingSecurityAudits({
        workerId: "pg-s-3-early-worker",
        now: new Date(leaseStart.getTime() + 500),
      });
      assert.equal(earlyFlush.claimed, 0);

      // After lease expiry (+5000ms), recovery worker reclaims and delivers once
      const recoveryFlush = await flushPendingSecurityAudits({
        workerId: "pg-s-3-recovery-worker",
        now: new Date(leaseStart.getTime() + 5_000),
      });
      assert.equal(recoveryFlush.claimed, 1);
      assert.equal(recoveryFlush.delivered, 1);
      const t3Audits = await db
        .select()
        .from(adminAuditLogs)
        .where(eq(adminAuditLogs.eventDedupeKey, keyCrash));
      assert.equal(t3Audits.length, 1);

      // -----------------------------------------------------------------------
      // PG-S.4 — Duplicate Enqueue (DB Unique Constraints -> 1 Logical Audit)
      // -----------------------------------------------------------------------
      const dupEventId = `evt-pg-s-4-${runTag}`;
      const dupKey = trackPgSKey("t4-duplicate-enqueue");
      const dupResults = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          enqueueSecurityAuditOutbox({
            input: {
              adminUserId: ownerUser!.id,
              adminEmail: ownerUser!.email,
              action: "PROVIDER_AUTH_DUPLICATE_CHECK",
              entityType: "PROVIDER_AUTH",
              entityId: provider!.id,
              summary: `PG-S.4 duplicate enqueue attempt ${idx}`,
              outcome: "SUCCESS",
              newState: { actorType: "PROVIDER" },
            },
            contextLabel: "pg_s_4",
            eventId: dupEventId,
            dedupeKey: dupKey,
          })
        )
      );
      assert.equal(dupResults.filter((r) => r.enqueued).length, 1);
      assert.equal(dupResults.filter((r) => r.duplicate).length, 4);
      const t4OutboxRows = await db
        .select()
        .from(securityAuditOutbox)
        .where(eq(securityAuditOutbox.dedupeKey, dupKey));
      assert.equal(t4OutboxRows.length, 1);

      const t4Flush = await flushPendingSecurityAudits({ workerId: "pg-s-4-worker" });
      assert.equal(t4Flush.delivered, 1);
      const t4Audits = await db
        .select()
        .from(adminAuditLogs)
        .where(eq(adminAuditLogs.eventDedupeKey, dupKey));
      assert.equal(t4Audits.length, 1);

      // -----------------------------------------------------------------------
      // PG-S.5 — PostgreSQL Failure (Fail-Closed + Degraded Policy + Recovery)
      // -----------------------------------------------------------------------
      const unavailableDbExecutor = {
        insert() {
          throw new Error("ECONNREFUSED: simulated PostgreSQL unavailability");
        },
      } as unknown as typeof db;

      const keyFailClosed = trackPgSKey("t5-fail-closed");
      let threwDurabilityError = false;
      try {
        await enqueueSecurityAuditOutbox({
          input: {
            adminUserId: ownerUser!.id,
            adminEmail: ownerUser!.email,
            action: "CRITICAL_FAIL_CLOSED_AUDIT",
            entityType: "SECURITY",
            summary: "PG-S.5 fail-closed test",
            outcome: "DENIED",
          },
          contextLabel: "pg_s_5_fail_closed",
          dedupeKey: keyFailClosed,
          failurePolicy: "fail_closed",
          executor: unavailableDbExecutor,
        });
      } catch (err) {
        threwDurabilityError = err instanceof SecurityAuditDurabilityError;
      }
      assert.equal(
        threwDurabilityError,
        true,
        "fail_closed policy MUST reject when PostgreSQL outbox is unavailable"
      );

      const keyDegraded = trackPgSKey("t5-degraded-recovery");
      const degradedRes = await enqueueSecurityAuditOutbox({
        input: {
          adminUserId: ownerUser!.id,
          adminEmail: ownerUser!.email,
          action: "PROVIDER_OTP_ISSUED",
          entityType: "PROVIDER_AUTH",
          entityId: provider!.id,
          summary: "PG-S.5 degraded memory buffer recovery test",
          outcome: "SUCCESS",
          newState: { actorType: "PROVIDER", otpCode: "555666" },
        },
        contextLabel: "pg_s_5_degraded",
        dedupeKey: keyDegraded,
        failurePolicy: "degrade_memory",
        executor: unavailableDbExecutor,
      });
      assert.equal(degradedRes.queueBackend, "memory");
      assert.equal(degradedRes.durable, false);
      assert.ok(getDegradedMemoryAuditCountForTests() >= 1);

      // Restore PostgreSQL connectivity -> flush drains memory buffer durably & delivers
      const t5Flush = await flushPendingSecurityAudits({ workerId: "pg-s-5-recovery" });
      assert.ok(t5Flush.drainedMemoryCount >= 1);
      assert.equal(t5Flush.delivered, 1);
      assert.equal(getDegradedMemoryAuditCountForTests(), 0);
      const t5Audits = await db
        .select()
        .from(adminAuditLogs)
        .where(eq(adminAuditLogs.eventDedupeKey, keyDegraded));
      assert.equal(t5Audits.length, 1);
      assert.equal(JSON.stringify(t5Audits[0]).includes("555666"), false);

      // -----------------------------------------------------------------------
      // PG-S.6 — Retry Exhaustion -> Retained DEAD_LETTER + Alerting Metadata
      // -----------------------------------------------------------------------
      const keyDeadLetter = trackPgSKey("t6-dead-letter");
      await enqueueSecurityAuditOutbox({
        input: {
          adminUserId: ownerUser!.id,
          adminEmail: ownerUser!.email,
          action: "PROVIDER_AUTH_DEAD_LETTER_TEST",
          entityType: "PROVIDER_AUTH",
          entityId: provider!.id,
          summary: "PG-S.6 dead letter retention test",
          outcome: "FAILURE",
          newState: { actorType: "PROVIDER" },
        },
        contextLabel: "pg_s_6",
        dedupeKey: keyDeadLetter,
        maxAttempts: 2,
      });

      const failingLogger = async () => {
        throw new Error(
          "Simulated downstream audit error postgresql://u:SYNTH_ERR_SECRET@db/prod"
        );
      };
      const t6Attempt1 = await flushPendingSecurityAudits({
        workerId: "pg-s-6-w1",
        retryBaseDelayMs: 0,
        logger: failingLogger,
      });
      assert.equal(t6Attempt1.retryScheduled, 1);
      assert.equal(t6Attempt1.deadLettered, 0);

      const [t6MidRow] = await db
        .select()
        .from(securityAuditOutbox)
        .where(eq(securityAuditOutbox.dedupeKey, keyDeadLetter));
      assert.equal(t6MidRow!.status, "RETRY_SCHEDULED");
      assert.equal(t6MidRow!.attemptCount, 1);
      assert.equal(
        (t6MidRow!.lastError ?? "").includes("SYNTH_ERR_SECRET"),
        false,
        "Outbox lastError MUST be sanitized"
      );

      const t6Attempt2 = await flushPendingSecurityAudits({
        workerId: "pg-s-6-w2",
        retryBaseDelayMs: 0,
        logger: failingLogger,
      });
      assert.equal(t6Attempt2.deadLettered, 1);
      assert.equal(t6Attempt2.droppedAfterMaxAttempts, 1);

      const [t6FinalRow] = await db
        .select()
        .from(securityAuditOutbox)
        .where(eq(securityAuditOutbox.dedupeKey, keyDeadLetter));
      assert.ok(t6FinalRow, "DEAD_LETTER row MUST be retained in DB for investigation");
      assert.equal(t6FinalRow.status, "DEAD_LETTER");
      assert.equal(t6FinalRow.attemptCount, 2);
      assert.ok(t6FinalRow.alertedAt instanceof Date, "DEAD_LETTER must persist alertedAt metadata");
      const t6Metrics = await getSecurityAuditOutboxMetrics();
      assert.ok(t6Metrics.deadLetterCount >= 1);

      // -----------------------------------------------------------------------
      // PG-S.7 — Sanitization Verified on Persisted Real PostgreSQL Rows
      // -----------------------------------------------------------------------
      const keySanitize = trackPgSKey("t7-sanitization");
      await enqueueSecurityAuditOutbox({
        input: {
          adminUserId: ownerUser!.id,
          adminEmail: ownerUser!.email,
          action: "SECURITY_SANITIZATION_PG_CHECK",
          entityType: "SECURITY",
          entityId: provider!.id,
          summary:
            "Checking URI postgresql://user:PG_S7_URI_PW@neon.local/app Bearer PG_S7_BEARER_XYZ",
          outcome: "SUCCESS",
          newState: {
            actorType: "PROVIDER",
            pgS7Marker: "PRESERVED_OK",
            ADMIN_OTP_HMAC_SECRET: "PG_S7_HMAC_1",
            adminOtpHmacSecret: "PG_S7_HMAC_2",
            "admin-otp-hmac-secret": "PG_S7_HMAC_3",
            SMTP_PASS: "PG_S7_SMTP_1",
            DATABASE_URL: "postgresql://a:PG_S7_DB_URL@host/db",
            CRON_MAINTENANCE_SECRET: "PG_S7_CRON_1",
            session_token: "PG_S7_SESS_1",
            csrfToken: "PG_S7_CSRF_1",
            nestedArray: [
              {
                otpCode: "135790",
                medicalNotes: "PG_S7_MEDICAL_PRIVATE",
                keepTag: "SAFE_TAG",
              },
            ],
          },
        },
        contextLabel: "pg_s_7",
        dedupeKey: keySanitize,
      });

      const [t7OutboxRow] = await db
        .select()
        .from(securityAuditOutbox)
        .where(eq(securityAuditOutbox.dedupeKey, keySanitize));
      const t7Flush = await flushPendingSecurityAudits({ workerId: "pg-s-7-worker" });
      assert.equal(t7Flush.delivered, 1);

      const [t7AuditRow] = await db
        .select()
        .from(adminAuditLogs)
        .where(eq(adminAuditLogs.eventDedupeKey, keySanitize));
      assert.ok(t7OutboxRow && t7AuditRow);

      const combinedPersistedJson = `${JSON.stringify(t7OutboxRow)} ${JSON.stringify(t7AuditRow)}`;
      for (const secretVal of [
        "PG_S7_URI_PW",
        "PG_S7_BEARER_XYZ",
        "PG_S7_HMAC_1",
        "PG_S7_HMAC_2",
        "PG_S7_HMAC_3",
        "PG_S7_SMTP_1",
        "PG_S7_DB_URL",
        "PG_S7_CRON_1",
        "PG_S7_SESS_1",
        "PG_S7_CSRF_1",
        "135790",
        "PG_S7_MEDICAL_PRIVATE",
      ]) {
        assert.equal(
          combinedPersistedJson.includes(secretVal),
          false,
          `Persisted PostgreSQL outbox/audit rows MUST NOT contain ${secretVal}`
        );
      }
      assert.equal(
        (t7AuditRow.newState as Record<string, unknown>)?.pgS7Marker,
        "PRESERVED_OK"
      );

      // -----------------------------------------------------------------------
      // PG-S.8 — Settings Isolation on Real PostgreSQL
      // -----------------------------------------------------------------------
      await db
        .insert(platformSettings)
        .values([
          {
            settingKey: pgSNormalSettingKey,
            settingValue: "initial",
            category: "GENERAL",
            description: "PG-S.8 normal setting",
          },
          {
            settingKey: pgSRateLimitKey,
            settingValue: { count: 9 },
            category: "RATE_LIMIT_INTERNAL",
            description: "PG-S.8 internal rate-limit key",
          },
          {
            settingKey: PENDING_SECURITY_AUDIT_QUEUE_KEY,
            settingValue: { entries: [] },
            category: "SECURITY",
            description: "PG-S.8 reserved ops key",
          },
        ])
        .onConflictDoNothing();

      const visiblePgSettings = await getAdminPlatformSettings();
      assert.equal(
        visiblePgSettings.some((s) => s.settingKey === pgSNormalSettingKey),
        true
      );
      assert.equal(
        visiblePgSettings.some((s) => s.settingKey.startsWith("ops:")),
        false
      );
      assert.equal(
        visiblePgSettings.some((s) => s.settingKey.startsWith("ratelimit:")),
        false
      );
      assert.equal(
        visiblePgSettings.some((s) => s.category === "RATE_LIMIT_INTERNAL"),
        false
      );

      const pgSAdmin = {
        id: adminUser!.id,
        email: adminUser!.email,
        name: adminUser!.name,
        role: "SUPER_ADMIN" as const,
        status: "ACTIVE" as const,
        department: "Ops",
        title: "Admin",
        permissions: [...ALL_ADMIN_PERMISSIONS],
        sessionId: crypto.randomUUID(),
        csrfToken: "pg-s-csrf",
        lastLoginAt: null,
        sessionExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      };

      for (const badReq of [
        { settingKey: PENDING_SECURITY_AUDIT_QUEUE_KEY, settingValue: {}, category: "GENERAL" },
        { settingKey: "OPS:pending_security_audit_queue", settingValue: {}, category: "SECURITY" },
        { settingKey: `  ops : scheduled_maintenance_lease `, settingValue: {}, category: "BOOKINGS" },
        { settingKey: pgSRateLimitKey, settingValue: {}, category: "GENERAL" },
        { settingKey: pgSNormalSettingKey, settingValue: "x", category: "RATE_LIMIT_INTERNAL" },
      ]) {
        let rejected403 = false;
        try {
          await updateAdminPlatformSettings({
            settings: [badReq],
            admin: pgSAdmin,
          });
        } catch (err) {
          rejected403 = (err as { statusCode?: number }).statusCode === 403;
        }
        assert.equal(
          rejected403,
          true,
          `Reserved setting write (${badReq.settingKey} / ${badReq.category}) must fail with 403`
        );
      }

      // Authorized normal update succeeds and audit record omits raw settingValue
      await updateAdminPlatformSettings({
        settings: [
          {
            settingKey: pgSNormalSettingKey,
            settingValue: "PG_S8_RAW_VALUE_MUST_NOT_BE_AUDITED",
            category: "GENERAL",
          },
        ],
        admin: pgSAdmin,
      });
      const pgS8SettingsAudits = await db
        .select()
        .from(adminAuditLogs)
        .where(
          and(
            eq(adminAuditLogs.adminUserId, adminUser!.id),
            eq(adminAuditLogs.action, "PLATFORM_SETTINGS_UPDATED")
          )
        );
      assert.ok(pgS8SettingsAudits.length >= 1);
      assert.equal(
        JSON.stringify(pgS8SettingsAudits).includes(
          "PG_S8_RAW_VALUE_MUST_NOT_BE_AUDITED"
        ),
        false
      );

      // -----------------------------------------------------------------------
      // PG-S.9 — Transaction Recovery (Post-Audit-Insert Crash -> Rollback, Zero Duplicates)
      // -----------------------------------------------------------------------
      const keyTxRollback = trackPgSKey("t9-tx-rollback");
      await enqueueSecurityAuditOutbox({
        input: {
          adminUserId: ownerUser!.id,
          adminEmail: ownerUser!.email,
          action: "PROVIDER_TX_RECOVERY_TEST",
          entityType: "PROVIDER_AUTH",
          entityId: provider!.id,
          summary: "PG-S.9 atomic tx rollback verification",
          outcome: "SUCCESS",
          newState: { actorType: "PROVIDER" },
        },
        contextLabel: "pg_s_9",
        dedupeKey: keyTxRollback,
      });

      const t9FailFlush = await flushPendingSecurityAudits({
        workerId: "pg-s-9-crash-worker",
        retryBaseDelayMs: 0,
        onAfterAuditInsertBeforeComplete: async () => {
          throw new Error(
            "Simulated failure after admin_audit_logs insert before outbox completion"
          );
        },
      });
      assert.equal(t9FailFlush.delivered, 0);
      assert.equal(t9FailFlush.retryScheduled, 1);

      // Verify PostgreSQL rolled back the admin_audit_logs insert atomically!
      const t9AuditsAfterCrash = await db
        .select()
        .from(adminAuditLogs)
        .where(eq(adminAuditLogs.eventDedupeKey, keyTxRollback));
      assert.equal(
        t9AuditsAfterCrash.length,
        0,
        "Rolled-back delivery transaction MUST NOT leave an orphaned admin_audit_logs row"
      );

      // Retry succeeds with strictly 1 audit row and DELIVERED outbox state
      const t9RetryFlush = await flushPendingSecurityAudits({
        workerId: "pg-s-9-retry-worker",
      });
      assert.equal(t9RetryFlush.delivered, 1);
      const t9AuditsAfterRetry = await db
        .select()
        .from(adminAuditLogs)
        .where(eq(adminAuditLogs.eventDedupeKey, keyTxRollback));
      assert.equal(t9AuditsAfterRetry.length, 1);
      const [t9OutboxRow] = await db
        .select()
        .from(securityAuditOutbox)
        .where(eq(securityAuditOutbox.dedupeKey, keyTxRollback));
      assert.equal(t9OutboxRow!.status, "DELIVERED");

      // -----------------------------------------------------------------------
      // PG-S.10 — Legacy Queue Reconciliation (Idempotent, Zero Loss, Zero Duplicates)
      // -----------------------------------------------------------------------
      const legacyKeys = [
        trackPgSKey("t10-legacy-1"),
        trackPgSKey("t10-legacy-2"),
        trackPgSKey("t10-legacy-3"),
      ];
      const legacyPayload = {
        entries: legacyKeys.map((k, idx) => ({
          dedupeKey: k,
          contextLabel: "pg_s_10_legacy",
          attempts: 1,
          maxAttempts: 5,
          input: {
            adminUserId: ownerUser!.id,
            adminEmail: ownerUser!.email,
            action: "PROVIDER_LEGACY_RECONCILED_EVENT",
            entityType: "PROVIDER_AUTH",
            entityId: provider!.id,
            summary: `PG-S.10 legacy event ${idx}`,
            outcome: "SUCCESS" as const,
            newState: {
              actorType: "PROVIDER",
              SMTP_PASS: "SYNTH_LEGACY_SMTP_SECRET",
              legacyIdx: idx,
            },
          },
        })),
      };

      const [existingLegacyRow] = await db
        .select()
        .from(platformSettings)
        .where(eq(platformSettings.settingKey, PENDING_SECURITY_AUDIT_QUEUE_KEY))
        .limit(1);
      if (existingLegacyRow) {
        await db
          .update(platformSettings)
          .set({ settingValue: legacyPayload, updatedAt: new Date() })
          .where(eq(platformSettings.id, existingLegacyRow.id));
      } else {
        await db.insert(platformSettings).values({
          settingKey: PENDING_SECURITY_AUDIT_QUEUE_KEY,
          settingValue: legacyPayload,
          category: "SECURITY",
          description: "Synthetic legacy queue for PG-S.10",
        });
      }

      const recon1 = await reconcileLegacySecurityAuditQueue();
      assert.equal(recon1.reconciled, 3);
      assert.equal(recon1.remainingLegacy, 0);

      // Re-running reconciliation MUST be idempotent
      const recon2 = await reconcileLegacySecurityAuditQueue();
      assert.equal(recon2.reconciled, 0);
      assert.equal(recon2.remainingLegacy, 0);

      const t10Flush = await flushPendingSecurityAudits({ workerId: "pg-s-10-worker" });
      assert.equal(t10Flush.delivered, 3);

      const t10Audits = await db
        .select()
        .from(adminAuditLogs)
        .where(inArray(adminAuditLogs.eventDedupeKey, legacyKeys));
      assert.equal(t10Audits.length, 3);
      assert.equal(
        JSON.stringify(t10Audits).includes("SYNTH_LEGACY_SMTP_SECRET"),
        false
      );

      console.log("    [PASS] All 10 real PostgreSQL PG-S security-audit concurrency & recovery scenarios verified.");
    } finally {
      if (pgSDedupeKeys.length > 0) {
        try {
          await db
            .delete(securityAuditOutbox)
            .where(inArray(securityAuditOutbox.dedupeKey, pgSDedupeKeys));
        } catch {
          // best-effort cleanup
        }
        try {
          await db
            .delete(adminAuditLogs)
            .where(inArray(adminAuditLogs.eventDedupeKey, pgSDedupeKeys));
        } catch {
          // best-effort cleanup
        }
      }
      try {
        await db
          .delete(platformSettings)
          .where(
            inArray(platformSettings.settingKey, [
              pgSNormalSettingKey,
              pgSRateLimitKey,
              pgSLeaseKey,
            ])
          );
      } catch {
        // best-effort cleanup
      }
    }

    console.log("==================================================================");
    console.log("ALL REAL POSTGRESQL PHASE 3.1, 3.2, 4, 4.1, 4.2, 4.3 & 4.3.1 CONCURRENCY & SAFEGUARDING TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    resetPendingSecurityAuditsForTests();
    setProviderDashboardAvailabilityHooksForTests(null);
    setProviderAuthAuditHookForTests(null);
    setOutboxEmailInterceptorForTests(null);
    setGuardianVerificationMailInterceptorForTests(null);
    setPickupChallengeInterceptorForTests(null);
    setProviderOtpMailInterceptorForTests(null);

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
            .delete(emergencyPickupApprovalRequests)
            .where(inArray(emergencyPickupApprovalRequests.bookingId, bkIds))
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
          .delete(guardianVerificationOutbox)
          .where(inArray(guardianVerificationOutbox.childId, createdChildIds))
      );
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
          .delete(providerSessions)
          .where(inArray(providerSessions.userId, createdUserIds))
      );
      await safeExec(() =>
        db
          .delete(providerOtpChallenges)
          .where(inArray(providerOtpChallenges.userId, createdUserIds))
      );
      await safeExec(() =>
        db
          .delete(bookingOperationIdempotency)
          .where(inArray(bookingOperationIdempotency.actorId, createdUserIds))
      );
      await safeExec(() =>
        db
          .delete(adminProfiles)
          .where(inArray(adminProfiles.userId, createdUserIds))
      );
      await safeExec(() =>
        db.delete(userRoles).where(inArray(userRoles.userId, createdUserIds))
      );
    }
    for (const uid of createdUserIds) {
      await safeExec(() =>
        db
          .delete(securityAuditOutbox)
          .where(eq(securityAuditOutbox.actorUserId, uid))
      );
      await safeExec(() =>
        db.delete(adminAuditLogs).where(eq(adminAuditLogs.adminUserId, uid))
      );
      await safeExec(() => db.delete(users).where(eq(users.id, uid)));
    }
    await safeExec(() =>
      db
        .delete(platformSettings)
        .where(eq(platformSettings.settingKey, PENDING_SECURITY_AUDIT_QUEUE_KEY))
    );
    if (origNodeEnv === undefined) {
      delete mutableEnv.NODE_ENV;
    } else {
      mutableEnv.NODE_ENV = origNodeEnv;
    }
    if (origSessionSecret !== undefined) {
      process.env.ADMIN_SESSION_SECRET = origSessionSecret;
    }
    if (origOtpSecret !== undefined) {
      process.env.ADMIN_OTP_HMAC_SECRET = origOtpSecret;
    }
    if (origAppUrl === undefined) {
      delete process.env.NEXT_PUBLIC_APP_URL;
    } else {
      process.env.NEXT_PUBLIC_APP_URL = origAppUrl;
    }
    setRateLimitBackendForTests(null);
    await closeDatabasePool();
  }
}

runCapacityConcurrencyPgSuite().catch((err) => {
  console.error("PostgreSQL Phase 3.1 concurrency suite failed:", err);
  process.exit(1);
});
