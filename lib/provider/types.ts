import type {
  AccountStatus,
  BookingPaymentStatus,
  BookingStatus,
  CaregiverVerificationStatus,
  CareType,
  CenterListingStatus,
  VerificationStatus,
} from "../admin/types";

export interface AuthenticatedProvider {
  userId: string;
  email: string;
  name: string;
  phone: string | null;
  status: AccountStatus;
  providerId: string;
  organizationName: string;
  registrationNumber: string;
  verificationStatus: VerificationStatus;
  subscriptionTier: string;
  subscriptionActive: boolean;
  isPublished: boolean;
  sessionId: string;
  csrfToken: string;
  lastLoginAt: string | null;
  sessionExpiresAt: string;
}

export interface ProviderProfileRecord {
  id: string;
  ownerUserId: string;
  ownerName: string;
  ownerEmail: string;
  ownerPhone: string | null;
  organizationName: string;
  registrationNumber: string;
  contactEmail: string;
  contactPhone: string;
  website: string | null;
  address: string;
  city: string;
  state: string;
  postalCode: string;
  verificationStatus: VerificationStatus;
  subscriptionTier: string;
  subscriptionActive: boolean;
  isPublished: boolean;
  yearsInOperation: number | null;
  createdAt: string;
  updatedAt: string;
  documents: Array<{
    id: string;
    scopeCategory: string;
    documentType: string;
    fileName: string;
    verificationStatus: string;
    malwareScanStatus: string;
    expiresAt: string | null;
    createdAt: string;
  }>;
}

