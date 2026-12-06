import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { setDatabaseInstanceForTests } from "../config/db";
import {
  adminAuditLogs,
  adminProfiles,
  authorizedPickups,
  centers,
  children,
  guardianVerificationOutbox,
  providers,
  userRoles,
  users,
} from "../config/schema";
import {
  PublicAppOriginError,
  resolvePublicAppOrigin,
  validateRuntimeConfiguration,
} from "../server/config/runtime-config";
import {
  buildGuardianPickupVerificationEmailContent,
  GuardianMailDeliveryError,
  setGuardianVerificationMailInterceptorForTests,
} from "../server/mail/guardian-verification.mail";
import { resetAllRateLimitsForTests } from "../server/middleware/rate-limit";
import { ALL_ADMIN_PERMISSIONS } from "../server/security/permissions";
import {
  confirmPickupAuthorizationByGuardian,
  createChildPickupAuthorization,
  GUARDIAN_CHALLENGE_RESEND_COOLDOWN_MS,
  GUARDIAN_CHALLENGE_TTL_MS,
  inspectGuardianConfirmationChallenge,
  resendGuardianPickupChallenge,
  setPickupChallengeInterceptorForTests,
} from "../server/services/pickup-authorization.service";
import {
  createPhase3MemoryDb,
  makeTestAdmin,
} from "./_helpers/phase3-memory-db";

