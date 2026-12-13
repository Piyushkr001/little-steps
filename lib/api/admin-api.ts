import type {
  AccountStatus,
  ApiSuccessResponse,
  AttendanceEventType,
  AuthenticatedAdmin,
  AvailabilityExceptionType,
  BookingStatus,
  CaregiverShiftStatus,
  CaregiverVerificationStatus,
  CareType,
  CenterListingStatus,
  DashboardActivity,
  DashboardAnalytics,
  DashboardStats,
  DocumentScopeCategory,
  DocumentVerificationStatus,
  IncidentSeverity,
  IncidentStatus,
  MalwareScanStatus,
  UserRole,
  VerificationStatus,
  VerificationSubjectType,
} from "@/lib/admin/types";
import { adminAxiosClient } from "./axios-client";

// ==========================================
// 1. adminAuth module
// ==========================================
export const adminAuth = {
  async requestOtp(email: string) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<{
        email: string;
        expiresInSeconds: number;
        resendCooldownSeconds: number;
      }>
    >("/admin/auth/request-otp", { email });
    return data;
  },

  async verifyOtp(email: string, otp: string) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<{ admin: AuthenticatedAdmin }>
    >("/admin/auth/verify-otp", { email, otp });
    return data;
  },

  async resendOtp(email: string) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<{
        email: string;
        expiresInSeconds: number;
        resendCooldownSeconds: number;
      }>
    >("/admin/auth/resend-otp", { email });
    return data;
  },

  async logout() {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<{ loggedOut: boolean }>
    >("/admin/auth/logout");
    return data;
  },

  async getMe() {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<{ admin: AuthenticatedAdmin }>
    >("/admin/auth/me");
    return data.data.admin;
  },
};

// ==========================================
// 2. dashboard module
// ==========================================
export const dashboard = {
  async getStats() {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<DashboardStats>
    >("/admin/dashboard/stats");
    return data.data;
  },

  async getAnalytics() {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<DashboardAnalytics>
    >("/admin/dashboard/analytics");
    return data.data;
  },

  async getActivity() {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<
        DashboardActivity & {
          notifications: Array<{
            id: string;
            type: string;
            title: string;
            message: string;
            isRead: boolean;
            createdAt: string;
          }>;
        }
      >
    >("/admin/dashboard/activity");
    return data.data;
  },
};

// ==========================================
// 3. users module
// ==========================================
export interface AdminUserListItem {
  id: string;
  email: string;
  name: string;
  phone: string | null;
  role: UserRole;
  status: AccountStatus;
  emailVerified: boolean;
  lastLoginAt: string | null;
  suspendedReason: string | null;
  createdAt: string;
  bookingsCount: number;
}

export interface AdminUserDetail extends AdminUserListItem {
  suspendedAt: string | null;
  roles: Array<{
    id: string;
    role: UserRole;
    isActive: boolean;
    createdAt: string;
  }>;
  childrenSummary: Array<{
    id: string;
    displayInitial: string;
    ageGroup: string;
    ageMonths: number;
  }>;
  ownedProviders: Array<{
    id: string;
    organizationName: string;
    verificationStatus: VerificationStatus;
    city: string;
    state: string;
  }>;
  bookings: Array<{
    id: string;
    bookingReference: string;
    centerName: string;
    careType: string;
    status: BookingStatus;
    totalAmount: string;
    startTime: string;
    endTime: string;
  }>;
}

export const users = {
  async list(params?: {
    search?: string;
    role?: string;
    status?: string;
    page?: number;
    limit?: number;
  }) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminUserListItem[]>
    >("/admin/users", { params });
    return {
      items: data.data,
      meta: data.meta,
    };
  },

  async getById(id: string) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminUserDetail>
    >(`/admin/users/${id}`);
    return data.data;
  },

  async updateStatus(
    id: string,
    payload: { status: "ACTIVE" | "SUSPENDED" | "DISABLED"; reason: string }
  ) {
    const { data } = await adminAxiosClient.patch<
      ApiSuccessResponse<{
        id: string;
        status: AccountStatus;
        suspendedReason: string | null;
      }>
    >(`/admin/users/${id}/status`, payload);
    return data.data;
  },
};

// ==========================================
// 4. providers module
// ==========================================
export interface AdminProviderListItem {
  id: string;
  organizationName: string;
  registrationNumber: string;
  taxId: string | null;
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
  ownerName: string;
  centersCount: number;
  documentsCount: number;
  latestVerificationId: string | null;
  createdAt: string;
}

export const providers = {
  async list(params?: { search?: string; status?: string }) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminProviderListItem[]>
    >("/admin/providers", { params });
    return data.data;
  },

  async getById(id: string) {
    const { data } = await adminAxiosClient.get<ApiSuccessResponse<unknown>>(
      `/admin/providers/${id}`
    );
    return data.data;
  },

  async create(payload: {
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
    subscriptionTier?: "STANDARD" | "PRO_CARE" | "ENTERPRISE_24X7";
    initialVerificationStatus?: "PENDING" | "APPROVED";
    approvalReason?: string;
    isPublished?: boolean;
  }) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<{
        id: string;
        ownerUserId: string;
        ownerName: string;
        ownerEmail: string;
        organizationName: string;
        registrationNumber: string;
        contactEmail: string;
        contactPhone: string;
        verificationStatus: VerificationStatus;
        isPublished: boolean;
        verificationId: string | null;
        canSignInImmediately: boolean;
        createdAt: string;
      }>
    >("/admin/providers", payload);
    return data;
  },
};

// ==========================================
// 5. verifications, centerVerifications, caregiverVerifications, verificationDocuments modules
// ==========================================
export interface AdminVerificationReviewHistoryItem {
  id: string;
  subjectType?: VerificationSubjectType;
  subjectId?: string;
  action?: string;
  decision?: string;
  previousStatus: string | null;
  newStatus: string;
  reviewerId?: string | null;
  reviewerName?: string | null;
  reviewerEmail: string | null;
  reviewComments: string | null;
  rejectionReason: string | null;
  createdAt: string;
}

export interface AdminVerificationDocumentItem {
  id: string;
  providerId: string;
  providerName?: string;
  centerId: string | null;
  centerName?: string | null;
  caregiverId: string | null;
  caregiverName?: string | null;
  verificationId?: string | null;
  documentCategory?: DocumentScopeCategory | string;
  documentType: string;
  documentTitle: string;
  originalFileName?: string | null;
  mimeType: string;
  fileSizeBytes: number;
  checksumSha256: string | null;
  malwareScanStatus: MalwareScanStatus | string;
  malwareScanProvider?: string | null;
  malwareScannedAt?: string | null;
  malwareScanResult?: string | null;
  quarantinedAt?: string | null;
  scannerConfigured?: boolean;
  contentAvailable?: boolean;
  checksumVerified?: boolean;
  storageScheme?: "s3" | "local" | "unmanaged";
  recentlyAccessedByCurrentAdmin?: boolean;
  signedAccessUrl?: string | null;
  status: DocumentVerificationStatus | string;
  isExpired: boolean;
  expiresAt: string | null;
  reviewedBy?: string | null;
  reviewedByEmail?: string | null;
  reviewerName?: string | null;
  reviewedAt: string | null;
  reviewNotes: string | null;
  rejectionReason: string | null;
  replacementRequested: boolean;
  accessUrl?: string;
  accessDescriptor?: string;
  history?: AdminVerificationReviewHistoryItem[];
  reviewHistory?: AdminVerificationReviewHistoryItem[];
  createdAt?: string;
}

