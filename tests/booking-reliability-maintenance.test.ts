import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import {
  GET as maintenanceRouteGet,
  POST as maintenanceRoutePost,
} from "../app/api/v1/internal/maintenance/run/route";
import { buildMaintenanceCliReport, runMaintenanceCli } from "../scripts/run-maintenance";
import { setDatabaseInstanceForTests } from "../config/db";
import {
  bookingAllocations,
  bookingNotificationOutbox,
  bookingOperationIdempotency,
  bookings,
  capacityRules,
  caregivers,
  caregiverShifts,
  centerAvailabilityExceptions,
  centerAvailabilityRules,
  centerBookingPolicies,
  centers,
  children,
  emergencyPickupApprovalRequests,
  platformSettings,
  providers,
  users,
} from "../config/schema";
import {
  checkRateLimit,
  extractTrustedClientIp,
  getConfiguredRateLimitBackend,
  resetAllRateLimitsForTests,
  setRateLimitBackendForTests,
} from "../server/middleware/rate-limit";
import { checkScopedIdempotencyInsideTx } from "../server/services/booking-idempotency.service";
import { setBookingEmailInterceptorForTests } from "../server/services/booking-notifications.service";
import {
  executeHistoricalBookingReconciliation,
  inspectHistoricalBookingReconciliation,
} from "../server/services/booking-reconciliation.service";
import { createBooking } from "../server/services/booking.service";
import { cancelCaregiverShift } from "../server/services/caregiver-scheduling.service";
import {
  getScheduledMaintenanceStatus,
  runScheduledMaintenanceCycle,
  verifyMaintenanceServiceSecret,
} from "../server/services/scheduled-maintenance.service";
import {
  enqueueSecurityAuditOutbox,
  resetPendingSecurityAuditsForTests,
} from "../server/services/security-audit-reliability.service";
import { localWallTimeToUtc } from "../server/services/timezone.utils";
import {
  createPhase3MemoryDb,
  makeTestAdmin,
} from "./_helpers/phase3-memory-db";

