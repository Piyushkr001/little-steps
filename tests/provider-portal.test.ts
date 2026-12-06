import assert from "node:assert/strict";
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { setDatabaseInstanceForTests } from "../config/db";
import {
  adminAuditLogs,
  adminProfiles,
  adminSessions,
  attendanceEvents,
  authorizedPickups,
  bookingAllocations,
  bookingNotificationOutbox,
  bookings,
  capacityRules,
  caregivers,
  centerAvailabilityRules,
  centerBookingPolicies,
  centers,
  children,
  notifications,
  providerOtpChallenges,
  providers,
  providerSessions,
  providerVerifications,
  userRoles,
  users,
} from "../config/schema";
import { dispatchAdminApiRequest } from "../server/dispatcher";
import {
  buildFooterLinks,
  buildNavbarLinks,
  GUEST_PUBLIC_NAV_SESSION,
  isPortalChromeHiddenPath,
} from "../lib/navigation/public-nav";
import { setBookingEmailInterceptorForTests } from "../server/services/booking-notifications.service";
import { setProviderOtpMailInterceptorForTests } from "../server/mail/provider-otp.mail";
import {
  resetAllRateLimitsForTests,
  setRateLimitBackendForTests,
} from "../server/middleware/rate-limit";
import { dispatchProviderApiRequest } from "../server/provider-dispatcher";
import {
  ADMIN_CSRF_COOKIE_NAME,
  ADMIN_CSRF_HEADER_NAME,
  ADMIN_SESSION_COOKIE_NAME,
  hashSessionToken,
  PROVIDER_CSRF_COOKIE_NAME,
  PROVIDER_CSRF_HEADER_NAME,
  PROVIDER_SESSION_COOKIE_NAME,
} from "../server/security/crypto";
import { ALL_ADMIN_PERMISSIONS } from "../server/security/permissions";
import { createBooking } from "../server/services/booking.service";
import {
  createPhase3MemoryDb,
  makeTestAdmin,
} from "./_helpers/phase3-memory-db";

const ORIGIN = "http://localhost:3000";

function errCode(res: { body: Record<string, unknown> }): string | undefined {
  return (res.body.error as { code?: string } | undefined)?.code;
}

function callProvider(params: {
  method: string;
  path: string;
  query?: Record<string, string | undefined>;
  headers?: Record<string, string | undefined>;
  cookies?: Record<string, string | undefined>;
  body?: unknown;
  ipAddress?: string;
  userAgent?: string;
}) {
  return dispatchProviderApiRequest({
    method: params.method,
    segments: params.path.split("/").filter(Boolean),
    query: params.query ?? {},
    headers: params.headers ?? { host: "localhost:3000" },
    cookies: params.cookies ?? {},
    body: params.body ?? {},
    ipAddress: params.ipAddress ?? "10.10.0.10",
    userAgent: params.userAgent ?? "provider-portal-test/1.0",
  });
}

function callAdmin(params: {
  method: string;
  path: string;
  query?: Record<string, string | undefined>;
  headers?: Record<string, string | undefined>;
  cookies?: Record<string, string | undefined>;
  body?: unknown;
  ipAddress?: string;
  userAgent?: string;
}) {
  return dispatchAdminApiRequest({
    method: params.method,
    segments: params.path.split("/").filter(Boolean),
    query: params.query ?? {},
    headers: params.headers ?? { host: "localhost:3000" },
    cookies: params.cookies ?? {},
    body: params.body ?? {},
    ipAddress: params.ipAddress ?? "10.10.0.10",
    userAgent: params.userAgent ?? "provider-portal-test/1.0",
  });
}

function extractCookieValue(
  cookies:
    | Array<{ name: string; value: string; httpOnly?: boolean; maxAge?: number }>
    | undefined,
  name: string
): string | undefined {
  return cookies?.find((c) => c.name === name)?.value;
}

async function loginApprovedProvider(
  email: string,
  capturedOtps: Map<string, string>,
  ipAddress = "10.10.0.10"
) {
  const reqOtp = await callProvider({
    method: "POST",
    path: "/auth/request-otp",
    headers: { origin: ORIGIN, host: "localhost:3000" },
    body: { email },
    ipAddress,
  });
  assert.equal(
    reqOtp.status,
    200,
    `Expected OTP request 200 for ${email}, got ${reqOtp.status}: ${JSON.stringify(reqOtp.body)}`
  );

  const otp = capturedOtps.get(email.toLowerCase());
  assert.ok(otp && /^\d{6}$/.test(otp), `Expected 6-digit OTP email for ${email}`);

  const verifyRes = await callProvider({
    method: "POST",
    path: "/auth/verify-otp",
    headers: { origin: ORIGIN, host: "localhost:3000" },
    body: { email, otp },
    ipAddress,
  });
  assert.equal(
    verifyRes.status,
    200,
    `Expected OTP verify 200 for ${email}, got ${verifyRes.status}: ${JSON.stringify(verifyRes.body)}`
  );

  const sessionCookie = extractCookieValue(
    verifyRes.cookiesToSet,
    PROVIDER_SESSION_COOKIE_NAME
  );
  const csrfCookie = extractCookieValue(
    verifyRes.cookiesToSet,
    PROVIDER_CSRF_COOKIE_NAME
  );
  const sessionCookieMeta = verifyRes.cookiesToSet?.find(
    (c) => c.name === PROVIDER_SESSION_COOKIE_NAME
  );
  assert.ok(sessionCookie, "Provider session cookie must be issued");
  assert.ok(csrfCookie, "Provider CSRF cookie must be issued");
  assert.equal(
    sessionCookieMeta?.httpOnly,
    true,
    "Provider session cookie must be HttpOnly"
  );

  return {
    sessionCookie,
    csrfCookie,
    otp,
    body: verifyRes.body,
  };
}

function providerHeaders(
  csrfCookie: string,
  extra?: Record<string, string | undefined>
): Record<string, string | undefined> {
  return {
    origin: ORIGIN,
    host: "localhost:3000",
    [PROVIDER_CSRF_HEADER_NAME]: csrfCookie,
    ...extra,
  };
}

function providerCookies(sessionCookie: string, csrfCookie: string) {
  return {
    [PROVIDER_SESSION_COOKIE_NAME]: sessionCookie,
    [PROVIDER_CSRF_COOKIE_NAME]: csrfCookie,
  };
}