export interface AdminVerificationItem {
  id: string;
  providerId: string;
  organizationName: string;
  registrationNumber: string;
  contactEmail: string;
  contactPhone: string;
  city: string;
  state: string;
  isPublished: boolean;
  status: VerificationStatus;
  reviewerId: string | null;
  reviewerName: string | null;
  reviewerEmail: string | null;
  submittedAt: string;
  reviewedAt: string | null;
  reviewComments: string | null;
  rejectionReason: string | null;
  requestedDocuments: string[];
  checklistState: Record<string, boolean>;
  approvalEligibility?: {
    eligible: boolean;
    reasons: string[];
    requiredChecklistKeys?: readonly string[];
  };
  centers: Array<{
    id: string;
    name: string;
    city: string;
    approvedCapacity: number;
    is24x7: boolean;
    verificationStatus?: VerificationStatus;
    listingStatus: CenterListingStatus;
    verifiedAt?: string | null;
  }>;
  caregivers?: Array<{
    id: string;
    centerId: string;
    fullName: string;
    roleTitle: string;
    backgroundCheckStatus: CaregiverVerificationStatus | string;
    isActive: boolean;
    verifiedAt: string | null;
    verificationExpiresAt: string | null;
  }>;
  documents: AdminVerificationDocumentItem[];
  reviewHistory?: AdminVerificationReviewHistoryItem[];
}

export interface AdminCenterVerificationItem {
  id: string;
  centerId: string;
  providerId: string;
  providerName: string;
  providerVerificationStatus: VerificationStatus;
  centerName: string;
  city: string;
  state: string;
  address: string;
  approvedCapacity: number;
  ageGroupsSupported: string[];
  is24x7: boolean;
  verificationStatus: VerificationStatus;
  listingStatus: CenterListingStatus;
  reviewerId: string | null;
  reviewerName: string | null;
  reviewerEmail: string | null;
  submittedAt: string;
  reviewedAt: string | null;
  verificationExpiresAt: string | null;
  reviewComments: string | null;
  rejectionReason: string | null;
  requestedDocuments: string[];
  checklistState: Record<string, boolean>;
  approvalEligibility: {
    eligible: boolean;
    reasons: string[];
    eligibleCaregiversCount: number;
  };
  caregivers: Array<{
    id: string;
    fullName: string;
    email: string;
    roleTitle: string;
    backgroundCheckStatus: CaregiverVerificationStatus | string;
    isExpired: boolean;
    isActive: boolean;
    verifiedAt: string | null;
    verificationExpiresAt: string | null;
  }>;
  documents: AdminVerificationDocumentItem[];
  reviewHistory: AdminVerificationReviewHistoryItem[];
}

export interface AdminCaregiverVerificationItem {
  id: string;
  caregiverId: string;
  centerId: string;
  centerName: string;
  providerId: string;
  providerName: string;
  fullName: string;
  email: string;
  phone: string | null;
  roleTitle: string;
  certifications: string[];
  yearsExperience: number;
  isActive: boolean;
  backgroundCheckStatus: CaregiverVerificationStatus;
  rawBackgroundCheckStatus: CaregiverVerificationStatus;
  isExpired: boolean;
  verifiedBy: string | null;
  reviewerName: string | null;
  reviewerEmail: string | null;
  verifiedAt: string | null;
  verificationExpiresAt: string | null;
  reviewComments: string | null;
  rejectionReason: string | null;
  checklistState: Record<string, boolean>;
  approvalEligibility: {
    eligible: boolean;
    reasons: string[];
  };
  documents: AdminVerificationDocumentItem[];
  reviewHistory: AdminVerificationReviewHistoryItem[];
}

export const verifications = {
  async list(params?: { status?: string; search?: string }) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminVerificationItem[]>
    >("/admin/verifications", { params });
    return data.data;
  },

  async approve(
    id: string,
    payload: {
      reviewComments: string;
      checklistState: {
        licenseVerified: boolean;
        organizationDetailsVerified: boolean;
      };
      expiresAt?: string;
    }
  ) {
    const { data } = await adminAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/admin/verifications/${id}/approve`,
      payload
    );
    return data.data;
  },

  async reject(
    id: string,
    payload: {
      rejectionReason: string;
      reviewComments?: string;
      suspendProvider?: boolean;
    }
  ) {
    const { data } = await adminAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/admin/verifications/${id}/reject`,
      payload
    );
    return data.data;
  },

  async requestDocuments(
    id: string,
    payload: { requestedDocuments: string[]; reviewComments: string }
  ) {
    const { data } = await adminAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/admin/verifications/${id}/request-documents`,
      payload
    );
    return data.data;
  },
};

export const centerVerifications = {
  async list(params?: {
    status?: string;
    search?: string;
    providerId?: string;
  }) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminCenterVerificationItem[]>
    >("/admin/center-verifications", { params });
    return data.data;
  },

  async getById(id: string) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminCenterVerificationItem>
    >(`/admin/center-verifications/${id}`);
    return data.data;
  },

  async approve(
    centerId: string,
    payload: {
      reviewComments: string;
      checklistState: {
        operatingLicenseVerified: boolean;
        facilitySafetyVerified: boolean;
        caregiverQualificationVerified: boolean;
        capacityVerified: boolean;
        operatingHoursVerified: boolean;
        ageGroupsVerified: boolean;
      };
      safetyComplianceNotes?: string;
      activateListing?: boolean;
      expiresAt?: string;
    }
  ) {
    const { data } = await adminAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/admin/center-verifications/${centerId}/approve`,
      payload
    );
    return data.data;
  },

  async reject(
    centerId: string,
    payload: {
      rejectionReason: string;
      reviewComments?: string;
      suspendCenter?: boolean;
    }
  ) {
    const { data } = await adminAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/admin/center-verifications/${centerId}/reject`,
      payload
    );
    return data.data;
  },

  async requestDocuments(
    centerId: string,
    payload: { requestedDocuments: string[]; reviewComments: string }
  ) {
    const { data } = await adminAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/admin/center-verifications/${centerId}/request-documents`,
      payload
    );
    return data.data;
  },
};

export const caregiverVerifications = {
  async list(params?: {
    status?: string;
    search?: string;
    providerId?: string;
    centerId?: string;
  }) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminCaregiverVerificationItem[]>
    >("/admin/caregiver-verifications", { params });
    return data.data;
  },

  async getById(id: string) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminCaregiverVerificationItem>
    >(`/admin/caregiver-verifications/${id}`);
    return data.data;
  },

  async approve(
    caregiverId: string,
    payload: {
      reviewComments: string;
      checklistState: {
        backgroundScreeningVerified: boolean;
        credentialsVerified: boolean;
      };
      expiresAt?: string;
    }
  ) {
    const { data } = await adminAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/admin/caregiver-verifications/${caregiverId}/approve`,
      payload
    );
    return data.data;
  },

  async reject(
    caregiverId: string,
    payload: {
      rejectionReason: string;
      reviewComments?: string;
      suspendCaregiver?: boolean;
    }
  ) {
    const { data } = await adminAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/admin/caregiver-verifications/${caregiverId}/reject`,
      payload
    );
    return data.data;
  },
};