async function runBookingReliabilityMaintenanceSuite() {
  console.log("==================================================================");
  console.log("Little Steps Phase 3.2 — Post-Commit Reliability, Idempotency Actor, Reconciliation & Maintenance Suite");
  console.log("==================================================================");

  const mem = createPhase3MemoryDb();
  setDatabaseInstanceForTests(mem.db);
  const origMaintSecret = process.env.CRON_MAINTENANCE_SECRET;
  const origTopCronSecret = process.env.CRON_SECRET;

  try {
    const admin = makeTestAdmin();
    await mem.db.insert(users).values({
      id: admin.id,
      email: admin.email,
      name: admin.name,
      role: "SUPER_ADMIN",
      status: "ACTIVE",
      emailVerified: true,
    });

    const [parent] = await mem.db
      .insert(users)
      .values({
        email: "parent.rel32@example.com",
        name: "Dev Parent",
        role: "PARENT",
        status: "ACTIVE",
        emailVerified: true,
      })
      .returning();

    const [child] = await mem.db
      .insert(children)
      .values({
        parentId: parent!.id,
        firstName: "Anya",
        ageGroup: "Toddler",
        ageMonths: 24,
        dateOfBirth: "2025-07-01",
        ageVerificationSource: "DOCUMENT_VERIFIED",
      })
      .returning();

    const [provider] = await mem.db
      .insert(providers)
      .values({
        ownerUserId: parent!.id,
        organizationName: "ReliaCare Group",
        registrationNumber: "REG-REL-32",
        contactEmail: "ops@reliacare.example.com",
        contactPhone: "+15550144444",
        address: "44 Reliable Way",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        verificationStatus: "APPROVED",
        subscriptionActive: true,
        isPublished: true,
      })
      .returning();

    const [center] = await mem.db
      .insert(centers)
      .values({
        providerId: provider!.id,
        name: "ReliaCare Main",
        slug: "reliacare-main",
        address: "44 Reliable Way",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        phone: "+15550144444",
        email: "main@reliacare.example.com",
        timezone: "America/Chicago",
        ageGroupsSupported: ["Toddler"],
        approvedCapacity: 10,
        hourlyRate: "22.00",
        dailyRate: "140.00",
        currency: "USD",
        verificationStatus: "APPROVED",
        listingStatus: "ACTIVE",
      })
      .returning();

    await mem.db.insert(centerBookingPolicies).values({
      centerId: center!.id,
      currency: "USD",
      hourlyRate: "22.00",
      fullDayRate: "140.00",
      minimumCharge: "22.00",
    });
    await mem.db.insert(capacityRules).values({
      centerId: center!.id,
      ageGroup: "Toddler",
      minAgeMonths: 12,
      maxAgeMonths: 35,
      maxChildren: 8,
      caregiverRatio: "1:5",
      isActive: true,
    });
    for (let dow = 0; dow <= 6; dow++) {
      await mem.db.insert(centerAvailabilityRules).values({
        centerId: center!.id,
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
        centerId: center!.id,
        fullName: "Relia Caregiver",
        email: "cg@reliacare.example.com",
        roleTitle: "Educator",
        backgroundCheckStatus: "VERIFIED",
        isActive: true,
        verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
      })
      .returning();

    const [cgShift] = await mem.db
      .insert(caregiverShifts)
      .values({
        caregiverId: cg!.id,
        centerId: center!.id,
        shiftStart: new Date("2027-09-01T00:00:00Z"),
        shiftEnd: new Date("2027-10-01T00:00:00Z"),
        supportedAgeGroups: ["Toddler"],
        maxConcurrentChildren: 6,
        status: "SCHEDULED",
      })
      .returning();

    console.log("RM1. Testing Post-Commit Outbox Failure Never Fails Committed Booking & Idempotent Retry...");
    const start1 = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 10,
      hour: 9,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;
    const end1 = localWallTimeToUtc({
      year: 2027,
      month: 9,
      day: 10,
      hour: 12,
      minute: 0,
      timeZone: "America/Chicago",
    }).utcDate;

    // Simulate an unexpected infrastructure failure on the post-commit outbox update!
    setBookingEmailInterceptorForTests(async () => {
      throw new Error("Simulated SMTP infrastructure crash");
    });
    mem.setFailNextUpdateOn(bookingNotificationOutbox);

    const createdRes = await createBooking({
      parentId: parent!.id,
      childId: child!.id,
      centerId: center!.id,
      careType: "HOURLY",
      startTime: start1,
      endTime: end1,
      confirmImmediately: true,
      idempotencyKey: "post-commit-outbox-crash-key",
      actingProviderId: provider!.id,
      admin,
    });
    // Booking MUST succeed and return committed CONFIRMED state!
    assert.equal(createdRes.booking.status, "CONFIRMED");
    assert.equal(createdRes.idempotentReplay, false);

    // Outbox item MUST remain queued/retryable with sanitized diagnostic error
    const outboxAfterCrash = await mem.db
      .select()
      .from(bookingNotificationOutbox)
      .where(eq(bookingNotificationOutbox.bookingId, createdRes.booking.id));
    assert.equal(outboxAfterCrash.length, 1);
    assert.equal(outboxAfterCrash[0]!.status, "RETRY_SCHEDULED");
    assert.ok(outboxAfterCrash[0]!.lastError);

    // Client retry with identical Idempotency-Key returns same booking (zero duplicate bookings!)
    const replayRes = await createBooking({
      parentId: parent!.id,
      childId: child!.id,
      centerId: center!.id,
      careType: "HOURLY",
      startTime: start1,
      endTime: end1,
      confirmImmediately: true,
      idempotencyKey: "post-commit-outbox-crash-key",
      actingProviderId: provider!.id,
      admin,
    });
    assert.equal(replayRes.idempotentReplay, true);
    assert.equal(replayRes.booking.id, createdRes.booking.id);
    console.log("    [PASS] Post-commit outbox infrastructure crash preserved committed booking and retryable outbox.");

    console.log("RM2. Testing Idempotency Actor Identity (users.id vs providers.id)...");
    const idempRows = await mem.db
      .select()
      .from(bookingOperationIdempotency)
      .where(
        eq(
          bookingOperationIdempotency.idempotencyKey,
          "post-commit-outbox-crash-key"
        )
      );
    assert.equal(idempRows.length, 1);
    // CRITICAL: `actorId` MUST be `admin.id` (`users.id`), NEVER `provider.id`!
    assert.equal(idempRows[0]!.actorId, admin.id);
    assert.equal(idempRows[0]!.actorScope, "PROVIDER");
    assert.equal(idempRows[0]!.providerId, provider!.id);
    assert.equal(idempRows[0]!.centerId, center!.id);

    // Direct call mistakenly passing `provider.id` as `actorId` MUST be rejected!
    await assert.rejects(
      () =>
        mem.db.transaction((tx) =>
          checkScopedIdempotencyInsideTx(tx, {
            actorId: provider!.id,
            actorScope: "PROVIDER",
            operation: "CREATE_BOOKING",
            targetResourceId: center!.id,
            idempotencyKey: "bad-provider-actor-key",
            payload: { test: 1 },
          })
        ),
      (err: unknown) =>
        (err as { code?: string }).code === "INVALID_IDEMPOTENCY_ACTOR"
    );
    console.log("    [PASS] Idempotency actor_id uses authenticated users.id with separate provider_id/center_id context.");

    console.log("RM3. Testing Transactional Reconciliation Revalidation After Plan Becomes Stale...");
    const nowRecon = new Date("2027-09-10T12:00:00Z");
    const recStart1 = new Date("2027-09-14T15:00:00Z");
    const recEnd1 = new Date("2027-09-14T18:00:00Z");
    const recStart2 = new Date("2027-09-15T15:00:00Z");
    const recEnd2 = new Date("2027-09-15T18:00:00Z");

    // Two unallocated future confirmed bookings that initially look safe
    const [bkClosureStale, bkStaffStale] = await mem.db
      .insert(bookings)
      .values([
        {
          bookingReference: "LS-REC-STALE-EXC",
          parentId: parent!.id,
          childId: child!.id,
          providerId: provider!.id,
          centerId: center!.id,
          status: "CONFIRMED",
          careType: "HOURLY",
          ageGroup: "Toddler",
          startTime: recStart1,
          endTime: recEnd1,
          totalAmount: "66.00",
          currency: "USD",
          paymentStatus: "PENDING",
        },
        {
          bookingReference: "LS-REC-STALE-STF",
          parentId: parent!.id,
          childId: child!.id,
          providerId: provider!.id,
          centerId: center!.id,
          status: "CONFIRMED",
          careType: "HOURLY",
          ageGroup: "Toddler",
          startTime: recStart2,
          endTime: recEnd2,
          totalAmount: "66.00",
          currency: "USD",
          paymentStatus: "PENDING",
        },
      ])
      .returning();

    const dryReport = await inspectHistoricalBookingReconciliation(nowRecon);
    assert.ok(dryReport.safeToBackfill.some((x) => x.bookingId === bkClosureStale!.id));
    assert.ok(dryReport.safeToBackfill.some((x) => x.bookingId === bkStaffStale!.id));

    // Mutate environment AFTER dry-run:
    // 1) Add a CLOSURE exception overlapping bkClosureStale!
    await mem.db.insert(centerAvailabilityExceptions).values({
      centerId: center!.id,
      startTime: recStart1,
      endTime: recEnd1,
      exceptionType: "CLOSURE",
      reason: "Emergency plumbing maintenance",
      isActive: true,
    });
    // 2) Cancel the only caregiver shift so bkStaffStale loses staffing coverage!
    await cancelCaregiverShift({
      shiftId: cgShift!.id,
      reason: "Staff unavailable before reconciliation run",
      admin,
    });

    // Transactional revalidation inside `executeHistoricalBookingReconciliation` MUST catch BOTH
    // stale conditions and refuse to insert allocations for either!
    const execRes = await executeHistoricalBookingReconciliation({
      dryRun: false,
      confirmOperatorAuthorization: true,
      bookingIds: [bkClosureStale!.id, bkStaffStale!.id],
      reason: "Testing stale-plan transactional revalidation",
      now: nowRecon,
      admin,
    });
    assert.equal(execRes.appliedAllocationsCreated, 0);
    assert.equal(execRes.staleOrConflictingSkippedCount, 2);
    assert.ok(
      execRes.skippedStaleOrConflicting.some(
        (s) =>
          s.bookingId === bkClosureStale!.id &&
          s.reasons.some((r) => /CLOSURE/i.test(r))
      )
    );
    assert.ok(
      execRes.skippedStaleOrConflicting.some(
        (s) =>
          s.bookingId === bkStaffStale!.id &&
          s.reasons.some((r) => /caregiver/i.test(r))
      )
    );

    // Historical booking rows preserved untouched!
    const [preservedBk1] = await mem.db
      .select()
      .from(bookings)
      .where(eq(bookings.id, bkClosureStale!.id));
    assert.equal(preservedBk1?.status, "CONFIRMED");
    console.log("    [PASS] Transactional reconciliation caught post-dry-run closure exception and lost staffing without deleting bookings.");

    console.log("RM4. Testing Scheduled Maintenance Auth, Bounded Processing, Expiry Cleanup & Telemetry...");
    // Missing secret -> 503 fail closed (neither CRON_MAINTENANCE_SECRET nor CRON_SECRET set)
    delete process.env.CRON_MAINTENANCE_SECRET;
    delete process.env.CRON_SECRET;
    assert.throws(
      () => verifyMaintenanceServiceSecret({ authorization: "Bearer anything" }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "MAINTENANCE_SECRET_UNCONFIGURED" &&
        (err as { statusCode?: number }).statusCode === 503
    );

    // Configured secret -> invalid token 401, valid token succeeds
    process.env.CRON_MAINTENANCE_SECRET =
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    assert.throws(
      () =>
        verifyMaintenanceServiceSecret({
          authorization: "Bearer wrong-secret-token",
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "UNAUTHORIZED_MAINTENANCE_TRIGGER" &&
        (err as { statusCode?: number }).statusCode === 401
    );
    verifyMaintenanceServiceSecret({
      authorization: `Bearer ${process.env.CRON_MAINTENANCE_SECRET}`,
    });

    // Seed an expired HELD allocation, an expired emergency pickup request, and let outbox email succeed now
    let maintEmailsDelivered = 0;
    setBookingEmailInterceptorForTests(async () => {
      maintEmailsDelivered++;
    });

    // Make retryable outbox item eligible immediately
    const maintNow = new Date(Date.now() + 120_000);
    await mem.db.insert(bookingAllocations).values({
      bookingId: createdRes.booking.id,
      centerId: center!.id,
      ageGroup: "Toddler",
      allocationStart: new Date("2027-09-20T15:00:00Z"),
      allocationEnd: new Date("2027-09-20T18:00:00Z"),
      capacityUnits: 1,
      status: "HELD",
      holdExpiresAt: new Date(maintNow.getTime() - 60_000),
    });

    await mem.db.insert(emergencyPickupApprovalRequests).values({
      bookingId: createdRes.booking.id,
      childId: child!.id,
      centerId: center!.id,
      requestingAdminId: admin.id,
      pickupPersonName: "Expired Delegate",
      pickupPersonRelationship: "Aunt",
      verificationMethod: "GOVERNMENT_ID",
      identityDocumentVerified: true,
      identityVerificationNotes: "Verified ID",
      reason: "Emergency request expired before approval",
      requestFingerprint: "a".repeat(64),
      status: "PENDING_SECOND_APPROVAL",
      expiresAt: new Date(maintNow.getTime() - 60_000),
      createdAt: new Date(maintNow.getTime() - 3600_000),
    });

    const maintRun = await runScheduledMaintenanceCycle({
      triggerSource: "SERVICE_CRON",
      now: maintNow,
      admin,
    });
    assert.equal(maintRun.executed, true);
    assert.equal(maintRun.skippedOverlappingRun, false);
    assert.equal(maintRun.outbox.delivered, 1);
    assert.equal(maintEmailsDelivered, 1);
    assert.equal(maintRun.holds.expiredHoldsCleaned, 1);
    assert.equal(maintRun.expiredEmergencyRequestsCleaned, 1);

    // Second consecutive run is cleanly idempotent (0 additional mutations)
    const maintRun2 = await runScheduledMaintenanceCycle({
      triggerSource: "SERVICE_CRON",
      now: maintNow,
    });
    assert.equal(maintRun2.holds.expiredHoldsCleaned, 0);
    assert.equal(maintRun2.expiredEmergencyRequestsCleaned, 0);

    const status = await getScheduledMaintenanceStatus();
    assert.equal(status.schedulerSecretConfigured, true);
    assert.ok(status.lastSuccessAt);
    assert.equal(status.pendingOutboxCount, 0);
    console.log("    [PASS] Maintenance secret auth, retry delivery, hold/approval cleanup, idempotency, and telemetry verified.");

    console.log("RM5. Testing Upstash Redis Malformed-Response Fail-Closed, Concurrency, Expiry & Proxy IP Hardening...");
    const origFetch = globalThis.fetch;
    const origRedisUrl = process.env.UPSTASH_REDIS_REST_URL;
    const origRedisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    const origTrustProxy = process.env.TRUST_PROXY;
    const origVercel = process.env.VERCEL;
    const origCfPages = process.env.CF_PAGES;
    const mutableEnv = process.env as Record<string, string | undefined>;
    const origNodeEnv = mutableEnv.NODE_ENV;
    try {
      // Proxy IP precedence checks
      delete process.env.TRUST_PROXY;
      delete process.env.VERCEL;
      delete process.env.CF_PAGES;
      assert.equal(
        extractTrustedClientIp(
          { "x-forwarded-for": "203.0.113.5", "cf-connecting-ip": "198.51.100.7" },
          "10.0.0.1"
        ),
        "10.0.0.1",
        "Must ignore spoofed headers when proxy trust is disabled"
      );

      // Behind Vercel (without Cloudflare): trust x-vercel-forwarded-for, ignore spoofable cf-connecting-ip!
      process.env.VERCEL = "1";
      assert.equal(
        extractTrustedClientIp(
          {
            "cf-connecting-ip": "198.51.100.99",
            "x-vercel-forwarded-for": "203.0.113.42",
            "x-real-ip": "203.0.113.43",
          },
          "10.0.0.1"
        ),
        "203.0.113.42",
        "Behind Vercel, x-vercel-forwarded-for must win over spoofable cf-connecting-ip"
      );
      delete process.env.VERCEL;

      // Behind Cloudflare Pages: trust cf-connecting-ip
      process.env.CF_PAGES = "1";
      assert.equal(
        extractTrustedClientIp(
          {
            "cf-connecting-ip": "198.51.100.77",
            "x-forwarded-for": "203.0.113.5",
          },
          "10.0.0.1"
        ),
        "198.51.100.77"
      );
      delete process.env.CF_PAGES;

      // Backend selection helper
      assert.equal(
        getConfiguredRateLimitBackend({
          UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
          UPSTASH_REDIS_REST_TOKEN: "test-token",
        }),
        "redis"
      );
      assert.equal(getConfiguredRateLimitBackend({}), "database");

      // Redis malformed responses & network errors MUST fail closed in production!
      process.env.UPSTASH_REDIS_REST_URL = "https://mock-upstash.example.test";
      process.env.UPSTASH_REDIS_REST_TOKEN = "mock-secret-do-not-log";
      setRateLimitBackendForTests(null);
      mutableEnv.NODE_ENV = "production";

      for (const badBody of [
        { result: null },
        { error: "ERR syntax error" },
        { result: ["not-an-int", 5000] },
        { result: [] },
      ]) {
        globalThis.fetch = (async () =>
          new Response(JSON.stringify(badBody), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })) as typeof fetch;

        const failClosed = await checkRateLimit("prod-malformed-test:1", 5, 60_000);
        assert.equal(
          failClosed.allowed,
          false,
          "Malformed Redis response must fail closed in production"
        );
      }

      // Network error in production -> fails closed
      globalThis.fetch = (async () => {
        throw new Error("Simulated Redis network timeout");
      }) as typeof fetch;
      const netFailClosed = await checkRateLimit("prod-network-test:1", 5, 60_000);
      assert.equal(netFailClosed.allowed, false);

      // Valid Redis atomic EVAL response: concurrent increments + window expiration reset
      let mockRedisCount = 0;
      let mockWindowReset = Date.now() + 80;
      globalThis.fetch = (async () => {
        const nowMs = Date.now();
        if (nowMs >= mockWindowReset) {
          mockRedisCount = 0;
          mockWindowReset = nowMs + 80;
        }
        mockRedisCount++;
        return new Response(
          JSON.stringify({
            result: [mockRedisCount, Math.max(1, mockWindowReset - nowMs)],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as typeof fetch;

      const concurrentRes = await Promise.all([
        checkRateLimit("prod-conc-test:1", 2, 80),
        checkRateLimit("prod-conc-test:1", 2, 80),
        checkRateLimit("prod-conc-test:1", 2, 80),
      ]);
      assert.equal(concurrentRes.filter((r) => r.allowed).length, 2);
      assert.equal(concurrentRes.filter((r) => !r.allowed).length, 1);

      await new Promise((r) => setTimeout(r, 95));
      const afterReset = await checkRateLimit("prod-conc-test:1", 2, 80);
      assert.equal(afterReset.allowed, true);
      assert.equal(afterReset.remaining, 1);
      console.log("    [PASS] Malformed Redis responses fail closed, concurrency & window reset work, and proxy IP precedence hardened.");
    } finally {
      globalThis.fetch = origFetch;
      if (origRedisUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = origRedisUrl;
      if (origRedisToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = origRedisToken;
      if (origTrustProxy === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = origTrustProxy;
      if (origVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = origVercel;
      if (origCfPages === undefined) delete process.env.CF_PAGES;
      else process.env.CF_PAGES = origCfPages;
      if (origNodeEnv === undefined) delete mutableEnv.NODE_ENV;
      else mutableEnv.NODE_ENV = origNodeEnv;
      setRateLimitBackendForTests("memory-test");
      resetAllRateLimitsForTests();
    }

    console.log("RM6. Testing Vercel-Compatible GET/POST Maintenance Route Auth, Overlapping Lease Skip & Partial-Failure Recovery...");
    const origCronSecret = process.env.CRON_SECRET;
    try {
      setRateLimitBackendForTests("memory-test");
      resetAllRateLimitsForTests();
      const vercelSecret =
        "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
      process.env.CRON_SECRET = vercelSecret;

      // Unauthenticated GET & POST MUST return 401
      const unauthGet = await maintenanceRouteGet(
        new NextRequest("http://localhost:3000/api/v1/internal/maintenance/run")
      );
      assert.equal(unauthGet.status, 401);
      const unauthPost = await maintenanceRoutePost(
        new NextRequest("http://localhost:3000/api/v1/internal/maintenance/run", {
          method: "POST",
        })
      );
      assert.equal(unauthPost.status, 401);

      // Authenticated Vercel Cron GET with Bearer CRON_SECRET succeeds 200
      const authGet = await maintenanceRouteGet(
        new NextRequest("http://localhost:3000/api/v1/internal/maintenance/run", {
          headers: { authorization: `Bearer ${vercelSecret}` },
        })
      );
      assert.equal(authGet.status, 200);
      assert.match(authGet.headers.get("cache-control") ?? "", /no-store/i);

      // Authenticated external scheduler POST with Bearer CRON_MAINTENANCE_SECRET succeeds 200
      const authPost = await maintenanceRoutePost(
        new NextRequest("http://localhost:3000/api/v1/internal/maintenance/run", {
          method: "POST",
          headers: {
            authorization: `Bearer ${process.env.CRON_MAINTENANCE_SECRET}`,
          },
        })
      );
      assert.equal(authPost.status, 200);

      // Overlapping active lease skips cleanly without corrupting state
      await mem.db
        .update(platformSettings)
        .set({
          settingValue: {
            runId: "other-active-runner",
            leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        })
        .where(eq(platformSettings.settingKey, "ops:scheduled_maintenance_lease"));

      const overlapRes = await runScheduledMaintenanceCycle({
        triggerSource: "SERVICE_CRON",
      });
      assert.equal(overlapRes.executed, false);
      assert.equal(overlapRes.skippedOverlappingRun, true);

      // Expire lease & simulate partial failure in one subtask (emergency_pickup_approval_requests update fails)
      await mem.db
        .update(platformSettings)
        .set({
          settingValue: {
            runId: null,
            leaseExpiresAt: new Date(0).toISOString(),
          },
        })
        .where(eq(platformSettings.settingKey, "ops:scheduled_maintenance_lease"));

      mem.setFailNextUpdateOn(emergencyPickupApprovalRequests);
      const partialRes = await runScheduledMaintenanceCycle({
        triggerSource: "SERVICE_CRON",
      });
      assert.equal(partialRes.executed, true);
      assert.equal(partialRes.partialFailure, true);
      assert.ok(partialRes.stepErrors.some((e) => e.startsWith("emergencyApprovals:")));
      assert.ok(partialRes.telemetry.lastFailureAt);
      assert.ok(partialRes.telemetry.lastErrorSummary);

      // Verify CLI report returns ok: false + exitCode: 1 + sanitized stepErrors on partialFailure
      const cliPartial = buildMaintenanceCliReport(partialRes);
      assert.equal(cliPartial.ok, false);
      assert.equal(cliPartial.exitCode, 1);
      assert.equal(cliPartial.payload.ok, false);
      assert.equal(cliPartial.payload.partialFailure, true);
      assert.ok(Array.isArray(cliPartial.payload.stepErrors));
      assert.ok(cliPartial.payload.outbox !== undefined);

      // Enqueue a pending security-audit outbox event and confirm maintenance flushes & reports safe metrics
      resetPendingSecurityAuditsForTests();
      await enqueueSecurityAuditOutbox({
        input: {
          adminEmail: admin.email,
          action: "MAINTENANCE_SECURITY_AUDIT_CHECK",
          entityType: "SECURITY",
          summary: "Verify maintenance flushes durable security_audit_outbox",
          outcome: "SUCCESS",
          newState: { actorType: "ADMIN", SMTP_PASS: "SYNTH_MAINT_SECRET" },
        },
        contextLabel: "rm_maint_audit_flush",
        dedupeKey: "rm-maint-audit-check-1",
      });

      // Subsequent cycle recovers cleanly and CLI reports ok: true + exitCode: 0!
      const cliClean = await runMaintenanceCli(runScheduledMaintenanceCycle);
      assert.equal(cliClean.ok, true);
      assert.equal(cliClean.exitCode, 0);
      assert.equal(cliClean.payload.ok, true);
      assert.equal(cliClean.payload.partialFailure, false);
      const statusAfterCli = await getScheduledMaintenanceStatus();
      assert.equal(statusAfterCli.lastErrorSummary, null);
      assert.ok(statusAfterCli.securityAuditOutbox);
      assert.equal(statusAfterCli.securityAuditOutbox.pendingCount, 0);
      assert.ok(statusAfterCli.securityAuditOutbox.deliveredCount >= 1);
      assert.ok(statusAfterCli.securityAuditOutbox.lastSuccessfulFlushAt);
      assert.equal(
        JSON.stringify(statusAfterCli).includes("SYNTH_MAINT_SECRET"),
        false,
        "Maintenance telemetry must NEVER expose raw audit payloads or secrets"
      );
      console.log("    [PASS] Vercel GET/POST maintenance auth, overlap skip, security-audit outbox flush/metrics, CLI partial-failure exit code, and clean recovery verified.");
    } finally {
      if (origCronSecret === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = origCronSecret;
      setRateLimitBackendForTests(null);
    }

    console.log("==================================================================");
    console.log("ALL PHASE 3.2 BOOKING RELIABILITY & MAINTENANCE TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    setBookingEmailInterceptorForTests(null);
    setDatabaseInstanceForTests(null);
    if (origMaintSecret === undefined) {
      delete process.env.CRON_MAINTENANCE_SECRET;
    } else {
      process.env.CRON_MAINTENANCE_SECRET = origMaintSecret;
    }
    if (origTopCronSecret === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = origTopCronSecret;
    }
  }
}

runBookingReliabilityMaintenanceSuite().catch((err) => {
  console.error("Booking reliability & maintenance suite failed:", err);
  process.exit(1);
});