async function runProviderPortalSuite() {
  console.log("==================================================================");
  console.log("Little Steps Phase 4 — Provider Portal Security, Ownership & Ops");
  console.log("==================================================================");

  const prevAppUrl = process.env.NEXT_PUBLIC_APP_URL;
  process.env.NEXT_PUBLIC_APP_URL = ORIGIN;

  const mem = createPhase3MemoryDb();
  setDatabaseInstanceForTests(mem.db);
  setRateLimitBackendForTests("memory-test");
  resetAllRateLimitsForTests();

  const capturedOtps = new Map<string, string>();
  const capturedBookingEmails: Array<{ toEmail: string; subject: string }> = [];

  setProviderOtpMailInterceptorForTests(async (payload) => {
    capturedOtps.set(payload.toEmail.toLowerCase(), payload.otpCode);
  });
  setBookingEmailInterceptorForTests(async (payload) => {
    capturedBookingEmails.push({
      toEmail: payload.to,
      subject: payload.subject,
    });
  });

  try {
    // -----------------------------------------------------------------------
    // Seed Multi-Tenant Fixture:
    // - Provider A (APPROVED) + Centre A1 (capacity 1 toddler) + Verified Caregiver A1
    // - Provider B (APPROVED) + Centre B1 + Verified Caregiver B1 + Booking B1 + Notif B1
    // - Pending Provider (PENDING), Suspended Provider (SUSPENDED), Parent user, Admin user
    // -----------------------------------------------------------------------
    const providerAUserId = crypto.randomUUID();
    const providerAId = crypto.randomUUID();
    const centerAId = crypto.randomUUID();
    const caregiverAId = crypto.randomUUID();

    const providerBUserId = crypto.randomUUID();
    const providerBId = crypto.randomUUID();
    const centerBId = crypto.randomUUID();
    const caregiverBId = crypto.randomUUID();

    const pendingProviderUserId = crypto.randomUUID();
    const pendingProviderId = crypto.randomUUID();
    const suspendedProviderUserId = crypto.randomUUID();
    const suspendedProviderId = crypto.randomUUID();
    const parentUserId = crypto.randomUUID();
    const adminUserId = crypto.randomUUID();
    const childAId = crypto.randomUUID();
    const childBId = crypto.randomUUID();

    await mem.db.insert(users).values([
      {
        id: providerAUserId,
        name: "Alice Sunrise",
        email: "alice@sunrisedaycare.test",
        role: "PROVIDER",
        status: "ACTIVE",
        emailVerified: true,
      },
      {
        id: providerBUserId,
        name: "Bob Oakwood",
        email: "bob@oakwoodcare.test",
        role: "PROVIDER",
        status: "ACTIVE",
        emailVerified: true,
      },
      {
        id: pendingProviderUserId,
        name: "Penny Pending",
        email: "penny@pendingcare.test",
        role: "PROVIDER",
        status: "ACTIVE",
        emailVerified: true,
      },
      {
        id: suspendedProviderUserId,
        name: "Sam Suspended",
        email: "sam@suspendedcare.test",
        role: "PROVIDER",
        status: "SUSPENDED",
        emailVerified: true,
      },
      {
        id: parentUserId,
        name: "Maya Parent",
        email: "maya.parent@family.test",
        role: "PARENT",
        status: "ACTIVE",
        emailVerified: true,
      },
      {
        id: adminUserId,
        name: "Super Ops Admin",
        email: "ops.admin@littlesteps.com",
        role: "SUPER_ADMIN",
        status: "ACTIVE",
        emailVerified: true,
      },
    ]);

    await mem.db.insert(userRoles).values([
      { userId: providerAUserId, role: "PROVIDER", isActive: true },
      { userId: providerBUserId, role: "PROVIDER", isActive: true },
      { userId: pendingProviderUserId, role: "PROVIDER", isActive: true },
      { userId: suspendedProviderUserId, role: "PROVIDER", isActive: true },
      { userId: parentUserId, role: "PARENT", isActive: true },
      { userId: adminUserId, role: "SUPER_ADMIN", isActive: true },
    ]);

    await mem.db.insert(providers).values([
      {
        id: providerAId,
        ownerUserId: providerAUserId,
        organizationName: "Sunrise Childcare Group",
        registrationNumber: "REG-SUN-001",
        contactEmail: "contact@sunrisedaycare.test",
        contactPhone: "+1-555-0100",
        address: "100 Sunrise Ave",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        verificationStatus: "APPROVED",
        subscriptionTier: "GROWTH",
        subscriptionActive: true,
        isPublished: true,
        yearsInOperation: 7,
      },
      {
        id: providerBId,
        ownerUserId: providerBUserId,
        organizationName: "Oakwood Early Learning",
        registrationNumber: "REG-OAK-002",
        contactEmail: "contact@oakwoodcare.test",
        contactPhone: "+1-555-0200",
        address: "200 Oakwood Blvd",
        city: "Seattle",
        state: "WA",
        postalCode: "98101",
        verificationStatus: "APPROVED",
        subscriptionTier: "GROWTH",
        subscriptionActive: true,
        isPublished: true,
        yearsInOperation: 5,
      },
      {
        id: pendingProviderId,
        ownerUserId: pendingProviderUserId,
        organizationName: "Pending Care Collective",
        registrationNumber: "REG-PEN-003",
        contactEmail: "contact@pendingcare.test",
        contactPhone: "+1-555-0300",
        address: "300 Pending Rd",
        city: "Denver",
        state: "CO",
        postalCode: "80201",
        verificationStatus: "PENDING",
        subscriptionTier: "STARTER",
        subscriptionActive: false,
        isPublished: false,
        yearsInOperation: 1,
      },
      {
        id: suspendedProviderId,
        ownerUserId: suspendedProviderUserId,
        organizationName: "Suspended Kids Care",
        registrationNumber: "REG-SUS-004",
        contactEmail: "contact@suspendedcare.test",
        contactPhone: "+1-555-0400",
        address: "400 Suspended Ln",
        city: "Miami",
        state: "FL",
        postalCode: "33101",
        verificationStatus: "APPROVED",
        subscriptionTier: "STARTER",
        subscriptionActive: false,
        isPublished: false,
        yearsInOperation: 2,
      },
    ]);

    await mem.db.insert(centers).values([
      {
        id: centerAId,
        providerId: providerAId,
        name: "Sunrise Downtown Hub",
        slug: "sunrise-downtown-hub",
        description: "Verified downtown early childhood centre",
        address: "100 Sunrise Ave",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        phone: "+1-555-0101",
        email: "hub@sunrisedaycare.test",
        timezone: "UTC",
        is24x7: true,
        overnightEnabled: true,
        currency: "USD",
        hourlyRate: "25.00",
        dailyRate: "150.00",
        approvedCapacity: 10,
        currentOccupancy: 0,
        verificationStatus: "APPROVED",
        listingStatus: "ACTIVE",
        ageGroupsSupported: ["Toddlers"],
      },
      {
        id: centerBId,
        providerId: providerBId,
        name: "Oakwood Lakefront Centre",
        slug: "oakwood-lakefront-centre",
        description: "Provider B private centre",
        address: "200 Oakwood Blvd",
        city: "Seattle",
        state: "WA",
        postalCode: "98101",
        phone: "+1-555-0201",
        email: "lake@oakwoodcare.test",
        timezone: "UTC",
        is24x7: true,
        overnightEnabled: true,
        currency: "USD",
        hourlyRate: "28.00",
        dailyRate: "170.00",
        approvedCapacity: 12,
        currentOccupancy: 0,
        verificationStatus: "APPROVED",
        listingStatus: "ACTIVE",
        ageGroupsSupported: ["Toddlers"],
      },
    ]);

    const futureExpiry = new Date(Date.now() + 180 * 24 * 60 * 60_000);
    await mem.db.insert(caregivers).values([
      {
        id: caregiverAId,
        centerId: centerAId,
        fullName: "Clara Sunrise Caregiver",
        email: "clara@sunrisedaycare.test",
        phone: "+1-555-1101",
        roleTitle: "Lead Toddler Caregiver",
        certifications: ["CPR", "First Aid"],
        yearsExperience: 6,
        backgroundCheckStatus: "VERIFIED",
        verificationExpiresAt: futureExpiry,
        isActive: true,
      },
      {
        id: caregiverBId,
        centerId: centerBId,
        fullName: "Derek Oakwood Caregiver",
        email: "derek@oakwoodcare.test",
        phone: "+1-555-2201",
        roleTitle: "Lead Caregiver",
        certifications: ["CPR"],
        yearsExperience: 4,
        backgroundCheckStatus: "VERIFIED",
        verificationExpiresAt: futureExpiry,
        isActive: true,
      },
    ]);

    // Configure availability rules, capacity rules (maxChildren = 1 for Toddlers at Centre A to test capacity race/exhaustion!), and booking policies
    for (const cId of [centerAId, centerBId]) {
      for (let dayOfWeek = 0; dayOfWeek < 7; dayOfWeek++) {
        await mem.db.insert(centerAvailabilityRules).values({
          centerId: cId,
          dayOfWeek,
          openTime: "06:00",
          closeTime: "22:00",
          isClosed: false,
          supportsOvernight: false,
          supportedCareTypes: ["HOURLY", "FULL_DAY"],
          minDurationMinutes: 60,
          maxDurationMinutes: 720,
          minAdvanceMinutes: 0,
          bookingCutoffMinutes: 0,
          isActive: true,
        });
      }
      await mem.db.insert(capacityRules).values({
        centerId: cId,
        ageGroup: "Toddlers",
        minAgeMonths: 12,
        maxAgeMonths: 36,
        maxChildren: cId === centerAId ? 1 : 5,
        caregiverRatio: "1:4",
        staffCount: 1,
        childrenPerStaff: 4,
        isActive: true,
      });
      await mem.db.insert(centerBookingPolicies).values({
        centerId: cId,
        policyVersion: 1,
        currency: "USD",
        hourlyRate: "25.00",
        fullDayRate: "150.00",
        overnightRate: "190.00",
        minimumCharge: "25.00",
        roundingIncrementMinutes: 15,
        checkInEarlyGraceMinutes: 30,
        checkInLateGraceMinutes: 30,
        checkOutGraceMinutes: 15,
        noShowCutoffMinutes: 60,
        cancellationCutoffMinutes: 60,
        modificationCutoffMinutes: 60,
        holdDurationMinutes: 30,
        staffingAssignmentMode: "ROSTER_RATIO_WITH_OPTIONAL_NAMED",
        overnightSafetyPolicyVerified: false,
      });
    }

    const dobTwoYearsAgo = new Date(Date.now() - 24 * 30 * 24 * 60 * 60_000)
      .toISOString()
      .slice(0, 10);
    await mem.db.insert(children).values([
      {
        id: childAId,
        parentId: parentUserId,
        firstName: "Leo",
        dateOfBirth: dobTwoYearsAgo,
        ageMonths: 24,
        ageGroup: "Toddlers",
        ageVerifiedAt: new Date(),
        ageVerificationSource: "DOCUMENT_VERIFIED",
      },
      {
        id: childBId,
        parentId: parentUserId,
        firstName: "Nora",
        dateOfBirth: dobTwoYearsAgo,
        ageMonths: 24,
        ageGroup: "Toddlers",
        ageVerifiedAt: new Date(),
        ageVerificationSource: "DOCUMENT_VERIFIED",
      },
    ]);

    const notifAId = crypto.randomUUID();
    const notifBId = crypto.randomUUID();
    await mem.db.insert(notifications).values([
      {
        id: notifAId,
        recipientUserId: providerAUserId,
        type: "BOOKING_UPDATE",
        title: "New booking request for Sunrise Downtown Hub",
        message: "Parent Maya submitted a booking request.",
        isRead: false,
      },
      {
        id: notifBId,
        recipientUserId: providerBUserId,
        type: "BOOKING_UPDATE",
        title: "Private Oakwood alert",
        message: "Belongs strictly to Provider B.",
        isRead: false,
      },
    ]);

    // =========================================================================
    // PA1: Provider Authentication & Session Security
    // =========================================================================
    console.log("PA1. Provider OTP Auth, Eligibility Denials, Lockout, Resend & Revocation...");

    // Unapproved, suspended, parent, and admin accounts all denied with uniform 403
    for (const deniedEmail of [
      "penny@pendingcare.test",
      "sam@suspendedcare.test",
      "maya.parent@family.test",
      "ops.admin@littlesteps.com",
      "nobody@unknown.test",
    ]) {
      const deniedRes = await callProvider({
        method: "POST",
        path: "/auth/request-otp",
        query: {},
        headers: { origin: ORIGIN, host: "localhost:3000" },
        cookies: {},
        body: { email: deniedEmail },
        ipAddress: "10.10.0.1",
      });
      assert.equal(deniedRes.status, 403, `Expected 403 for ${deniedEmail}`);
      assert.equal(errCode(deniedRes), "PROVIDER_ACCESS_DENIED");
      assert.equal(
        capturedOtps.has(deniedEmail),
        false,
        `OTP email must NOT be sent to ineligible account ${deniedEmail}`
      );
    }

    // Request OTP for approved Provider A & test resend cooldown
    const firstOtpReq = await callProvider({
      method: "POST",
      path: "/auth/request-otp",
      query: {},
      headers: { origin: ORIGIN, host: "localhost:3000" },
      cookies: {},
      body: { email: "alice@sunrisedaycare.test" },
      ipAddress: "10.10.0.2",
    });
    assert.equal(firstOtpReq.status, 200);
    const otp1 = capturedOtps.get("alice@sunrisedaycare.test")!;
    assert.ok(otp1);

    // Immediate resend blocked by cooldown (429)
    const cooldownRes = await callProvider({
      method: "POST",
      path: "/auth/resend-otp",
      query: {},
      headers: { origin: ORIGIN, host: "localhost:3000" },
      cookies: {},
      body: { email: "alice@sunrisedaycare.test" },
      ipAddress: "10.10.0.2",
    });
    assert.equal(cooldownRes.status, 429);
    assert.equal(errCode(cooldownRes), "OTP_RESEND_COOLDOWN");

    // Simulate cooldown expiry -> resend issues fresh OTP and invalidates otp1
    const challengeRows = mem.tables.get(providerOtpChallenges)!;
    challengeRows[0]!.resendAvailableAt = new Date(Date.now() - 1000);
    const resendOk = await callProvider({
      method: "POST",
      path: "/auth/resend-otp",
      query: {},
      headers: { origin: ORIGIN, host: "localhost:3000" },
      cookies: {},
      body: { email: "alice@sunrisedaycare.test" },
      ipAddress: "10.10.0.2",
    });
    assert.equal(resendOk.status, 200);
    const otp2 = capturedOtps.get("alice@sunrisedaycare.test")!;
    assert.ok(otp2);
    assert.ok(
      challengeRows[0]!.invalidatedAt instanceof Date,
      "Prior OTP must be invalidated upon resend"
    );

    // 5 failed OTP attempts durably lock out challenge (429 on 5th)
    const wrongOtp = otp2 === "000000" ? "111111" : "000000";
    for (let attempt = 1; attempt <= 4; attempt++) {
      const badRes = await callProvider({
        method: "POST",
        path: "/auth/verify-otp",
        query: {},
        headers: { origin: ORIGIN, host: "localhost:3000" },
        cookies: {},
        body: { email: "alice@sunrisedaycare.test", otp: wrongOtp },
        ipAddress: "10.10.0.3",
      });
      assert.equal(badRes.status, 400, `Attempt ${attempt} should return 400`);
      assert.equal(errCode(badRes), "INVALID_OTP");
    }
    const fifthRes = await callProvider({
      method: "POST",
      path: "/auth/verify-otp",
      query: {},
      headers: { origin: ORIGIN, host: "localhost:3000" },
      cookies: {},
      body: { email: "alice@sunrisedaycare.test", otp: wrongOtp },
      ipAddress: "10.10.0.3",
    });
    assert.equal(fifthRes.status, 429);
    assert.equal(errCode(fifthRes), "OTP_MAX_ATTEMPTS_EXCEEDED");

    // Even supplying the previously valid otp2 now fails because challenge was invalidated on lockout
    const afterLockRes = await callProvider({
      method: "POST",
      path: "/auth/verify-otp",
      query: {},
      headers: { origin: ORIGIN, host: "localhost:3000" },
      cookies: {},
      body: { email: "alice@sunrisedaycare.test", otp: otp2 },
      ipAddress: "10.10.0.3",
    });
    assert.equal(afterLockRes.status, 400);

    // Expired OTP rejection
    resetAllRateLimitsForTests();
    const expReq = await callProvider({
      method: "POST",
      path: "/auth/request-otp",
      query: {},
      headers: { origin: ORIGIN, host: "localhost:3000" },
      cookies: {},
      body: { email: "alice@sunrisedaycare.test" },
      ipAddress: "10.10.0.4",
    });
    assert.equal(expReq.status, 200);
    const expiredOtp = capturedOtps.get("alice@sunrisedaycare.test")!;
    const activeChallenge = challengeRows.find(
      (c) => !c.consumedAt && !c.invalidatedAt
    )!;
    activeChallenge.expiresAt = new Date(Date.now() - 60_000);
    const expVerify = await callProvider({
      method: "POST",
      path: "/auth/verify-otp",
      query: {},
      headers: { origin: ORIGIN, host: "localhost:3000" },
      cookies: {},
      body: { email: "alice@sunrisedaycare.test", otp: expiredOtp },
      ipAddress: "10.10.0.4",
    });
    assert.equal(expVerify.status, 400);
    assert.equal(errCode(expVerify), "OTP_EXPIRED");

    // Rate limiting enforcement on request-otp (exceed 6 requests per window)
    resetAllRateLimitsForTests();
    let hitRateLimit = false;
    for (let i = 0; i < 8; i++) {
      // Clear cooldown between requests so rate-limit triggers instead of cooldown
      for (const c of challengeRows) {
        c.resendAvailableAt = new Date(Date.now() - 10_000);
      }
      const rlRes = await callProvider({
        method: "POST",
        path: "/auth/request-otp",
        query: {},
        headers: { origin: ORIGIN, host: "localhost:3000" },
        cookies: {},
        body: { email: "alice@sunrisedaycare.test" },
        ipAddress: "10.10.0.99",
      });
      if (rlRes.status === 429 && errCode(rlRes) === "RATE_LIMIT_EXCEEDED") {
        hitRateLimit = true;
        break;
      }
    }
    assert.equal(hitRateLimit, true, "Rate limit must trigger 429 RATE_LIMITED");
    resetAllRateLimitsForTests();

    // Clean login for Provider A and Provider B
    for (const c of challengeRows) c.invalidatedAt = new Date();
    const provA = await loginApprovedProvider(
      "alice@sunrisedaycare.test",
      capturedOtps,
      "10.10.0.10"
    );
    const provB = await loginApprovedProvider(
      "bob@oakwoodcare.test",
      capturedOtps,
      "10.10.0.20"
    );

    // Single-use OTP replay check
    const replayOtp = await callProvider({
      method: "POST",
      path: "/auth/verify-otp",
      query: {},
      headers: { origin: ORIGIN, host: "localhost:3000" },
      cookies: {},
      body: { email: "alice@sunrisedaycare.test", otp: provA.otp },
      ipAddress: "10.10.0.10",
    });
    assert.ok(
      replayOtp.status === 400 || replayOtp.status === 409,
      "Consumed OTP must not be reusable"
    );

    // Session endpoint returns authenticated provider
    const sessionCheck = await callProvider({
      method: "GET",
      path: "/auth/session",
      query: {},
      headers: { host: "localhost:3000" },
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
    });
    assert.equal(sessionCheck.status, 200);
    assert.equal(
      (sessionCheck.body.data as { provider: { providerId: string } }).provider
        .providerId,
      providerAId
    );

    // Live revocation when provider is suspended in DB
    await mem.db
      .update(providers)
      .set({ verificationStatus: "SUSPENDED" })
      .where(eq(providers.id, providerAId));
    const suspendedSessionRes = await callProvider({
      method: "GET",
      path: "/dashboard",
      query: {},
      headers: { host: "localhost:3000" },
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
    });
    assert.equal(
      suspendedSessionRes.status,
      401,
      "Suspended provider session must be rejected immediately"
    );
    // Restore approval for subsequent tests
    await mem.db
      .update(providers)
      .set({ verificationStatus: "APPROVED" })
      .where(eq(providers.id, providerAId));

    // =========================================================================
    // PA2: Privilege Separation (Admin vs Provider) & Multi-Tenant Ownership
    // =========================================================================
    console.log("PA2. Admin vs Provider Session Separation, CSRF & Cross-Tenant Isolation...");

    // Provider cookie rejected by Admin Portal API
    const provHitsAdmin = await callAdmin({
      method: "GET",
      path: "/dashboard/stats",
      query: {},
      headers: { host: "localhost:3000" },
      cookies: {
        [ADMIN_SESSION_COOKIE_NAME]: provA.sessionCookie,
        [PROVIDER_SESSION_COOKIE_NAME]: provA.sessionCookie,
      },
    });
    assert.equal(
      provHitsAdmin.status,
      401,
      "Provider session MUST NEVER access Admin Portal APIs"
    );

    // Admin session cookie rejected by Provider Portal API
    const fakeAdminRawToken = crypto.randomBytes(32).toString("hex");
    await mem.db.insert(adminSessions).values({
      userId: adminUserId,
      sessionTokenHash: hashSessionToken(fakeAdminRawToken),
      csrfToken: "admin-csrf-test",
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const adminHitsProvider = await callProvider({
      method: "GET",
      path: "/dashboard",
      query: {},
      headers: { host: "localhost:3000" },
      cookies: {
        [PROVIDER_SESSION_COOKIE_NAME]: fakeAdminRawToken,
        [ADMIN_SESSION_COOKIE_NAME]: fakeAdminRawToken,
      },
    });
    assert.equal(
      adminHitsProvider.status,
      401,
      "Admin session token must not validate as a Provider session"
    );

    // Missing CSRF header on provider mutation rejected with 403
    const missingCsrf = await callProvider({
      method: "PATCH",
      path: "/profile",
      query: {},
      headers: { origin: ORIGIN, host: "localhost:3000" },
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: { contactPhone: "+1-555-9999" },
    });
    assert.equal(missingCsrf.status, 403);
    assert.equal(errCode(missingCsrf), "INVALID_CSRF_TOKEN");

    // Cross-site Origin rejected with 403
    const badOrigin = await callProvider({
      method: "PATCH",
      path: "/profile",
      query: {},
      headers: {
        origin: "https://evil.example.com",
        host: "localhost:3000",
        [PROVIDER_CSRF_HEADER_NAME]: provA.csrfCookie,
      },
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: { contactPhone: "+1-555-9999" },
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(errCode(badOrigin), "CSRF_ORIGIN_MISMATCH");

    // Create shifts & bookings for Provider B to test cross-tenant blocking
    const tomorrowBase = new Date(Date.now() + 26 * 60 * 60_000);
    tomorrowBase.setUTCMinutes(0, 0, 0);
    tomorrowBase.setUTCHours(9);
    const shiftStartIso = new Date(tomorrowBase.getTime() - 60 * 60_000).toISOString();
    const shiftEndIso = new Date(tomorrowBase.getTime() + 9 * 60 * 60_000).toISOString();
    const bookingStart = new Date(tomorrowBase.getTime() + 60 * 60_000);
    const bookingEnd = new Date(tomorrowBase.getTime() + 3 * 60 * 60_000);

    const createShiftB = await callProvider({
      method: "POST",
      path: "/shifts",
      query: {},
      headers: providerHeaders(provB.csrfCookie),
      cookies: providerCookies(provB.sessionCookie, provB.csrfCookie),
      body: {
        caregiverId: caregiverBId,
        centerId: centerBId,
        shiftStart: shiftStartIso,
        shiftEnd: shiftEndIso,
        supportedAgeGroups: ["Toddlers"],
        maxConcurrentChildren: 4,
      },
    });
    assert.equal(createShiftB.status, 201);
    const shiftBId = (createShiftB.body.data as { id: string }).id;

    const opsAdmin = makeTestAdmin({ id: adminUserId });
    const bookingB = await createBooking({
      parentId: parentUserId,
      childId: childBId,
      centerId: centerBId,
      careType: "HOURLY",
      startTime: bookingStart,
      endTime: bookingEnd,
      admin: opsAdmin,
    });

    // Cross-tenant attempts by Provider A against Provider B's resources — ALL MUST RETURN 403
    const crossTenantCases: Array<{
      label: string;
      method: "GET" | "POST" | "PATCH" | "PUT";
      path: string;
      query?: Record<string, string | undefined>;
      body?: unknown;
    }> = [
      {
        label: "update Provider B centre",
        method: "PATCH",
        path: `/centers/${centerBId}`,
        body: { description: "Hijacked" },
      },
      {
        label: "read Provider B availability",
        method: "GET",
        path: `/centers/${centerBId}/availability`,
      },
      {
        label: "update Provider B availability rules",
        method: "PUT",
        path: `/centers/${centerBId}/availability-rules`,
        body: {
          rules: [
            {
              dayOfWeek: 1,
              openTime: "08:00",
              closeTime: "18:00",
              supportedCareTypes: ["HOURLY"],
            },
          ],
        },
      },
      {
        label: "create caregiver under Provider B centre",
        method: "POST",
        path: "/caregivers",
        body: {
          centerId: centerBId,
          fullName: "Intruder Staff",
          email: "intruder@sunrisedaycare.test",
          roleTitle: "Caregiver",
        },
      },
      {
        label: "update Provider B caregiver",
        method: "PATCH",
        path: `/caregivers/${caregiverBId}`,
        body: { roleTitle: "Hijacked Role" },
      },
      {
        label: "list Provider B shifts",
        method: "GET",
        path: "/shifts",
        query: { centerId: centerBId },
      },
      {
        label: "create shift for Provider B caregiver",
        method: "POST",
        path: "/shifts",
        body: {
          caregiverId: caregiverBId,
          centerId: centerBId,
          shiftStart: shiftStartIso,
          shiftEnd: shiftEndIso,
          supportedAgeGroups: ["Toddlers"],
          maxConcurrentChildren: 2,
        },
      },
      {
        label: "cancel Provider B shift",
        method: "POST",
        path: `/shifts/${shiftBId}/cancel`,
        body: { reason: "Unauthorized cancellation attempt" },
      },
      {
        label: "view Provider B booking detail",
        method: "GET",
        path: `/bookings/${bookingB.booking.id}`,
      },
      {
        label: "confirm Provider B booking",
        method: "POST",
        path: `/bookings/${bookingB.booking.id}/confirm`,
        body: {},
      },
      {
        label: "reject Provider B booking",
        method: "POST",
        path: `/bookings/${bookingB.booking.id}/reject`,
        body: { reason: "Cross tenant reject attempt" },
      },
      {
        label: "check in Provider B booking",
        method: "POST",
        path: `/bookings/${bookingB.booking.id}/check-in`,
        body: {
          authorizedGuardianName: "Maya Parent",
          authorizedGuardianRelationship: "Mother",
        },
      },
      {
        label: "view Provider B attendance",
        method: "GET",
        path: "/attendance",
        query: { centerId: centerBId },
      },
      {
        label: "mark Provider B notification read",
        method: "PATCH",
        path: `/notifications/${notifBId}/read`,
        body: {},
      },
    ];

    for (const tc of crossTenantCases) {
      const res = await callProvider({
        method: tc.method,
        path: tc.path,
        query: tc.query ?? {},
        headers: providerHeaders(provA.csrfCookie),
        cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
        body: tc.body,
        ipAddress: "10.10.0.10",
      });
      assert.equal(
        res.status,
        403,
        `Cross-tenant attempt "${tc.label}" must return 403, got ${res.status}: ${JSON.stringify(res.body)}`
      );
    }

    // Confirm audit logs recorded cross-tenant access denials
    const denialAudits = mem.tables
      .get(adminAuditLogs)!
      .filter((a) => a.action === "UNAUTHORIZED_PROVIDER_ACCESS_ATTEMPT");
    assert.ok(
      denialAudits.length >= crossTenantCases.length,
      "Cross-tenant ownership violations must be recorded in audit logs"
    );

    // =========================================================================
    // PA3: Operational Workflows, Booking Engine Reuse & Child Safeguarding
    // =========================================================================
    console.log("PA3. Scoped Dashboard, Profile, Centres, Caregivers, Bookings & Safeguarding...");

    // Dashboard & list scoping: Provider A sees ONLY Sunrise, NEVER Oakwood
    const dashRes = await callProvider({
      method: "GET",
      path: "/dashboard",
      query: {},
      headers: { host: "localhost:3000" },
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
    });
    assert.equal(dashRes.status, 200);
    const dashData = dashRes.body.data as {
      stats: { totalCenters: number; currentOccupancy: number; unreadNotifications: number };
      centersOverview: Array<{ id: string }>;
      notifications: Array<{ id: string }>;
    };
    assert.equal(dashData.stats.totalCenters, 1);
    assert.equal(dashData.centersOverview[0]!.id, centerAId);
    assert.equal(
      dashData.notifications.some((n) => n.id === notifBId),
      false,
      "Provider B notifications must never leak to Provider A dashboard"
    );

    // Permitted profile update succeeds; verificationStatus cannot be self-modified
    const profPatch = await callProvider({
      method: "PATCH",
      path: "/profile",
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: {
        contactPhone: "+1-555-7777",
        city: "Austin",
        verificationStatus: "REJECTED", // Ignored by Zod/service
      },
    });
    assert.equal(profPatch.status, 200);
    assert.equal(
      (profPatch.body.data as { contactPhone: string; verificationStatus: string })
        .contactPhone,
      "+1-555-7777"
    );
    assert.equal(
      (profPatch.body.data as { verificationStatus: string }).verificationStatus,
      "APPROVED"
    );

    // Permitted centre update succeeds; invalid IANA timezone rejected
    const badTzRes = await callProvider({
      method: "PATCH",
      path: `/centers/${centerAId}`,
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: { timezone: "Mars/Olympus" },
    });
    assert.equal(badTzRes.status, 400);

    const goodCenterRes = await callProvider({
      method: "PATCH",
      path: `/centers/${centerAId}`,
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: {
        description: "Updated verified description",
        approvedCapacity: 999, // Must be ignored
      },
    });
    assert.equal(goodCenterRes.status, 200);
    assert.equal(
      (goodCenterRes.body.data as { approvedCapacity: number }).approvedCapacity,
      10,
      "Provider must NOT be able to self-increase approvedCapacity"
    );

    // Booking policy update preserves overnightSafetyPolicyVerified = false
    const policyPut = await callProvider({
      method: "PUT",
      path: `/centers/${centerAId}/booking-policy`,
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: {
        currency: "USD",
        hourlyRate: "26.00",
        fullDayRate: "155.00",
        overnightRate: "195.00",
        minimumCharge: "26.00",
        reason: "Updated hourly tariff for new term",
      },
    });
    assert.equal(policyPut.status, 200);
    assert.equal(
      (policyPut.body.data as { overnightSafetyPolicyVerified: boolean })
        .overnightSafetyPolicyVerified,
      false
    );

    // Availability rules update & exception creation
    const rulesPut = await callProvider({
      method: "PUT",
      path: `/centers/${centerAId}/availability-rules`,
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: {
        rules: [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
          dayOfWeek,
          openTime: "06:00",
          closeTime: "22:00",
          isClosed: false,
          supportsOvernight: false,
          supportedCareTypes: ["HOURLY", "FULL_DAY"],
        })),
      },
    });
    assert.equal(rulesPut.status, 200);

    const excPost = await callProvider({
      method: "POST",
      path: `/centers/${centerAId}/availability-exceptions`,
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: {
        startTime: new Date(Date.now() + 10 * 24 * 60 * 60_000).toISOString(),
        endTime: new Date(Date.now() + 10 * 24 * 60 * 60_000 + 2 * 3600_000).toISOString(),
        exceptionType: "REDUCED_CAPACITY",
        reducedCapacity: 4,
        reason: "Scheduled fire drill inspection",
      },
    });
    assert.equal(excPost.status, 201);

    // Register a new caregiver -> strictly starts NOT_VERIFIED and CANNOT be scheduled
    const newCgRes = await callProvider({
      method: "POST",
      path: "/caregivers",
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: {
        centerId: centerAId,
        fullName: "New Unverified Staff",
        email: "newstaff@sunrisedaycare.test",
        roleTitle: "Assistant Caregiver",
        certifications: ["First Aid"],
        yearsExperience: 2,
      },
    });
    assert.equal(newCgRes.status, 201);
    const unverifiedCg = newCgRes.body.data as {
      id: string;
      backgroundCheckStatus: string;
    };
    assert.equal(unverifiedCg.backgroundCheckStatus, "NOT_VERIFIED");

    const unverifiedShiftRes = await callProvider({
      method: "POST",
      path: "/shifts",
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: {
        caregiverId: unverifiedCg.id,
        centerId: centerAId,
        shiftStart: shiftStartIso,
        shiftEnd: shiftEndIso,
        supportedAgeGroups: ["Toddlers"],
        maxConcurrentChildren: 2,
      },
    });
    assert.ok(
      unverifiedShiftRes.status === 400 || unverifiedShiftRes.status === 403,
      `Unverified caregiver must NOT be schedulable, got ${unverifiedShiftRes.status}`
    );

    // Schedule verified caregiver A1
    const shiftARes = await callProvider({
      method: "POST",
      path: "/shifts",
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: {
        caregiverId: caregiverAId,
        centerId: centerAId,
        shiftStart: shiftStartIso,
        shiftEnd: shiftEndIso,
        supportedAgeGroups: ["Toddlers"],
        maxConcurrentChildren: 4,
      },
    });
    assert.equal(shiftARes.status, 201);

    // Availability preview on Centre A returns available = true
    const previewRes = await callProvider({
      method: "GET",
      path: `/centers/${centerAId}/availability-preview`,
      query: {
        startTime: bookingStart.toISOString(),
        endTime: bookingEnd.toISOString(),
        careType: "HOURLY",
        ageGroup: "Toddlers",
      },
      headers: { host: "localhost:3000" },
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
    });
    assert.equal(previewRes.status, 200);
    assert.equal((previewRes.body.data as { available: boolean }).available, true);

    // Create booking A1 (occupies the sole Toddler slot at Centre A!) & booking A2
    const bk1Created = await createBooking({
      parentId: parentUserId,
      childId: childAId,
      centerId: centerAId,
      careType: "HOURLY",
      startTime: bookingStart,
      endTime: bookingEnd,
      admin: opsAdmin,
    });
    const bk1Id = bk1Created.booking.id;

    // Confirm booking A1 with Idempotency-Key -> succeeds & generates notification outbox
    const idempKey = `prov-confirm-${crypto.randomUUID()}`;
    const confirm1 = await callProvider({
      method: "POST",
      path: `/bookings/${bk1Id}/confirm`,
      query: {},
      headers: providerHeaders(provA.csrfCookie, {
        "idempotency-key": idempKey,
      }),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: { caregiverIds: [caregiverAId], notes: "Confirmed via provider portal" },
    });
    assert.equal(
      confirm1.status,
      200,
      `Confirm booking A1 failed: ${JSON.stringify(confirm1.body)}`
    );

    // Replay same Idempotency-Key -> idempotent 200 without duplicate allocation
    const confirmReplay = await callProvider({
      method: "POST",
      path: `/bookings/${bk1Id}/confirm`,
      query: {},
      headers: providerHeaders(provA.csrfCookie, {
        "idempotency-key": idempKey,
      }),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: { caregiverIds: [caregiverAId], notes: "Confirmed via provider portal" },
    });
    assert.equal(confirmReplay.status, 200);
    const activeAllocs = mem.tables
      .get(bookingAllocations)!
      .filter((a) => a.bookingId === bk1Id && a.status === "CONFIRMED");
    assert.equal(activeAllocs.length, 1, "Idempotent replay must not duplicate allocation");

    const outboxForBk1 = mem.tables
      .get(bookingNotificationOutbox)!
      .filter((o) => o.bookingId === bk1Id);
    assert.ok(
      outboxForBk1.length >= 1,
      "Confirming booking via Provider Portal must emit notification outbox events"
    );

    // Manually insert a second REQUESTED booking at the exact same saturated Toddler window to prove confirm enforces capacity!
    const bkSaturatedId = crypto.randomUUID();
    await mem.db.insert(bookings).values({
      id: bkSaturatedId,
      bookingReference: "LS-SAT-001",
      parentId: parentUserId,
      childId: childBId,
      providerId: providerAId,
      centerId: centerAId,
      careType: "HOURLY",
      ageGroup: "Toddlers",
      status: "REQUESTED",
      paymentStatus: "PENDING",
      startTime: bookingStart,
      endTime: bookingEnd,
      totalAmount: "50.00",
      currency: "USD",
    });
    const saturatedConfirm = await callProvider({
      method: "POST",
      path: `/bookings/${bkSaturatedId}/confirm`,
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: {},
    });
    assert.equal(
      saturatedConfirm.status,
      409,
      "Confirming a booking beyond Toddler capacity (1) MUST be rejected with 409"
    );

    // Reject the saturated REQUESTED booking cleanly
    const rejectRes = await callProvider({
      method: "POST",
      path: `/bookings/${bkSaturatedId}/reject`,
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: { reason: "Toddler room is at full capacity for this time slot." },
    });
    assert.equal(rejectRes.status, 200);

    // Reschedule booking A1 forward by 1 hour inside shift window
    const reschedStart = new Date(bookingStart.getTime() + 60 * 60_000);
    const reschedEnd = new Date(bookingEnd.getTime() + 60 * 60_000);
    const reschedRes = await callProvider({
      method: "POST",
      path: `/bookings/${bk1Id}/reschedule`,
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: {
        newStartTime: reschedStart.toISOString(),
        newEndTime: reschedEnd.toISOString(),
        caregiverIds: [caregiverAId],
        reason: "Parent requested one hour later drop-off",
      },
    });
    assert.equal(
      reschedRes.status,
      200,
      `Reschedule failed: ${JSON.stringify(reschedRes.body)}`
    );

    // Check-in booking A1 at rescheduled start time
    const checkInRes = await callProvider({
      method: "POST",
      path: `/bookings/${bk1Id}/check-in`,
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: {
        actualTimestamp: reschedStart.toISOString(),
        authorizedGuardianName: "Maya Parent",
        authorizedGuardianRelationship: "Mother",
        notes: "Parent signed in smoothly",
      },
    });
    assert.equal(
      checkInRes.status,
      200,
      `Check-in failed: ${JSON.stringify(checkInRes.body)}`
    );

    // Verify attendance event records performedByRole === "PROVIDER"
    const checkInEv = mem.tables
      .get(attendanceEvents)!
      .find((e) => e.bookingId === bk1Id && e.eventType === "CHECK_IN");
    assert.ok(checkInEv, "CHECK_IN attendance event must be persisted");
    assert.equal(checkInEv.performedByRole, "PROVIDER");

    // Verify dashboard live physical occupancy reflects CHECKED_IN booking (1)
    const dashWhileCheckedIn = await callProvider({
      method: "GET",
      path: "/dashboard",
      query: {},
      headers: { host: "localhost:3000" },
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
    });
    assert.equal(
      (
        dashWhileCheckedIn.body.data as {
          stats: { currentOccupancy: number };
        }
      ).stats.currentOccupancy,
      1
    );

    // SAFEGUARDING HARD BLOCK: Provider CANNOT invoke ADMIN_VERIFIED_OVERRIDE or emergencyOverride
    const emergOverrideAttempt = await callProvider({
      method: "POST",
      path: `/bookings/${bk1Id}/check-out`,
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: {
        actualTimestamp: reschedEnd.toISOString(),
        authorizedGuardianName: "Unauthorized Uncle",
        authorizedGuardianRelationship: "Uncle",
        pickupVerificationMethod: "ADMIN_VERIFIED_OVERRIDE",
        pickupVerified: true,
        emergencyOverride: {
          reason: "Attempted provider bypass of two-admin safeguarding",
        },
      },
    });
    assert.equal(
      emergOverrideAttempt.status,
      403,
      "Provider MUST NEVER be allowed to execute emergency pickup override"
    );
    assert.equal(
      errCode(emergOverrideAttempt),
      "PROVIDER_EMERGENCY_OVERRIDE_FORBIDDEN"
    );
    const emergAudit = mem.tables
      .get(adminAuditLogs)!
      .find((a) => a.action === "UNAUTHORIZED_PROVIDER_EMERGENCY_OVERRIDE_ATTEMPT");
    assert.ok(
      emergAudit,
      "Blocked provider emergency override attempt must be recorded in audit logs"
    );

    // Unregistered stranger pickup MUST be blocked
    const strangerCheckout = await callProvider({
      method: "POST",
      path: `/bookings/${bk1Id}/check-out`,
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: {
        actualTimestamp: reschedEnd.toISOString(),
        authorizedGuardianName: "Random Stranger",
        authorizedGuardianRelationship: "Neighbor",
        pickupVerificationMethod: "GOVERNMENT_ID",
        pickupVerified: true,
      },
    });
    assert.equal(
      strangerCheckout.status,
      403,
      "Unregistered stranger pickup must be rejected with 403"
    );

    // Seed an ACTIVE guardian-confirmed pickup delegate & verify authorized checkout succeeds
    const delegateId = crypto.randomUUID();
    await mem.db.insert(authorizedPickups).values({
      id: delegateId,
      childId: childAId,
      parentId: parentUserId,
      centerId: centerAId,
      pickupPersonName: "Elena Grandmother",
      relationship: "Grandmother",
      verificationMethod: "GOVERNMENT_ID",
      authorizationStatus: "ACTIVE",
      guardianConfirmedAt: new Date(),
      effectiveFrom: new Date(Date.now() - 3600_000),
      createdBy: parentUserId,
    });

    const authorizedCheckout = await callProvider({
      method: "POST",
      path: `/bookings/${bk1Id}/check-out`,
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: {
        actualTimestamp: reschedEnd.toISOString(),
        authorizedGuardianName: "Elena Grandmother",
        authorizedGuardianRelationship: "Grandmother",
        pickupVerificationMethod: "GOVERNMENT_ID",
        pickupVerified: true,
        authorizedPickupId: delegateId,
      },
    });
    assert.equal(
      authorizedCheckout.status,
      200,
      `Authorized delegate checkout failed: ${JSON.stringify(authorizedCheckout.body)}`
    );

    const checkOutEv = mem.tables
      .get(attendanceEvents)!
      .find((e) => e.bookingId === bk1Id && e.eventType === "CHECK_OUT");
    assert.ok(checkOutEv);
    assert.equal(checkOutEv.performedByRole, "PROVIDER");

    // Live dashboard occupancy drops back to 0 after checkout
    const dashAfterCheckOut = await callProvider({
      method: "GET",
      path: "/dashboard",
      query: {},
      headers: { host: "localhost:3000" },
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
    });
    assert.equal(
      (
        dashAfterCheckOut.body.data as {
          stats: { currentOccupancy: number };
        }
      ).stats.currentOccupancy,
      0
    );

    // Mark Provider A's own notification read
    const readNotifRes = await callProvider({
      method: "PATCH",
      path: `/notifications/${notifAId}/read`,
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: {},
    });
    assert.equal(readNotifRes.status, 200);

    // Logout revokes session & blocks subsequent access
    const logoutRes = await callProvider({
      method: "POST",
      path: "/auth/logout",
      query: {},
      headers: providerHeaders(provA.csrfCookie),
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
      body: {},
    });
    assert.equal(logoutRes.status, 200);

    const afterLogout = await callProvider({
      method: "GET",
      path: "/dashboard",
      query: {},
      headers: { host: "localhost:3000" },
      cookies: providerCookies(provA.sessionCookie, provA.csrfCookie),
    });
    assert.equal(
      afterLogout.status,
      401,
      "Revoked provider session must be rejected after logout"
    );

    // Expired session rejection check
    const provBSessions = mem.tables.get(providerSessions)!;
    const bSess = provBSessions.find((s) => s.providerId === providerBId)!;
    bSess.expiresAt = new Date(Date.now() - 5000);
    const expiredSessRes = await callProvider({
      method: "GET",
      path: "/dashboard",
      query: {},
      headers: { host: "localhost:3000" },
      cookies: providerCookies(provB.sessionCookie, provB.csrfCookie),
    });
    assert.equal(expiredSessRes.status, 401, "Expired session must fail with 401");

    // PA4: Conditional Public Navbar/Footer Link Resolution & Chrome Isolation
    assert.equal(isPortalChromeHiddenPath("/provider/dashboard"), true);
    assert.equal(isPortalChromeHiddenPath("/provider/login"), true);
    assert.equal(isPortalChromeHiddenPath("/provider/register"), true);
    assert.equal(isPortalChromeHiddenPath("/admin/dashboard"), true);
    assert.equal(isPortalChromeHiddenPath("/guardian/confirm-pickup"), true);
    assert.equal(isPortalChromeHiddenPath("/"), false);

    const guestNav = buildNavbarLinks(GUEST_PUBLIC_NAV_SESSION);
    assert.equal(guestNav.primaryAction.href, "/provider/login");
    assert.equal(guestNav.secondaryAction.href, "/admin/login");
    const guestFooter = buildFooterLinks(GUEST_PUBLIC_NAV_SESSION);
    assert.equal(guestFooter.ctaPrimary.href, "/provider/login");
    assert.equal(guestFooter.ctaSecondary.href, "/admin/login");
    assert.ok(
      guestFooter.providerLinks.some((l) => l.href === "/provider/register"),
      "Guest footer should link to /provider/register"
    );

    const providerNav = buildNavbarLinks({
      isProviderSignedIn: true,
      providerOrgName: "Sunrise Childcare Group",
      isAdminSignedIn: false,
      adminName: null,
    });
    assert.equal(providerNav.primaryAction.href, "/provider/dashboard");
    assert.equal(providerNav.secondaryAction.href, "/provider/centers");
    assert.ok(providerNav.navLinks.some((l) => l.href === "/provider/attendance"));
    const providerFooter = buildFooterLinks({
      isProviderSignedIn: true,
      providerOrgName: "Sunrise Childcare Group",
      isAdminSignedIn: false,
      adminName: null,
    });
    assert.equal(providerFooter.ctaPrimary.href, "/provider/dashboard");
    assert.equal(providerFooter.ctaSecondary.href, "/provider/bookings");

    const adminNav = buildNavbarLinks({
      isProviderSignedIn: false,
      providerOrgName: null,
      isAdminSignedIn: true,
      adminName: "Super Ops Admin",
    });
    assert.equal(adminNav.primaryAction.href, "/admin/dashboard");
    assert.equal(adminNav.secondaryAction.href, "/provider/login");
    const adminFooter = buildFooterLinks({
      isProviderSignedIn: false,
      providerOrgName: null,
      isAdminSignedIn: true,
      adminName: "Super Ops Admin",
    });
    assert.equal(adminFooter.ctaPrimary.href, "/admin/dashboard");
    assert.equal(adminFooter.ctaSecondary.href, "/admin/verifications");

    // =========================================================================
    // PA5: Normal Email Registration (/auth/register) & Admin Provisioning (POST /admin/providers)
    // =========================================================================
    console.log("PA5. Public Provider Registration (Normal Gmail) & Admin Direct Provisioning...");
    resetAllRateLimitsForTests();

    // Reject privileged field injection on public registration (.strict())
    const injectApprovalRes = await callProvider({
      method: "POST",
      path: "/auth/register",
      headers: { origin: ORIGIN, host: "localhost:3000" },
      body: {
        ownerName: "Sneaky Applicant",
        email: "sneaky@gmail.com",
        contactPhone: "+1-555-7001",
        organizationName: "Sneaky Care",
        registrationNumber: "REG-SNK-001",
        address: "10 Sneaky St",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        verificationStatus: "APPROVED",
      },
    });
    assert.equal(
      injectApprovalRes.status,
      400,
      "Public registration must reject privileged verificationStatus field"
    );

    // Valid public registration with normal email abcd@gmail.com -> 201 PENDING
    const regRes = await callProvider({
      method: "POST",
      path: "/auth/register",
      headers: { origin: ORIGIN, host: "localhost:3000" },
      body: {
        ownerName: "Anika Verma",
        email: "abcd@gmail.com",
        contactPhone: "+1-555-7002",
        organizationName: "Rainbow Steps Childcare",
        registrationNumber: "REG-RNB-2026",
        address: "55 Rainbow Road",
        city: "Austin",
        state: "TX",
        postalCode: "78702",
        yearsInOperation: 3,
      },
    });
    assert.equal(
      regRes.status,
      201,
      `Public registration failed: ${JSON.stringify(regRes.body)}`
    );
    const regData = regRes.body.data as {
      providerId: string;
      email: string;
      verificationStatus: string;
    };
    assert.equal(regData.email, "abcd@gmail.com");
    assert.equal(regData.verificationStatus, "PENDING");

    // Verification queue row must exist in PENDING status
    const regVerif = mem.tables
      .get(providerVerifications)!
      .find((v) => v.providerId === regData.providerId);
    assert.ok(regVerif, "Public registration must create provider_verifications row");
    assert.equal(regVerif.status, "PENDING");

    // Pending newly registered provider CANNOT log in via OTP yet (safeguarding invariant!)
    const pendingOtpAttempt = await callProvider({
      method: "POST",
      path: "/auth/request-otp",
      headers: { origin: ORIGIN, host: "localhost:3000" },
      body: { email: "abcd@gmail.com" },
    });
    assert.equal(pendingOtpAttempt.status, 403);
    assert.equal(errCode(pendingOtpAttempt), "PROVIDER_ACCESS_DENIED");

    // Duplicate email rejected with 409
    const dupRegRes = await callProvider({
      method: "POST",
      path: "/auth/register",
      headers: { origin: ORIGIN, host: "localhost:3000" },
      body: {
        ownerName: "Duplicate User",
        email: "abcd@gmail.com",
        contactPhone: "+1-555-7003",
        organizationName: "Another Org",
        registrationNumber: "REG-OTHER-999",
        address: "99 Other Way",
        city: "Austin",
        state: "TX",
        postalCode: "78702",
      },
    });
    assert.equal(dupRegRes.status, 409);
    assert.equal(errCode(dupRegRes), "EMAIL_ALREADY_REGISTERED");

    // Admin provisioning via POST /api/v1/admin/providers
    await mem.db.insert(adminProfiles).values({
      userId: adminUserId,
      department: "Trust & Safety",
      title: "Super Admin",
      isApproved: true,
      permissions: [...ALL_ADMIN_PERMISSIONS],
    });
    const adminSessionRaw = crypto.randomBytes(32).toString("hex");
    const adminCsrf = "admin-csrf-prov-create";
    await mem.db.insert(adminSessions).values({
      userId: adminUserId,
      sessionTokenHash: hashSessionToken(adminSessionRaw),
      csrfToken: adminCsrf,
      expiresAt: new Date(Date.now() + 3600_000),
    });

    // Missing approvalReason when APPROVED -> 400
    const missingReasonCreate = await callAdmin({
      method: "POST",
      path: "/providers",
      headers: {
        origin: ORIGIN,
        host: "localhost:3000",
        [ADMIN_CSRF_HEADER_NAME]: adminCsrf,
      },
      cookies: {
        [ADMIN_SESSION_COOKIE_NAME]: adminSessionRaw,
        [ADMIN_CSRF_COOKIE_NAME]: adminCsrf,
      },
      body: {
        ownerName: "Prevetted Owner",
        email: "myprovider@gmail.com",
        contactPhone: "+1-555-8001",
        organizationName: "Bright Stars 24x7",
        registrationNumber: "REG-BST-2026",
        address: "88 Star Lane",
        city: "Seattle",
        state: "WA",
        postalCode: "98102",
        initialVerificationStatus: "APPROVED",
      },
    });
    assert.equal(missingReasonCreate.status, 400);

    // Valid Admin provisioning with normal Gmail + APPROVED + reason -> 201
    const adminCreateRes = await callAdmin({
      method: "POST",
      path: "/providers",
      headers: {
        origin: ORIGIN,
        host: "localhost:3000",
        [ADMIN_CSRF_HEADER_NAME]: adminCsrf,
      },
      cookies: {
        [ADMIN_SESSION_COOKIE_NAME]: adminSessionRaw,
        [ADMIN_CSRF_COOKIE_NAME]: adminCsrf,
      },
      body: {
        ownerName: "Prevetted Owner",
        email: "myprovider@gmail.com",
        contactPhone: "+1-555-8001",
        organizationName: "Bright Stars 24x7",
        registrationNumber: "REG-BST-2026",
        address: "88 Star Lane",
        city: "Seattle",
        state: "WA",
        postalCode: "98102",
        initialVerificationStatus: "APPROVED",
        approvalReason: "Pre-vetted daycare partner verified offline by operations",
      },
    });
    assert.equal(
      adminCreateRes.status,
      201,
      `Admin provider creation failed: ${JSON.stringify(adminCreateRes.body)}`
    );
    assert.equal(
      (adminCreateRes.body.data as { canSignInImmediately: boolean })
        .canSignInImmediately,
      true
    );

    // Cannot overwrite an existing Admin/Parent email -> 409
    const overwriteParentAttempt = await callAdmin({
      method: "POST",
      path: "/providers",
      headers: {
        origin: ORIGIN,
        host: "localhost:3000",
        [ADMIN_CSRF_HEADER_NAME]: adminCsrf,
      },
      cookies: {
        [ADMIN_SESSION_COOKIE_NAME]: adminSessionRaw,
        [ADMIN_CSRF_COOKIE_NAME]: adminCsrf,
      },
      body: {
        ownerName: "Parent Email Collision",
        email: "maya.parent@family.test",
        contactPhone: "+1-555-8002",
        organizationName: "Collision Care",
        registrationNumber: "REG-COL-2026",
        address: "10 Collision Rd",
        city: "Seattle",
        state: "WA",
        postalCode: "98102",
        initialVerificationStatus: "PENDING",
      },
    });
    assert.equal(overwriteParentAttempt.status, 409);

    // End-to-end: Admin-approved normal Gmail provider immediately logs in via OTP & reaches dashboard!
    const normalGmailSession = await loginApprovedProvider(
      "myprovider@gmail.com",
      capturedOtps,
      "10.10.0.55"
    );
    const normalGmailDash = await callProvider({
      method: "GET",
      path: "/dashboard",
      headers: { host: "localhost:3000" },
      cookies: providerCookies(
        normalGmailSession.sessionCookie,
        normalGmailSession.csrfCookie
      ),
    });
    assert.equal(normalGmailDash.status, 200);
    assert.equal(
      (
        normalGmailDash.body.data as {
          provider: { organizationName: string };
        }
      ).provider.organizationName,
      "Bright Stars 24x7"
    );

    console.log("  ✓ PA1 Provider OTP auth, denials, lockout, cooldown, revocation & logout verified");
    console.log("  ✓ PA2 Admin/Provider isolation, CSRF/Origin & 14 cross-tenant 403 guards verified");
    console.log("  ✓ PA3 Scoped ops, capacity enforcement, attendance, & emergency override block verified");
    console.log("  ✓ PA4 Conditional Navbar/Footer portal links & chrome isolation verified");
    console.log("  ✓ PA5 Public registration (abcd@gmail.com) & Admin provisioning + instant OTP login verified");
    console.log("==================================================================");
    console.log("ALL PHASE 4 PROVIDER PORTAL TESTS PASSED.");
    console.log("==================================================================");
  } finally {
    setProviderOtpMailInterceptorForTests(null);
    setBookingEmailInterceptorForTests(null);
    setDatabaseInstanceForTests(null);
    setRateLimitBackendForTests(null);
    resetAllRateLimitsForTests();
    if (prevAppUrl === undefined) {
      delete process.env.NEXT_PUBLIC_APP_URL;
    } else {
      process.env.NEXT_PUBLIC_APP_URL = prevAppUrl;
    }
  }
}

runProviderPortalSuite().catch((err) => {
  console.error("Phase 4 Provider Portal suite failed:", err);
  process.exit(1);
});