export interface AdminDocumentDiagnosticsStatus {
  storageDriver: "s3" | "local" | "unconfigured";
  uploadsEnabled: boolean;
  storageMessage: string;
  scannerConfigured: boolean;
  maxUploadSizeBytes: number;
  productionReady: boolean;
}

export const verificationDocuments = {
  async getStatus() {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminDocumentDiagnosticsStatus>
    >("/admin/verification-documents/diagnostics/status");
    return data.data;
  },

  async list(params?: {
    status?: string;
    providerId?: string;
    centerId?: string;
    caregiverId?: string;
    search?: string;
  }) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminVerificationDocumentItem[]>
    >("/admin/verification-documents", { params });
    return data.data;
  },

  async getById(id: string) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminVerificationDocumentItem>
    >(`/admin/verification-documents/${id}`);
    return data.data;
  },

  async upload(
    payload:
      | FormData
      | {
          providerId: string;
          centerId?: string | null;
          caregiverId?: string | null;
          documentCategory: DocumentScopeCategory;
          documentType: string;
          documentTitle: string;
          fileName: string;
          mimeType?: "application/pdf" | "image/png" | "image/jpeg";
          fileBase64: string;
          expiresAt?: string | null;
        },
    options?: {
      onUploadProgress?: (percent: number) => void;
    }
  ) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<{
        documentId: string;
        malwareScanStatus: MalwareScanStatus | string;
        status: string;
        scannerConfigured: boolean;
        storageDriver?: string;
      }>
    >("/admin/verification-documents/upload", payload, {
      onUploadProgress: options?.onUploadProgress
        ? (evt) => {
            const total = evt.total || 0;
            if (total > 0) {
              const pct = Math.min(100, Math.round((evt.loaded / total) * 100));
              options.onUploadProgress?.(pct);
            }
          }
        : undefined,
    });
    return data.data;
  },

  async scan(documentId: string) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<{
        documentId: string;
        malwareScanStatus: MalwareScanStatus | string;
        malwareScanProvider: string | null;
        malwareScannedAt: string | null;
        malwareScanResult: string | null;
        configured: boolean;
      }>
    >(`/admin/verification-documents/${documentId}/scan`, {});
    return data.data;
  },

  async approve(
    documentId: string,
    payload: {
      reviewNotes: string;
      evidenceReviewed: true;
      reviewedChecksumSha256?: string;
      expiresAt?: string;
    }
  ) {
    const { data } = await adminAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/admin/verification-documents/${documentId}/approve`,
      payload
    );
    return data.data;
  },

  async reject(
    documentId: string,
    payload: {
      rejectionReason: string;
      reviewNotes?: string;
      requestReplacement?: boolean;
    }
  ) {
    const { data } = await adminAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/admin/verification-documents/${documentId}/reject`,
      payload
    );
    return data.data;
  },
};

// ==========================================
// 6. centers module
// ==========================================
export interface AdminCenterListItem {
  id: string;
  providerId: string;
  providerName: string;
  providerVerificationStatus?: VerificationStatus;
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
  timezone?: string | null;
  is24x7: boolean;
  overnightEnabled?: boolean;
  currency?: string | null;
  approvedCapacity: number;
  currentOccupancy: number;
  hourlyRate: string;
  dailyRate: string;
  verificationStatus: VerificationStatus;
  listingStatus: CenterListingStatus;
  verifiedBy?: string | null;
  verifiedAt?: string | null;
  verificationExpiresAt?: string | null;
  reviewComments?: string | null;
  rejectionReason?: string | null;
  suspendedReason: string | null;
  rating: string | null;
  caregiversCount: number;
  verifiedCaregiversCount?: number;
  openIncidentsCount: number;
  createdAt: string;
}

export interface AdminCenterDetail extends AdminCenterListItem {
  approvalEligibility?: {
    eligible: boolean;
    reasons: string[];
    eligibleCaregiversCount: number;
  };
  caregivers: Array<{
    id: string;
    fullName: string;
    email: string;
    phone: string | null;
    roleTitle: string;
    certifications: string[];
    backgroundCheckStatus: string;
    yearsExperience: number;
    isActive: boolean;
    verifiedBy?: string | null;
    verifiedAt?: string | null;
    verificationExpiresAt?: string | null;
    reviewComments?: string | null;
    rejectionReason?: string | null;
  }>;
  documents?: AdminVerificationDocumentItem[];
  reviewHistory?: AdminVerificationReviewHistoryItem[];
  capacityRules: Array<{
    id: string;
    ageGroup: string;
    maxChildren: number;
    caregiverRatio: string;
    isActive: boolean;
  }>;
  incidents: Array<{
    id: string;
    incidentReference: string;
    title: string;
    category: string;
    severity: IncidentSeverity;
    status: IncidentStatus;
    occurredAt: string;
  }>;
  activeBookingsCount: number;
}

export const centers = {
  async list(params?: {
    search?: string;
    listingStatus?: string;
    verificationStatus?: string;
    city?: string;
  }) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminCenterListItem[]>
    >("/admin/centers", { params });
    return data.data;
  },

  async getById(id: string) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminCenterDetail>
    >(`/admin/centers/${id}`);
    return data.data;
  },

  async updateStatus(
    id: string,
    payload: { listingStatus: CenterListingStatus; reason: string }
  ) {
    const { data } = await adminAxiosClient.patch<ApiSuccessResponse<unknown>>(
      `/admin/centers/${id}/status`,
      payload
    );
    return data.data;
  },
};

