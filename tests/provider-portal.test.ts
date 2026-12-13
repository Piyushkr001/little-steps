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
  platformSettings,
  providerOtpChallenges,
  providers,
  providerSessions,
  providerVerifications,
  securityAuditOutbox,
  userRoles,
  users,
  verificationDocuments,
} from "../config/schema";
import {
  evaluateTrackedFilesForHygiene,
  verifyGitignoreProtectsPrivateStorage,
} from "../scripts/check-repo-hygiene";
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
  extractTrustedClientIp,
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
import {
  cancelBooking,
  confirmBooking,
  createBooking,
  expireOrNoShowBooking,
} from "../server/services/booking.service";
import { checkOutChild, recordAttendanceCorrection } from "../server/services/attendance.service";
import {
  upsertCenterBookingPolicy,
  upsertCenterCapacityRules,
} from "../server/services/capacity.service";
import {
  checkCenterAvailability,
  getCenterCapacityOverview,
} from "../server/services/availability.service";
import {
  getProviderDashboard,
  listProviderBookingsPaginated,
  setProviderDashboardAvailabilityHooksForTests,
  toScopedProviderActor,
} from "../server/services/provider-portal.service";
import {
  issueProviderOtpChallenge,
  revokeProviderSession,
  setProviderAuthAuditHookForTests,
  verifyProviderOtpAndCreateSession,
} from "../server/services/provider-auth.service";
import {
  enqueueSecurityAuditOutbox,
  flushPendingSecurityAudits,
  getPendingSecurityAuditCount,
  getSecurityAuditOutboxMetrics,
  PENDING_SECURITY_AUDIT_QUEUE_KEY,
  reconcileLegacySecurityAuditQueue,
  recordSecurityCriticalAuditWithRetry,
  resetPendingSecurityAuditsForTests,
} from "../server/services/security-audit-reliability.service";
import {
  classifyPickupDelegateState,
  evaluateCheckoutSubmissionState,
} from "../lib/provider/pickup-ux";
import { validateProviderSettingsForm } from "../lib/provider/validation";
import type {
  ProviderAvailabilityPreviewResult,
  ProviderBookingsPaginationMeta,
} from "../lib/provider/types";
import { isProviderActor } from "../server/security/operation-actor";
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

    // =========================================================================
    // PA6: Private-Storage Exclusion & Repo Hygiene Gate (Priority 1)
    // =========================================================================
    console.log("PA6. Private-Storage .gitignore & CI Hygiene Guard...");
    assert.equal(
      verifyGitignoreProtectsPrivateStorage(),
      true,
      ".gitignore must explicitly exclude .private-storage/"
    );
    const badHygiene = evaluateTrackedFilesForHygiene([
      "app/page.tsx",
      ".env.example",
      ".private-storage/verification-documents/sample.pdf",
      ".env",
      ".env.local",
      "certs/private.pem",
      "public/verification-documents/leak.pdf",
    ]);
    assert.equal(badHygiene.ok, false);
    assert.equal(badHygiene.violations.length, 5);
    const cleanHygiene = evaluateTrackedFilesForHygiene([
      "app/page.tsx",
      ".env.example",
      "server/services/document-storage.service.ts",
    ]);
    assert.equal(cleanHygiene.ok, true);

    // =========================================================================
    // PA7: True OperationActor Role & Anti-Impersonation Guards (Priority 2)
    // =========================================================================
    console.log("PA7. OperationActor True Role Enforcement & Admin-Only Guards...");
    const authProviderObj = (
      await callProvider({
        method: "GET",
        path: "/auth/session",
        cookies: providerCookies(
          normalGmailSession.sessionCookie,
          normalGmailSession.csrfCookie
        ),
      })
    ).body.data as {
      provider: {
        userId: string;
        providerId: string;
        email: string;
        name: string;
        phone: string | null;
        status: "ACTIVE";
        organizationName: string;
        registrationNumber: string;
        verificationStatus: "APPROVED";
        subscriptionTier: string;
        subscriptionActive: boolean;
        isPublished: boolean;
        sessionId: string;
        lastLoginAt: string | null;
        sessionExpiresAt: string;
      };
    };

    const providerActor = toScopedProviderActor({
      ...authProviderObj.provider,
      csrfToken: normalGmailSession.csrfCookie,
    });
    assert.equal(providerActor.actorType, "PROVIDER");
    assert.equal(providerActor.role, "PROVIDER");
    assert.notEqual(providerActor.role as string, "ADMIN");
    assert.equal(providerActor.permissions.length, 0);
    assert.equal(isProviderActor(providerActor), true);

    // ProviderOperationActor MUST be blocked directly inside core shared services
    await assert.rejects(
      () =>
        recordAttendanceCorrection({
          bookingId: bk1Id,
          correctedEventType: "CHECK_IN",
          correctedTimestamp: new Date(),
          reason: "Unauthorized provider attendance correction attempt",
          admin: providerActor as unknown as Parameters<typeof recordAttendanceCorrection>[0]["admin"],
        }),
      (err: unknown) =>
        (err as { statusCode?: number; code?: string }).statusCode === 403 &&
        (err as { code?: string }).code === "ADMIN_PRIVILEGE_REQUIRED"
    );

    await assert.rejects(
      () =>
        expireOrNoShowBooking({
          bookingId: bk1Id,
          toStatus: "NO_SHOW",
          reason: "Unauthorized provider expire attempt",
          admin: providerActor as unknown as Parameters<typeof expireOrNoShowBooking>[0]["admin"],
        }),
      (err: unknown) =>
        (err as { statusCode?: number; code?: string }).statusCode === 403 &&
        (err as { code?: string }).code === "ADMIN_PRIVILEGE_REQUIRED"
    );

    await assert.rejects(
      () =>
        upsertCenterCapacityRules({
          centerId: centerAId,
          rules: [{ ageGroup: "Toddlers", maxChildren: 50, caregiverRatio: "1:4" }],
          reason: "Unauthorized provider capacity limit self-increase",
          admin: providerActor as unknown as Parameters<typeof upsertCenterCapacityRules>[0]["admin"],
        }),
      (err: unknown) =>
        (err as { statusCode?: number; code?: string }).statusCode === 403 &&
        (err as { code?: string }).code === "ADMIN_PRIVILEGE_REQUIRED"
    );

    await assert.rejects(
      () =>
        cancelBooking({
          bookingId: bookingB.booking.id,
          reason: "Provider attempting cutoff bypass",
          bypassCutoff: true,
          admin: providerActor,
        }),
      (err: unknown) =>
        (err as { statusCode?: number; code?: string }).statusCode === 403 &&
        (err as { code?: string }).code === "ADMIN_PRIVILEGE_REQUIRED"
    );

    // Provider actor calling confirmBooking on another provider's booking WITHOUT actingProviderId -> still blocked 403!
    await assert.rejects(
      () =>
        confirmBooking({
          bookingId: bookingB.booking.id,
          admin: providerActor,
        }),
      (err: unknown) =>
        (err as { statusCode?: number; code?: string }).statusCode === 403 &&
        (err as { code?: string }).code === "CROSS_PROVIDER_ACCESS_DENIED"
    );

    // Provider actor calling checkOutChild directly with ADMIN_VERIFIED_OVERRIDE -> blocked 403 inside attendance/pickup service!
    await assert.rejects(
      () =>
        checkOutChild({
          bookingId: bk1Id,
          authorizedGuardianName: "Sneaky Override",
          authorizedGuardianRelationship: "Other",
          pickupVerificationMethod: "ADMIN_VERIFIED_OVERRIDE",
          pickupVerified: true,
          emergencyOverride: { reason: "Direct shared-service bypass attempt" },
          admin: providerActor,
        }),
      (err: unknown) =>
        (err as { statusCode?: number; code?: string }).statusCode === 403 &&
        (err as { code?: string }).code === "PROVIDER_EMERGENCY_OVERRIDE_FORBIDDEN"
    );

    // Provider actor attempting to self-certify overnightSafetyPolicyVerified = true -> blocked 403!
    const provAActor = toScopedProviderActor({
      userId: providerAUserId,
      email: "alice@sunrisedaycare.test",
      name: "Alice Sunrise",
      phone: null,
      status: "ACTIVE",
      providerId: providerAId,
      organizationName: "Sunrise Childcare Group",
      registrationNumber: "REG-SUN-001",
      verificationStatus: "APPROVED",
      subscriptionTier: "GROWTH",
      subscriptionActive: true,
      isPublished: true,
      sessionId: crypto.randomUUID(),
      csrfToken: "csrf-a",
      lastLoginAt: null,
      sessionExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    await assert.rejects(
      () =>
        upsertCenterBookingPolicy({
          centerId: centerAId,
          currency: "USD",
          hourlyRate: "25.00",
          overnightSafetyPolicyVerified: true,
          reason: "Attempted overnight self-certification",
          admin: provAActor,
        }),
      (err: unknown) =>
        (err as { statusCode?: number; code?: string }).statusCode === 403 &&
        (err as { code?: string }).code === "ADMIN_PRIVILEGE_REQUIRED"
    );

    // Verify provider actions recorded explicit actorType = PROVIDER in audit logs
    const providerConfirmAudit = mem.tables
      .get(adminAuditLogs)!
      .find(
        (a) =>
          a.action === "BOOKING_CONFIRMED" &&
          a.entityId === bk1Id
      );
    assert.ok(providerConfirmAudit);
    assert.equal(
      (providerConfirmAudit.newState as { actorType?: string; actorRole?: string; providerId?: string })
        ?.actorType,
      "PROVIDER"
    );
    assert.equal(
      (providerConfirmAudit.newState as { actorRole?: string })?.actorRole,
      "PROVIDER"
    );
    assert.equal(
      (providerConfirmAudit.newState as { providerId?: string })?.providerId,
      providerAId
    );

    // =========================================================================
    // PA8: Provider OTP Issuance & Verification Concurrency + SMTP Rollback (Priority 3)
    // =========================================================================
    console.log("PA8. Provider OTP Concurrency Serialization & SMTP Failure Invalidation...");
    resetAllRateLimitsForTests();
    for (const c of mem.tables.get(providerOtpChallenges)!) {
      if (c.userId === providerAUserId) c.invalidatedAt = new Date();
    }

    // 5 simultaneous OTP issuance requests (including mixed request/resend) -> strictly 1 winner, 4 cooldown 429s!
    const concurrentIssues = await Promise.allSettled([
      issueProviderOtpChallenge({ email: "alice@sunrisedaycare.test", isResend: false }),
      issueProviderOtpChallenge({ email: "alice@sunrisedaycare.test", isResend: false }),
      issueProviderOtpChallenge({ email: "alice@sunrisedaycare.test", isResend: true }),
      issueProviderOtpChallenge({ email: "alice@sunrisedaycare.test", isResend: true }),
      issueProviderOtpChallenge({ email: "alice@sunrisedaycare.test", isResend: false }),
    ]);
    const issueWins = concurrentIssues.filter((r) => r.status === "fulfilled");
    const issueRejects = concurrentIssues.filter((r) => r.status === "rejected");
    assert.equal(issueWins.length, 1, "Strictly 1 of 5 simultaneous OTP requests must succeed");
    assert.equal(issueRejects.length, 4, "Other 4 concurrent OTP requests must be rejected");
    for (const rej of issueRejects) {
      assert.equal(
        (rej as PromiseRejectedResult).reason?.code,
        "OTP_RESEND_COOLDOWN"
      );
    }
    const activeChallengesAfterBurst = mem.tables
      .get(providerOtpChallenges)!
      .filter((c) => c.userId === providerAUserId && !c.consumedAt && !c.invalidatedAt);
    assert.equal(
      activeChallengesAfterBurst.length,
      1,
      "Strictly 1 active OTP challenge may exist after concurrent burst"
    );

    // 2 simultaneous valid verifications -> strictly 1 creates session, 1 fails
    const burstOtp = capturedOtps.get("alice@sunrisedaycare.test")!;
    const concurrentVerifies = await Promise.allSettled([
      verifyProviderOtpAndCreateSession({ email: "alice@sunrisedaycare.test", otp: burstOtp }),
      verifyProviderOtpAndCreateSession({ email: "alice@sunrisedaycare.test", otp: burstOtp }),
    ]);
    assert.equal(
      concurrentVerifies.filter((r) => r.status === "fulfilled").length,
      1,
      "Strictly 1 concurrent OTP verification must win"
    );
    assert.equal(
      concurrentVerifies.filter((r) => r.status === "rejected").length,
      1
    );

    // SMTP failure invalidates the newly created challenge and allows immediate retry once SMTP recovers
    setProviderOtpMailInterceptorForTests(async () => {
      throw new Error("Simulated SMTP connection refused");
    });
    await assert.rejects(
      () => issueProviderOtpChallenge({ email: "alice@sunrisedaycare.test" }),
      /Simulated SMTP/
    );
    const activeAfterSmtpFail = mem.tables
      .get(providerOtpChallenges)!
      .filter((c) => c.userId === providerAUserId && !c.consumedAt && !c.invalidatedAt);
    assert.equal(
      activeAfterSmtpFail.length,
      0,
      "SMTP delivery failure must immediately invalidate the created challenge"
    );
    // Restore interceptor & verify immediate retry succeeds without cooldown deadlock
    setProviderOtpMailInterceptorForTests(async (payload) => {
      capturedOtps.set(payload.toEmail.toLowerCase(), payload.otpCode);
    });
    const retryAfterSmtp = await issueProviderOtpChallenge({
      email: "alice@sunrisedaycare.test",
    });
    assert.equal(retryAfterSmtp.email, "alice@sunrisedaycare.test");

    // =========================================================================
    // PA9: Dashboard SQL Aggregates, >10 Unread, Occupancy vs Future Availability & Timezone Daily Counts (Priority 4)
    // =========================================================================
    console.log("PA9. Dashboard SQL Aggregates, >10 Unread, Future Availability & Timezone Daily Counts...");

    // 9a. Provider with 0 centres & 0 bookings
    const zeroCenterDash = await getProviderDashboard({
      ...authProviderObj.provider,
      csrfToken: normalGmailSession.csrfCookie,
    });
    assert.equal(zeroCenterDash.stats.totalCenters, 0);
    assert.equal(zeroCenterDash.stats.upcomingBookings, 0);
    assert.equal(zeroCenterDash.stats.futureBookableCapacity, 0);
    assert.equal(zeroCenterDash.stats.unreadNotifications, 0);

    // 9b. Add 15 unread notifications for Provider A -> total unread MUST be 15 while list is capped at 10!
    for (let i = 0; i < 15; i++) {
      await mem.db.insert(notifications).values({
        recipientUserId: providerAUserId,
        type: "BOOKING_UPDATE",
        title: `Bulk Unread #${i + 1}`,
        message: `Unread notification body ${i + 1}`,
        isRead: false,
      });
    }

    // 9c. Add second centre (Centre A2 in Asia/Kolkata with NO caregiver shifts -> staffing shortage!)
    const centerA2Id = crypto.randomUUID();
    await mem.db.insert(centers).values({
      id: centerA2Id,
      providerId: providerAId,
      name: "Sunrise Kolkata Branch",
      slug: "sunrise-kolkata-branch",
      address: "10 Park St",
      city: "Kolkata",
      state: "WB",
      postalCode: "700016",
      phone: "+91-33-5555-0001",
      email: "kolkata@sunrisedaycare.test",
      timezone: "Asia/Kolkata",
      is24x7: true,
      overnightEnabled: false,
      currency: "INR",
      hourlyRate: "400.00",
      dailyRate: "2400.00",
      approvedCapacity: 5,
      currentOccupancy: 0,
      verificationStatus: "APPROVED",
      listingStatus: "ACTIVE",
      ageGroupsSupported: ["Toddlers"],
    });
    for (let d = 0; d < 7; d++) {
      await mem.db.insert(centerAvailabilityRules).values({
        centerId: centerA2Id,
        dayOfWeek: d,
        openTime: "00:00",
        closeTime: "23:59",
        isClosed: false,
        supportsOvernight: false,
        supportedCareTypes: ["HOURLY", "FULL_DAY"],
        minDurationMinutes: 60,
        maxDurationMinutes: 720,
        isActive: true,
      });
    }
    await mem.db.insert(capacityRules).values({
      centerId: centerA2Id,
      ageGroup: "Toddlers",
      minAgeMonths: 12,
      maxAgeMonths: 36,
      maxChildren: 5,
      caregiverRatio: "1:4",
      staffCount: 1,
      childrenPerStaff: 4,
      isActive: true,
    });
    await mem.db.insert(centerBookingPolicies).values({
      centerId: centerA2Id,
      currency: "INR",
      hourlyRate: "400.00",
      minimumCharge: "400.00",
    });

    // 9d. Seed 120 historical completed bookings + 1 CONFIRMED booking saturating Centre A1 in future window!
    const bulkHistoryRows = Array.from({ length: 120 }, (_, i) => ({
      bookingReference: `LS-HIST-${i}`,
      parentId: parentUserId,
      childId: childAId,
      providerId: providerAId,
      centerId: centerAId,
      careType: "HOURLY" as const,
      ageGroup: "Toddlers",
      status: "COMPLETED" as const,
      paymentStatus: "PAID" as const,
      startTime: new Date(Date.now() - (i + 5) * 24 * 3600_000),
      endTime: new Date(Date.now() - (i + 5) * 24 * 3600_000 + 2 * 3600_000),
      totalAmount: "50.00",
      currency: "USD",
    }));
    await mem.db.insert(bookings).values(bulkHistoryRows);

    // Saturate Centre A1 (maxChildren = 1 Toddler) for bookingStart..bookingEnd
    const satFutureBk = await createBooking({
      parentId: parentUserId,
      childId: childAId,
      centerId: centerAId,
      careType: "HOURLY",
      startTime: bookingStart,
      endTime: bookingEnd,
      admin: opsAdmin,
    });
    await confirmBooking({
      bookingId: satFutureBk.booking.id,
      caregiverIds: [caregiverAId],
      admin: opsAdmin,
    });

    // Timezone-sensitive check-in test on Centre A2 (Asia/Kolkata = UTC+05:30):
    // At refNow = 2027-06-15T20:00:00Z, Kolkata local time is 2027-06-16 01:30 IST!
    // - Event at 2027-06-15T19:00:00Z (2027-06-16 00:30 IST) -> TODAY in IST (counted!)
    // - Event at 2027-06-15T18:00:00Z (2027-06-15 23:30 IST) -> YESTERDAY in IST (excluded!)
    const tzRefNow = new Date("2027-06-15T20:00:00Z");
    await mem.db.insert(attendanceEvents).values([
      {
        bookingId: satFutureBk.booking.id,
        childId: childAId,
        centerId: centerA2Id,
        eventType: "CHECK_IN",
        eventTimestamp: new Date("2027-06-15T19:00:00Z"),
        performedBy: providerAUserId,
        performedByRole: "PROVIDER",
        authorizedGuardianName: "Maya Parent",
        authorizedGuardianRelationship: "Mother",
      },
      {
        bookingId: satFutureBk.booking.id,
        childId: childAId,
        centerId: centerA2Id,
        eventType: "CHECK_IN",
        eventTimestamp: new Date("2027-06-15T18:00:00Z"),
        performedBy: providerAUserId,
        performedByRole: "PROVIDER",
        authorizedGuardianName: "Maya Parent",
        authorizedGuardianRelationship: "Mother",
      },
    ]);

    const provADashSession = {
      userId: providerAUserId,
      email: "alice@sunrisedaycare.test",
      name: "Alice Sunrise",
      phone: null,
      status: "ACTIVE" as const,
      providerId: providerAId,
      organizationName: "Sunrise Childcare Group",
      registrationNumber: "REG-SUN-001",
      verificationStatus: "APPROVED" as const,
      subscriptionTier: "GROWTH",
      subscriptionActive: true,
      isPublished: true,
      sessionId: crypto.randomUUID(),
      csrfToken: "csrf-a",
      lastLoginAt: null,
      sessionExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };

    const richDash = await getProviderDashboard(provADashSession, {
      now: tzRefNow,
      availabilityWindowStart: bookingStart,
      availabilityWindowEnd: bookingEnd,
    });

    assert.equal(
      richDash.stats.unreadNotifications,
      15,
      "Total unread notification count must count all 15 unread records (not cap at 10)"
    );
    assert.equal(
      richDash.notifications.length,
      10,
      "Recent notifications list must stay bounded at 10"
    );
    assert.equal(
      richDash.recentBookings.length,
      8,
      "Recent bookings list must stay bounded at 8 despite 120+ historical bookings"
    );
    assert.equal(
      richDash.stats.todayCheckIns,
      1,
      "Timezone-sensitive daily count must count only the 00:30 IST event (excluding 23:30 IST previous local day)"
    );

    const a1Overview = richDash.centersOverview.find((c) => c.id === centerAId)!;
    const a2Overview = richDash.centersOverview.find((c) => c.id === centerA2Id)!;

    // Centre A1 has 0 physically checked in (10 physicalFreeSpaces), yet is FULLY_BOOKED for Toddler slot in future window!
    assert.equal(a1Overview.livePhysicalOccupancy, 0);
    assert.equal(a1Overview.physicalFreeSpaces, 10);
    assert.equal(a1Overview.futureAvailability.status, "FULLY_BOOKED");
    assert.equal(a1Overview.futureAvailability.bookablePlaces, 0);
    assert.equal(a1Overview.availableCapacity, 0);

    // Centre A2 has 0 physically checked in & 0 bookings, yet has NO caregiver shifts -> STAFFING_LIMITED (0 bookable)!
    assert.equal(a2Overview.livePhysicalOccupancy, 0);
    assert.equal(a2Overview.physicalFreeSpaces, 5);
    assert.equal(a2Overview.futureAvailability.staffingShortage, true);
    assert.equal(a2Overview.futureAvailability.status, "STAFFING_LIMITED");
    assert.equal(a2Overview.futureAvailability.bookablePlaces, 0);
    assert.equal(richDash.stats.centersWithStaffingShortage, 1);
    assert.equal(richDash.stats.fullyBookedCenters, 1);
    assert.equal(richDash.stats.futureBookableCapacity, 0);
    assert.equal(richDash.stats.physicalFreeSpaces, 15);

    // =========================================================================
    // PA10: Check-In/Out Identifier Validation & Full Provider API Runtime Validation (Priorities 5 & 6)
    // =========================================================================
    console.log("PA10. Check-In/Out Identifier Consistency & Strict Provider API Query Validation...");
    // Re-login Provider A cleanly for API calls
    resetAllRateLimitsForTests();
    for (const c of mem.tables.get(providerOtpChallenges)!) {
      if (c.userId === providerAUserId) c.invalidatedAt = new Date();
    }
    const provAFresh = await loginApprovedProvider(
      "alice@sunrisedaycare.test",
      capturedOtps,
      "10.10.0.60"
    );

    const attendanceCountBefore = mem.tables.get(attendanceEvents)!.length;

    // Check-in with mismatched centerId owned by SAME provider (Centre A2 instead of A1) -> 400 BOOKING_CENTER_MISMATCH
    const wrongOwnCenterCheckIn = await callProvider({
      method: "POST",
      path: `/bookings/${satFutureBk.booking.id}/check-in`,
      headers: providerHeaders(provAFresh.csrfCookie),
      cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
      body: {
        centerId: centerA2Id,
        childId: childAId,
        actualTimestamp: bookingStart.toISOString(),
        authorizedGuardianName: "Maya Parent",
        authorizedGuardianRelationship: "Mother",
      },
    });
    assert.equal(wrongOwnCenterCheckIn.status, 400);
    assert.equal(errCode(wrongOwnCenterCheckIn), "BOOKING_CENTER_MISMATCH");

    // Check-in with mismatched centerId belonging to OTHER provider (Centre B) -> 403 PROVIDER_RESOURCE_FORBIDDEN
    const wrongOtherCenterCheckIn = await callProvider({
      method: "POST",
      path: `/bookings/${satFutureBk.booking.id}/check-in`,
      headers: providerHeaders(provAFresh.csrfCookie),
      cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
      body: {
        centerId: centerBId,
        childId: childAId,
        actualTimestamp: bookingStart.toISOString(),
        authorizedGuardianName: "Maya Parent",
        authorizedGuardianRelationship: "Mother",
      },
    });
    assert.equal(wrongOtherCenterCheckIn.status, 403);
    assert.equal(errCode(wrongOtherCenterCheckIn), "PROVIDER_RESOURCE_FORBIDDEN");

    // Check-in with mismatched childId -> 400 BOOKING_CHILD_MISMATCH
    const wrongChildCheckIn = await callProvider({
      method: "POST",
      path: `/bookings/${satFutureBk.booking.id}/check-in`,
      headers: providerHeaders(provAFresh.csrfCookie),
      cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
      body: {
        centerId: centerAId,
        childId: childBId,
        actualTimestamp: bookingStart.toISOString(),
        authorizedGuardianName: "Maya Parent",
        authorizedGuardianRelationship: "Mother",
      },
    });
    assert.equal(wrongChildCheckIn.status, 400);
    assert.equal(errCode(wrongChildCheckIn), "BOOKING_CHILD_MISMATCH");

    // Zero attendance rows written for any rejected check-in!
    assert.equal(
      mem.tables.get(attendanceEvents)!.length,
      attendanceCountBefore,
      "Rejected check-ins must NEVER write attendance records"
    );

    // Valid check-in with matching centerId + childId + Idempotency-Key succeeds & replays cleanly
    const ciKey = `ci-match-${crypto.randomUUID()}`;
    const validCi = await callProvider({
      method: "POST",
      path: `/bookings/${satFutureBk.booking.id}/check-in`,
      headers: providerHeaders(provAFresh.csrfCookie, { "idempotency-key": ciKey }),
      cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
      body: {
        centerId: centerAId,
        childId: childAId,
        actualTimestamp: bookingStart.toISOString(),
        authorizedGuardianName: "Maya Parent",
        authorizedGuardianRelationship: "Mother",
      },
    });
    assert.equal(validCi.status, 200);
    const replayCi = await callProvider({
      method: "POST",
      path: `/bookings/${satFutureBk.booking.id}/check-in`,
      headers: providerHeaders(provAFresh.csrfCookie, { "idempotency-key": ciKey }),
      cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
      body: {
        centerId: centerAId,
        childId: childAId,
        actualTimestamp: bookingStart.toISOString(),
        authorizedGuardianName: "Maya Parent",
        authorizedGuardianRelationship: "Mother",
      },
    });
    assert.equal(replayCi.status, 200);

    // Check-out mismatch checks (same-provider wrong centre -> 400, wrong child -> 400, expired pickup -> 403)
    const wrongCenterCo = await callProvider({
      method: "POST",
      path: `/bookings/${satFutureBk.booking.id}/check-out`,
      headers: providerHeaders(provAFresh.csrfCookie),
      cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
      body: {
        centerId: centerA2Id,
        childId: childAId,
        actualTimestamp: bookingEnd.toISOString(),
        authorizedGuardianName: "Maya Parent",
        authorizedGuardianRelationship: "Mother",
        pickupVerificationMethod: "GOVERNMENT_ID",
        pickupVerified: true,
      },
    });
    assert.equal(wrongCenterCo.status, 400);
    assert.equal(errCode(wrongCenterCo), "BOOKING_CENTER_MISMATCH");

    const wrongChildCo = await callProvider({
      method: "POST",
      path: `/bookings/${satFutureBk.booking.id}/check-out`,
      headers: providerHeaders(provAFresh.csrfCookie),
      cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
      body: {
        centerId: centerAId,
        childId: childBId,
        actualTimestamp: bookingEnd.toISOString(),
        authorizedGuardianName: "Maya Parent",
        authorizedGuardianRelationship: "Mother",
        pickupVerificationMethod: "GOVERNMENT_ID",
        pickupVerified: true,
      },
    });
    assert.equal(wrongChildCo.status, 400);
    assert.equal(errCode(wrongChildCo), "BOOKING_CHILD_MISMATCH");

    // Expired pickup authorization blocked with 403
    const expiredPickupId = crypto.randomUUID();
    await mem.db.insert(authorizedPickups).values({
      id: expiredPickupId,
      childId: childAId,
      parentId: parentUserId,
      centerId: centerAId,
      pickupPersonName: "Expired Delegate",
      relationship: "Aunt",
      verificationMethod: "GOVERNMENT_ID",
      authorizationStatus: "ACTIVE",
      guardianConfirmedAt: new Date(Date.now() - 10 * 3600_000),
      effectiveFrom: new Date(Date.now() - 10 * 3600_000),
      expiresAt: new Date(Date.now() - 3600_000),
      createdBy: parentUserId,
    });
    const expiredCo = await callProvider({
      method: "POST",
      path: `/bookings/${satFutureBk.booking.id}/check-out`,
      headers: providerHeaders(provAFresh.csrfCookie),
      cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
      body: {
        centerId: centerAId,
        childId: childAId,
        actualTimestamp: bookingEnd.toISOString(),
        authorizedGuardianName: "Expired Delegate",
        authorizedGuardianRelationship: "Aunt",
        pickupVerificationMethod: "GOVERNMENT_ID",
        pickupVerified: true,
        authorizedPickupId: expiredPickupId,
      },
    });
    assert.equal(expiredCo.status, 403);

    // Valid checkout completes, then second checkout without same key returns 409 ALREADY_CHECKED_OUT
    const validCo = await callProvider({
      method: "POST",
      path: `/bookings/${satFutureBk.booking.id}/check-out`,
      headers: providerHeaders(provAFresh.csrfCookie),
      cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
      body: {
        centerId: centerAId,
        childId: childAId,
        actualTimestamp: bookingEnd.toISOString(),
        authorizedGuardianName: "Maya Parent",
        authorizedGuardianRelationship: "Mother",
        pickupVerificationMethod: "GOVERNMENT_ID",
        pickupVerified: true,
      },
    });
    assert.equal(validCo.status, 200);

    const duplicateCo = await callProvider({
      method: "POST",
      path: `/bookings/${satFutureBk.booking.id}/check-out`,
      headers: providerHeaders(provAFresh.csrfCookie),
      cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
      body: {
        centerId: centerAId,
        childId: childAId,
        actualTimestamp: bookingEnd.toISOString(),
        authorizedGuardianName: "Maya Parent",
        authorizedGuardianRelationship: "Mother",
        pickupVerificationMethod: "GOVERNMENT_ID",
        pickupVerified: true,
      },
    });
    assert.equal(duplicateCo.status, 409);

    // Runtime API query/payload validation matrix (Priority 6 — all must return HTTP 400!)
    const invalidApiCases: Array<{
      label: string;
      method: "GET" | "POST" | "PATCH";
      path: string;
      query?: Record<string, string | undefined>;
      body?: unknown;
    }> = [
      {
        label: "availability-preview unsupported careType",
        method: "GET",
        path: `/centers/${centerAId}/availability-preview`,
        query: {
          startTime: bookingStart.toISOString(),
          endTime: bookingEnd.toISOString(),
          careType: "WEEKLY",
          ageGroup: "Toddlers",
        },
      },
      {
        label: "availability-preview endTime <= startTime",
        method: "GET",
        path: `/centers/${centerAId}/availability-preview`,
        query: {
          startTime: bookingEnd.toISOString(),
          endTime: bookingStart.toISOString(),
          careType: "HOURLY",
          ageGroup: "Toddlers",
        },
      },
      {
        label: "availability-preview childrenCount = 0",
        method: "GET",
        path: `/centers/${centerAId}/availability-preview`,
        query: {
          startTime: bookingStart.toISOString(),
          endTime: bookingEnd.toISOString(),
          careType: "HOURLY",
          ageGroup: "Toddlers",
          childrenCount: "0",
        },
      },
      {
        label: "availability-preview fractional childrenCount = 1.5",
        method: "GET",
        path: `/centers/${centerAId}/availability-preview`,
        query: {
          startTime: bookingStart.toISOString(),
          endTime: bookingEnd.toISOString(),
          careType: "HOURLY",
          ageGroup: "Toddlers",
          childrenCount: "1.5",
        },
      },
      {
        label: "availability-preview missing ageGroup",
        method: "GET",
        path: `/centers/${centerAId}/availability-preview`,
        query: {
          startTime: bookingStart.toISOString(),
          endTime: bookingEnd.toISOString(),
          careType: "HOURLY",
        },
      },
      {
        label: "coverage endTime <= startTime",
        method: "GET",
        path: `/centers/${centerAId}/coverage`,
        query: {
          startTime: bookingEnd.toISOString(),
          endTime: bookingStart.toISOString(),
        },
      },
      {
        label: "dashboard partial windowStart without windowEnd",
        method: "GET",
        path: "/dashboard",
        query: { windowStart: bookingStart.toISOString() },
      },
      {
        label: "shifts invalid centerId UUID",
        method: "GET",
        path: "/shifts",
        query: { centerId: "not-a-uuid" },
      },
      {
        label: "shifts to <= from",
        method: "GET",
        path: "/shifts",
        query: {
          centerId: centerAId,
          from: bookingEnd.toISOString(),
          to: bookingStart.toISOString(),
        },
      },
      {
        label: "POST shifts end <= start",
        method: "POST",
        path: "/shifts",
        body: {
          caregiverId: caregiverAId,
          centerId: centerAId,
          shiftStart: shiftEndIso,
          shiftEnd: shiftStartIso,
          supportedAgeGroups: ["Toddlers"],
          maxConcurrentChildren: 2,
        },
      },
      {
        label: "bookings unsupported status filter",
        method: "GET",
        path: "/bookings",
        query: { status: "UNKNOWN_STATUS" },
      },
      {
        label: "bookings fractional limit",
        method: "GET",
        path: "/bookings",
        query: { limit: "2.5" },
      },
      {
        label: "bookings invalid boolean upcomingOnly",
        method: "GET",
        path: "/bookings",
        query: { upcomingOnly: "yes" },
      },
      {
        label: "notifications negative limit",
        method: "GET",
        path: "/notifications",
        query: { limit: "-5" },
      },
      {
        label: "non-UUID booking path segment",
        method: "GET",
        path: "/bookings/not-a-valid-uuid",
      },
    ];

    for (const ic of invalidApiCases) {
      const res = await callProvider({
        method: ic.method,
        path: ic.path,
        query: ic.query ?? {},
        headers: providerHeaders(provAFresh.csrfCookie),
        cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
        body: ic.body,
      });
      assert.equal(
        res.status,
        400,
        `Validation case "${ic.label}" must return HTTP 400, got ${res.status}: ${JSON.stringify(res.body)}`
      );
    }

    // =========================================================================
    // PA11: Explicit Availability Failure Diagnostics & Multi-Centre Isolation (Phase 4.2 Priority 1)
    // =========================================================================
    console.log("PA11. Explicit Availability Failure Diagnostics & Multi-Centre Degraded Isolation...");

    // 1. Verify healthy/unavailability outcomes carry explicit outcome + degraded: false
    assert.equal(a1Overview.futureAvailability.outcome, "UNAVAILABLE");
    assert.equal(a1Overview.futureAvailability.degraded, false);
    assert.equal(a1Overview.futureAvailability.diagnosticCode, null);
    assert.equal(a2Overview.futureAvailability.outcome, "UNAVAILABLE");
    assert.equal(a2Overview.futureAvailability.degraded, false);
    assert.equal(richDash.stats.availabilityDegraded, false);
    assert.equal(richDash.stats.degradedAvailabilityCenters, 0);

    // 2. Database query failure in getCenterCapacityOverview -> explicit ERROR, sanitized message (no DB leak!)
    setProviderDashboardAvailabilityHooksForTests({
      getCenterCapacityOverview: async () => {
        throw new Error(
          "FATAL: password authentication failed for postgresql://secret_user:topsecret@db.internal:5432/prod"
        );
      },
    });
    const dbFailDash = await getProviderDashboard(provADashSession, {
      now: tzRefNow,
      availabilityWindowStart: bookingStart,
      availabilityWindowEnd: bookingEnd,
    });
    assert.equal(dbFailDash.stats.availabilityDegraded, true);
    assert.equal(dbFailDash.stats.degradedAvailabilityCenters, 2);
    assert.equal(
      dbFailDash.pendingActions.some(
        (a) => a.type === "AVAILABILITY_CHECK_DEGRADED"
      ),
      true,
      "Degraded dashboard must surface an AVAILABILITY_CHECK_DEGRADED pending action"
    );
    for (const cOverview of dbFailDash.centersOverview) {
      assert.equal(cOverview.futureAvailability.status, "ERROR");
      assert.equal(cOverview.futureAvailability.outcome, "ERROR");
      assert.equal(cOverview.futureAvailability.degraded, true);
      assert.equal(
        cOverview.futureAvailability.diagnosticCode,
        "CAPACITY_OVERVIEW_FAILED"
      );
      assert.ok(cOverview.futureAvailability.diagnosticMessage);
      assert.equal(cOverview.futureAvailability.bookablePlaces, 0);
    }
    const serializedDbFail = JSON.stringify(dbFailDash);
    assert.equal(
      serializedDbFail.includes("secret_user") ||
        serializedDbFail.includes("topsecret") ||
        serializedDbFail.includes("db.internal"),
      false,
      "Raw database connection strings or credentials must NEVER leak into dashboard JSON"
    );

    // 3. Multi-centre partial failure: Centre A2 throws in checkCenterAvailability while Centre A1 succeeds
    // Use `now` 24h before `bookingStart` so Centre A1 (whose PA10 booking completed) is legitimately AVAILABLE!
    const validPreBookingNow = new Date(bookingStart.getTime() - 24 * 3600_000);
    setProviderDashboardAvailabilityHooksForTests({
      getCenterCapacityOverview,
      checkCenterAvailability: async (input) => {
        if (input.centerId === centerA2Id) {
          throw new Error("Unexpected internal availability query timeout");
        }
        return checkCenterAvailability(input);
      },
    });
    const partialFailDash = await getProviderDashboard(provADashSession, {
      now: validPreBookingNow,
      availabilityWindowStart: bookingStart,
      availabilityWindowEnd: bookingEnd,
    });
    assert.equal(partialFailDash.stats.availabilityDegraded, true);
    assert.equal(partialFailDash.stats.degradedAvailabilityCenters, 1);
    const pA1 = partialFailDash.centersOverview.find((c) => c.id === centerAId)!;
    const pA2 = partialFailDash.centersOverview.find((c) => c.id === centerA2Id)!;
    assert.equal(pA1.futureAvailability.degraded, false);
    assert.equal(pA1.futureAvailability.outcome, "AVAILABLE");
    assert.equal(pA1.futureAvailability.status, "AVAILABLE");
    assert.ok(pA1.futureAvailability.bookablePlaces >= 1);
    assert.equal(pA2.futureAvailability.degraded, true);
    assert.equal(pA2.futureAvailability.outcome, "ERROR");
    assert.equal(pA2.futureAvailability.status, "ERROR");
    assert.equal(
      pA2.futureAvailability.diagnosticCode,
      "AVAILABILITY_EVALUATION_FAILED"
    );

    // 4. Incomplete setup centre stays SETUP_INCOMPLETE (distinct from UNAVAILABLE and ERROR)
    const setupIncompleteCenterId = crypto.randomUUID();
    await mem.db.insert(centers).values({
      id: setupIncompleteCenterId,
      providerId: providerAId,
      name: "Sunrise Unconfigured Annex",
      slug: "sunrise-unconfigured-annex",
      address: "99 Annex Rd",
      city: "Bengaluru",
      state: "KA",
      postalCode: "560001",
      phone: "+91-9999999999",
      email: "annex@sunrisedaycare.test",
      ageGroupsSupported: [],
      operatingHours: {},
      timezone: null,
      approvedCapacity: 8,
      hourlyRate: "20.00",
      dailyRate: "120.00",
      verificationStatus: "APPROVED",
      listingStatus: "ACTIVE",
    });
    setProviderDashboardAvailabilityHooksForTests(null);
    const withSetupCenterDash = await getProviderDashboard(provADashSession, {
      now: tzRefNow,
      availabilityWindowStart: bookingStart,
      availabilityWindowEnd: bookingEnd,
    });
    const annexOverview = withSetupCenterDash.centersOverview.find(
      (c) => c.id === setupIncompleteCenterId
    )!;
    assert.equal(annexOverview.futureAvailability.status, "SETUP_INCOMPLETE");
    assert.equal(annexOverview.futureAvailability.outcome, "SETUP_INCOMPLETE");
    assert.equal(annexOverview.futureAvailability.degraded, false);
    assert.equal(annexOverview.futureAvailability.diagnosticCode, null);

    // 5. Authoritative transactional booking engine STILL rejects booking on staffing-shortage Centre A2
    // even if dashboard preview hooks previously returned degraded ERROR!
    await assert.rejects(
      () =>
        createBooking({
          parentId: parentUserId,
          childId: childAId,
          centerId: centerA2Id,
          careType: "HOURLY",
          startTime: bookingStart,
          endTime: bookingEnd,
          admin: toScopedProviderActor(provADashSession),
          actingProviderId: providerAId,
        }),
      (err: unknown) =>
        (err as { statusCode?: number }).statusCode === 409 ||
        (err as { statusCode?: number }).statusCode === 400
    );

    // Remove temporary annex centre so later assertions stay clean
    const centerRowsRef = mem.tables.get(centers)!;
    const annexIdx = centerRowsRef.findIndex((c) => c.id === setupIncompleteCenterId);
    if (annexIdx >= 0) centerRowsRef.splice(annexIdx, 1);

    // =========================================================================
    // PA12: Provider OTP Delivery & Audit Persistence Fault Isolation (Phase 4.2 Priority 2)
    // =========================================================================
    console.log("PA12. Provider OTP Delivery & Audit Persistence Fault Isolation...");
    resetAllRateLimitsForTests();
    for (const c of mem.tables.get(providerOtpChallenges)!) {
      if (c.userId === providerAUserId) c.invalidatedAt = new Date();
    }

    // 1. Audit write fails AFTER successful SMTP delivery -> MUST still succeed, send exactly 1 email, NOT invalidate OTP
    let deliveredAfterAuditFailCount = 0;
    let deliveredAfterAuditFailCode = "";
    const loggedErrorLines: string[] = [];
    const origConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      loggedErrorLines.push(args.map((a) => String(a)).join(" "));
    };
    try {
      setProviderOtpMailInterceptorForTests(async (payload) => {
        deliveredAfterAuditFailCount++;
        deliveredAfterAuditFailCode = payload.otpCode;
      });
      setProviderAuthAuditHookForTests(async () => {
        throw new Error("Simulated audit_logs write outage");
      });

      const issuedDuringAuditOutage = await issueProviderOtpChallenge({
        email: "alice@sunrisedaycare.test",
        ipAddress: "10.10.0.88",
      });
      assert.equal(issuedDuringAuditOutage.email, "alice@sunrisedaycare.test");
      assert.equal(
        deliveredAfterAuditFailCount,
        1,
        "Successful SMTP delivery followed by audit failure must send strictly 1 email"
      );
      assert.match(deliveredAfterAuditFailCode, /^\d{6}$/);

      // Challenge must still be active and verifiable even while login audit also fails!
      const verifiedDuringAuditOutage = await verifyProviderOtpAndCreateSession({
        email: "alice@sunrisedaycare.test",
        otp: deliveredAfterAuditFailCode,
        ipAddress: "10.10.0.88",
      });
      assert.equal(verifiedDuringAuditOutage.provider.providerId, providerAId);
      assert.ok(verifiedDuringAuditOutage.sessionToken.length >= 32);

      // Replay of same OTP MUST still fail
      await assert.rejects(
        () =>
          verifyProviderOtpAndCreateSession({
            email: "alice@sunrisedaycare.test",
            otp: deliveredAfterAuditFailCode,
          }),
        (err: unknown) =>
          (err as { code?: string }).code === "OTP_NOT_FOUND" ||
          (err as { code?: string }).code === "OTP_ALREADY_CONSUMED"
      );

      // 2. Audit write fails AFTER SMTP delivery failure -> MUST still invalidate challenge & throw original SMTP error
      setProviderOtpMailInterceptorForTests(async () => {
        throw new Error("SMTP_DOWN_421_TEST");
      });
      await assert.rejects(
        () =>
          issueProviderOtpChallenge({
            email: "alice@sunrisedaycare.test",
            ipAddress: "10.10.0.88",
          }),
        /SMTP_DOWN_421_TEST/
      );
      const activeAfterDualFail = mem.tables
        .get(providerOtpChallenges)!
        .filter(
          (c) =>
            c.userId === providerAUserId &&
            !c.consumedAt &&
            !c.invalidatedAt
        );
      assert.equal(
        activeAfterDualFail.length,
        0,
        "Challenge must be invalidated when SMTP fails even if audit write also fails"
      );

      // 3. Subsequent valid OTP request succeeds immediately (no cooldown lock from failed SMTP)
      let recoveryOtpCode = "";
      setProviderOtpMailInterceptorForTests(async (payload) => {
        recoveryOtpCode = payload.otpCode;
      });
      const recoveredIssue = await issueProviderOtpChallenge({
        email: "alice@sunrisedaycare.test",
        ipAddress: "10.10.0.88",
      });
      assert.equal(recoveredIssue.email, "alice@sunrisedaycare.test");

      // 4. Failed OTP attempt lockout commits durably even while audit write throws!
      const wrongCode = recoveryOtpCode === "123456" ? "654321" : "123456";
      for (let i = 1; i <= 4; i++) {
        await assert.rejects(
          () =>
            verifyProviderOtpAndCreateSession({
              email: "alice@sunrisedaycare.test",
              otp: wrongCode,
            }),
          (err: unknown) => (err as { code?: string }).code === "INVALID_OTP"
        );
      }
      await assert.rejects(
        () =>
          verifyProviderOtpAndCreateSession({
            email: "alice@sunrisedaycare.test",
            otp: wrongCode,
          }),
        (err: unknown) =>
          (err as { code?: string }).code === "OTP_MAX_ATTEMPTS_EXCEEDED"
      );

      // 5. Verify zero plaintext OTP codes ever appeared in server error logs!
      const combinedLogs = loggedErrorLines.join("\n");
      assert.equal(
        combinedLogs.includes(deliveredAfterAuditFailCode) ||
          combinedLogs.includes(recoveryOtpCode),
        false,
        "Plaintext OTP codes must NEVER be logged during audit or SMTP failures"
      );
    } finally {
      console.error = origConsoleError;
      setProviderAuthAuditHookForTests(null);
      setProviderOtpMailInterceptorForTests(async (payload) => {
        capturedOtps.set(payload.toEmail, payload.otpCode);
      });
    }

    // =========================================================================
    // PA13: Cross-Provider Document Isolation, Admin Endpoint Denial & Proxy IP Extraction (Priorities 3 & 6)
    // =========================================================================
    console.log("PA13. Cross-Provider Document Isolation, Admin Portal Denial & Proxy IP Safety...");
    const docBId = crypto.randomUUID();
    await mem.db.insert(verificationDocuments).values({
      id: docBId,
      providerId: providerBId,
      documentCategory: "PROVIDER_LICENSE",
      documentType: "STATE_LICENSE",
      documentTitle: "Provider B Private License",
      originalFileName: "provider-b-secret-license.pdf",
      mimeType: "application/pdf",
      fileSizeBytes: 2048,
      checksumSha256: "a".repeat(64),
      storageReference: "s3-private://verification-documents/2026/12/provider-b-secret.pdf",
      status: "APPROVED",
      malwareScanStatus: "CLEAN",
    });

    // Provider A's profile must NOT leak Provider B's verification documents
    const profARes = await callProvider({
      method: "GET",
      path: "/profile",
      headers: { host: "localhost:3000" },
      cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
    });
    assert.equal(profARes.status, 200);
    const profADocs = (
      profARes.body.data as { documents: Array<{ id: string }> }
    ).documents;
    assert.equal(
      profADocs.some((d) => d.id === docBId),
      false,
      "Provider A profile must never include Provider B verification documents"
    );

    // Provider A session cookies MUST be rejected by Admin Portal endpoints (including verification documents)
    const adminDocsAttempt = await dispatchAdminApiRequest({
      method: "GET",
      segments: ["verification-documents", docBId],
      query: {},
      body: undefined,
      headers: { host: "localhost:3000" },
      cookies: {
        [PROVIDER_SESSION_COOKIE_NAME]: provAFresh.sessionCookie,
        [ADMIN_SESSION_COOKIE_NAME]: provAFresh.sessionCookie,
      },
      ipAddress: "10.10.0.91",
      userAgent: "ProviderCrossPortalTest",
    });
    assert.equal(
      adminDocsAttempt.status,
      401,
      "Provider session token must never authenticate against Admin document routes"
    );

    // Proxy client IP handling: untrusted x-forwarded-for ignored by default; Vercel header trusted when VERCEL=1
    const origVercel = process.env.VERCEL;
    const origTrustProxy = process.env.TRUST_PROXY;
    try {
      delete process.env.VERCEL;
      process.env.TRUST_PROXY = "false";
      assert.equal(
        extractTrustedClientIp(
          { "x-forwarded-for": "203.0.113.55, 198.51.100.1" },
          "10.0.0.1"
        ),
        "10.0.0.1",
        "Untrusted X-Forwarded-For must be ignored when TRUST_PROXY=false"
      );
      process.env.VERCEL = "1";
      assert.equal(
        extractTrustedClientIp(
          { "x-vercel-forwarded-for": "198.51.100.42" },
          "10.0.0.1"
        ),
        "198.51.100.42",
        "Vercel x-vercel-forwarded-for must be honored when VERCEL=1"
      );
    } finally {
      if (origVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = origVercel;
      if (origTrustProxy === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = origTrustProxy;
    }

    // =========================================================================
    // PA14: Provider Availability API Contract Consistency (Phase 4.3 Priority 1)
    // =========================================================================
    console.log("PA14. Provider Availability API Contract Consistency...");
    const previewStart = new Date(bookingStart.getTime() + 7 * 24 * 3600_000);
    const previewEnd = new Date(previewStart.getTime() + 2 * 3600_000);

    // 1. Valid response contract on Centre A1
    const availResA1 = await callProvider({
      method: "GET",
      path: `/centers/${centerAId}/availability-preview`,
      query: {
        startTime: previewStart.toISOString(),
        endTime: previewEnd.toISOString(),
        careType: "HOURLY",
        ageGroup: "Toddlers",
        childrenCount: "1",
      },
      headers: { host: "localhost:3000" },
      cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
    });
    assert.equal(
      availResA1.status,
      200,
      `Expected 200 availability preview, got ${availResA1.status}: ${JSON.stringify(availResA1.body)}`
    );
    const previewDataA1 = availResA1.body.data as ProviderAvailabilityPreviewResult;
    assert.equal(previewDataA1.centerId, centerAId);
    assert.equal(typeof previewDataA1.centerCapacity.approvedCapacity, "number");
    assert.equal(typeof previewDataA1.centerCapacity.effectiveCapacity, "number");
    assert.equal(typeof previewDataA1.centerCapacity.peakAllocated, "number");
    assert.equal(typeof previewDataA1.centerCapacity.remainingCapacity, "number");
    assert.equal(typeof previewDataA1.ageGroupCapacity.peakAllocated, "number");
    assert.equal(typeof previewDataA1.ageGroupCapacity.remainingCapacity, "number");
    assert.ok(
      previewDataA1.ageGroupCapacity.maxCapacity === null ||
        typeof previewDataA1.ageGroupCapacity.maxCapacity === "number"
    );
    assert.equal(typeof previewDataA1.staffingCoverage.sufficient, "boolean");
    assert.equal(
      typeof previewDataA1.staffingCoverage.eligibleCaregiversOnDuty,
      "number"
    );
    assert.equal(
      typeof previewDataA1.staffingCoverage.requiredCaregivers,
      "number"
    );
    assert.equal(
      typeof previewDataA1.staffingCoverage.remainingSupervisionSlots,
      "number"
    );
    assert.equal(previewDataA1.transactionalRevalidationRequired, true);
    assert.ok(Array.isArray(previewDataA1.unavailabilityReasons));
    assert.ok(Array.isArray(previewDataA1.configurationWarnings));
    // Verify legacy mismatched client field names are absent
    assert.equal(
      (previewDataA1.centerCapacity as Record<string, unknown>).allocatedCapacity,
      undefined
    );
    assert.equal(
      (previewDataA1.ageGroupCapacity as Record<string, unknown>).maxChildren,
      undefined
    );
    assert.equal(
      (previewDataA1.staffingCoverage as Record<string, unknown>).requiredStaff,
      undefined
    );
    assert.equal(
      (previewDataA1.staffingCoverage as Record<string, unknown>)
        .availableVerifiedStaff,
      undefined
    );

    // 2. Staffing shortage contract on Centre A2 (0 shifts)
    const availResA2 = await callProvider({
      method: "GET",
      path: `/centers/${centerA2Id}/availability-preview`,
      query: {
        startTime: previewStart.toISOString(),
        endTime: previewEnd.toISOString(),
        careType: "HOURLY",
        ageGroup: "Toddlers",
      },
      headers: { host: "localhost:3000" },
      cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
    });
    assert.equal(availResA2.status, 200);
    const previewDataA2 = availResA2.body.data as ProviderAvailabilityPreviewResult;
    assert.equal(previewDataA2.available, false);
    assert.equal(previewDataA2.staffingCoverage.sufficient, false);
    assert.equal(previewDataA2.staffingCoverage.eligibleCaregiversOnDuty, 0);
    assert.ok(previewDataA2.staffingCoverage.requiredCaregivers >= 1);

    // 3. Unknown ageGroup -> ageGroupCapacity.maxCapacity === null, available === false
    const availUnknownAge = await callProvider({
      method: "GET",
      path: `/centers/${centerAId}/availability-preview`,
      query: {
        startTime: previewStart.toISOString(),
        endTime: previewEnd.toISOString(),
        careType: "HOURLY",
        ageGroup: "NonExistentBand",
      },
      headers: { host: "localhost:3000" },
      cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
    });
    assert.equal(availUnknownAge.status, 200);
    const previewUnknown = availUnknownAge.body
      .data as ProviderAvailabilityPreviewResult;
    assert.equal(previewUnknown.available, false);
    assert.equal(previewUnknown.ageGroupCapacity.maxCapacity, null);
    assert.ok(previewUnknown.unavailabilityReasons.length > 0);

    // =========================================================================
    // PA15: SQL Booking Search & Pagination Before LIMIT/OFFSET (Phase 4.3 Priority 2)
    // =========================================================================
    console.log("PA15. SQL-Level Booking Search, Date Filters & Deterministic Pagination...");
    const deepOldStart = new Date("2020-01-15T09:00:00Z");
    const deepOldEnd = new Date("2020-01-15T11:00:00Z");
    const deepNeedleId = crypto.randomUUID();
    const otherProvNeedleId = crypto.randomUUID();
    await mem.db.insert(bookings).values([
      {
        id: deepNeedleId,
        bookingReference: "LS-NEEDLE-P43-DEEP",
        parentId: parentUserId,
        childId: childAId,
        centerId: centerAId,
        providerId: providerAId,
        careType: "HOURLY",
        ageGroup: "Toddlers",
        status: "COMPLETED",
        paymentStatus: "PAID",
        startTime: deepOldStart,
        endTime: deepOldEnd,
        totalAmount: "45.00",
        currency: "USD",
        notes: "Special peanut-free meal needle",
      },
      {
        id: otherProvNeedleId,
        bookingReference: "LS-NEEDLE-P43-OTHER",
        parentId: parentUserId,
        childId: childBId,
        centerId: centerBId,
        providerId: providerBId,
        careType: "HOURLY",
        ageGroup: "Toddlers",
        status: "COMPLETED",
        paymentStatus: "PAID",
        startTime: deepOldStart,
        endTime: deepOldEnd,
        totalAmount: "45.00",
        currency: "USD",
      },
    ]);

    // Deep match beyond row 120 MUST be found even when limit=5!
    const deepSearchRes = await callProvider({
      method: "GET",
      path: "/bookings",
      query: { search: "NEEDLE-P43", limit: "5", page: "1" },
      headers: { host: "localhost:3000" },
      cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
    });
    assert.equal(deepSearchRes.status, 200);
    const deepSearchItems = deepSearchRes.body.data as Array<{
      id: string;
      bookingReference: string;
    }>;
    const deepSearchMeta = deepSearchRes.body
      .meta as ProviderBookingsPaginationMeta;
    assert.equal(
      deepSearchItems.length,
      1,
      "SQL search must find Provider A's match beyond page 1 and exclude Provider B's match"
    );
    assert.equal(deepSearchItems[0]!.id, deepNeedleId);
    assert.equal(deepSearchMeta.total, 1);
    assert.equal(deepSearchMeta.page, 1);
    assert.equal(deepSearchMeta.hasMore, false);

    // No matches returns empty array + total: 0
    const emptySearchRes = await callProvider({
      method: "GET",
      path: "/bookings",
      query: { search: "ZZZ-NO-MATCH-9999", limit: "10" },
      headers: { host: "localhost:3000" },
      cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
    });
    assert.equal(emptySearchRes.status, 200);
    assert.equal((emptySearchRes.body.data as unknown[]).length, 0);
    assert.equal(
      (emptySearchRes.body.meta as ProviderBookingsPaginationMeta).total,
      0
    );

    // Date filter + status + centre filter combined
    const combinedFilterRes = await callProvider({
      method: "GET",
      path: "/bookings",
      query: {
        centerId: centerAId,
        status: "COMPLETED",
        from: "2020-01-01T00:00:00Z",
        to: "2020-02-01T00:00:00Z",
        search: "peanut-free",
        limit: "10",
      },
      headers: { host: "localhost:3000" },
      cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
    });
    assert.equal(combinedFilterRes.status, 200);
    assert.equal(
      (combinedFilterRes.body.data as Array<{ id: string }>).length,
      1
    );
    assert.equal(
      (combinedFilterRes.body.data as Array<{ id: string }>)[0]!.id,
      deepNeedleId
    );

    // Stable multi-page pagination ordering (disjoint pages, non-increasing startTime)
    const pg1 = await listProviderBookingsPaginated(provADashSession, {
      limit: 10,
      page: 1,
    });
    const pg2 = await listProviderBookingsPaginated(provADashSession, {
      limit: 10,
      page: 2,
    });
    assert.equal(pg1.items.length, 10);
    assert.equal(pg2.items.length, 10);
    assert.ok(pg1.pagination.total >= 120);
    assert.equal(pg1.pagination.total, pg2.pagination.total);
    const pg1Ids = new Set(pg1.items.map((b) => b.id));
    for (const b of pg2.items) {
      assert.equal(
        pg1Ids.has(b.id),
        false,
        "Page 2 must not overlap with Page 1"
      );
    }
    const lastPg1Ms = new Date(pg1.items[pg1.items.length - 1]!.startTime).getTime();
    const firstPg2Ms = new Date(pg2.items[0]!.startTime).getTime();
    assert.ok(
      lastPg1Ms >= firstPg2Ms,
      "Deterministic descending startTime ordering must hold across pages"
    );

    // Invalid pagination & date filters rejected with 400
    for (const badQuery of [
      { limit: "0" },
      { limit: "101" },
      { page: "0" },
      { page: "1", offset: "10" },
      { from: "2027-06-10T00:00:00Z", to: "2027-06-09T00:00:00Z" },
    ]) {
      const badRes = await callProvider({
        method: "GET",
        path: "/bookings",
        query: badQuery,
        headers: { host: "localhost:3000" },
        cookies: providerCookies(provAFresh.sessionCookie, provAFresh.csrfCookie),
      });
      assert.equal(
        badRes.status,
        400,
        `Invalid bookings query ${JSON.stringify(badQuery)} must return 400`
      );
    }

    // =========================================================================
    // PA16: Authorized Pickup UX Safety & Retry State Machine (Phase 4.3 Priority 3)
    // =========================================================================
    console.log("PA16. Authorized Pickup UX Safety States & Retry Verification...");
    const samplePickups = [
      {
        id: "del-active",
        pickupPersonName: "Elena Grandmother",
        relationship: "Grandmother",
        verificationMethod: "GOVERNMENT_ID",
        authorizationStatus: "ACTIVE",
        effectiveStatus: "ACTIVE",
        hasGuardianPin: false,
        maskedContactPhone: "***-1111",
      },
      {
        id: "del-pending",
        pickupPersonName: "Unverified Uncle",
        relationship: "Uncle",
        verificationMethod: "GOVERNMENT_ID",
        authorizationStatus: "PENDING_GUARDIAN",
        effectiveStatus: "PENDING_GUARDIAN",
        hasGuardianPin: false,
        maskedContactPhone: null,
      },
      {
        id: "del-revoked",
        pickupPersonName: "Revoked Aunt",
        relationship: "Aunt",
        verificationMethod: "GOVERNMENT_ID",
        authorizationStatus: "REVOKED",
        effectiveStatus: "REVOKED",
        hasGuardianPin: false,
        maskedContactPhone: null,
      },
      {
        id: "del-expired",
        pickupPersonName: "Expired Neighbor",
        relationship: "Neighbor",
        verificationMethod: "GOVERNMENT_ID",
        authorizationStatus: "ACTIVE",
        effectiveStatus: "EXPIRED",
        hasGuardianPin: false,
        maskedContactPhone: null,
      },
    ];
    assert.equal(classifyPickupDelegateState(samplePickups[0]!).state, "VERIFIED");
    assert.equal(classifyPickupDelegateState(samplePickups[1]!).state, "UNVERIFIED");
    assert.equal(classifyPickupDelegateState(samplePickups[2]!).state, "REVOKED");
    assert.equal(classifyPickupDelegateState(samplePickups[3]!).state, "EXPIRED");

    // Loading state blocks checkout submission
    assert.equal(
      evaluateCheckoutSubmissionState({
        pickupLookupState: "loading",
        pickupLoadError: null,
        pickupMethod: "GOVERNMENT_ID",
        selectedPickupId: "",
        authorizedPickups: [],
        guardianName: "Maya Parent",
        guardianRelationship: "Parent",
        registeredParentName: "Maya Parent",
        guardianPin: "",
      }).canSubmit,
      false
    );

    // Lookup error blocks delegate-dependent methods & non-parent release
    const errDelegateState = evaluateCheckoutSubmissionState({
      pickupLookupState: "error",
      pickupLoadError: "Network timeout",
      pickupMethod: "AUTHORIZED_PICKUP_LIST",
      selectedPickupId: "",
      authorizedPickups: [],
      guardianName: "Elena Grandmother",
      guardianRelationship: "Grandmother",
      registeredParentName: "Maya Parent",
      guardianPin: "",
    });
    assert.equal(errDelegateState.canSubmit, false);
    assert.equal(errDelegateState.delegateBlocked, true);
    assert.ok(errDelegateState.blockingMessage);

    // Lookup error STILL preserves direct registered-parent GOVERNMENT_ID path
    const errParentState = evaluateCheckoutSubmissionState({
      pickupLookupState: "error",
      pickupLoadError: "Network timeout",
      pickupMethod: "GOVERNMENT_ID",
      selectedPickupId: "",
      authorizedPickups: [],
      guardianName: "Maya Parent",
      guardianRelationship: "Parent",
      registeredParentName: "Maya Parent",
      guardianPin: "",
    });
    assert.equal(errParentState.canSubmit, true);
    assert.equal(errParentState.parentFallbackOnly, true);

    // Retry succeeds -> ACTIVE delegate allowed, REVOKED/EXPIRED/PENDING blocked
    assert.equal(
      evaluateCheckoutSubmissionState({
        pickupLookupState: "loaded",
        pickupLoadError: null,
        pickupMethod: "AUTHORIZED_PICKUP_LIST",
        selectedPickupId: "del-active",
        authorizedPickups: samplePickups,
        guardianName: "Elena Grandmother",
        guardianRelationship: "Grandmother",
        registeredParentName: "Maya Parent",
        guardianPin: "",
      }).canSubmit,
      true
    );
    for (const blockedId of ["del-pending", "del-revoked", "del-expired"]) {
      assert.equal(
        evaluateCheckoutSubmissionState({
          pickupLookupState: "loaded",
          pickupLoadError: null,
          pickupMethod: "AUTHORIZED_PICKUP_LIST",
          selectedPickupId: blockedId,
          authorizedPickups: samplePickups,
          guardianName: "Delegate",
          guardianRelationship: "Relative",
          registeredParentName: "Maya Parent",
          guardianPin: "",
        }).canSubmit,
        false,
        `Delegate ${blockedId} must be blocked from checkout submission`
      );
    }

    // =========================================================================
    // PA17: Durable Security Audit Outbox, Deduplication & Sanitization (Phase 4.3 / 4.3.1)
    // =========================================================================
    console.log("PA17. Durable PostgreSQL Security Audit Outbox, Deduplication & Sanitization...");
    resetPendingSecurityAuditsForTests();
    // Clear any prior outbox or legacy queue rows from PA12 before testing clean retry lifecycle
    const outboxTbl = mem.tables.get(securityAuditOutbox)!;
    outboxTbl.length = 0;
    const settingsTbl = mem.tables.get(platformSettings)!;
    for (let i = settingsTbl.length - 1; i >= 0; i--) {
      if (settingsTbl[i]!.settingKey === PENDING_SECURITY_AUDIT_QUEUE_KEY) {
        settingsTbl.splice(i, 1);
      }
    }

    const testDedupeKey = `p43-audit-retry-${crypto.randomUUID()}`;
    const queuedRes = await recordSecurityCriticalAuditWithRetry({
      input: {
        adminUserId: providerAUserId,
        adminEmail: "alice@sunrisedaycare.test",
        action: "PROVIDER_LOGOUT",
        entityType: "PROVIDER_AUTH",
        entityId: providerAId,
        summary: "Durable audit retry test for provider logout",
        outcome: "SUCCESS",
        newState: {
          actorType: "PROVIDER",
          actorRole: "PROVIDER",
          providerId: providerAId,
          otpCode: "999999", // MUST be stripped by sanitizer before queueing!
          nestedArray: [{ smtp_pass: "SYNTH_SMTP_PASS_PA17", safeFlag: true }],
        },
      },
      contextLabel: "p43_retry_test",
      dedupeKey: testDedupeKey,
      logger: async () => {
        throw new Error("Transient audit DB lock timeout");
      },
    });
    assert.equal(queuedRes.delivered, false);
    assert.equal(queuedRes.queuedForRetry, true);
    assert.equal(queuedRes.queueBackend, "database");
    assert.equal(queuedRes.durable, true);
    assert.equal(await getPendingSecurityAuditCount(), 1);

    // Ensure event is queued in dedicated `security_audit_outbox` (NEVER `platform_settings`)
    assert.equal(
      settingsTbl.some((s) => s.settingKey === PENDING_SECURITY_AUDIT_QUEUE_KEY),
      false,
      "New pending security audit events must use security_audit_outbox, not platform_settings"
    );
    const persistedOutboxRow = outboxTbl.find(
      (r) => r.dedupeKey === testDedupeKey
    );
    assert.ok(persistedOutboxRow);
    assert.equal(persistedOutboxRow.status, "PENDING");
    assert.equal(
      JSON.stringify(persistedOutboxRow.safePayload).includes("999999"),
      false,
      "Queued outbox entries must NEVER persist plaintext OTPs or secrets"
    );
    assert.equal(
      JSON.stringify(persistedOutboxRow.safePayload).includes("SYNTH_SMTP_PASS_PA17"),
      false,
      "Nested array secrets must be stripped before outbox persistence"
    );

    // Flush recovers queued audit into admin_audit_logs atomically and marks outbox DELIVERED
    const flush1 = await flushPendingSecurityAudits();
    assert.equal(flush1.delivered, 1);
    assert.equal(flush1.remainingPending, 0);
    assert.equal(persistedOutboxRow.status, "DELIVERED");
    const deliveredRows = mem.tables
      .get(adminAuditLogs)!
      .filter((r) => r.eventDedupeKey === testDedupeKey);
    assert.equal(deliveredRows.length, 1);

    // Duplicate enqueue of same dedupeKey is blocked cleanly at outbox uniqueness boundary
    const dupEnqueue = await enqueueSecurityAuditOutbox({
      input: {
        adminUserId: providerAUserId,
        adminEmail: "alice@sunrisedaycare.test",
        action: "PROVIDER_LOGOUT",
        entityType: "PROVIDER_AUTH",
        entityId: providerAId,
        summary: "Duplicate enqueue attempt",
        outcome: "SUCCESS",
        newState: { providerId: providerAId },
      },
      contextLabel: "p43_dedupe_test",
      dedupeKey: testDedupeKey,
    });
    assert.equal(dupEnqueue.duplicate, true);
    assert.equal(dupEnqueue.enqueued, false);

    // Even if a distinct outbox row references an already-persisted admin_audit_logs eventDedupeKey,
    // flush detects the duplicate cleanly without creating a 2nd audit row!
    const prePersistedKey = `p43-prepersisted-${crypto.randomUUID()}`;
    await recordSecurityCriticalAuditWithRetry({
      input: {
        adminUserId: providerAUserId,
        adminEmail: "alice@sunrisedaycare.test",
        action: "PROVIDER_LOGOUT",
        entityType: "PROVIDER_AUTH",
        entityId: providerAId,
        summary: "Direct persisted event before outbox replay",
        outcome: "SUCCESS",
        newState: { providerId: providerAId },
      },
      contextLabel: "p43_direct_first",
      dedupeKey: prePersistedKey,
    });
    await enqueueSecurityAuditOutbox({
      input: {
        adminUserId: providerAUserId,
        adminEmail: "alice@sunrisedaycare.test",
        action: "PROVIDER_LOGOUT",
        entityType: "PROVIDER_AUTH",
        entityId: providerAId,
        summary: "Outbox replay for already-persisted audit event",
        outcome: "SUCCESS",
        newState: { providerId: providerAId },
      },
      contextLabel: "p43_replay_test",
      dedupeKey: prePersistedKey,
    });
    const flushDup = await flushPendingSecurityAudits();
    assert.equal(flushDup.skippedDuplicates, 1);
    assert.equal(flushDup.delivered, 0);
    assert.equal(flushDup.remainingPending, 0);
    assert.equal(
      mem.tables.get(adminAuditLogs)!.filter((r) => r.eventDedupeKey === prePersistedKey).length,
      1
    );

    // Legacy reconciliation migrates any residual legacy JSON queue entries idempotently
    const legacyKey = `p43-legacy-${crypto.randomUUID()}`;
    settingsTbl.push({
      id: crypto.randomUUID(),
      settingKey: PENDING_SECURITY_AUDIT_QUEUE_KEY,
      settingValue: {
        entries: [
          {
            dedupeKey: legacyKey,
            contextLabel: "legacy_test",
            attempts: 1,
            maxAttempts: 5,
            input: {
              adminUserId: providerAUserId,
              adminEmail: "alice@sunrisedaycare.test",
              action: "PROVIDER_LOGOUT",
              entityType: "PROVIDER_AUTH",
              entityId: providerAId,
              summary: "Legacy JSON queue entry",
              outcome: "SUCCESS",
              newState: { providerId: providerAId, database_url: "postgresql://u:p@host/db" },
            },
          },
        ],
      },
      category: "SECURITY",
      description: "Synthetic legacy queue row",
      updatedAt: new Date(),
    });
    const rec1 = await reconcileLegacySecurityAuditQueue();
    assert.equal(rec1.reconciled, 1);
    assert.equal(rec1.remainingLegacy, 0);
    const rec2 = await reconcileLegacySecurityAuditQueue();
    assert.equal(rec2.reconciled, 0);
    const flushLegacy = await flushPendingSecurityAudits();
    assert.equal(flushLegacy.delivered, 1);
    const outboxMetrics = await getSecurityAuditOutboxMetrics();
    assert.ok(outboxMetrics.deliveredCount >= 3);
    assert.equal(outboxMetrics.pendingCount, 0);

    // Session revocation audit event works cleanly
    await revokeProviderSession({
      rawSessionToken: provAFresh.sessionCookie,
      reason: "PA17_AUDIT_CHECK",
    });
    const logoutAuditExists = mem.tables
      .get(adminAuditLogs)!
      .some((r) => r.action === "PROVIDER_LOGOUT");
    assert.equal(logoutAuditExists, true);

    // Re-login Provider A for PA18 API check
    resetAllRateLimitsForTests();
    for (const c of mem.tables.get(providerOtpChallenges)!) {
      if (c.userId === providerAUserId) c.invalidatedAt = new Date();
    }
    const provA18 = await loginApprovedProvider(
      "alice@sunrisedaycare.test",
      capturedOtps,
      "10.10.0.95"
    );

    // =========================================================================
    // PA18: Provider Settings Strict Validation (Phase 4.3 Priority 5)
    // =========================================================================
    console.log("PA18. Provider Settings Explicit Validation (Zero Silent Default Overwrites)...");
    // Valid 0-minute cutoffs preserved as 0 (never silently replaced with 120!)
    const validZeroForm = validateProviderSettingsForm({
      currency: "usd",
      hourlyRate: "25.50",
      fullDayRate: "150",
      overnightRate: "210.00",
      holdDurationMinutes: "15",
      cancellationCutoffMinutes: "0",
      modificationCutoffMinutes: "0",
      staffingAssignmentMode: "ROSTER_RATIO_WITH_OPTIONAL_NAMED",
    });
    assert.equal(validZeroForm.ok, true);
    if (validZeroForm.ok) {
      assert.equal(validZeroForm.payload.currency, "USD");
      assert.equal(validZeroForm.payload.cancellationCutoffMinutes, 0);
      assert.equal(validZeroForm.payload.modificationCutoffMinutes, 0);
    }

    // Invalid cutoffs, empty values, negative/fractional/out-of-range values MUST fail with fieldErrors
    const invalidSettings = validateProviderSettingsForm({
      currency: "US",
      hourlyRate: "-5",
      fullDayRate: "12.345",
      overnightRate: "abc",
      holdDurationMinutes: "0",
      cancellationCutoffMinutes: "-15",
      modificationCutoffMinutes: "999999",
      staffingAssignmentMode: "UNSUPPORTED_MODE",
    });
    assert.equal(invalidSettings.ok, false);
    if (!invalidSettings.ok) {
      assert.ok(invalidSettings.fieldErrors.currency);
      assert.ok(invalidSettings.fieldErrors.hourlyRate);
      assert.ok(invalidSettings.fieldErrors.fullDayRate);
      assert.ok(invalidSettings.fieldErrors.overnightRate);
      assert.ok(invalidSettings.fieldErrors.holdDurationMinutes);
      assert.ok(invalidSettings.fieldErrors.cancellationCutoffMinutes);
      assert.ok(invalidSettings.fieldErrors.modificationCutoffMinutes);
      assert.ok(invalidSettings.fieldErrors.staffingAssignmentMode);
    }

    // Fractional & empty cutoffs MUST be rejected, never silently replaced with 120
    const emptyAndFractional = validateProviderSettingsForm({
      currency: "USD",
      hourlyRate: "25.00",
      fullDayRate: "150.00",
      overnightRate: "210.00",
      holdDurationMinutes: "15.5",
      cancellationCutoffMinutes: "",
      modificationCutoffMinutes: "30.2",
      staffingAssignmentMode: "NAMED_SHIFT_REQUIRED",
    });
    assert.equal(emptyAndFractional.ok, false);
    if (!emptyAndFractional.ok) {
      assert.ok(emptyAndFractional.fieldErrors.holdDurationMinutes);
      assert.ok(emptyAndFractional.fieldErrors.cancellationCutoffMinutes);
      assert.ok(emptyAndFractional.fieldErrors.modificationCutoffMinutes);
    }

    // Backend PUT /centers/:id/booking-policy rejects invalid ranges with 400
    const badPolicyApiRes = await callProvider({
      method: "PUT",
      path: `/centers/${centerAId}/booking-policy`,
      headers: providerHeaders(provA18.csrfCookie),
      cookies: providerCookies(provA18.sessionCookie, provA18.csrfCookie),
      body: {
        currency: "USD",
        hourlyRate: "25.00",
        fullDayRate: "150.00",
        overnightRate: "210.00",
        holdDurationMinutes: 500,
        cancellationCutoffMinutes: -10,
        modificationCutoffMinutes: 120,
        staffingAssignmentMode: "ROSTER_RATIO_WITH_OPTIONAL_NAMED",
      },
    });
    assert.equal(badPolicyApiRes.status, 400);

    console.log("  ✓ PA6 Private-storage .gitignore & repo hygiene guard verified");
    console.log("  ✓ PA7 OperationActor true PROVIDER role & 7 admin-only privilege blocks verified");
    console.log("  ✓ PA8 Concurrent OTP bursts (5x), concurrent verify & SMTP rollback verified");
    console.log("  ✓ PA9 Dashboard SQL aggregates, 15 unread total, occupancy vs future availability & IST daily count verified");
    console.log("  ✓ PA10 Check-in/out ID mismatch blocks & 15 runtime API query/body validation cases verified");
    console.log("  ✓ PA11 Explicit availability ERROR/SETUP_INCOMPLETE/UNAVAILABLE diagnostics & multi-centre isolation verified");
    console.log("  ✓ PA12 OTP delivery & audit fault isolation (post-SMTP audit failure, dual failure, durable lockout, zero OTP log leaks) verified");
    console.log("  ✓ PA13 Cross-provider document isolation, admin portal denial & proxy client IP handling verified");
    console.log("  ✓ PA14 Provider availability preview API contract fields verified (peakAllocated, maxCapacity, requiredCaregivers, eligibleCaregiversOnDuty)");
    console.log("  ✓ PA15 SQL-level booking search beyond page 1, date/status filters, deterministic pagination & cross-provider isolation verified");
    console.log("  ✓ PA16 Authorized pickup UX loading/error/retry/revoked/expired/parent-fallback states verified");
    console.log("  ✓ PA17 Bounded durable security audit retry queue, secret redaction & dedupe-key duplicate prevention verified");
    console.log("  ✓ PA18 Provider Settings strict field-level validation (zero silent default overwrites) & backend 400 rejection verified");
    console.log("==================================================================");
    console.log("ALL PHASE 4 / 4.1 / 4.2 / 4.3 PROVIDER PORTAL TESTS PASSED.");
    console.log("==================================================================");
  } finally {
    resetPendingSecurityAuditsForTests();
    setProviderDashboardAvailabilityHooksForTests(null);
    setProviderAuthAuditHookForTests(null);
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
