import type { ApiSuccessResponse } from "@/lib/admin/types";
import type {
  AuthenticatedProvider,
  ProviderBookingListItem,
  ProviderCaregiverRecord,
  ProviderCenterSummary,
  ProviderDashboardData,
  ProviderNotificationRecord,
  ProviderProfileRecord,
} from "@/lib/provider/types";
import { providerAxiosClient } from "./provider-axios-client";

function makeIdempotencyHeader(key?: string): Record<string, string> {
  if (key) return { "Idempotency-Key": key };
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return { "Idempotency-Key": `prov-${crypto.randomUUID()}` };
  }
  return {};
}

export const providerAuthApi = {
  async register(payload: {
    ownerName: string;
    email: string;
    contactEmail?: string;
    contactPhone: string;
    organizationName: string;
    registrationNumber: string;
    taxId?: string | null;
    website?: string | null;
    address: string;
    city: string;
    state: string;
    postalCode: string;
    yearsInOperation?: number;
  }) {
    const { data } = await providerAxiosClient.post<
      ApiSuccessResponse<{
        providerId: string;
        verificationId: string;
        organizationName: string;
        email: string;
        verificationStatus: "PENDING";
      }>
    >("/auth/register", payload);
    return data;
  },
  async requestOtp(email: string) {
    const { data } = await providerAxiosClient.post<
      ApiSuccessResponse<{
        email: string;
        expiresInSeconds: number;
        resendCooldownSeconds: number;
      }>
    >("/auth/request-otp", { email });
    return data;
  },
  async resendOtp(email: string) {
    const { data } = await providerAxiosClient.post<
      ApiSuccessResponse<{
        email: string;
        expiresInSeconds: number;
        resendCooldownSeconds: number;
      }>
    >("/auth/resend-otp", { email });
    return data;
  },
  async verifyOtp(email: string, otp: string) {
    const { data } = await providerAxiosClient.post<
      ApiSuccessResponse<{ provider: AuthenticatedProvider }>
    >("/auth/verify-otp", { email, otp });
    return data;
  },
  async getSession() {
    const { data } = await providerAxiosClient.get<
      ApiSuccessResponse<{ provider: AuthenticatedProvider }>
    >("/auth/session");
    return data;
  },
  async logout() {
    const { data } = await providerAxiosClient.post<
      ApiSuccessResponse<{ loggedOut: boolean }>
    >("/auth/logout");
    return data;
  },
};

export const providerDashboardApi = {
  async getDashboard(params?: {
    windowStart?: string;
    windowEnd?: string;
  }) {
    const { data } =
      await providerAxiosClient.get<ApiSuccessResponse<ProviderDashboardData>>(
        "/dashboard",
        { params }
      );
    return data;
  },
};

export const providerProfileApi = {
  async getProfile() {
    const { data } =
      await providerAxiosClient.get<ApiSuccessResponse<ProviderProfileRecord>>(
        "/profile"
      );
    return data;
  },
  async updateProfile(payload: {
    contactEmail?: string;
    contactPhone?: string;
    website?: string | null;
    address?: string;
    city?: string;
    state?: string;
    postalCode?: string;
    yearsInOperation?: number;
  }) {
    const { data } = await providerAxiosClient.patch<
      ApiSuccessResponse<ProviderProfileRecord>
    >("/profile", payload);
    return data;
  },
};