// ==========================================
// 7. bookings, availability, capacity, caregiverScheduling & attendance modules
// ==========================================
export interface BookingPriceBreakdown {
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

export interface AdminBookingListItem {
  id: string;
  bookingReference: string;
  parentId: string;
  parentName: string;
  parentEmail: string;
  childId?: string;
  childAgeGroup: string;
  providerId: string;
  providerName: string;
  centerId: string;
  centerName: string;
  centerTimezone?: string | null;
  centerCapacity: number;
  centerOccupancy: number;
  capacityWarning: boolean;
  status: BookingStatus;
  careType: string;
  startTime: string;
  endTime: string;
  totalAmount: string;
  currency?: string | null;
  paymentStatus: string;
  hasConflict: boolean;
  staffingFlagged?: boolean;
  staffingFlagReason?: string | null;
  cancellationReason: string | null;
  checkedInAt?: string | null;
  checkedOutAt?: string | null;
  disputesCount: number;
  allowedTransitions: string[];
  createdAt: string;
}

export interface AdminBookingDetail {
  id: string;
  bookingReference: string;
  status: BookingStatus;
  careType: string;
  ageGroup?: string | null;
  startTime: string;
  endTime: string;
  totalAmount: string;
  currency?: string | null;
  pricingSnapshot?: BookingPriceBreakdown | null;
  paymentStatus: string;
  hasConflict: boolean;
  staffingFlagged?: boolean;
  staffingFlagReason?: string | null;
  cancellationReason: string | null;
  cancelledAt?: string | null;
  expiredAt?: string | null;
  checkedInAt?: string | null;
  checkedOutAt?: string | null;
  notes: string | null;
  allowedTransitions: string[];
  parent: {
    id: string;
    name: string;
    email: string;
    phone: string | null;
    emailVerified?: boolean;
  } | null;
  childSummary: {
    id: string;
    displayInitial: string;
    ageGroup: string;
    ageMonths: number;
    hasDateOfBirth?: boolean;
    ageVerificationSource?: string | null;
  } | null;
  ageEligibility?: {
    eligible: boolean;
    reliableForConfirmation: boolean;
    calculatedAgeMonthsAtStart: number | null;
    calculatedAgeMonthsAtEnd: number | null;
    ageCalculationBasis: string;
    matchedAgeGroup: string | null;
    crossedAgeGroupThreshold: boolean;
    reasons: string[];
    warnings: string[];
  } | null;
  authorizedPickups?: AdminAuthorizedPickupItem[];
  emergencyPickupRequests?: AdminEmergencyPickupRequest[];
  notifications?: AdminNotificationOutboxItem[];
  center: {
    id: string;
    name: string;
    city: string;
    timezone?: string | null;
    approvedCapacity: number;
    currentOccupancy: number;
  } | null;
  provider: {
    id: string;
    organizationName: string;
  } | null;
  allocations?: Array<{
    id: string;
    ageGroup: string;
    allocationStart: string;
    allocationEnd: string;
    capacityUnits: number;
    status: string;
    holdExpiresAt: string | null;
    releasedAt: string | null;
    releaseReason: string | null;
  }>;
  assignedCaregivers?: Array<{
    assignmentId: string;
    caregiverId: string;
    shiftId?: string | null;
    fullName: string;
    roleTitle: string;
    verificationStatus: string;
    assignedStart: string;
    assignedEnd: string;
    status: string;
  }>;
  attendanceEvents?: Array<{
    id: string;
    eventType: AttendanceEventType | string;
    eventTimestamp: string;
    performedByName: string;
    performedByRole: string;
    authorizedGuardianName: string | null;
    authorizedGuardianRelationship: string | null;
    pickupVerificationMethod: string | null;
    pickupVerified: boolean;
    notes: string | null;
    correctsEventId: string | null;
    correctionMetadata: Record<string, unknown> | null;
    createdAt: string;
  }>;
  history: Array<{
    id: string;
    fromStatus: BookingStatus | null;
    toStatus: BookingStatus;
    changedByName: string;
    reason: string;
    createdAt: string;
  }>;
  disputes: Array<{
    id: string;
    disputeReference: string;
    reason: string;
    description: string;
    status: string;
    resolutionNotes: string | null;
    createdAt: string;
  }>;
}

export interface CenterAvailabilityResponse {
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
  quotePreview: BookingPriceBreakdown | null;
  unavailabilityReasons: string[];
  configurationWarnings: string[];
  transactionalRevalidationRequired: true;
  calculatedAt: string;
}

export interface CenterCapacityUtilizationResponse {
  centerId: string;
  centerName: string;
  timezone: string | null;
  interval: { startTime: string; endTime: string };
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

export interface CenterAvailabilityExceptionItem {
  id: string;
  centerId: string;
  startTime: string;
  endTime: string;
  exceptionType: AvailabilityExceptionType;
  reason: string;
  reducedCapacity: number | null;
  specialOpenTime: string | null;
  specialCloseTime: string | null;
  blocksOvernight: boolean;
  isActive: boolean;
  createdAt: string;
}

export interface CenterCaregiverCoverageResponse {
  centerId: string;
  centerName: string;
  timezone: string | null;
  interval: { startTime: string; endTime: string };
  eligibleCaregiversScheduledCount: number;
  roster: Array<{
    caregiverId: string;
    fullName: string;
    roleTitle: string;
    backgroundCheckStatus: string;
    isActive: boolean;
    verificationExpiresAt: string | null;
    eligibleForInterval: boolean;
    ineligibilityReasons: string[];
    shifts: Array<{
      id: string;
      shiftStart: string;
      shiftEnd: string;
      status: CaregiverShiftStatus | string;
      supportedAgeGroups: string[];
      maxConcurrentChildren: number;
      breaks: Array<{ start: string; end: string; reason?: string }>;
    }>;
    activeAssignmentsCount: number;
  }>;
  staffingFlaggedBookings: Array<{
    id: string;
    bookingReference: string;
    status: BookingStatus;
    startTime: string;
    endTime: string;
    staffingFlagReason: string | null;
  }>;
}

export interface CenterAttendanceSummaryResponse {
  centerId: string;
  centerName: string;
  timezone: string | null;
  approvedCapacity: number;
  physicalOccupancy: number;
  overdueCheckoutsCount: number;
  expectedArrivalsCount: number;
  expectedArrivals: CenterAttendanceBookingItem[];
  checkedIn: CenterAttendanceBookingItem[];
  overdueCheckouts: CenterAttendanceBookingItem[];
  completedCheckouts: CenterAttendanceBookingItem[];
  noShows: CenterAttendanceBookingItem[];
  latePickups: Array<{
    id: string;
    bookingId: string;
    eventTimestamp: string;
    authorizedGuardianName: string | null;
    notes: string | null;
  }>;
  corrections: Array<{
    id: string;
    bookingId: string;
    eventTimestamp: string;
    correctsEventId: string | null;
    correctionMetadata: Record<string, unknown> | null;
    notes: string | null;
  }>;
  calculatedAt: string;
}

export interface CenterAttendanceBookingItem {
  bookingId: string;
  bookingReference: string;
  status: BookingStatus;
  careType: string;
  ageGroup: string;
  childInitial: string;
  parentName: string;
  startTime: string;
  endTime: string;
  checkedInAt: string | null;
  checkedOutAt: string | null;
  overdueCheckout: boolean;
  noShowEligible: boolean;
}

export const availability = {
  async checkCenter(
    centerId: string,
    params: {
      startTime: string;
      endTime: string;
      careType: CareType;
      ageGroup: string;
      childrenCount?: number;
    }
  ) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<CenterAvailabilityResponse>
    >(`/admin/availability/centers/${centerId}`, { params });
    return data.data;
  },

  async getSlots(
    centerId: string,
    params: {
      date: string;
      days?: number;
      careType: CareType;
      ageGroup: string;
      slotDurationMinutes?: number;
      childrenCount?: number;
    }
  ) {
    const { data } = await adminAxiosClient.get<ApiSuccessResponse<unknown>>(
      `/admin/availability/centers/${centerId}/slots`,
      { params }
    );
    return data.data;
  },

  async getCapacity(
    centerId: string,
    params?: { startTime?: string; endTime?: string }
  ) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<CenterCapacityUtilizationResponse>
    >(`/admin/availability/centers/${centerId}/capacity`, { params });
    return data.data;
  },
};

