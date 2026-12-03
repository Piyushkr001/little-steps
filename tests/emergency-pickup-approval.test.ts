import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { setDatabaseInstanceForTests } from "../config/db";
import {
  adminOtpChallenges,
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
  emergencyPickupApprovalRequests,
  providers,
  userRoles,
  users,
} from "../config/schema";
import { dispatchAdminApiRequest } from "../server/dispatcher";
import { resetAllRateLimitsForTests } from "../server/middleware/rate-limit";
import {
  ADMIN_CSRF_COOKIE_NAME,
  ADMIN_CSRF_HEADER_NAME,
  ADMIN_SESSION_COOKIE_NAME,
  hashOtp,
  hashSessionToken,
} from "../server/security/crypto";
import {
  ALL_ADMIN_PERMISSIONS,
  DEFAULT_STANDARD_ADMIN_PERMISSIONS,
  resolveEffectiveAdminPermissions,
} from "../server/security/permissions";
import {
  checkInChild,
  checkOutChild,
} from "../server/services/attendance.service";
import { createBooking } from "../server/services/booking.service";
import {
  createEmergencyPickupRequest,
  reviewEmergencyPickupRequest,
} from "../server/services/emergency-pickup.service";
import { inspectAdminPermissionsImpactReport } from "../server/services/permissions-diagnostics.service";
import { localWallTimeToUtc } from "../server/services/timezone.utils";
import {
  createPhase3MemoryDb,
  makeTestAdmin,
} from "./_helpers/phase3-memory-db";