export const providerCentersApi = {
  async list() {
    const { data } = await providerAxiosClient.get<
      ApiSuccessResponse<ProviderCenterSummary[]>
    >("/centers");
    return data;
  },
  async update(
    centerId: string,
    payload: {
      description?: string | null;
      phone?: string;
      email?: string;
      timezone?: string;
      is24x7?: boolean;
      overnightEnabled?: boolean;
      hourlyRate?: number | string;
      dailyRate?: number | string;
    }
  ) {
    const { data } = await providerAxiosClient.patch<
      ApiSuccessResponse<ProviderCenterSummary>
    >(`/centers/${centerId}`, payload);
    return data;
  },
  async getAvailabilityBundle(centerId: string) {
    const { data } = await providerAxiosClient.get<
      ApiSuccessResponse<{
        center: {
          id: string;
          name: string;
          timezone: string | null;
          approvedCapacity: number;
          overnightEnabled: boolean;
          is24x7: boolean;
          verificationStatus: string;
          listingStatus: string;
        };
        availabilityRules: Array<{
          id: string;
          dayOfWeek: number;
          openTime: string;
          closeTime: string;
          isClosed: boolean;
          supportsOvernight: boolean;
          supportedCareTypes: string[];
          minDurationMinutes: number;
          maxDurationMinutes: number;
          minAdvanceMinutes: number;
          bookingCutoffMinutes: number;
          overnightStartTime: string | null;
          overnightEndTime: string | null;
        }>;
        exceptions: Array<{
          id: string;
          startTime: string;
          endTime: string;
          exceptionType: string;
          reducedCapacity: number | null;
          specialOpenTime: string | null;
          specialCloseTime: string | null;
          blocksOvernight: boolean;
          reason: string;
        }>;
        capacityRules: Array<{
          id: string;
          ageGroup: string;
          minAgeMonths: number;
          maxAgeMonths: number;
          maxChildren: number;
          caregiverRatio: string;
          staffCount: number;
          childrenPerStaff: number;
          isActive: boolean;
        }>;
        policy: {
          currency: string;
          hourlyRate: string;
          fullDayRate: string;
          overnightRate: string;
          minimumCharge: string;
          roundingIncrementMinutes: number;
          latePickupFeePerUnit: string;
          latePickupUnitMinutes: number;
          checkInEarlyGraceMinutes: number;
          checkInLateGraceMinutes: number;
          checkOutGraceMinutes: number;
          noShowCutoffMinutes: number;
          cancellationCutoffMinutes: number;
          modificationCutoffMinutes: number;
          holdDurationMinutes: number;
          overnightWindowStart: string;
          overnightWindowEnd: string;
          overnightSafetyPolicyVerified: boolean;
          staffingAssignmentMode: string;
        } | null;
        overview: Record<string, unknown>;
      }>
    >(`/centers/${centerId}/availability`);
    return data;
  },
  async saveAvailabilityRules(
    centerId: string,
    rules: Array<{
      dayOfWeek: number;
      openTime: string;
      closeTime: string;
      isClosed?: boolean;
      supportsOvernight?: boolean;
      supportedCareTypes?: Array<"HOURLY" | "FULL_DAY" | "OVERNIGHT">;
      minDurationMinutes?: number;
      maxDurationMinutes?: number;
      minAdvanceMinutes?: number;
      bookingCutoffMinutes?: number;
      overnightStartTime?: string | null;
      overnightEndTime?: string | null;
    }>
  ) {
    const { data } = await providerAxiosClient.put<ApiSuccessResponse<unknown>>(
      `/centers/${centerId}/availability-rules`,
      { rules }
    );
    return data;
  },
  async createAvailabilityException(
    centerId: string,
    payload: {
      startTime: string;
      endTime: string;
      exceptionType:
        | "CLOSURE"
        | "BLACKOUT"
        | "REDUCED_CAPACITY"
        | "SPECIAL_HOURS"
        | "STAFFING_SHORTAGE"
        | "EMERGENCY";
      reducedCapacity?: number | null;
      blocksOvernight?: boolean;
      reason: string;
    }
  ) {
    const { data } = await providerAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/centers/${centerId}/availability-exceptions`,
      payload
    );
    return data;
  },
  async saveBookingPolicy(
    centerId: string,
    payload: Record<string, unknown>
  ) {
    const { data } = await providerAxiosClient.put<ApiSuccessResponse<unknown>>(
      `/centers/${centerId}/booking-policy`,
      payload
    );
    return data;
  },
  async previewAvailability(
    centerId: string,
    params: {
      startTime: string;
      endTime: string;
      careType: "HOURLY" | "FULL_DAY" | "OVERNIGHT";
      ageGroup?: string;
      childrenCount?: number;
    }
  ) {
    const { data } = await providerAxiosClient.get<
      ApiSuccessResponse<{
        available: boolean;
        unavailabilityReasons: string[];
        remainingEligibleCapacity: number;
        centerCapacity: {
          effectiveCapacity: number;
          allocatedCapacity: number;
          remainingCapacity: number;
        };
        ageGroupCapacity: {
          ageGroup: string;
          maxChildren: number;
          allocatedCapacity: number;
          remainingCapacity: number;
        };
        staffingCoverage: {
          sufficient: boolean;
          requiredStaff: number;
          availableVerifiedStaff: number;
        } | null;
      }>
    >(`/centers/${centerId}/availability-preview`, { params });
    return data;
  },
};

export const providerCaregiversApi = {
  async list(centerId?: string) {
    const { data } = await providerAxiosClient.get<
      ApiSuccessResponse<ProviderCaregiverRecord[]>
    >("/caregivers", { params: centerId ? { centerId } : undefined });
    return data;
  },
  async create(payload: {
    centerId: string;
    fullName: string;
    email: string;
    phone?: string | null;
    roleTitle: string;
    certifications: string[];
    yearsExperience: number;
  }) {
    const { data } = await providerAxiosClient.post<
      ApiSuccessResponse<ProviderCaregiverRecord>
    >("/caregivers", payload);
    return data;
  },
  async update(
    caregiverId: string,
    payload: {
      fullName?: string;
      phone?: string | null;
      roleTitle?: string;
      certifications?: string[];
      yearsExperience?: number;
      isActive?: boolean;
    }
  ) {
    const { data } = await providerAxiosClient.patch<
      ApiSuccessResponse<ProviderCaregiverRecord>
    >(`/caregivers/${caregiverId}`, payload);
    return data;
  },
  async listShifts(centerId: string, from?: string, to?: string) {
    const { data } = await providerAxiosClient.get<
      ApiSuccessResponse<
        Array<{
          id: string;
          caregiverId: string;
          caregiverName: string;
          centerId: string;
          shiftStart: string;
          shiftEnd: string;
          status: string;
          supportedAgeGroups: string[];
          maxConcurrentChildren: number;
          notes: string | null;
        }>
      >
    >("/shifts", { params: { centerId, from, to } });
    return data;
  },
  async createShift(payload: {
    caregiverId: string;
    centerId?: string;
    shiftStart: string;
    shiftEnd: string;
    supportedAgeGroups: string[];
    maxConcurrentChildren: number;
    notes?: string;
  }) {
    const { data } = await providerAxiosClient.post<ApiSuccessResponse<unknown>>(
      "/shifts",
      payload
    );
    return data;
  },
  async cancelShift(shiftId: string, reason: string) {
    const { data } = await providerAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/shifts/${shiftId}/cancel`,
      { reason }
    );
    return data;
  },
};