export const centerCapacity = {
  async getRules(centerId: string) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<{
        centerId: string;
        centerName: string;
        approvedCapacity: number;
        rules: Array<{
          id: string;
          ageGroup: string;
          maxChildren: number;
          caregiverRatio: string;
          staffCount: number | null;
          childrenPerStaff: number | null;
          isActive: boolean;
        }>;
      }>
    >(`/admin/centers/${centerId}/capacity-rules`);
    return data.data;
  },

  async updateRules(
    centerId: string,
    payload: {
      rules: Array<{
        ageGroup: string;
        maxChildren: number;
        caregiverRatio: string;
        staffCount?: number;
        childrenPerStaff?: number;
        isActive?: boolean;
      }>;
      reason: string;
    }
  ) {
    const { data } = await adminAxiosClient.patch<ApiSuccessResponse<unknown>>(
      `/admin/centers/${centerId}/capacity-rules`,
      payload
    );
    return data.data;
  },

  async getUtilization(
    centerId: string,
    params?: { startTime?: string; endTime?: string }
  ) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<CenterCapacityUtilizationResponse>
    >(`/admin/centers/${centerId}/capacity-utilization`, { params });
    return data.data;
  },

  async getAvailabilityRules(centerId: string) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<{
        centerId: string;
        centerName: string;
        timezone: string | null;
        overnightEnabled: boolean;
        rules: Array<{
          id: string;
          dayOfWeek: number;
          openTime: string;
          closeTime: string;
          isClosed: boolean;
          supportsOvernight: boolean;
          supportedCareTypes: string[];
          minDurationMinutes: number | null;
          maxDurationMinutes: number | null;
          fullDayStartTime: string | null;
          fullDayEndTime: string | null;
          overnightStartTime: string | null;
          overnightEndTime: string | null;
          bookingCutoffMinutes: number;
        }>;
      }>
    >(`/admin/centers/${centerId}/availability-rules`);
    return data.data;
  },

  async updateAvailabilityRules(
    centerId: string,
    payload: {
      timezone?: string;
      overnightEnabled?: boolean;
      rules: Array<{
        dayOfWeek: number;
        openTime: string;
        closeTime: string;
        isClosed?: boolean;
        supportsOvernight?: boolean;
        supportedCareTypes: CareType[];
        minDurationMinutes?: number | null;
        maxDurationMinutes?: number | null;
        fullDayStartTime?: string | null;
        fullDayEndTime?: string | null;
        overnightStartTime?: string | null;
        overnightEndTime?: string | null;
        bookingCutoffMinutes?: number;
      }>;
      reason: string;
    }
  ) {
    const { data } = await adminAxiosClient.patch<ApiSuccessResponse<unknown>>(
      `/admin/centers/${centerId}/availability-rules`,
      payload
    );
    return data.data;
  },

  async listExceptions(
    centerId: string,
    params?: { startTime?: string; endTime?: string }
  ) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<CenterAvailabilityExceptionItem[]>
    >(`/admin/centers/${centerId}/availability-exceptions`, { params });
    return data.data;
  },

  async createException(
    centerId: string,
    payload: {
      startTime: string;
      endTime: string;
      exceptionType: AvailabilityExceptionType;
      reason: string;
      reducedCapacity?: number | null;
      specialOpenTime?: string | null;
      specialCloseTime?: string | null;
      blocksOvernight?: boolean;
    }
  ) {
    const { data } = await adminAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/admin/centers/${centerId}/availability-exceptions`,
      payload
    );
    return data.data;
  },

  async getBookingPolicy(centerId: string) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<{
        center: {
          id: string;
          name: string;
          timezone: string | null;
          overnightEnabled: boolean;
          currency: string | null;
        };
        policy: {
          id: string;
          policyVersion: number;
          currency: string;
          hourlyRate: string | null;
          fullDayRate: string | null;
          overnightRate: string | null;
          minimumCharge: string;
          roundingIncrementMinutes: number;
          fullDayWindowStart: string | null;
          fullDayWindowEnd: string | null;
          overnightWindowStart: string | null;
          overnightWindowEnd: string | null;
          checkInEarlyGraceMinutes: number;
          checkInLateGraceMinutes: number;
          checkOutGraceMinutes: number;
          noShowCutoffMinutes: number;
          cancellationCutoffMinutes: number;
          modificationCutoffMinutes: number;
          overnightSafetyPolicyVerified: boolean;
          cancellationPolicyText: string | null;
        } | null;
      }>
    >(`/admin/centers/${centerId}/booking-policy`);
    return data.data;
  },

  async updateBookingPolicy(
    centerId: string,
    payload: {
      currency: string;
      hourlyRate?: string | null;
      fullDayRate?: string | null;
      overnightRate?: string | null;
      minimumCharge?: string;
      roundingIncrementMinutes?: number;
      fullDayWindowStart?: string | null;
      fullDayWindowEnd?: string | null;
      overnightWindowStart?: string | null;
      overnightWindowEnd?: string | null;
      overnightSafetyPolicyVerified?: boolean;
      cancellationCutoffMinutes?: number;
      modificationCutoffMinutes?: number;
      cancellationPolicyText?: string | null;
      reason: string;
    }
  ) {
    const { data } = await adminAxiosClient.patch<ApiSuccessResponse<unknown>>(
      `/admin/centers/${centerId}/booking-policy`,
      payload
    );
    return data.data;
  },
};

export const caregiverScheduling = {
  async getCenterCoverage(
    centerId: string,
    params?: { startTime?: string; endTime?: string }
  ) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<CenterCaregiverCoverageResponse>
    >(`/admin/centers/${centerId}/caregiver-coverage`, { params });
    return data.data;
  },

  async listShifts(
    caregiverId: string,
    params?: { startTime?: string; endTime?: string }
  ) {
    const { data } = await adminAxiosClient.get<ApiSuccessResponse<unknown>>(
      `/admin/caregivers/${caregiverId}/shifts`,
      { params }
    );
    return data.data;
  },

  async createShift(
    caregiverId: string,
    payload: {
      centerId?: string;
      shiftStart: string;
      shiftEnd: string;
      supportedAgeGroups: string[];
      maxConcurrentChildren: number;
      breaks?: Array<{ start: string; end: string; reason?: string }>;
      notes?: string;
    }
  ) {
    const { data } = await adminAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/admin/caregivers/${caregiverId}/shifts`,
      payload
    );
    return data.data;
  },

  async updateShift(
    shiftId: string,
    payload: {
      shiftStart?: string;
      shiftEnd?: string;
      status?: CaregiverShiftStatus;
      supportedAgeGroups?: string[];
      maxConcurrentChildren?: number;
      notes?: string;
      reason?: string;
    }
  ) {
    const { data } = await adminAxiosClient.patch<ApiSuccessResponse<unknown>>(
      `/admin/caregiver-shifts/${shiftId}`,
      payload
    );
    return data.data;
  },

  async cancelShift(shiftId: string, reason?: string) {
    const { data } = await adminAxiosClient.delete<ApiSuccessResponse<unknown>>(
      `/admin/caregiver-shifts/${shiftId}`,
      { data: { reason } }
    );
    return data.data;
  },

  async assignToBooking(
    bookingId: string,
    payload: { caregiverId: string; shiftId?: string; reason?: string }
  ) {
    const { data } = await adminAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/admin/bookings/${bookingId}/assign-caregiver`,
      payload
    );
    return data.data;
  },
};

export interface AdminAuthorizedPickupItem {
  id: string;
  childId: string;
  parentId: string;
  centerId: string | null;
  pickupPersonName: string;
  relationship: string;
  maskedContactPhone: string | null;
  verificationMethod: string;
  hasGuardianPin: boolean;
  authorizationStatus: "PENDING_GUARDIAN" | "ACTIVE" | "REVOKED" | "EXPIRED" | string;
  effectiveStatus: "PENDING_GUARDIAN" | "ACTIVE" | "REVOKED" | "EXPIRED" | string;
  authorizationSource: string;
  guardianConfirmedAt: string | null;
  challengeVersion?: number;
  guardianOtpDeliveryStatus?:
    | "NONE"
    | "PENDING"
    | "SENT"
    | "FAILED"
    | "RETRY_SCHEDULED"
    | "BLOCKED_UNVERIFIED_EMAIL"
    | string;
  guardianOtpDeliveryError?: string | null;
  challengeExpiresAt?: string | null;
  isChallengeExpired?: boolean;
  challengeAttempts?: number;
  challengeMaxAttempts?: number;
  isChallengeLocked?: boolean;
  resendAvailableAt?: string | null;
  canResendChallenge?: boolean;
  effectiveFrom: string;
  expiresAt: string | null;
  isExpired: boolean;
  revokedAt: string | null;
  revokedReason: string | null;
  createdAt: string;
}

export interface AdminEmergencyPickupRequest {
  id: string;
  bookingId: string;
  bookingReference?: string;
  childId: string;
  childDisplayInitial?: string;
  centerId: string;
  centerName?: string;
  requestingAdminId: string;
  requestingAdminName?: string;
  requestingAdminEmail?: string;
  pickupPersonName: string;
  pickupPersonRelationship: string;
  verificationMethod: string;
  identityDocumentVerified: boolean;
  identityVerificationNotes: string;
  reason: string;
  status: string;
  effectiveStatus: string;
  secondAdminId: string | null;
  secondAdminName?: string | null;
  secondAdminEmail?: string | null;
  reviewDecision: "APPROVED" | "REJECTED" | null;
  reviewNotes: string | null;
  secondAdminStepUpVerified: boolean;
  reviewedAt: string | null;
  expiresAt: string;
  isExpired: boolean;
  consumedAt: string | null;
  consumedByAdminId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminSecurityAuditOutboxMetrics {
  pendingCount: number;
  processingCount: number;
  retryScheduledCount: number;
  deliveredCount: number;
  deadLetterCount: number;
  inMemoryDegradedCount: number;
  oldestPendingAgeSeconds: number | null;
  lastSuccessfulFlushAt: string | null;
  lastFailedFlushAt: string | null;
}

export interface AdminMaintenanceTelemetry {
  pendingOutboxCount: number;
  retryableOutboxCount: number;
  permanentlyFailedOutboxCount: number;
  pendingGuardianOtpCount: number;
  failedGuardianOtpCount: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastTriggerSource: string | null;
  lastRunDurationMs: number | null;
  lastOutboxDeliveredCount: number;
  lastExpiredHoldsCleanedCount: number;
  lastExpiredEmergencyRequestsCount: number;
  lastErrorSummary: string | null;
  schedulerSecretConfigured: boolean;
  securityAuditOutbox?: AdminSecurityAuditOutboxMetrics;
}

export interface AdminNotificationOutboxItem {
  id: string;
  bookingId: string;
  eventType: string;
  status: string;
  inAppStatus: string;
  inAppDeliveredAt: string | null;
  emailStatus: string;
  maskedRecipientEmail: string | null;
  attempts: number;
  emailAttempts: number;
  maxAttempts: number;
  retryEligible: boolean;
  nextAttemptAt: string;
  lastError: string | null;
  deliveredAt: string | null;
  createdAt: string;
}

export interface HistoricalBookingReconciliationReport {
  generatedAt: string;
  readOnly: true;
  totalExistingBookings: number;
  historicalBookingsPreservedWithoutFabricatedAllocations: number;
  futureActiveBookingsMissingAllocationCount: number;
  safeToBackfillCount: number;
  conflictingOrInvalidCount: number;
  diagnostics: {
    futureConfirmedWithoutAllocationsIds: string[];
    checkedInWithoutAllocationsIds: string[];
    duplicateActiveAllocationsBookingIds: string[];
    invalidTimeIntervalIds: string[];
    centersMissingAgeGroupRules: Array<{ centerId: string; name: string }>;
    missingCaregiverCoverageBookingIds: string[];
    potentialCapacityConflictBookingIds: string[];
    orphanedAssignmentIds: string[];
    allocationStatusMismatchBookingIds: string[];
    manualReviewRequiredBookingIds: string[];
  };
  proposedPlan: Array<{
    bookingId: string;
    bookingReference: string;
    centerId: string;
    status: string;
    action: string;
    safeToExecuteAutomatically: boolean;
    proposedAgeGroup: string | null;
    details: string;
    blockingReasons: string[];
  }>;
  remediationGuidance: string[];
}

export const pickupAuthorizations = {
  async listForChild(childId: string) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<{
        childId: string;
        registeredParent: {
          id: string;
          name: string;
          status: string;
        } | null;
        pickups: AdminAuthorizedPickupItem[];
      }>
    >(`/admin/children/${childId}/authorized-pickups`);
    return data.data;
  },

  async createForChild(
    childId: string,
    payload: {
      centerId?: string | null;
      pickupPersonName: string;
      relationship: string;
      contactPhone?: string | null;
      verificationMethod?:
        | "GOVERNMENT_ID"
        | "GUARDIAN_PIN"
        | "AUTHORIZED_PICKUP_LIST";
      guardianPin?: string | null;
      effectiveFrom?: string;
      expiresAt?: string | null;
    }
  ) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<{
        pickup: AdminAuthorizedPickupItem;
        guardianConfirmationRequired: boolean;
        otpDispatched: boolean;
        deliveryStatus: string;
        deliveryMessage: string;
        challengeExpiresInSeconds: number | null;
      }>
    >(`/admin/children/${childId}/authorized-pickups`, payload);
    return data.data;
  },

  async resendChallenge(pickupId: string) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<{
        pickup: AdminAuthorizedPickupItem;
        otpDispatched: boolean;
        deliveryStatus: string;
        deliveryMessage: string;
        challengeExpiresInSeconds: number | null;
      }>
    >(`/admin/authorized-pickups/${pickupId}/resend-challenge`, {});
    return data.data;
  },

  async confirmGuardian(
    pickupId: string,
    payload: {
      guardianVerificationCode: string;
      guardianConfirmationToken?: string;
    }
  ) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<AdminAuthorizedPickupItem>
    >(`/admin/authorized-pickups/${pickupId}/confirm-guardian`, payload);
    return data.data;
  },

  async revoke(pickupId: string, payload: { reason: string }) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<AdminAuthorizedPickupItem>
    >(`/admin/authorized-pickups/${pickupId}/revoke`, payload);
    return data.data;
  },
};

export const emergencyPickups = {
  async list(params?: {
    bookingId?: string;
    centerId?: string;
    status?: string;
    limit?: number;
  }) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminEmergencyPickupRequest[]>
    >("/admin/emergency-pickup-requests", { params });
    return data.data;
  },

  async listForBooking(bookingId: string) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminEmergencyPickupRequest[]>
    >(`/admin/bookings/${bookingId}/emergency-pickup-requests`);
    return data.data;
  },

  async createForBooking(
    bookingId: string,
    payload: {
      centerId?: string;
      childId?: string;
      pickupPersonName: string;
      pickupPersonRelationship: string;
      verificationMethod?: string;
      identityDocumentVerified: boolean;
      identityVerificationNotes: string;
      reason: string;
      expiresInMinutes?: number;
    }
  ) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<AdminEmergencyPickupRequest>
    >(`/admin/bookings/${bookingId}/emergency-pickup-requests`, payload);
    return data.data;
  },

  async review(
    requestId: string,
    payload: {
      decision: "APPROVED" | "REJECTED";
      reviewNotes: string;
      stepUpOtp?: string;
    }
  ) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<AdminEmergencyPickupRequest>
    >(`/admin/emergency-pickup-requests/${requestId}/review`, payload);
    return data.data;
  },
};

export const childEligibility = {
  async check(
    childId: string,
    params: { centerId: string; startTime?: string; endTime?: string }
  ) {
    const { data } = await adminAxiosClient.get<ApiSuccessResponse<unknown>>(
      `/admin/children/${childId}/eligibility`,
      { params }
    );
    return data.data;
  },

  async updateAgeVerification(
    childId: string,
    payload: {
      dateOfBirth?: string | null;
      ageMonths?: number;
      ageVerificationSource:
        | "PARENT_DECLARED"
        | "DOCUMENT_VERIFIED"
        | "ADMIN_VERIFIED";
      reason: string;
    }
  ) {
    const { data } = await adminAxiosClient.patch<ApiSuccessResponse<unknown>>(
      `/admin/children/${childId}/age-verification`,
      payload
    );
    return data.data;
  },
};

export const attendance = {
  async checkIn(
    bookingId: string,
    payload: {
      centerId?: string;
      childId?: string;
      actualTimestamp?: string;
      authorizedGuardianName: string;
      authorizedGuardianRelationship: string;
      notes?: string;
      idempotencyKey?: string;
    }
  ) {
    const { data } = await adminAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/admin/bookings/${bookingId}/check-in`,
      payload,
      payload.idempotencyKey
        ? { headers: { "Idempotency-Key": payload.idempotencyKey } }
        : undefined
    );
    return data.data;
  },

  async checkOut(
    bookingId: string,
    payload: {
      centerId?: string;
      childId?: string;
      actualTimestamp?: string;
      authorizedGuardianName: string;
      authorizedGuardianRelationship: string;
      pickupVerificationMethod:
        | "GOVERNMENT_ID"
        | "GUARDIAN_PIN"
        | "AUTHORIZED_PICKUP_LIST"
        | "ADMIN_VERIFIED_OVERRIDE";
      pickupVerified: boolean;
      authorizedPickupId?: string | null;
      guardianPin?: string;
      emergencyOverride?: {
        emergencyRequestId: string;
        identityDocumentVerified: boolean;
      };
      notes?: string;
      idempotencyKey?: string;
    }
  ) {
    const { data } = await adminAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/admin/bookings/${bookingId}/check-out`,
      payload,
      payload.idempotencyKey
        ? { headers: { "Idempotency-Key": payload.idempotencyKey } }
        : undefined
    );
    return data.data;
  },

  async getBookingAttendance(bookingId: string) {
    const { data } = await adminAxiosClient.get<ApiSuccessResponse<unknown>>(
      `/admin/bookings/${bookingId}/attendance`
    );
    return data.data;
  },

  async recordCorrection(
    bookingId: string,
    payload: {
      correctsEventId?: string | null;
      correctedEventType:
        | "CHECK_IN"
        | "CHECK_OUT"
        | "LATE_CHECK_IN"
        | "LATE_PICKUP"
        | "NO_SHOW";
      correctedTimestamp: string;
      reason: string;
      authorizedGuardianName?: string;
      notes?: string;
    }
  ) {
    const { data } = await adminAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/admin/bookings/${bookingId}/attendance/corrections`,
      payload
    );
    return data.data;
  },

  async getCenterAttendance(centerId: string) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<CenterAttendanceSummaryResponse>
    >(`/admin/centers/${centerId}/attendance`);
    return data.data;
  },
};