export interface ProviderCenterSummary {
  id: string;
  providerId: string;
  name: string;
  slug: string;
  description: string | null;
  address: string;
  city: string;
  state: string;
  postalCode: string;
  phone: string;
  email: string;
  ageGroupsSupported: string[];
  operatingHours: Record<
    string,
    { open: string; close: string; is24Hours?: boolean; closed?: boolean }
  >;
  timezone: string | null;
  is24x7: boolean;
  overnightEnabled: boolean;
  currency: string | null;
  approvedCapacity: number;
  livePhysicalOccupancy: number;
  availableCapacity: number;
  hourlyRate: string;
  dailyRate: string;
  verificationStatus: VerificationStatus;
  listingStatus: CenterListingStatus;
  verifiedAt: string | null;
  verificationExpiresAt: string | null;
  activeCaregiversCount: number;
  verifiedCaregiversCount: number;
  upcomingBookingsCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProviderCaregiverRecord {
  id: string;
  centerId: string;
  centerName: string;
  fullName: string;
  email: string;
  phone: string | null;
  roleTitle: string;
  certifications: string[];
  backgroundCheckStatus: CaregiverVerificationStatus;
  yearsExperience: number;
  isActive: boolean;
  verifiedAt: string | null;
  verificationExpiresAt: string | null;
  eligibleForScheduling: boolean;
  ineligibilityReasons: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ProviderBookingListItem {
  id: string;
  bookingReference: string;
  centerId: string;
  centerName: string;
  centerTimezone: string | null;
  childId: string;
  childFirstName: string;
  childAgeMonths: number;
  parentName: string;
  careType: string;
  ageGroup: string | null;
  status: BookingStatus;
  paymentStatus: BookingPaymentStatus;
  startTime: string;
  endTime: string;
  checkedInAt: string | null;
  checkedOutAt: string | null;
  totalAmount: string;
  currency: string | null;
  staffingFlagged: boolean;
  staffingFlagReason: string | null;
  notes: string | null;
  assignedCaregivers: Array<{
    assignmentId: string;
    caregiverId: string;
    caregiverName: string;
    shiftId: string | null;
    status: string;
  }>;
  authorizedPickupsSummary: {
    activeDelegatesCount: number;
    pendingGuardianCount: number;
  };
  createdAt: string;
}

export interface ProviderNotificationRecord {
  id: string;
  type: string;
  title: string;
  message: string;
  entityType: string | null;
  entityId: string | null;
  isRead: boolean;
  createdAt: string;
}

export interface ProviderCenterFutureAvailability {
  windowStart: string;
  windowEnd: string;
  effectiveCenterCapacity: number;
  reservedOrHeldPlaces: number;
  remainingReservedCapacity: number;
  bookablePlaces: number;
  staffingShortage: boolean;
  /** High-level operational classification distinguishing availability, setup, and technical errors. */
  outcome: "AVAILABLE" | "UNAVAILABLE" | "SETUP_INCOMPLETE" | "ERROR";
  status:
    | "AVAILABLE"
    | "FULLY_BOOKED"
    | "STAFFING_LIMITED"
    | "CLOSED"
    | "SETUP_INCOMPLETE"
    | "ERROR";
  /** True when an unexpected DB or availability-service failure prevented authoritative evaluation. */
  degraded: boolean;
  /** Sanitized operational error code when degraded; never exposes raw database errors. */
  diagnosticCode: string | null;
  /** Sanitized operator-safe explanation when degraded. */
  diagnosticMessage: string | null;
  reasons: string[];
}

export interface ProviderDashboardData {
  provider: {
    id: string;
    organizationName: string;
    verificationStatus: VerificationStatus;
    subscriptionTier: string;
    subscriptionActive: boolean;
    isPublished: boolean;
  };
  stats: {
    totalCenters: number;
    activeCenters: number;
    activeCaregivers: number;
    verifiedCaregivers: number;
    upcomingBookings: number;
    todayCheckIns: number;
    todayCheckOuts: number;
    currentOccupancy: number;
    approvedCapacity: number;
    physicalFreeSpaces: number;
    futureBookableCapacity: number;
    /** Authoritative bookable capacity for `availabilityWindow` (never naive physical subtraction). */
    availableCapacity: number;
    availabilityWindow: {
      startTime: string;
      endTime: string;
    };
    centersWithStaffingShortage: number;
    fullyBookedCenters: number;
    degradedAvailabilityCenters: number;
    availabilityDegraded: boolean;
    pendingBookingConfirmations: number;
    staffingFlaggedBookings: number;
    unreadNotifications: number;
  };
  centersOverview: Array<{
    id: string;
    name: string;
    city: string;
    timezone: string | null;
    listingStatus: CenterListingStatus;
    verificationStatus: VerificationStatus;
    approvedCapacity: number;
    livePhysicalOccupancy: number;
    physicalFreeSpaces: number;
    /** Authoritative bookable places for `futureAvailability` interval. */
    availableCapacity: number;
    utilizationPercent: number;
    futureAvailability: ProviderCenterFutureAvailability;
  }>;
  pendingActions: Array<{
    type:
      | "PENDING_BOOKING_CONFIRMATION"
      | "STAFFING_REASSIGNMENT_REQUIRED"
      | "CAREGIVER_VERIFICATION_PENDING"
      | "CENTER_SETUP_INCOMPLETE"
      | "AVAILABILITY_CHECK_DEGRADED";
    title: string;
    description: string;
    href: string;
    severity: "info" | "warning" | "critical";
  }>;
  recentBookings: ProviderBookingListItem[];
  notifications: ProviderNotificationRecord[];
}

export interface ProviderBookingsPaginationMeta {
  total: number;
  page: number;
  limit: number;
  offset: number;
  totalPages: number;
  hasMore: boolean;
}

export interface ProviderBookingPricingSnapshot {
  policyVersion: number;
  currency: string;
  careType: CareType;
  billableMinutes: number;
  billedUnits: number;
  unitLabel: string;
  unitRate: string;
  subtotal: string;
  minimumCharge: string;
  minimumChargeApplied: boolean;
  totalAmount: string;
  lineItems: Array<{
    code: string;
    label: string;
    quantity: number;
    unitPrice: string;
    amount: string;
  }>;
  quotedAt: string;
}

/**
 * Shared contract for `GET /api/v1/provider/centers/:id/availability-preview`.
 * Mirrors `AvailabilityEvaluationResult` field-for-field so runtime JSON and
 * frontend TypeScript types never drift.
 */
export interface ProviderAvailabilityPreviewResult {
  centerId: string;
  centerName: string;
  timezone: string | null;
  requestedInterval: {
    startTime: string;
    endTime: string;
    durationMinutes: number;
  };
  careType: CareType;
  ageGroup: string;
  childrenCount: number;
  available: boolean;
  remainingEligibleCapacity: number;
  centerCapacity: {
    approvedCapacity: number;
    effectiveCapacity: number;
    peakAllocated: number;
    remainingCapacity: number;
  };
  ageGroupCapacity: {
    maxCapacity: number | null;
    peakAllocated: number;
    remainingCapacity: number;
    caregiverRatio: string | null;
  };
  staffingCoverage: {
    sufficient: boolean;
    eligibleCaregiversOnDuty: number;
    requiredCaregivers: number;
    remainingSupervisionSlots: number;
  };
  restrictions: {
    overnightEnabled: boolean;
    overnightSafetyPolicyVerified: boolean;
    activeExceptions: Array<{
      exceptionType: string;
      startTime: string;
      endTime: string;
      reason: string;
    }>;
  };
  quotePreview: ProviderBookingPricingSnapshot | null;
  childAgeEligibility?: {
    eligible: boolean;
    reliableForConfirmation: boolean;
    calculatedAgeMonthsAtStart: number;
    calculatedAgeMonthsAtEnd: number;
    matchedAgeGroup: string | null;
    crossedAgeGroupThreshold: boolean;
    warnings: string[];
  } | null;
  unavailabilityReasons: string[];
  configurationWarnings: string[];
  transactionalRevalidationRequired: true;
  calculatedAt: string;
}

export interface ProviderCenterCapacityOverview {
  centerId: string;
  centerName: string;
  timezone: string | null;
  interval: {
    startTime: string;
    endTime: string;
  };
  approvedCapacity: number;
  effectiveCenterCapacity: number;
  peakReservedUnits: number;
  remainingReservedCapacity: number;
  reservedUtilizationPercent: number;
  physicallyPresentCount: number;
  activeExceptionsCount: number;
  ageGroupBreakdown: Array<{
    ageGroup: string;
    maxChildren: number;
    effectiveLimit: number;
    peakAllocated: number;
    remainingCapacity: number;
    utilizationPercent: number;
    caregiverRatio: string;
  }>;
  calculatedAt: string;
}