export const providerBookingsApi = {
  async list(params?: {
    centerId?: string;
    status?: string;
    search?: string;
    upcomingOnly?: boolean;
    flaggedOnly?: boolean;
    limit?: number;
  }) {
    const { data } = await providerAxiosClient.get<
      ApiSuccessResponse<ProviderBookingListItem[]>
    >("/bookings", { params });
    return data;
  },
  async getDetail(bookingId: string) {
    const { data } = await providerAxiosClient.get<
      ApiSuccessResponse<{
        booking: Record<string, unknown>;
        attendanceHistory: Array<{
          id: string;
          eventType: string;
          eventTimestamp: string;
          performedByRole: string;
          authorizedGuardianName: string | null;
          pickupVerificationMethod: string | null;
          notes: string | null;
        }>;
        authorizedPickups: Array<{
          id: string;
          pickupPersonName: string;
          relationship: string;
          verificationMethod: string;
          authorizationStatus: string;
          effectiveStatus: string;
          hasGuardianPin: boolean;
          maskedContactPhone: string | null;
        }>;
      }>
    >(`/bookings/${bookingId}`);
    return data;
  },
  async confirm(
    bookingId: string,
    payload?: { caregiverIds?: string[]; notes?: string },
    idempotencyKey?: string
  ) {
    const { data } = await providerAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/bookings/${bookingId}/confirm`,
      payload ?? {},
      { headers: makeIdempotencyHeader(idempotencyKey) }
    );
    return data;
  },
  async reject(bookingId: string, reason: string, idempotencyKey?: string) {
    const { data } = await providerAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/bookings/${bookingId}/reject`,
      { reason },
      { headers: makeIdempotencyHeader(idempotencyKey) }
    );
    return data;
  },
  async cancel(bookingId: string, reason: string, idempotencyKey?: string) {
    const { data } = await providerAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/bookings/${bookingId}/cancel`,
      { reason },
      { headers: makeIdempotencyHeader(idempotencyKey) }
    );
    return data;
  },
  async reschedule(
    bookingId: string,
    payload: {
      newStartTime: string;
      newEndTime: string;
      newCareType?: "HOURLY" | "FULL_DAY" | "OVERNIGHT";
      reason: string;
    },
    idempotencyKey?: string
  ) {
    const { data } = await providerAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/bookings/${bookingId}/reschedule`,
      payload,
      { headers: makeIdempotencyHeader(idempotencyKey) }
    );
    return data;
  },
  async assignCaregiver(
    bookingId: string,
    payload: { caregiverId: string; shiftId?: string; reason?: string }
  ) {
    const { data } = await providerAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/bookings/${bookingId}/assign-caregiver`,
      payload
    );
    return data;
  },
};

export const providerAttendanceApi = {
  async getOverview(centerId?: string) {
    const { data } = await providerAxiosClient.get<
      ApiSuccessResponse<{
        centers: Array<{ id: string; name: string }>;
        selectedCenterSummary: {
          centerId: string;
          centerName: string;
          approvedCapacity: number;
          physicalOccupancy: number;
          overdueChildrenCount: number;
          remainingPhysicalPlaces: number;
        } | null;
        activeBookings: ProviderBookingListItem[];
      }>
    >("/attendance", { params: centerId ? { centerId } : undefined });
    return data;
  },
  async checkIn(
    bookingId: string,
    payload: {
      centerId?: string;
      childId?: string;
      authorizedGuardianName: string;
      authorizedGuardianRelationship: string;
      notes?: string;
    },
    idempotencyKey?: string
  ) {
    const { data } = await providerAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/bookings/${bookingId}/check-in`,
      payload,
      { headers: makeIdempotencyHeader(idempotencyKey) }
    );
    return data;
  },
  async checkOut(
    bookingId: string,
    payload: {
      centerId?: string;
      childId?: string;
      authorizedGuardianName: string;
      authorizedGuardianRelationship: string;
      pickupVerificationMethod:
        | "GOVERNMENT_ID"
        | "GUARDIAN_PIN"
        | "AUTHORIZED_PICKUP_LIST";
      pickupVerified: true;
      authorizedPickupId?: string | null;
      guardianPin?: string | null;
      notes?: string;
    },
    idempotencyKey?: string
  ) {
    const { data } = await providerAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/bookings/${bookingId}/check-out`,
      payload,
      { headers: makeIdempotencyHeader(idempotencyKey) }
    );
    return data;
  },
};

export const providerNotificationsApi = {
  async list(limit = 30) {
    const { data } = await providerAxiosClient.get<
      ApiSuccessResponse<ProviderNotificationRecord[]>
    >("/notifications", { params: { limit } });
    return data;
  },
  async markRead(notificationId: string) {
    const { data } = await providerAxiosClient.patch<
      ApiSuccessResponse<{ id: string; isRead: boolean }>
    >(`/notifications/${notificationId}/read`);
    return data;
  },
};