export const bookings = {
  async list(params?: {
    search?: string;
    status?: string;
    centerId?: string;
    providerId?: string;
    careType?: string;
    startDate?: string;
    endDate?: string;
    limit?: number;
  }) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminBookingListItem[]>
    >("/admin/bookings", { params });
    return data.data;
  },

  async create(
    payload: {
      parentId: string;
      childId: string;
      centerId: string;
      careType: CareType;
      startTime: string;
      endTime: string;
      notes?: string;
      idempotencyKey?: string;
      createTemporaryHold?: boolean;
      confirmImmediately?: boolean;
      caregiverIds?: string[];
    },
    idempotencyKey?: string
  ) {
    const key = idempotencyKey ?? payload.idempotencyKey;
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<AdminBookingDetail>
    >("/admin/bookings", payload, key ? { headers: { "Idempotency-Key": key } } : undefined);
    return data.data;
  },

  async getById(id: string) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminBookingDetail>
    >(`/admin/bookings/${id}`);
    return data.data;
  },

  async getHistory(id: string) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminBookingDetail["history"]>
    >(`/admin/bookings/${id}/history`);
    return data.data;
  },

  async getAllocations(id: string) {
    const { data } = await adminAxiosClient.get<ApiSuccessResponse<unknown>>(
      `/admin/bookings/${id}/allocations`
    );
    return data.data;
  },

  async getQuote(id: string) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<{
        bookingId: string;
        bookingReference: string;
        lockedSnapshot: boolean;
        quote: BookingPriceBreakdown;
      }>
    >(`/admin/bookings/${id}/quote`);
    return data.data;
  },

  async confirm(
    id: string,
    payload?: {
      reason?: string;
      caregiverIds?: string[];
      idempotencyKey?: string;
    }
  ) {
    const key = payload?.idempotencyKey;
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<AdminBookingDetail>
    >(
      `/admin/bookings/${id}/confirm`,
      payload ?? {},
      key ? { headers: { "Idempotency-Key": key } } : undefined
    );
    return data.data;
  },

  async reject(id: string, payload: { reason: string }) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<AdminBookingDetail>
    >(`/admin/bookings/${id}/reject`, payload);
    return data.data;
  },

  async cancel(
    id: string,
    payload: { reason: string; bypassCutoff?: boolean },
    idempotencyKey?: string
  ) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<AdminBookingDetail>
    >(
      `/admin/bookings/${id}/cancel`,
      payload,
      idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : undefined
    );
    return data.data;
  },

  async reschedule(
    id: string,
    payload: {
      newStartTime: string;
      newEndTime: string;
      newCareType?: CareType;
      reason: string;
      caregiverIds?: string[];
      bypassCutoff?: boolean;
    }
  ) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<AdminBookingDetail>
    >(`/admin/bookings/${id}/reschedule`, payload);
    return data.data;
  },

  async transitionStatus(
    id: string,
    payload: { status: BookingStatus; reason: string }
  ) {
    const { data } = await adminAxiosClient.patch<
      ApiSuccessResponse<AdminBookingDetail>
    >(`/admin/bookings/${id}/status`, payload);
    return data.data;
  },

  async listNotificationOutbox(params?: {
    bookingId?: string;
    status?: string;
    limit?: number;
  }) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminNotificationOutboxItem[]>
    >("/admin/bookings/notifications/outbox", { params });
    return data.data;
  },

  async processNotificationOutbox(payload?: {
    batchSize?: number;
    workerId?: string;
  }) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<{
        workerId: string;
        claimed: number;
        delivered: number;
        retryScheduled: number;
        permanentlyFailed: number;
      }>
    >("/admin/bookings/notifications/outbox/process", payload ?? {});
    return data.data;
  },

  async retryNotificationOutboxItem(
    outboxId: string,
    payload?: { reason?: string }
  ) {
    const { data } = await adminAxiosClient.post<ApiSuccessResponse<unknown>>(
      `/admin/bookings/notifications/outbox/${outboxId}/retry`,
      payload ?? {}
    );
    return data.data;
  },

  async cleanupExpiredHolds(payload?: {
    centerId?: string;
    batchSize?: number;
    dryRun?: boolean;
  }) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<{
        dryRun: boolean;
        scannedExpiredHolds: number;
        expiredAllocationIds: string[];
        preservedBookingIds: string[];
        cleanedAt: string;
      }>
    >("/admin/bookings/maintenance/cleanup-holds", payload ?? {});
    return data.data;
  },

  async getReconciliationReport() {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<HistoricalBookingReconciliationReport>
    >("/admin/bookings/diagnostics/reconciliation-report");
    return data.data;
  },

  async getMaintenanceStatus() {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminMaintenanceTelemetry>
    >("/admin/bookings/maintenance/status");
    return data.data;
  },

  async runMaintenanceCycle(payload?: {
    outboxBatchSize?: number;
    holdBatchSize?: number;
  }) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<{
        executed: boolean;
        skippedOverlappingRun: boolean;
        durationMs: number;
        outbox: {
          claimed: number;
          delivered: number;
          retryScheduled: number;
          permanentlyFailed: number;
        };
        holds: {
          scannedExpiredHolds: number;
          expiredHoldsCleaned: number;
        };
        expiredEmergencyRequestsCleaned: number;
        telemetry: AdminMaintenanceTelemetry;
      }>
    >("/admin/bookings/maintenance/run", payload ?? {});
    return data.data;
  },

  async executeReconciliation(payload: {
    dryRun?: boolean;
    confirmOperatorAuthorization?: boolean;
    reason: string;
  }) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<{
        dryRun: boolean;
        executedAt: string;
        plannedActionsCount: number;
        manualReviewCount: number;
        appliedAllocationsCreated: number;
        appliedAllocationsSynced: number;
        appliedDuplicatesReleased: number;
        appliedOrphanAssignmentsReleased: number;
        staleOrConflictingSkippedCount?: number;
        skippedStaleOrConflicting?: Array<{
          bookingId: string;
          bookingReference: string;
          action: string;
          reasons: string[];
        }>;
      }>
    >("/admin/bookings/diagnostics/reconcile", payload);
    return data.data;
  },
};