async function runEmergencyPickupApprovalSuite() {
  console.log("==================================================================");
  console.log("Little Steps Phase 3.2 — Independent Two-Person Emergency Pickup Suite");
  console.log("==================================================================");

  resetAllRateLimitsForTests();
  const mem = createPhase3MemoryDb();
  setDatabaseInstanceForTests(mem.db);

  try {
    const requesterAdmin = makeTestAdmin({
      email: "lead1.admin@littlesteps.com",
      name: "Frontline Safeguarding Lead",
      role: "ADMIN",
      permissions: [
        ...DEFAULT_STANDARD_ADMIN_PERMISSIONS,
        "attendance:override_pickup",
      ],
    });
    const approverAdmin = makeTestAdmin({
      email: "director2.admin@littlesteps.com",
      name: "Regional Safeguarding Director",
      role: "ADMIN",
      permissions: [
        ...DEFAULT_STANDARD_ADMIN_PERMISSIONS,
        "attendance:approve_emergency_pickup",
      ],
    });
    const noApprovalPermAdmin = makeTestAdmin({
      email: "ordinary.admin@littlesteps.com",
      name: "Ordinary Admin",
      role: "ADMIN",
      permissions: [...DEFAULT_STANDARD_ADMIN_PERMISSIONS],
    });
    const suspendedAdmin = makeTestAdmin({
      email: "suspended.admin@littlesteps.com",
      name: "Suspended Director",
      role: "ADMIN",
      status: "SUSPENDED",
      permissions: [...ALL_ADMIN_PERMISSIONS],
    });
    const legacyAdmin = makeTestAdmin({
      email: "legacy.admin@littlesteps.com",
      name: "Legacy Operational Admin",
      role: "ADMIN",
      permissions: [
        "users:manage",
        "providers:verify",
        "centers:manage",
        "bookings:manage",
        "incidents:manage",
        "audit:read",
      ],
    });

    const tokenRequester = "sess-emerg-req-1";
    const tokenApprover = "sess-emerg-app-2";
    const tokenNoPerm = "sess-emerg-noperm-3";
    const tokenSuspended = "sess-emerg-susp-4";

    for (const [adm, tok] of [
      [requesterAdmin, tokenRequester],
      [approverAdmin, tokenApprover],
      [noApprovalPermAdmin, tokenNoPerm],
      [suspendedAdmin, tokenSuspended],
      [legacyAdmin, null],
    ] as const) {
      await mem.db.insert(users).values({
        id: adm.id,
        email: adm.email,
        name: adm.name,
        role: adm.role,
        status: adm.status,
        emailVerified: true,
      });
      await mem.db.insert(userRoles).values({
        userId: adm.id,
        role: adm.role,
        isActive: true,
      });
      await mem.db.insert(adminProfiles).values({
        userId: adm.id,
        department: "Safeguarding",
        title: adm.name,
        isApproved: true,
        permissions: adm.permissions,
      });
      if (tok) {
        await mem.db.insert(adminSessions).values({
          userId: adm.id,
          sessionTokenHash: hashSessionToken(tok),
          csrfToken: adm.csrfToken,
          expiresAt: new Date(Date.now() + 3600_000),
        });
      }
    }

    const [parent] = await mem.db
      .insert(users)
      .values({
        email: "parent.emerg@example.com",
        name: "Sonia Parent",
        role: "PARENT",
        status: "ACTIVE",
        emailVerified: true,
      })
      .returning();

    const [child1, child2] = await mem.db
      .insert(children)
      .values([
        {
          parentId: parent!.id,
          firstName: "Diya",
          ageGroup: "Toddler",
          ageMonths: 24,
          dateOfBirth: "2025-07-01",
          ageVerificationSource: "DOCUMENT_VERIFIED",
        },
        {
          parentId: parent!.id,
          firstName: "Kabir",
          ageGroup: "Toddler",
          ageMonths: 26,
          dateOfBirth: "2025-05-01",
          ageVerificationSource: "DOCUMENT_VERIFIED",
        },
      ])
      .returning();

    const [provider] = await mem.db
      .insert(providers)
      .values({
        ownerUserId: parent!.id,
        organizationName: "SafeNest Care",
        registrationNumber: "REG-EM-01",
        contactEmail: "ops@safenest.example.com",
        contactPhone: "+15550180001",
        address: "15 Care Ln",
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
        name: "SafeNest Central",
        slug: "safenest-central",
        address: "15 Care Ln",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        phone: "+15550180001",
        email: "central@safenest.example.com",
        timezone: "America/Chicago",
        ageGroupsSupported: ["Toddler"],
        approvedCapacity: 10,
        hourlyRate: "20.00",
        dailyRate: "120.00",
        currency: "USD",
        verificationStatus: "APPROVED",
        listingStatus: "ACTIVE",
      })
      .returning();

    await mem.db.insert(centerBookingPolicies).values({
      centerId: center!.id,
      currency: "USD",
      hourlyRate: "20.00",
      fullDayRate: "120.00",
      minimumCharge: "20.00",
    });
    await mem.db.insert(capacityRules).values({
      centerId: center!.id,
      ageGroup: "Toddler",
      minAgeMonths: 12,
      maxAgeMonths: 35,
      maxChildren: 10,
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
        fullName: "Verified Caregiver",
        email: "cg.em@safenest.example.com",
        roleTitle: "Educator",
        backgroundCheckStatus: "VERIFIED",
        isActive: true,
        verificationExpiresAt: new Date("2029-01-01T00:00:00Z"),
      })
      .returning();
    await mem.db.insert(caregiverShifts).values({
      caregiverId: cg!.id,
      centerId: center!.id,
      shiftStart: new Date("2027-09-01T00:00:00Z"),
      shiftEnd: new Date("2027-10-01T00:00:00Z"),
      supportedAgeGroups: ["Toddler"],
      maxConcurrentChildren: 8,
      status: "SCHEDULED",
    });

    const makeCheckedIn = async (day: number, targetChildId: string) => {
      const start = localWallTimeToUtc({
        year: 2027,
        month: 9,
        day,
        hour: 9,
        minute: 0,
        timeZone: "America/Chicago",
      }).utcDate;
      const end = localWallTimeToUtc({
        year: 2027,
        month: 9,
        day,
        hour: 13,
        minute: 0,
        timeZone: "America/Chicago",
      }).utcDate;
      const created = await createBooking({
        parentId: parent!.id,
        childId: targetChildId,
        centerId: center!.id,
        careType: "HOURLY",
        startTime: start,
        endTime: end,
        confirmImmediately: true,
        admin: requesterAdmin,
      });
      await checkInChild({
        bookingId: created.booking.id,
        centerId: center!.id,
        childId: targetChildId,
        actualTimestamp: start,
        authorizedGuardianName: "Sonia Parent",
        authorizedGuardianRelationship: "Mother",
        admin: requesterAdmin,
      });
      return { booking: created.booking, start, end };
    };

    console.log("EM1. Testing Least-Privilege Sensitive Permissions & Legacy Expansion Impact Report...");
    const legacyEffective = resolveEffectiveAdminPermissions(
      "ADMIN",
      legacyAdmin.permissions
    );
    assert.ok(!legacyEffective.includes("attendance:override_pickup"));
    assert.ok(!legacyEffective.includes("attendance:approve_emergency_pickup"));
    const impactReport = await inspectAdminPermissionsImpactReport();
    assert.equal(impactReport.legacyExpandedAccountsCount, 1);
    assert.ok(impactReport.sensitiveOverrideAccountsCount >= 1);
    assert.ok(impactReport.sensitiveSecondApproverAccountsCount >= 1);
    console.log("    [PASS] Sensitive child-release permissions never implicitly granted; impact report accurate.");

    console.log("EM2. Testing Bare secondApproverAdminId Fails, Self-Approval Blocked & API Auth Guards...");
    const b1 = await makeCheckedIn(10, child1!.id);
    const b2 = await makeCheckedIn(10, child2!.id);

    // Merely passing secondApproverAdminId on checkout MUST fail 403!
    await assert.rejects(
      () =>
        checkOutChild({
          bookingId: b1.booking.id,
          centerId: center!.id,
          actualTimestamp: b1.end,
          authorizedGuardianName: "Dr. Meera Emergency",
          authorizedGuardianRelationship: "Aunt",
          pickupVerificationMethod: "ADMIN_VERIFIED_OVERRIDE",
          pickupVerified: true,
          emergencyOverride: {
            secondApproverAdminId: approverAdmin.id,
            reason: "Parent hospitalized; emergency release requested",
            identityDocumentVerified: true,
            identityVerificationNotes: "Verified passport",
          },
          admin: requesterAdmin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "INDEPENDENT_SECOND_APPROVAL_REQUIRED" &&
        (err as { statusCode?: number }).statusCode === 403
    );

    // Stage A via API
    const createApiRes = await dispatchAdminApiRequest({
      method: "POST",
      segments: ["bookings", b1.booking.id, "emergency-pickup-requests"],
      query: {},
      body: {
        centerId: center!.id,
        childId: child1!.id,
        pickupPersonName: "Dr. Meera Emergency",
        pickupPersonRelationship: "Maternal Aunt",
        identityDocumentVerified: true,
        identityVerificationNotes: "Inspected state driver license in person",
        reason: "Parent admitted to ER; verbal confirmation via hospital nurse line",
      },
      cookies: {
        [ADMIN_SESSION_COOKIE_NAME]: tokenRequester,
        [ADMIN_CSRF_COOKIE_NAME]: requesterAdmin.csrfToken,
      },
      headers: { [ADMIN_CSRF_HEADER_NAME]: requesterAdmin.csrfToken },
      ipAddress: "127.0.0.1",
      userAgent: "Phase32Test",
    });
    assert.equal(createApiRes.status, 201);
    const req1Id = (createApiRes.body as { data: { id: string } }).data.id;

    // Unauthenticated review attempt -> 401
    const unauthReview = await dispatchAdminApiRequest({
      method: "POST",
      segments: ["emergency-pickup-requests", req1Id, "review"],
      query: {},
      body: { decision: "APPROVED", reviewNotes: "Trying without auth" },
      cookies: {},
      headers: {},
      ipAddress: "127.0.0.1",
      userAgent: "Phase32Test",
    });
    assert.equal(unauthReview.status, 401);

    // Ordinary admin missing `attendance:approve_emergency_pickup` -> 403
    const noPermReview = await dispatchAdminApiRequest({
      method: "POST",
      segments: ["emergency-pickup-requests", req1Id, "review"],
      query: {},
      body: { decision: "APPROVED", reviewNotes: "Missing explicit approval perm" },
      cookies: {
        [ADMIN_SESSION_COOKIE_NAME]: tokenNoPerm,
        [ADMIN_CSRF_COOKIE_NAME]: noApprovalPermAdmin.csrfToken,
      },
      headers: { [ADMIN_CSRF_HEADER_NAME]: noApprovalPermAdmin.csrfToken },
      ipAddress: "127.0.0.1",
      userAgent: "Phase32Test",
    });
    assert.equal(noPermReview.status, 403);

    // Suspended administrator cannot authenticate/approve -> 401/403
    const suspReview = await dispatchAdminApiRequest({
      method: "POST",
      segments: ["emergency-pickup-requests", req1Id, "review"],
      query: {},
      body: { decision: "APPROVED", reviewNotes: "Suspended admin attempt" },
      cookies: {
        [ADMIN_SESSION_COOKIE_NAME]: tokenSuspended,
        [ADMIN_CSRF_COOKIE_NAME]: suspendedAdmin.csrfToken,
      },
      headers: { [ADMIN_CSRF_HEADER_NAME]: suspendedAdmin.csrfToken },
      ipAddress: "127.0.0.1",
      userAgent: "Phase32Test",
    });
    assert.ok(suspReview.status === 401 || suspReview.status === 403);

    // Self-approval by requester -> 403
    await assert.rejects(
      () =>
        reviewEmergencyPickupRequest({
          requestId: req1Id,
          decision: "APPROVED",
          reviewNotes: "Self approval attempt",
          secondAdmin: {
            ...requesterAdmin,
            permissions: [...ALL_ADMIN_PERMISSIONS],
          },
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "EMERGENCY_PICKUP_SELF_APPROVAL_FORBIDDEN" &&
        (err as { statusCode?: number }).statusCode === 403
    );

    // Checkout while still PENDING_SECOND_APPROVAL -> 403
    await assert.rejects(
      () =>
        checkOutChild({
          bookingId: b1.booking.id,
          centerId: center!.id,
          actualTimestamp: b1.end,
          authorizedGuardianName: "Dr. Meera Emergency",
          authorizedGuardianRelationship: "Maternal Aunt",
          pickupVerificationMethod: "ADMIN_VERIFIED_OVERRIDE",
          pickupVerified: true,
          emergencyOverride: {
            emergencyRequestId: req1Id,
            identityDocumentVerified: true,
          },
          admin: requesterAdmin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "EMERGENCY_PICKUP_NOT_APPROVED" &&
        (err as { statusCode?: number }).statusCode === 403
    );
    console.log("    [PASS] Bare secondApproverAdminId, unauthenticated, missing perm, suspended, self-approval, and unapproved checkout all blocked.");

    console.log("EM3. Testing Independent Step-Up Approval, Modified Details Rejection, Expiry & Concurrency...");
    // Seed a valid step-up OTP challenge for approverAdmin
    await mem.db.insert(adminOtpChallenges).values({
      userId: approverAdmin.id,
      email: approverAdmin.email,
      otpHash: hashOtp(approverAdmin.email, "739152"),
      attempts: 0,
      maxAttempts: 5,
      expiresAt: new Date(Date.now() + 5 * 60_000),
      resendAvailableAt: new Date(Date.now() - 1000),
    });

    // Wrong step-up OTP fails 403
    await assert.rejects(
      () =>
        reviewEmergencyPickupRequest({
          requestId: req1Id,
          decision: "APPROVED",
          reviewNotes: "Testing bad step-up OTP",
          stepUpOtp: "000000",
          secondAdmin: approverAdmin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "INVALID_STEP_UP_OTP" &&
        (err as { statusCode?: number }).statusCode === 403
    );

    // Valid independent second-admin approval via API with fresh step-up OTP
    const approveRes = await dispatchAdminApiRequest({
      method: "POST",
      segments: ["emergency-pickup-requests", req1Id, "review"],
      query: {},
      body: {
        decision: "APPROVED",
        reviewNotes: "Independently verified emergency situation and physical ID notes",
        stepUpOtp: "739152",
      },
      cookies: {
        [ADMIN_SESSION_COOKIE_NAME]: tokenApprover,
        [ADMIN_CSRF_COOKIE_NAME]: approverAdmin.csrfToken,
      },
      headers: { [ADMIN_CSRF_HEADER_NAME]: approverAdmin.csrfToken },
      ipAddress: "127.0.0.1",
      userAgent: "Phase32Test",
    });
    assert.equal(approveRes.status, 200);
    assert.equal(
      (approveRes.body as { data: { secondAdminStepUpVerified: boolean } }).data
        .secondAdminStepUpVerified,
      true
    );

    // Approval CANNOT authorize a DIFFERENT booking/child!
    await assert.rejects(
      () =>
        checkOutChild({
          bookingId: b2.booking.id,
          centerId: center!.id,
          actualTimestamp: b2.end,
          authorizedGuardianName: "Dr. Meera Emergency",
          authorizedGuardianRelationship: "Maternal Aunt",
          pickupVerificationMethod: "ADMIN_VERIFIED_OVERRIDE",
          pickupVerified: true,
          emergencyOverride: {
            emergencyRequestId: req1Id,
            identityDocumentVerified: true,
          },
          admin: requesterAdmin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "EMERGENCY_PICKUP_BOOKING_MISMATCH" &&
        (err as { statusCode?: number }).statusCode === 403
    );

    // Approval CANNOT authorize a MODIFIED pickup person name!
    await assert.rejects(
      () =>
        checkOutChild({
          bookingId: b1.booking.id,
          centerId: center!.id,
          actualTimestamp: b1.end,
          authorizedGuardianName: "Imposter Person",
          authorizedGuardianRelationship: "Maternal Aunt",
          pickupVerificationMethod: "ADMIN_VERIFIED_OVERRIDE",
          pickupVerified: true,
          emergencyOverride: {
            emergencyRequestId: req1Id,
            identityDocumentVerified: true,
          },
          admin: requesterAdmin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "EMERGENCY_PICKUP_DETAILS_MODIFIED" &&
        (err as { statusCode?: number }).statusCode === 403
    );

    // Expired approval MUST fail 403 (even if caller passes a backdated actualTimestamp)!
    await mem.db
      .update(emergencyPickupApprovalRequests)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(emergencyPickupApprovalRequests.id, req1Id));
    await assert.rejects(
      () =>
        checkOutChild({
          bookingId: b1.booking.id,
          centerId: center!.id,
          actualTimestamp: b1.end,
          authorizedGuardianName: "Dr. Meera Emergency",
          authorizedGuardianRelationship: "Maternal Aunt",
          pickupVerificationMethod: "ADMIN_VERIFIED_OVERRIDE",
          pickupVerified: true,
          emergencyOverride: {
            emergencyRequestId: req1Id,
            identityDocumentVerified: true,
          },
          admin: requesterAdmin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "EMERGENCY_PICKUP_APPROVAL_EXPIRED" &&
        (err as { statusCode?: number }).statusCode === 403
    );

    // Create a fresh booking & approved emergency request for concurrent single-use release check!
    const bLive = await makeCheckedIn(11, child1!.id);
    const liveReq = await createEmergencyPickupRequest({
      bookingId: bLive.booking.id,
      centerId: center!.id,
      childId: child1!.id,
      pickupPersonName: "Dr. Meera Emergency",
      pickupPersonRelationship: "Maternal Aunt",
      identityDocumentVerified: true,
      identityVerificationNotes: "Verified passport in person",
      reason: "Hospital emergency release verified by both leads",
      admin: requesterAdmin,
    });
    await reviewEmergencyPickupRequest({
      requestId: liveReq.id,
      decision: "APPROVED",
      reviewNotes: "Second director verified emergency details",
      secondAdmin: approverAdmin,
    });

    // Concurrent checkout attempts using the SAME approved request -> strictly ONE succeeds!
    const [c1, c2] = await Promise.allSettled([
      checkOutChild({
        bookingId: bLive.booking.id,
        centerId: center!.id,
        actualTimestamp: bLive.end,
        authorizedGuardianName: "Dr. Meera Emergency",
        authorizedGuardianRelationship: "Maternal Aunt",
        pickupVerificationMethod: "ADMIN_VERIFIED_OVERRIDE",
        pickupVerified: true,
        emergencyOverride: {
          emergencyRequestId: liveReq.id,
          identityDocumentVerified: true,
        },
        admin: requesterAdmin,
      }),
      checkOutChild({
        bookingId: bLive.booking.id,
        centerId: center!.id,
        actualTimestamp: bLive.end,
        authorizedGuardianName: "Dr. Meera Emergency",
        authorizedGuardianRelationship: "Maternal Aunt",
        pickupVerificationMethod: "ADMIN_VERIFIED_OVERRIDE",
        pickupVerified: true,
        emergencyOverride: {
          emergencyRequestId: liveReq.id,
          identityDocumentVerified: true,
        },
        admin: requesterAdmin,
      }),
    ]);

    const okReleases = [c1, c2].filter((r) => r.status === "fulfilled");
    const blockedReleases = [c1, c2].filter((r) => r.status === "rejected");
    assert.equal(okReleases.length, 1);
    assert.equal(blockedReleases.length, 1);

    const [consumedRow] = await mem.db
      .select()
      .from(emergencyPickupApprovalRequests)
      .where(eq(emergencyPickupApprovalRequests.id, liveReq.id));
    assert.equal(consumedRow?.status, "CONSUMED");
    assert.ok(consumedRow?.consumedAt);

    const linkedEvents = (await mem.db.select().from(attendanceEvents)).filter(
      (ev) => ev.emergencyApprovalRequestId === liveReq.id
    );
    assert.equal(linkedEvents.length, 1);
    console.log("    [PASS] Step-up OTP, mismatch/modification/expiry blocks, and atomic single-use concurrent checkout verified.");

    console.log("==================================================================");
    console.log("ALL PHASE 3.2 INDEPENDENT EMERGENCY PICKUP TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    setDatabaseInstanceForTests(null);
  }
}

runEmergencyPickupApprovalSuite().catch((err) => {
  console.error("Emergency pickup approval suite failed:", err);
  process.exit(1);
});
