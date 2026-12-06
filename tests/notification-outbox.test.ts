import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { setDatabaseInstanceForTests } from "../config/db";
import {
  bookingNotificationOutbox,
  bookings,
  capacityRules,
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
import {
  enqueueBookingNotification,
  flushBookingNotificationOutbox,
  setBookingEmailInterceptorForTests,
} from "../server/services/booking-notifications.service";
import { createBooking } from "../server/services/booking.service";
import {
  processNotificationOutboxBatch,
  retryNotificationOutboxItem,
  setOutboxEmailInterceptorForTests,
  setOutboxWorkerHooksForTests,
} from "../server/services/notification-outbox.worker";
import { localWallTimeToUtc } from "../server/services/timezone.utils";
import {
  createPhase3MemoryDb,
  makeTestAdmin,
} from "./_helpers/phase3-memory-db";

async function runNotificationOutboxSuite() {
  console.log("==================================================================");
  console.log("Little Steps Phase 3.1 — Concurrency-Safe Notification Outbox Suite");
  console.log("==================================================================");

  const mem = createPhase3MemoryDb();
  setDatabaseInstanceForTests(mem.db);

  try {
    const admin = makeTestAdmin();
    const [parent] = await mem.db
      .insert(users)
      .values({
        email: "parent.notif@example.com",
        name: "Rohan Parent",
        role: "PARENT",
        status: "ACTIVE",
        emailVerified: true,
      })
      .returning();

    const [child] = await mem.db
      .insert(children)
      .values({
        parentId: parent.id,
        firstName: "Ira",
        ageGroup: "Toddler",
        ageMonths: 22,
        dateOfBirth: "2025-10-01",
        ageVerifiedAt: new Date("2027-01-01T00:00:00Z"),
        ageVerificationSource: "DOCUMENT_VERIFIED",
      })
      .returning();

    const [provider] = await mem.db
      .insert(providers)
      .values({
        ownerUserId: parent.id,
        organizationName: "BellCare Centres",
        registrationNumber: "REG-NTF-01",
        contactEmail: "ops@bellcare.example.com",
        contactPhone: "+15550188800",
        address: "50 Bell Ave",
        city: "Boston",
        state: "MA",
        postalCode: "02108",
        verificationStatus: "APPROVED",
        subscriptionActive: true,
        isPublished: true,
      })
      .returning();

    const [center] = await mem.db
      .insert(centers)
      .values({
        providerId: provider.id,
        name: "BellCare Beacon Hill",
        slug: "bellcare-beacon-hill",
        address: "50 Bell Ave",
        city: "Boston",
        state: "MA",
        postalCode: "02108",
        phone: "+15550188801",
        email: "beacon@bellcare.example.com",
        timezone: "America/New_York",
        ageGroupsSupported: ["Toddler"],
        approvedCapacity: 10,
        hourlyRate: "26.00",
        dailyRate: "160.00",
        currency: "USD",
        verificationStatus: "APPROVED",
        listingStatus: "ACTIVE",
      })
      .returning();

    await mem.db.insert(centerBookingPolicies).values({
      centerId: center.id,
      currency: "USD",
      hourlyRate: "26.00",
      fullDayRate: "160.00",
      overnightRate: "200.00",
      minimumCharge: "26.00",
    });
    await mem.db.insert(capacityRules).values({
      centerId: center.id,
      ageGroup: "Toddler",
      minAgeMonths: 12,
      maxAgeMonths: 35,
      maxChildren: 8,
      caregiverRatio: "1:4",
      isActive: true,
    });
    for (let dow = 0; dow <= 6; dow++) {
      await mem.db.insert(centerAvailabilityRules).values({
        centerId: center.id,
        dayOfWeek: dow,
        openTime: "07:00",
        closeTime: "20:00",
        supportedCareTypes: ["HOURLY"],
        isActive: true,
      });
    }
    const [cg] = await mem.db
      .insert(caregivers)
      .values({
        centerId: center.id,
        fullName: "Verified Caregiver",
        email: "cg@bellcare.example.com",
        roleTitle: "Educator",
        backgroundCheckStatus: "VERIFIED",
        isActive: true,
        verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
      })
      .returning();
    await mem.db.insert(caregiverShifts).values({
      caregiverId: cg.id,
      centerId: center.id,
      shiftStart: new Date("2027-09-01T00:00:00Z"),
      shiftEnd: new Date("2027-10-01T00:00:00Z"),
      supportedAgeGroups: ["Toddler"],
      maxConcurrentChildren: 6,
      status: "SCHEDULED",
    });

    console.log("N1. Testing SMTP Failure Preserves Committed Booking & Retry Never Duplicates In-App Notification...");
    let emailAttemptCounter = 0;
    setBookingEmailInterceptorForTests(async () => {
      emailAttemptCounter++;
      if (emailAttemptCounter === 1) {
        const timeoutErr = Object.assign(new Error("SMTP ETIMEDOUT"), {
          code: "ETIMEDOUT",
        });
        throw timeoutErr;
      }
    });

    const slotStart = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 14,
      hour: 9,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;
    const slotEnd = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 14,
      hour: 12,
      minute: 0,
      timeZone: "America/New_York",
    }).utcDate;

    const created = await createBooking({
      parentId: parent.id,
      childId: child.id,
      centerId: center.id,
      careType: "HOURLY",
      startTime: slotStart,
      endTime: slotEnd,
      confirmImmediately: true,
      admin,
    });

    // Booking MUST remain CONFIRMED despite email failure!
    const [persistedBk] = await mem.db
      .select()
      .from(bookings)
      .where(eq(bookings.id, created.booking.id));
    assert.equal(persistedBk?.status, "CONFIRMED");

    // In-app notification succeeded once, email scheduled for retry with exponential backoff
    const [outboxAfterFail] = await mem.db
      .select()
      .from(bookingNotificationOutbox)
      .where(eq(bookingNotificationOutbox.bookingId, created.booking.id));
    assert.ok(outboxAfterFail);
    assert.equal(outboxAfterFail.inAppStatus, "DELIVERED");
    assert.equal(outboxAfterFail.emailStatus, "RETRY_SCHEDULED");
    assert.equal(outboxAfterFail.status, "RETRY_SCHEDULED");
    assert.equal(outboxAfterFail.attempts, 1);

    const inAppRowsAfterFirstAttempt = (
      await mem.db.select().from(notifications)
    ).filter((n) => n.sourceOutboxId === outboxAfterFail.id);
    assert.equal(inAppRowsAfterFirstAttempt.length, 1);

    // Retry after nextAttemptAt elapses -> email succeeds AND in-app notification count stays 1!
    const futureRetryTime = new Date(
      outboxAfterFail.nextAttemptAt.getTime() + 5_000
    );
    const retryBatch = await processNotificationOutboxBatch({
      now: futureRetryTime,
      workerId: "worker-retry-1",
    });
    assert.equal(retryBatch.delivered, 1);

    const [outboxAfterRetry] = await mem.db
      .select()
      .from(bookingNotificationOutbox)
      .where(eq(bookingNotificationOutbox.id, outboxAfterFail.id));
    assert.equal(outboxAfterRetry?.status, "DELIVERED");
    assert.equal(outboxAfterRetry?.emailStatus, "SENT");
    assert.equal(outboxAfterRetry?.inAppStatus, "DELIVERED");

    const inAppRowsAfterSecondAttempt = (
      await mem.db.select().from(notifications)
    ).filter((n) => n.sourceOutboxId === outboxAfterFail.id);
    assert.equal(inAppRowsAfterSecondAttempt.length, 1);
    console.log("    [PASS] Committed booking preserved on SMTP timeout; retry delivered email with zero duplicate in-app rows.");

    console.log("N2. Testing Duplicate Enqueue Protection, Two Workers Disjoint Claiming & Crashed-Worker Lease Recovery...");
    const sentEmails: string[] = [];
    setOutboxEmailInterceptorForTests(async (input) => {
      sentEmails.push(`${input.bookingId}:${input.subject}`);
    });

    // Duplicate enqueue with same idempotencyKey returns existing outbox ID
    const dupId1 = await enqueueBookingNotification({
      bookingId: created.booking.id,
      recipientUserId: parent.id,
      recipientEmail: parent.email,
      audienceRole: "PARENT",
      eventType: "BOOKING_APPROACHING",
      title: "Reminder 1",
      message: "Upcoming care session",
      idempotencyKey: "REMINDER:DUP:1",
    });
    const dupId2 = await enqueueBookingNotification({
      bookingId: created.booking.id,
      recipientUserId: parent.id,
      recipientEmail: parent.email,
      audienceRole: "PARENT",
      eventType: "BOOKING_APPROACHING",
      title: "Reminder 1",
      message: "Upcoming care session",
      idempotencyKey: "REMINDER:DUP:1",
    });
    assert.equal(dupId1, dupId2);

    // Enqueue a second distinct item and let two workers claim batchSize=1 each
    const item2Id = await enqueueBookingNotification({
      bookingId: created.booking.id,
      recipientUserId: parent.id,
      recipientEmail: parent.email,
      audienceRole: "PARENT",
      eventType: "SCHEDULE_CHANGE_AFFECTED",
      title: "Schedule Notice",
      message: "Shift updated",
      idempotencyKey: "NOTICE:2",
    });
    assert.notEqual(dupId1, item2Id);

    const [w1, w2] = await Promise.all([
      processNotificationOutboxBatch({ batchSize: 1, workerId: "worker-A" }),
      processNotificationOutboxBatch({ batchSize: 1, workerId: "worker-B" }),
    ]);
    assert.equal(w1.delivered + w2.delivered, 2);
    assert.equal(sentEmails.length, 2);

    // Simulate worker crash AFTER persisting in-app notification & BEFORE email finishes
    const crashItemId = await enqueueBookingNotification({
      bookingId: created.booking.id,
      recipientUserId: parent.id,
      recipientEmail: parent.email,
      audienceRole: "PARENT",
      eventType: "BOOKING_RESCHEDULED",
      title: "Crash Recovery Test",
      message: "Testing lease recovery",
      idempotencyKey: "CRASH:TEST:1",
    });
    assert.ok(crashItemId);

    const crashNow = new Date();
    setOutboxWorkerHooksForTests({
      onAfterInAppPersisted: () => {
        throw new Error("SIMULATED_WORKER_CRASH mid-flight");
      },
    });
    await processNotificationOutboxBatch({
      outboxIds: [crashItemId],
      workerId: "crashing-worker",
      leaseDurationMs: 10_000,
      now: crashNow,
    });
    setOutboxWorkerHooksForTests(null);

    // Before lease expires, another worker MUST NOT steal the row
    const prematureRecovery = await processNotificationOutboxBatch({
      outboxIds: [crashItemId],
      workerId: "recovery-worker",
      now: new Date(crashNow.getTime() + 2_000),
    });
    assert.equal(prematureRecovery.claimed, 0);

    // After lease expires, recovery-worker claims it, does NOT duplicate in-app row, and sends email!
    const recoveredBatch = await processNotificationOutboxBatch({
      outboxIds: [crashItemId],
      workerId: "recovery-worker",
      now: new Date(crashNow.getTime() + 15_000),
    });
    assert.equal(recoveredBatch.delivered, 1);
    const crashInAppRows = (await mem.db.select().from(notifications)).filter(
      (n) => n.sourceOutboxId === crashItemId
    );
    assert.equal(crashInAppRows.length, 1);
    console.log("    [PASS] Deduplication, disjoint worker claiming, and crashed-worker lease recovery verified.");

    console.log("N3. Testing Max Attempts -> PERMANENTLY_FAILED & Manual Operator Retry...");
    setOutboxEmailInterceptorForTests(async () => {
      throw new Error("SMTP connection refused");
    });

    const maxFailId = await enqueueBookingNotification({
      bookingId: created.booking.id,
      recipientUserId: parent.id,
      recipientEmail: parent.email,
      audienceRole: "PARENT",
      eventType: "BOOKING_CANCELLED",
      title: "Max Retry Exhaustion",
      message: "Testing terminal failure state",
      idempotencyKey: "MAX:FAIL:1",
    });
    assert.ok(maxFailId);

    let cursorNow = new Date();
    for (let i = 0; i < 5; i++) {
      await processNotificationOutboxBatch({
        outboxIds: [maxFailId],
        baseBackoffMs: 1_000,
        now: cursorNow,
      });
      cursorNow = new Date(cursorNow.getTime() + 60 * 60_000);
    }

    const [exhausted] = await mem.db
      .select()
      .from(bookingNotificationOutbox)
      .where(eq(bookingNotificationOutbox.id, maxFailId));
    assert.equal(exhausted?.status, "PERMANENTLY_FAILED");
    assert.equal(exhausted?.emailStatus, "PERMANENTLY_FAILED");
    assert.equal(exhausted?.attempts, 5);

    // Restore healthy email transport and run manual operator retry
    setOutboxEmailInterceptorForTests(async () => {});
    const manualRetried = await retryNotificationOutboxItem({
      outboxId: maxFailId,
      admin,
    });
    assert.equal(manualRetried.item.status, "DELIVERED");
    assert.equal(manualRetried.item.emailStatus, "SENT");
    const maxFailInAppRows = (await mem.db.select().from(notifications)).filter(
      (n) => n.sourceOutboxId === maxFailId
    );
    assert.equal(maxFailInAppRows.length, 1);
    console.log("    [PASS] Exhausted retries transition to PERMANENTLY_FAILED; manual operator retry recovers cleanly.");

    console.log("N4. Testing Active Lease Preservation During Post-Commit Error Recovery & Same-Row Race...");
    const raceItemId = await enqueueBookingNotification({
      bookingId: created.booking.id,
      recipientUserId: parent.id,
      recipientEmail: parent.email,
      audienceRole: "PARENT",
      eventType: "BOOKING_APPROACHING",
      title: "Same Row Race",
      message: "Two workers race for the same outbox item",
      idempotencyKey: "SAME:ROW:RACE:1",
    });
    assert.ok(raceItemId);
    let raceEmailCount = 0;
    setOutboxEmailInterceptorForTests(async () => {
      raceEmailCount++;
    });
    const [raceW1, raceW2] = await Promise.all([
      processNotificationOutboxBatch({
        outboxIds: [raceItemId],
        batchSize: 1,
        workerId: "race-worker-1",
      }),
      processNotificationOutboxBatch({
        outboxIds: [raceItemId],
        batchSize: 1,
        workerId: "race-worker-2",
      }),
    ]);
    assert.equal(raceW1.claimed + raceW2.claimed, 1);
    assert.equal(raceW1.delivered + raceW2.delivered, 1);
    assert.equal(raceEmailCount, 1);

    // Seed 3 items: (a) active PROCESSING lease owned by another worker, (b) expired lease, (c) permanently failed
    const activeLeaseId = await enqueueBookingNotification({
      bookingId: created.booking.id,
      recipientUserId: parent.id,
      recipientEmail: parent.email,
      audienceRole: "PARENT",
      eventType: "BOOKING_CONFIRMED",
      title: "Active Other Worker Lease",
      message: "Owned by another worker",
      idempotencyKey: "LEASE:ACTIVE:OTHER",
    });
    const expiredLeaseId = await enqueueBookingNotification({
      bookingId: created.booking.id,
      recipientUserId: parent.id,
      recipientEmail: parent.email,
      audienceRole: "PARENT",
      eventType: "BOOKING_CONFIRMED",
      title: "Expired Lease",
      message: "Lease expired and recoverable",
      idempotencyKey: "LEASE:EXPIRED:OTHER",
    });
    const permFailedId = await enqueueBookingNotification({
      bookingId: created.booking.id,
      recipientUserId: parent.id,
      recipientEmail: parent.email,
      audienceRole: "PARENT",
      eventType: "BOOKING_CONFIRMED",
      title: "Permanently Failed Item",
      message: "Must never be revived by recovery",
      idempotencyKey: "LEASE:PERM:FAILED",
    });
    assert.ok(activeLeaseId && expiredLeaseId && permFailedId);

    const recoveryNow = new Date();
    const futureLease = new Date(recoveryNow.getTime() + 60_000);
    const pastLease = new Date(recoveryNow.getTime() - 10_000);

    await mem.db
      .update(bookingNotificationOutbox)
      .set({
        status: "PROCESSING",
        claimedByWorkerId: "worker-legit-active",
        claimedAt: recoveryNow,
        leaseExpiresAt: futureLease,
      })
      .where(eq(bookingNotificationOutbox.id, activeLeaseId));

    await mem.db
      .update(bookingNotificationOutbox)
      .set({
        status: "PROCESSING",
        claimedByWorkerId: "worker-crashed-old",
        claimedAt: new Date(recoveryNow.getTime() - 90_000),
        leaseExpiresAt: pastLease,
      })
      .where(eq(bookingNotificationOutbox.id, expiredLeaseId));

    await mem.db
      .update(bookingNotificationOutbox)
      .set({
        status: "PERMANENTLY_FAILED",
        attempts: 5,
        maxAttempts: 5,
      })
      .where(eq(bookingNotificationOutbox.id, permFailedId));

    // Trigger an unexpected DB update error during flushBookingNotificationOutbox claim -> enters catch recovery!
    mem.setFailNextUpdateOn(bookingNotificationOutbox);
    const flushErrRes = await flushBookingNotificationOutbox(
      [activeLeaseId, expiredLeaseId, permFailedId],
      { workerId: "post-commit-flusher-err", now: recoveryNow }
    );
    assert.equal(flushErrRes.deferredForRetry, true);

    const [afterActive] = await mem.db
      .select()
      .from(bookingNotificationOutbox)
      .where(eq(bookingNotificationOutbox.id, activeLeaseId));
    assert.equal(afterActive?.status, "PROCESSING");
    assert.equal(afterActive?.claimedByWorkerId, "worker-legit-active");
    assert.equal(
      afterActive?.leaseExpiresAt?.getTime(),
      futureLease.getTime(),
      "Active lease owned by another worker must NEVER be cleared by unrelated error recovery"
    );

    const [afterExpired] = await mem.db
      .select()
      .from(bookingNotificationOutbox)
      .where(eq(bookingNotificationOutbox.id, expiredLeaseId));
    assert.equal(afterExpired?.status, "RETRY_SCHEDULED");
    assert.equal(afterExpired?.claimedByWorkerId, null);

    const [afterPermFailed] = await mem.db
      .select()
      .from(bookingNotificationOutbox)
      .where(eq(bookingNotificationOutbox.id, permFailedId));
    assert.equal(
      afterPermFailed?.status,
      "PERMANENTLY_FAILED",
      "PERMANENTLY_FAILED item must NOT be reset to RETRY_SCHEDULED"
    );
    console.log("    [PASS] Active lease preserved, expired lease reclaimed, PERMANENTLY_FAILED untouched, and same-row race safe.");

    console.log("==================================================================");
    console.log("ALL PHASE 3.1 & 3.2 NOTIFICATION OUTBOX TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    setOutboxWorkerHooksForTests(null);
    setOutboxEmailInterceptorForTests(null);
    setDatabaseInstanceForTests(null);
  }
}

runNotificationOutboxSuite().catch((err) => {
  console.error("Notification outbox test suite failed:", err);
  process.exit(1);
});