// ==========================================
// 8. incidents module
// ==========================================
export interface AdminIncidentListItem {
  id: string;
  incidentReference: string;
  centerId: string;
  centerName: string;
  bookingId: string | null;
  bookingReference: string | null;
  assignedAdminId: string | null;
  assignedAdminName: string;
  assignedAdminEmail: string | null;
  category: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  title: string;
  description: string;
  resolutionOutcome: string | null;
  occurredAt: string;
  resolvedAt: string | null;
  createdAt: string;
}

export interface AdminIncidentDetail extends AdminIncidentListItem {
  centerCity: string;
  availableAdmins: Array<{
    id: string;
    name: string;
    email: string;
    role: string;
  }>;
  activities: Array<{
    id: string;
    actionType: string;
    fromStatus: IncidentStatus | null;
    toStatus: IncidentStatus | null;
    note: string;
    actorName: string;
    actorEmail: string | null;
    createdAt: string;
  }>;
}

export const incidents = {
  async list(params?: {
    status?: string;
    severity?: string;
    category?: string;
    search?: string;
  }) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminIncidentListItem[]>
    >("/admin/incidents", { params });
    return data.data;
  },

  async getById(id: string) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminIncidentDetail>
    >(`/admin/incidents/${id}`);
    return data.data;
  },

  async updateStatus(
    id: string,
    payload: {
      status: IncidentStatus;
      assignedAdminId?: string | null;
      resolutionOutcome?: string;
      note: string;
    }
  ) {
    const { data } = await adminAxiosClient.patch<
      ApiSuccessResponse<AdminIncidentDetail>
    >(`/admin/incidents/${id}/status`, payload);
    return data.data;
  },

  async addNote(
    id: string,
    payload: { note: string; assignedAdminId?: string }
  ) {
    const { data } = await adminAxiosClient.post<
      ApiSuccessResponse<AdminIncidentDetail>
    >(`/admin/incidents/${id}/notes`, payload);
    return data.data;
  },
};

