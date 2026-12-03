import assert from "node:assert/strict";
import { setDatabaseInstanceForTests } from "../config/db";
import {
  adminProfiles,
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
import { ALL_ADMIN_PERMISSIONS } from "../server/security/permissions";
import {
  checkInChild,
  checkOutChild,
  getCenterAttendanceSummary,
} from "../server/services/attendance.service";
import { createBooking } from "../server/services/booking.service";
import {
  createEmergencyPickupRequest,
  reviewEmergencyPickupRequest,
} from "../server/services/emergency-pickup.service";
import {
  confirmPickupAuthorizationByGuardian,
  createChildPickupAuthorization,
  revokePickupAuthorization,
  setPickupChallengeInterceptorForTests,
} from "../server/services/pickup-authorization.service";
import { localWallTimeToUtc } from "../server/services/timezone.utils";
import {
  createPhase3MemoryDb,
  makeTestAdmin,
} from "./_helpers/phase3-memory-db";

async function runAuthorizedPickupSuite() {
  console.log("==================================================================");
  console.log("Little Steps Phase 3.1 — Authorized Child Pickup Safeguarding Suite");
  console.log("==================================================================");

  const mem = createPhase3MemoryDb();
  setDatabaseInstanceForTests(mem.db);

  let capturedChallenges: Array<{
    pickupId: string;
    verificationCode: string;
    confirmationToken: string;
  }> = [];
  setPickupChallengeInterceptorForTests((payload) => {
    capturedChallenges.push({
      pickupId: payload.pickupId,
      verificationCode: payload.verificationCode,
      confirmationToken: payload.confirmationToken,
    });
  });

  try {
    const superAdmin = makeTestAdmin({
      email: "super.pickup@littlesteps.com",
      permissions: [...ALL_ADMIN_PERMISSIONS],
    });
    const secondApproverAdmin = makeTestAdmin({
      email: "director.pickup@littlesteps.com",
      permissions: [...ALL_ADMIN_PERMISSIONS],
    });
    const standardAdminWithoutOverride = makeTestAdmin({
      email: "staff.pickup@littlesteps.com",
      role: "ADMIN",
      permissions: ALL_ADMIN_PERMISSIONS.filter(
        (p) => p !== "attendance:override_pickup"
      ),
    });

    for (const adm of [
      superAdmin,
      secondApproverAdmin,
      standardAdminWithoutOverride,
    ]) {
      await mem.db.insert(users).values({
        id: adm.id,
        email: adm.email,
        name: adm.name,
        role: adm.role,
        status: "ACTIVE",
        emailVerified: true,
      });
      await mem.db.insert(userRoles).values({
        userId: adm.id,
        role: adm.role,
        isActive: true,
      });
      await mem.db.insert(adminProfiles).values({
        userId: adm.id,
        department: "Operations",
        title: "Admin",
        isApproved: true,
        permissions: adm.permissions,
      });
    }

    const [parentA] = await mem.db
      .insert(users)
      .values({
        email: "priya.pickup@example.com",
        name: "Priya Sharma",
        role: "PARENT",
        status: "ACTIVE",
        emailVerified: true,
      })
      .returning();

    const [parentB] = await mem.db
      .insert(users)
      .values({
        email: "other.parent@example.com",
        name: "Rahul Verma",
        role: "PARENT",
        status: "ACTIVE",
        emailVerified: true,
      })
      .returning();

    const [childA] = await mem.db
      .insert(children)
      .values({
        parentId: parentA.id,
        firstName: "Ananya",
        ageGroup: "Toddler",
        ageMonths: 24,
        dateOfBirth: "2025-08-01",
        ageVerifiedAt: new Date("2027-01-01T00:00:00Z"),
        ageVerificationSource: "DOCUMENT_VERIFIED",
      })
      .returning();

    const [childB] = await mem.db
      .insert(children)
      .values({
        parentId: parentB.id,
        firstName: "Vihaan",
        ageGroup: "Toddler",
        ageMonths: 24,
        dateOfBirth: "2025-08-01",
        ageVerifiedAt: new Date("2027-01-01T00:00:00Z"),
        ageVerificationSource: "DOCUMENT_VERIFIED",
      })
      .returning();

    const [provider] = await mem.db
      .insert(providers)
      .values({
        ownerUserId: parentA.id,
        organizationName: "SafeHarbor Childcare",
        registrationNumber: "REG-PK-01",
        contactEmail: "info@safeharbor.example.com",
        contactPhone: "+15550112233",
        address: "10 Safe Way",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        verificationStatus: "APPROVED",
        subscriptionActive: true,
        isPublished: true,
      })
      .returning();

    const [centerA, centerB] = await mem.db
      .insert(centers)
      .values([
        {
          providerId: provider.id,
          name: "SafeHarbor North",
          slug: "safeharbor-north",
          address: "10 Safe Way",
          city: "Austin",
          state: "TX",
          postalCode: "78701",
          phone: "+15550112233",
          email: "north@safeharbor.example.com",
          timezone: "America/Chicago",
          ageGroupsSupported: ["Toddler"],
          approvedCapacity: 12,
          hourlyRate: "22.00",
          dailyRate: "140.00",
          currency: "USD",
          verificationStatus: "APPROVED",
          listingStatus: "ACTIVE",
        },
        {
          providerId: provider.id,
          name: "SafeHarbor South",
          slug: "safeharbor-south",
          address: "20 Safe Way",
          city: "Austin",
          state: "TX",
          postalCode: "78702",
          phone: "+15550112234",
          email: "south@safeharbor.example.com",
          timezone: "America/Chicago",
          ageGroupsSupported: ["Toddler"],
          approvedCapacity: 12,
          hourlyRate: "22.00",
          dailyRate: "140.00",
          currency: "USD",
          verificationStatus: "APPROVED",
          listingStatus: "ACTIVE",
        },
      ])
      .returning();

    for (const c of [centerA!, centerB!]) {
      await mem.db.insert(centerBookingPolicies).values({
        centerId: c.id,
        currency: "USD",
        hourlyRate: "22.00",
        fullDayRate: "140.00",
        overnightRate: "180.00",
        minimumCharge: "22.00",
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
          fullName: `Caregiver ${c.slug}`,
          email: `cg@${c.slug}.example.com`,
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

    const makeCheckedInBooking = async (dayOffset: number) => {
      const start = localWallTimeToUtc({
        year: 2027,
        month: 9,
        day: 10 + dayOffset,
        hour: 9,
        minute: 0,
        timeZone: "America/Chicago",
      }).utcDate;
      const end = localWallTimeToUtc({
        year: 2027,
        month: 9,
        day: 10 + dayOffset,
        hour: 13,
        minute: 0,
        timeZone: "America/Chicago",
      }).utcDate;
      const created = await createBooking({
        parentId: parentA.id,
        childId: childA.id,
        centerId: centerA!.id,
        careType: "HOURLY",
        startTime: start,
        endTime: end,
        confirmImmediately: true,
        admin: superAdmin,
      });
      await checkInChild({
        bookingId: created.booking.id,
        centerId: centerA!.id,
        childId: childA.id,
        actualTimestamp: start,
        authorizedGuardianName: "Priya Sharma",
        authorizedGuardianRelationship: "Mother",
        admin: superAdmin,
      });
      return { booking: created.booking, start, end };
    };

    console.log("P1. Testing Client pickupVerified=true Alone Rejected & Registered Parent Allowed...");
    const b1 = await makeCheckedInBooking(0);

    // Client sends pickupVerified: true for an unauthorized stranger -> MUST fail 403!
    await assert.rejects(
      () =>
        checkOutChild({
          bookingId: b1.booking.id,
          centerId: centerA!.id,
          actualTimestamp: b1.end,
          authorizedGuardianName: "Unregistered Neighbor",
          authorizedGuardianRelationship: "Neighbor",
          pickupVerificationMethod: "GOVERNMENT_ID",
          pickupVerified: true,
          admin: superAdmin,
        }),
      (err: unknown) =>
        (err as { statusCode?: number }).statusCode === 403
    );

    // Physical occupancy MUST remain 1 after failed checkout!
    const occStillPresent = await getCenterAttendanceSummary({
      centerId: centerA!.id,
      now: b1.end,
    });
    assert.equal(occStillPresent.physicalOccupancy, 1);

    // Registered parent succeeds cleanly
    const parentOut = await checkOutChild({
      bookingId: b1.booking.id,
      centerId: centerA!.id,
      actualTimestamp: b1.end,
      authorizedGuardianName: "Priya Sharma",
      authorizedGuardianRelationship: "Mother",
      pickupVerificationMethod: "GOVERNMENT_ID",
      pickupVerified: true,
      admin: superAdmin,
    });
    assert.equal(parentOut.booking.status, "COMPLETED");
    console.log("    [PASS] Unregistered person blocked (403); physical occupancy preserved; registered parent allowed.");

    console.log("P2. Testing Admin Cannot Self-Activate Delegate, Guardian OTP Activation & PIN Enforcement...");
    const b2 = await makeCheckedInBooking(1);
    capturedChallenges = [];

    const pendingDelegate = await createChildPickupAuthorization({
      childId: childA.id,
      centerId: centerA!.id,
      pickupPersonName: "Anita Grandma",
      relationship: "Grandmother",
      contactPhone: "+15559990001",
      verificationMethod: "GUARDIAN_PIN",
      guardianPin: "4829",
      expiresAt: new Date("2027-09-25T00:00:00Z"),
      admin: superAdmin,
    });

    // Admin-created record MUST start in PENDING_GUARDIAN (never self-activated!)
    assert.equal(pendingDelegate.pickup.authorizationStatus, "PENDING_GUARDIAN");
    assert.equal(pendingDelegate.guardianConfirmationRequired, true);
    assert.equal(capturedChallenges.length, 1);

    // Checkout while still PENDING_GUARDIAN -> rejected 403!
    await assert.rejects(
      () =>
        checkOutChild({
          bookingId: b2.booking.id,
          centerId: centerA!.id,
          actualTimestamp: b2.end,
          authorizedPickupId: pendingDelegate.pickup.id,
          authorizedGuardianName: "Anita Grandma",
          authorizedGuardianRelationship: "Grandmother",
          pickupVerificationMethod: "GUARDIAN_PIN",
          guardianPin: "4829",
          pickupVerified: true,
          admin: superAdmin,
        }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 403
    );

    // Admin alone submitting OTP without guardian signed link/session MUST fail 403!
    await assert.rejects(
      () =>
        confirmPickupAuthorizationByGuardian({
          pickupId: pendingDelegate.pickup.id,
          guardianVerificationCode: capturedChallenges[0]!.verificationCode,
          admin: superAdmin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "UNAUTHORIZED_GUARDIAN_CONFIRMATION" &&
        (err as { statusCode?: number }).statusCode === 403
    );

    // Wrong guardian OTP with valid guardian confirmation token rejected 403
    await assert.rejects(
      () =>
        confirmPickupAuthorizationByGuardian({
          pickupId: pendingDelegate.pickup.id,
          guardianConfirmationToken: capturedChallenges[0]!.confirmationToken,
          guardianVerificationCode: "000000",
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "INVALID_GUARDIAN_VERIFICATION_CODE" &&
        (err as { statusCode?: number }).statusCode === 403
    );

    // Correct guardian OTP + signed guardian confirmation token transitions delegate to ACTIVE
    const activeDelegate = await confirmPickupAuthorizationByGuardian({
      pickupId: pendingDelegate.pickup.id,
      guardianConfirmationToken: capturedChallenges[0]!.confirmationToken,
      guardianVerificationCode: capturedChallenges[0]!.verificationCode,
    });
    assert.equal(activeDelegate.authorizationStatus, "ACTIVE");

    // Wrong PIN rejected 403
    await assert.rejects(
      () =>
        checkOutChild({
          bookingId: b2.booking.id,
          centerId: centerA!.id,
          actualTimestamp: b2.end,
          authorizedPickupId: activeDelegate.id,
          authorizedGuardianName: "Anita Grandma",
          authorizedGuardianRelationship: "Grandmother",
          pickupVerificationMethod: "GUARDIAN_PIN",
          guardianPin: "9999",
          pickupVerified: true,
          admin: superAdmin,
        }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 403
    );

    // Correct PIN succeeds!
    const delegateOut = await checkOutChild({
      bookingId: b2.booking.id,
      centerId: centerA!.id,
      actualTimestamp: b2.end,
      authorizedPickupId: activeDelegate.id,
      authorizedGuardianName: "Anita Grandma",
      authorizedGuardianRelationship: "Grandmother",
      pickupVerificationMethod: "GUARDIAN_PIN",
      guardianPin: "4829",
      pickupVerified: true,
      admin: superAdmin,
    });
    assert.equal(delegateOut.booking.status, "COMPLETED");
    console.log("    [PASS] Guardian challenge gate and HMAC PIN verification enforced.");

    console.log("P3. Testing Revoked, Expired, Wrong-Child & Wrong-Centre Pickup Rejections...");
    const b3 = await makeCheckedInBooking(2);

    // Revoke Anita Grandma -> immediate rejection!
    await revokePickupAuthorization({
      pickupId: activeDelegate.id,
      reason: "Parent revoked grandmother temporary pickup access",
      admin: superAdmin,
    });

    await assert.rejects(
      () =>
        checkOutChild({
          bookingId: b3.booking.id,
          centerId: centerA!.id,
          actualTimestamp: b3.end,
          authorizedPickupId: activeDelegate.id,
          authorizedGuardianName: "Anita Grandma",
          authorizedGuardianRelationship: "Grandmother",
          pickupVerificationMethod: "GUARDIAN_PIN",
          guardianPin: "4829",
          pickupVerified: true,
          admin: superAdmin,
        }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 403
    );

    // Expired delegate (authenticated parent creates directly, expires BEFORE b3.end)
    const expiredAuth = await createChildPickupAuthorization({
      childId: childA.id,
      centerId: centerA!.id,
      pickupPersonName: "Uncle Dev",
      relationship: "Uncle",
      verificationMethod: "GOVERNMENT_ID",
      effectiveFrom: new Date("2027-09-01T00:00:00Z"),
      expiresAt: new Date("2027-09-05T00:00:00Z"), // Expired before 2027-09-12!
      actingParentId: parentA.id,
      admin: superAdmin,
    });
    assert.equal(expiredAuth.pickup.authorizationStatus, "ACTIVE");

    await assert.rejects(
      () =>
        checkOutChild({
          bookingId: b3.booking.id,
          centerId: centerA!.id,
          actualTimestamp: b3.end,
          authorizedPickupId: expiredAuth.pickup.id,
          authorizedGuardianName: "Uncle Dev",
          authorizedGuardianRelationship: "Uncle",
          pickupVerificationMethod: "GOVERNMENT_ID",
          pickupVerified: true,
          admin: superAdmin,
        }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 403
    );

    // Wrong-centre delegate (scoped to centerB, attempted at centerA)
    const wrongCenterAuth = await createChildPickupAuthorization({
      childId: childA.id,
      centerId: centerB!.id,
      pickupPersonName: "Aunt Kavita",
      relationship: "Aunt",
      verificationMethod: "GOVERNMENT_ID",
      actingParentId: parentA.id,
      admin: superAdmin,
    });
    await assert.rejects(
      () =>
        checkOutChild({
          bookingId: b3.booking.id,
          centerId: centerA!.id,
          actualTimestamp: b3.end,
          authorizedPickupId: wrongCenterAuth.pickup.id,
          authorizedGuardianName: "Aunt Kavita",
          authorizedGuardianRelationship: "Aunt",
          pickupVerificationMethod: "GOVERNMENT_ID",
          pickupVerified: true,
          admin: superAdmin,
        }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 403
    );

    // Wrong-child delegate (created for childB, attempted on childA's booking)
    const wrongChildAuth = await createChildPickupAuthorization({
      childId: childB.id,
      centerId: centerA!.id,
      pickupPersonName: "ChildB Delegate",
      relationship: "Uncle",
      verificationMethod: "GOVERNMENT_ID",
      actingParentId: parentB.id,
      admin: superAdmin,
    });
    await assert.rejects(
      () =>
        checkOutChild({
          bookingId: b3.booking.id,
          centerId: centerA!.id,
          actualTimestamp: b3.end,
          authorizedPickupId: wrongChildAuth.pickup.id,
          authorizedGuardianName: "ChildB Delegate",
          authorizedGuardianRelationship: "Uncle",
          pickupVerificationMethod: "GOVERNMENT_ID",
          pickupVerified: true,
          admin: superAdmin,
        }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 403
    );
    console.log("    [PASS] Revoked, expired, wrong-centre, and wrong-child pickup attempts all blocked (403).");

    console.log("P4. Testing Controlled Two-Person Emergency Pickup Approval & Checkout...");
    // Merely supplying `secondApproverAdminId` without independent Stage B approval MUST fail 403!
    await assert.rejects(
      () =>
        checkOutChild({
          bookingId: b3.booking.id,
          centerId: centerA!.id,
          actualTimestamp: b3.end,
          authorizedGuardianName: "Meena Aunt",
          authorizedGuardianRelationship: "Maternal Aunt",
          pickupVerificationMethod: "ADMIN_VERIFIED_OVERRIDE",
          pickupVerified: true,
          emergencyOverride: {
            reason: "Parent hospitalized in transit; verbal verification + physical passport check",
            secondApproverAdminId: secondApproverAdmin.id,
            identityDocumentVerified: true,
            identityVerificationNotes: "US Passport ending 4412 inspected",
          },
          admin: superAdmin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "INDEPENDENT_SECOND_APPROVAL_REQUIRED" &&
        (err as { statusCode?: number }).statusCode === 403
    );

    // Standard admin without `attendance:override_pickup` cannot initiate Stage A request
    await assert.rejects(
      () =>
        createEmergencyPickupRequest({
          bookingId: b3.booking.id,
          centerId: centerA!.id,
          pickupPersonName: "Emergency Social Worker",
          pickupPersonRelationship: "Child Protective Delegate",
          identityDocumentVerified: true,
          identityVerificationNotes: "Verified Texas Driver License #***8821",
          reason: "Parent hospitalized; verified hospital phone authorization and state ID",
          now: b3.end,
          admin: standardAdminWithoutOverride,
        }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 403
    );

    // Stage A: First authorized admin creates pending emergency request
    const emergReq = await createEmergencyPickupRequest({
      bookingId: b3.booking.id,
      centerId: centerA!.id,
      pickupPersonName: "Meena Aunt",
      pickupPersonRelationship: "Maternal Aunt",
      identityDocumentVerified: true,
      identityVerificationNotes: "US Passport ending 4412 inspected by frontline lead",
      reason: "Parent hospitalized in transit; verbal verification + physical passport check",
      now: b3.end,
      admin: superAdmin,
    });
    assert.equal(emergReq.status, "PENDING_SECOND_APPROVAL");

    // Self-approval by requester MUST fail 403
    await assert.rejects(
      () =>
        reviewEmergencyPickupRequest({
          requestId: emergReq.id,
          decision: "APPROVED",
          reviewNotes: "Attempting self-approval",
          now: b3.end,
          secondAdmin: superAdmin,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "EMERGENCY_PICKUP_SELF_APPROVAL_FORBIDDEN" &&
        (err as { statusCode?: number }).statusCode === 403
    );

    // Stage B: Independent second administrator approves using their own authenticated session
    const approvedReq = await reviewEmergencyPickupRequest({
      requestId: emergReq.id,
      decision: "APPROVED",
      reviewNotes: "Independently verified guardian emergency call and passport inspection",
      now: b3.end,
      secondAdmin: secondApproverAdmin,
    });
    assert.equal(approvedReq.status, "APPROVED");
    assert.equal(approvedReq.secondAdminId, secondApproverAdmin.id);

    // Stage C: Controlled checkout atomically consumes approved emergencyRequestId
    const emergencyOut = await checkOutChild({
      bookingId: b3.booking.id,
      centerId: centerA!.id,
      actualTimestamp: b3.end,
      authorizedGuardianName: "Meena Aunt",
      authorizedGuardianRelationship: "Maternal Aunt",
      pickupVerificationMethod: "ADMIN_VERIFIED_OVERRIDE",
      pickupVerified: true,
      emergencyOverride: {
        emergencyRequestId: approvedReq.id,
        identityDocumentVerified: true,
      },
      admin: superAdmin,
    });
    assert.equal(emergencyOut.booking.status, "COMPLETED");
    console.log("    [PASS] Independent two-person emergency approval, anti-self-approval, and atomic checkout verified.");

    console.log("==================================================================");
    console.log("ALL PHASE 3.1 AUTHORIZED CHILD PICKUP TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    setPickupChallengeInterceptorForTests(null);
    setDatabaseInstanceForTests(null);
  }
}

runAuthorizedPickupSuite().catch((err) => {
  console.error("Authorized pickup test suite failed:", err);
  process.exit(1);
});