async function runGuardianOtpSecuritySuite() {
  console.log("==================================================================");
  console.log("Little Steps Phase 3.2 — Guardian OTP Delivery & Security Suite");
  console.log("==================================================================");

  resetAllRateLimitsForTests();
  const mem = createPhase3MemoryDb();
  setDatabaseInstanceForTests(mem.db);

  const origSmtpHost = process.env.SMTP_HOST;
  const origNodeEnv = process.env.NODE_ENV;
  const mutableEnv = process.env as Record<string, string | undefined>;
  delete process.env.SMTP_HOST;

  const sentMails: Array<{
    recipientEmail: string;
    otpCode: string;
    confirmationUrl: string;
    token: string;
    html: string;
    text: string;
    challengeVersion: number;
  }> = [];

  const extractTokenFromUrl = (url: string) =>
    new URL(url).searchParams.get("token") ?? "";

  try {
    const admin = makeTestAdmin({
      email: "safeguarding.admin@littlesteps.com",
      permissions: [...ALL_ADMIN_PERMISSIONS],
    });
    await mem.db.insert(users).values({
      id: admin.id,
      email: admin.email,
      name: admin.name,
      role: "SUPER_ADMIN",
      status: "ACTIVE",
      emailVerified: true,
    });
    await mem.db.insert(userRoles).values({
      userId: admin.id,
      role: "SUPER_ADMIN",
      isActive: true,
    });
    await mem.db.insert(adminProfiles).values({
      userId: admin.id,
      department: "Safeguarding",
      title: "Lead",
      isApproved: true,
      permissions: admin.permissions,
    });

    const [verifiedParent, unverifiedParent, otherParent] = await mem.db
      .insert(users)
      .values([
        {
          email: "verified.guardian@example.com",
          name: "Priya <Guardian>",
          role: "PARENT",
          status: "ACTIVE",
          emailVerified: true,
        },
        {
          email: "unverified.guardian@example.com",
          name: "Unverified Parent",
          role: "PARENT",
          status: "ACTIVE",
          emailVerified: false,
        },
        {
          email: "other.guardian@example.com",
          name: "Other Guardian",
          role: "PARENT",
          status: "ACTIVE",
          emailVerified: true,
        },
      ])
      .returning();

    const [childVerified, childUnverified, childOther] = await mem.db
      .insert(children)
      .values([
        {
          parentId: verifiedParent!.id,
          firstName: "Aarav",
          ageGroup: "Toddler",
          ageMonths: 24,
          dateOfBirth: "2025-07-01",
          ageVerificationSource: "DOCUMENT_VERIFIED",
        },
        {
          parentId: unverifiedParent!.id,
          firstName: "Meera",
          ageGroup: "Toddler",
          ageMonths: 24,
          dateOfBirth: "2025-07-01",
          ageVerificationSource: "DOCUMENT_VERIFIED",
        },
        {
          parentId: otherParent!.id,
          firstName: "Rohan",
          ageGroup: "Toddler",
          ageMonths: 24,
          dateOfBirth: "2025-07-01",
          ageVerificationSource: "DOCUMENT_VERIFIED",
        },
      ])
      .returning();

    const [provider] = await mem.db
      .insert(providers)
      .values({
        ownerUserId: verifiedParent!.id,
        organizationName: "BrightCare",
        registrationNumber: "REG-GOTP-01",
        contactEmail: "ops@brightcare.example.com",
        contactPhone: "+15550190001",
        address: "1 Safe Rd",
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
        name: "BrightCare <Austin>",
        slug: "brightcare-austin",
        address: "1 Safe Rd",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        phone: "+15550190001",
        email: "austin@brightcare.example.com",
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

    console.log("G1. Testing Escaped HTML Email Rendering & Production Test-Interceptor Guard...");
    const rendered = buildGuardianPickupVerificationEmailContent({
      recipientEmail: verifiedParent!.email,
      recipientName: 'Priya <script>alert("xss")</script>',
      childDisplayInitial: "A.",
      centerName: "BrightCare <Austin>",
      pickupPersonName: 'Grandma <img src=x onerror=1>',
      pickupPersonRelationship: "Grandmother & Guardian",
      otpCode: "654321",
      confirmationUrl: "https://littlesteps.example.com/guardian/confirm-pickup?token=abc",
      expiresInMinutes: 15,
      pickupId: "pickup-1",
      challengeVersion: 1,
    });
    assert.ok(!rendered.html.includes("<script>"));
    assert.ok(!rendered.html.includes("<img src=x"));
    assert.ok(rendered.html.includes("&lt;script&gt;"));
    assert.ok(rendered.html.includes("15 minutes"));
    assert.ok(rendered.html.includes("Unexpected verification request?"));
    assert.ok(rendered.text.includes("654321"));
    assert.ok(rendered.text.includes("IMPORTANT SAFETY WARNING"));

    // Production guard forbids registering test interceptors!
    mutableEnv.NODE_ENV = "production";
    assert.throws(
      () => setGuardianVerificationMailInterceptorForTests(() => {}),
      /SECURITY_VIOLATION/
    );
    assert.throws(
      () => setPickupChallengeInterceptorForTests(() => {}),
      /SECURITY_VIOLATION/
    );
    mutableEnv.NODE_ENV = origNodeEnv ?? "test";
    console.log("    [PASS] HTML escaping, safeguarding email notices, and production interceptor block verified.");

    console.log("G2. Testing Unverified Guardian Email & SMTP Failure Leave Pickup Pending Safely...");
    // Unverified guardian email MUST NOT dispatch OTP
    const unverifiedRes = await createChildPickupAuthorization({
      childId: childUnverified!.id,
      centerId: center!.id,
      pickupPersonName: "Uncle Raj",
      relationship: "Uncle",
      contactPhone: "+15551112222",
      admin,
    });
    assert.equal(unverifiedRes.pickup.authorizationStatus, "PENDING_GUARDIAN");
    assert.equal(unverifiedRes.otpDispatched, false);
    assert.equal(unverifiedRes.deliveryStatus, "BLOCKED_UNVERIFIED_EMAIL");

    // Simulated SMTP failure MUST NOT activate authorization or claim OTP dispatched
    setGuardianVerificationMailInterceptorForTests(async () => {
      throw new GuardianMailDeliveryError(
        "GUARDIAN_EMAIL_SEND_FAILED",
        "Simulated SMTP relay outage",
        503
      );
    });
    const smtpFailRes = await createChildPickupAuthorization({
      childId: childVerified!.id,
      centerId: center!.id,
      pickupPersonName: "Aunt Sunita",
      relationship: "Aunt",
      contactPhone: "+15551113333",
      admin,
    });
    assert.equal(smtpFailRes.pickup.authorizationStatus, "PENDING_GUARDIAN");
    assert.equal(smtpFailRes.otpDispatched, false);
    assert.equal(smtpFailRes.deliveryStatus, "FAILED");
    const outboxAfterFail = await mem.db
      .select()
      .from(guardianVerificationOutbox)
      .where(eq(guardianVerificationOutbox.pickupId, smtpFailRes.pickup.id));
    assert.equal(outboxAfterFail.length, 1);
    assert.equal(outboxAfterFail[0]!.deliveryStatus, "FAILED");
    console.log("    [PASS] Unverified email and SMTP failures preserve PENDING_GUARDIAN and accurate delivery status.");

    console.log("G3. Testing Real Guardian Delivery, Admin Non-Bypass, Wrong Guardian/Child & Audit Redaction...");
    setGuardianVerificationMailInterceptorForTests(async (payload) => {
      sentMails.push({
        recipientEmail: payload.recipientEmail,
        otpCode: payload.otpCode,
        confirmationUrl: payload.confirmationUrl,
        token: extractTokenFromUrl(payload.confirmationUrl),
        html: payload.html,
        text: payload.text,
        challengeVersion: payload.challengeVersion,
      });
    });

    const baseTime = new Date("2027-09-10T10:00:00Z");
    const created = await createChildPickupAuthorization({
      childId: childVerified!.id,
      centerId: center!.id,
      pickupPersonName: "Nani Kamala",
      relationship: "Grandmother",
      contactPhone: "+15551114444",
      now: baseTime,
      admin,
      ipAddress: "198.51.100.10",
    });

    assert.equal(created.otpDispatched, true);
    assert.equal(created.deliveryStatus, "SENT");
    assert.equal(sentMails.length, 1);
    // Delivered strictly to verified guardian's DB email!
    assert.equal(sentMails[0]!.recipientEmail, verifiedParent!.email);
    // OTP & token NEVER exposed in API response or audit logs!
    const serializedResponse = JSON.stringify(created);
    assert.ok(!serializedResponse.includes(sentMails[0]!.otpCode));
    assert.ok(!serializedResponse.includes(sentMails[0]!.token));
    const audits = await mem.db.select().from(adminAuditLogs);
    assert.ok(!JSON.stringify(audits).includes(sentMails[0]!.otpCode));
    assert.ok(!JSON.stringify(audits).includes(sentMails[0]!.token));

    // Inspecting guardian link returns masked context without email/OTP
    const inspected = await inspectGuardianConfirmationChallenge(
      sentMails[0]!.token,
      baseTime
    );
    assert.equal(inspected.pickupPersonName, "Nani Kamala");
    assert.equal(inspected.childDisplayInitial, "A.");
    assert.equal(inspected.attemptsRemaining, 5);

    // Administrator submitting 6-digit OTP alone WITHOUT guardian token MUST fail 403!
    await assert.rejects(
      () =>
        confirmPickupAuthorizationByGuardian({
          pickupId: created.pickup.id,
          guardianVerificationCode: sentMails[0]!.otpCode,
          admin,
          now: baseTime,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "UNAUTHORIZED_GUARDIAN_CONFIRMATION" &&
        (err as { statusCode?: number }).statusCode === 403
    );

    // Wrong guardian (`otherParent`) attempting confirmation MUST fail 403!
    await assert.rejects(
      () =>
        confirmPickupAuthorizationByGuardian({
          pickupId: created.pickup.id,
          guardianVerificationCode: sentMails[0]!.otpCode,
          actingParentId: otherParent!.id,
          now: baseTime,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "UNAUTHORIZED_GUARDIAN_CONFIRMATION" &&
        (err as { statusCode?: number }).statusCode === 403
    );

    // Wrong child (`childOther`) MUST fail 403!
    await assert.rejects(
      () =>
        confirmPickupAuthorizationByGuardian({
          pickupId: created.pickup.id,
          guardianConfirmationToken: sentMails[0]!.token,
          guardianVerificationCode: sentMails[0]!.otpCode,
          expectedChildId: childOther!.id,
          now: baseTime,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "PICKUP_CHILD_MISMATCH" &&
        (err as { statusCode?: number }).statusCode === 403
    );

    // Expired OTP MUST fail 400!
    await assert.rejects(
      () =>
        confirmPickupAuthorizationByGuardian({
          pickupId: created.pickup.id,
          guardianConfirmationToken: sentMails[0]!.token,
          guardianVerificationCode: sentMails[0]!.otpCode,
          now: new Date(baseTime.getTime() + GUARDIAN_CHALLENGE_TTL_MS + 1000),
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "GUARDIAN_CHALLENGE_EXPIRED" &&
        (err as { statusCode?: number }).statusCode === 400
    );
    console.log("    [PASS] Trusted guardian routing, admin non-bypass, wrong guardian/child, expiry, and redaction verified.");

    console.log("G4. Testing 5-Attempt Lockout, 60s Resend Cooldown & Old Code Invalidation...");
    // 4 incorrect attempts fail with 403; 5th incorrect attempt locks challenge with 429!
    for (let attempt = 1; attempt <= 4; attempt++) {
      await assert.rejects(
        () =>
          confirmPickupAuthorizationByGuardian({
            pickupId: created.pickup.id,
            guardianConfirmationToken: sentMails[0]!.token,
            guardianVerificationCode: "000000",
            now: new Date(baseTime.getTime() + attempt * 1000),
          }),
        (err: unknown) =>
          (err as { code?: string; statusCode?: number }).code ===
            "INVALID_GUARDIAN_VERIFICATION_CODE" &&
          (err as { statusCode?: number }).statusCode === 403
      );
    }
    await assert.rejects(
      () =>
        confirmPickupAuthorizationByGuardian({
          pickupId: created.pickup.id,
          guardianConfirmationToken: sentMails[0]!.token,
          guardianVerificationCode: "000000",
          now: new Date(baseTime.getTime() + 5000),
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "GUARDIAN_CHALLENGE_LOCKED" &&
        (err as { statusCode?: number }).statusCode === 429
    );

    // Even the previously valid OTP is now blocked because challenge is locked!
    await assert.rejects(
      () =>
        confirmPickupAuthorizationByGuardian({
          pickupId: created.pickup.id,
          guardianConfirmationToken: sentMails[0]!.token,
          guardianVerificationCode: sentMails[0]!.otpCode,
          now: new Date(baseTime.getTime() + 6000),
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "GUARDIAN_CHALLENGE_LOCKED" &&
        (err as { statusCode?: number }).statusCode === 429
    );

    // Resend cooldown: immediately after initial send (using real wall time stored in lastSentAt) fails 429!
    const [lockedRow] = await mem.db
      .select()
      .from(authorizedPickups)
      .where(eq(authorizedPickups.id, created.pickup.id));
    assert.ok(lockedRow?.guardianChallengeLastSentAt);
    await assert.rejects(
      () =>
        resendGuardianPickupChallenge({
          pickupId: created.pickup.id,
          admin,
          now: new Date(lockedRow.guardianChallengeLastSentAt!.getTime() + 10_000),
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "GUARDIAN_CHALLENGE_RESEND_COOLDOWN" &&
        (err as { statusCode?: number }).statusCode === 429
    );

    // After 60s cooldown passes, resend rotates challenge to v2, unlocks, and invalidates v1!
    const afterCooldown = new Date(
      lockedRow.guardianChallengeLastSentAt!.getTime() +
        GUARDIAN_CHALLENGE_RESEND_COOLDOWN_MS +
        5_000
    );
    const resent = await resendGuardianPickupChallenge({
      pickupId: created.pickup.id,
      admin,
      now: afterCooldown,
    });
    assert.equal(resent.otpDispatched, true);
    assert.equal(resent.pickup.challengeVersion, 2);
    assert.equal(resent.pickup.isChallengeLocked, false);
    assert.equal(sentMails.length, 2);

    // Old v1 token & old v1 code MUST fail even with v2 token!
    await assert.rejects(
      () =>
        confirmPickupAuthorizationByGuardian({
          pickupId: created.pickup.id,
          guardianConfirmationToken: sentMails[0]!.token,
          guardianVerificationCode: sentMails[0]!.otpCode,
          now: afterCooldown,
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "GUARDIAN_CHALLENGE_SUPERSEDED" &&
        (err as { statusCode?: number }).statusCode === 403
    );
    await assert.rejects(
      () =>
        confirmPickupAuthorizationByGuardian({
          pickupId: created.pickup.id,
          guardianConfirmationToken: sentMails[1]!.token,
          guardianVerificationCode: sentMails[0]!.otpCode,
          now: afterCooldown,
        }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 403
    );
    console.log("    [PASS] 5-attempt lockout, 60s resend cooldown, and old code/token invalidation verified.");

    console.log("G5. Testing Concurrent Confirmation Race Prevention & Replay Protection...");
    const [raceA, raceB] = await Promise.allSettled([
      confirmPickupAuthorizationByGuardian({
        pickupId: created.pickup.id,
        guardianConfirmationToken: sentMails[1]!.token,
        guardianVerificationCode: sentMails[1]!.otpCode,
        now: new Date(afterCooldown.getTime() + 1000),
      }),
      confirmPickupAuthorizationByGuardian({
        pickupId: created.pickup.id,
        guardianConfirmationToken: sentMails[1]!.token,
        guardianVerificationCode: sentMails[1]!.otpCode,
        now: new Date(afterCooldown.getTime() + 1000),
      }),
    ]);
    const winners = [raceA, raceB].filter((r) => r.status === "fulfilled");
    const losers = [raceA, raceB].filter((r) => r.status === "rejected");
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.equal(
      (winners[0] as PromiseFulfilledResult<{ authorizationStatus: string }>).value
        .authorizationStatus,
      "ACTIVE"
    );

    // Subsequent replay MUST fail 409!
    await assert.rejects(
      () =>
        confirmPickupAuthorizationByGuardian({
          pickupId: created.pickup.id,
          guardianConfirmationToken: sentMails[1]!.token,
          guardianVerificationCode: sentMails[1]!.otpCode,
          now: new Date(afterCooldown.getTime() + 2000),
        }),
      (err: unknown) =>
        (err as { code?: string; statusCode?: number }).code ===
          "GUARDIAN_CHALLENGE_ALREADY_USED" &&
        (err as { statusCode?: number }).statusCode === 409
    );
    console.log("    [PASS] Concurrent confirmation race (1 winner, 1 rejected) and single-use replay protection verified.");

    console.log("G6. Testing Guardian Email Public Origin Security (Production HTTPS vs Localhost/HTTP/Missing/Invalid)...");
    const origAppUrl = process.env.NEXT_PUBLIC_APP_URL;
    try {
      // 1. Valid HTTPS production origin -> normalized without trailing slash
      assert.equal(
        resolvePublicAppOrigin({
          NODE_ENV: "production",
          NEXT_PUBLIC_APP_URL: "https://littlesteps.example.com/",
        }),
        "https://littlesteps.example.com"
      );

      // 2. Valid localhost development origin -> allowed in non-production
      assert.equal(
        resolvePublicAppOrigin({
          NODE_ENV: "development",
          NEXT_PUBLIC_APP_URL: "http://localhost:3000",
        }),
        "http://localhost:3000"
      );
      assert.equal(
        resolvePublicAppOrigin({
          NODE_ENV: "development",
          NEXT_PUBLIC_APP_URL: "",
        }),
        "http://localhost:3000"
      );

      // 3. Missing production origin -> PUBLIC_APP_URL_MISSING
      assert.throws(
        () =>
          resolvePublicAppOrigin({
            NODE_ENV: "production",
            NEXT_PUBLIC_APP_URL: "",
          }),
        (err: unknown) =>
          err instanceof PublicAppOriginError &&
          err.code === "PUBLIC_APP_URL_MISSING"
      );

      // 4. Malformed URL (e.g. missing protocol) -> PUBLIC_APP_URL_INVALID
      assert.throws(
        () =>
          resolvePublicAppOrigin({
            NODE_ENV: "production",
            NEXT_PUBLIC_APP_URL: "little-steps.vercel.app",
          }),
        (err: unknown) =>
          err instanceof PublicAppOriginError &&
          err.code === "PUBLIC_APP_URL_INVALID"
      );

      // 5. HTTP production URL -> PUBLIC_APP_URL_HTTPS_REQUIRED
      assert.throws(
        () =>
          resolvePublicAppOrigin({
            NODE_ENV: "production",
            NEXT_PUBLIC_APP_URL: "http://littlesteps.example.com",
          }),
        (err: unknown) =>
          err instanceof PublicAppOriginError &&
          err.code === "PUBLIC_APP_URL_HTTPS_REQUIRED"
      );

      // 6. Localhost & loopback production URLs -> PUBLIC_APP_URL_LOOPBACK_FORBIDDEN
      for (const badLoopback of [
        "https://localhost:3000",
        "https://127.0.0.1:3000",
        "https://[::1]:3000",
        "https://0.0.0.0:3000",
      ]) {
        assert.throws(
          () =>
            resolvePublicAppOrigin({
              NODE_ENV: "production",
              NEXT_PUBLIC_APP_URL: badLoopback,
            }),
          (err: unknown) =>
            err instanceof PublicAppOriginError &&
            err.code === "PUBLIC_APP_URL_LOOPBACK_FORBIDDEN"
        );
      }

      // 7. validateRuntimeConfiguration flags production localhost as ERROR
      const prodLocalReport = validateRuntimeConfiguration({
        NODE_ENV: "production",
        NEXT_PUBLIC_APP_URL: "https://localhost:3000",
      });
      assert.equal(
        prodLocalReport.checks.find((c) => c.category === "appUrl")?.status,
        "ERROR"
      );

      // 8. End-to-end guardian pickup dispatch in production with invalid/localhost origin MUST NOT
      //    send an email or activate authorization — leaves record PENDING_GUARDIAN + FAILED!
      resetAllRateLimitsForTests();
      let dispatchedDuringBadOrigin = 0;
      setGuardianVerificationMailInterceptorForTests(async () => {
        dispatchedDuringBadOrigin++;
      });
      setPickupChallengeInterceptorForTests(null);

      // Malformed origin fails even in non-production without silently substituting localhost!
      process.env.NEXT_PUBLIC_APP_URL = "not-a-valid-url";
      const badOriginRes = await createChildPickupAuthorization({
        childId: childVerified!.id,
        centerId: center!.id,
        pickupPersonName: "Invalid Origin Delegate",
        relationship: "Aunt",
        verificationMethod: "GOVERNMENT_ID",
        admin,
      });
      assert.equal(badOriginRes.otpDispatched, false);
      assert.equal(badOriginRes.deliveryStatus, "FAILED");
      assert.equal(badOriginRes.pickup.authorizationStatus, "PENDING_GUARDIAN");
      assert.equal(dispatchedDuringBadOrigin, 0);

      // Unsupported scheme and credential-bearing URLs also fail closed without sending email or activating pickup!
      for (const unsafeUrl of [
        "javascript:alert(1)",
        "https://user:pass@evil.example.com",
      ]) {
        process.env.NEXT_PUBLIC_APP_URL = unsafeUrl;
        const unsafeRes = await createChildPickupAuthorization({
          childId: childVerified!.id,
          centerId: center!.id,
          pickupPersonName: "Unsafe Origin Delegate",
          relationship: "Uncle",
          verificationMethod: "GOVERNMENT_ID",
          admin,
        });
        assert.equal(unsafeRes.otpDispatched, false);
        assert.equal(unsafeRes.deliveryStatus, "FAILED");
        assert.equal(
          unsafeRes.pickup.authorizationStatus,
          "PENDING_GUARDIAN"
        );
      }
      assert.equal(dispatchedDuringBadOrigin, 0);
      console.log("    [PASS] Production HTTPS origin validation, loopback/HTTP/missing/invalid rejection, and zero-activation on failure verified.");
    } finally {
      if (origAppUrl === undefined) {
        delete process.env.NEXT_PUBLIC_APP_URL;
      } else {
        process.env.NEXT_PUBLIC_APP_URL = origAppUrl;
      }
      if (origNodeEnv === undefined) {
        delete mutableEnv.NODE_ENV;
      } else {
        mutableEnv.NODE_ENV = origNodeEnv;
      }
    }

    console.log("==================================================================");
    console.log("ALL PHASE 3.2 GUARDIAN OTP DELIVERY & SECURITY TESTS PASSED!");
    console.log("==================================================================");
  } finally {
    setGuardianVerificationMailInterceptorForTests(null);
    setPickupChallengeInterceptorForTests(null);
    setDatabaseInstanceForTests(null);
    if (origSmtpHost !== undefined) process.env.SMTP_HOST = origSmtpHost;
    if (origNodeEnv !== undefined) mutableEnv.NODE_ENV = origNodeEnv;
  }
}

runGuardianOtpSecuritySuite().catch((err) => {
  console.error("Guardian OTP security suite failed:", err);
  process.exit(1);
});