// ==========================================
// 9. reports & auditLogs module
// ==========================================
export interface AdminReportsSummary {
  financialSummary: {
    totalGrossBookingValue: string;
    paidBookingsCount: number;
    disputedBookingsCount: number;
    openDisputesCount: number;
    activeProviderSubscriptions: number;
  };
  complianceMetrics: {
    totalProviders: number;
    approvedProviders: number;
    pendingOrUnderReviewProviders: number;
    centers24x7Count: number;
    resolvedIncidentsCount: number;
    openIncidentsCount: number;
  };
  cityDistribution: Array<{
    city: string;
    centersCount: number;
    totalCapacity: number;
    totalOccupancy: number;
  }>;
  roleBreakdown: Array<{
    role: string;
    count: number;
  }>;
}

export interface AdminAuditLogEntry {
  id: string;
  adminUserId: string | null;
  adminEmail: string;
  action: string;
  entityType: string;
  entityId: string | null;
  summary: string;
  previousState: Record<string, unknown> | null;
  newState: Record<string, unknown> | null;
  ipAddress: string | null;
  integrityHash: string;
  createdAt: string;
}

export const reports = {
  async getSummary() {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminReportsSummary>
    >("/admin/reports");
    return data.data;
  },

  async listAuditLogs(params?: {
    action?: string;
    entityType?: string;
    search?: string;
    limit?: number;
  }) {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminAuditLogEntry[]>
    >("/admin/audit-logs", { params });
    return data.data;
  },
};

// ==========================================
// 10. settings module
// ==========================================
export interface AdminPlatformSettingItem {
  id: string;
  settingKey: string;
  settingValue: unknown;
  category: string;
  description: string | null;
  updatedAt: string;
}

export const settings = {
  async getAll() {
    const { data } = await adminAxiosClient.get<
      ApiSuccessResponse<AdminPlatformSettingItem[]>
    >("/admin/settings");
    return data.data;
  },

  async updateAll(
    items: Array<{
      settingKey: string;
      settingValue: unknown;
      category?:
        | "GENERAL"
        | "SECURITY"
        | "VERIFICATION"
        | "BOOKINGS"
        | "NOTIFICATIONS";
      description?: string;
    }>
  ) {
    const { data } = await adminAxiosClient.patch<
      ApiSuccessResponse<AdminPlatformSettingItem[]>
    >("/admin/settings", { settings: items });
    return data.data;
  },
};
