import { and, asc, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { db } from "../../config/db";
import {
  adminAuditLogs,
  bookings,
  centers,
  notifications,
  providers,
  providerVerifications,
  safetyIncidents,
  users,
  verificationDocuments,
} from "../../config/schema";
import type {
  BookingStatus,
  DashboardActivity,
  DashboardAnalytics,
  DashboardStats,
  IncidentSeverity,
  IncidentStatus,
  VerificationStatus,
} from "../../lib/admin/types";

const DASHBOARD_BOOKING_STATUSES: readonly BookingStatus[] = [
  "REQUESTED",
  "CONFIRMED",
  "CHECKED_IN",
  "COMPLETED",
  "CANCELLED",
  "REJECTED",
  "EXPIRED",
  "NO_SHOW",
] as const;

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value)));
}

/**
 * Computes headline dashboard statistics using single-row PostgreSQL SQL
 * `COUNT(*)` and `COUNT(*) FILTER (WHERE ...)` aggregates without loading
 * full tables into application memory.
 */
export async function getAdminDashboardStats(): Promise<DashboardStats> {
  const [
    userAggRows,
    providerAggRows,
    centerAggRows,
    bookingAggRows,
    verificationAggRows,
    incidentAggRows,
  ] = await Promise.all([
    db
      .select({
        totalUsers: sql<number>`count(*)::int`,
        totalParents: sql<number>`count(*) filter (where ${users.role} = 'PARENT')::int`,
      })
      .from(users),
    db
      .select({
        totalProviders: sql<number>`count(*)::int`,
        activeSubscriptions: sql<number>`count(*) filter (where ${providers.subscriptionActive} = true)::int`,
      })
      .from(providers),
    db
      .select({
        totalCenters: sql<number>`count(*)::int`,
      })
      .from(centers),
    db
      .select({
        totalBookings: sql<number>`count(*)::int`,
      })
      .from(bookings),
    db
      .select({
        pendingVerifications: sql<number>`count(*) filter (where ${providerVerifications.status} in ('PENDING', 'UNDER_REVIEW'))::int`,
      })
      .from(providerVerifications),
    db
      .select({
        openIncidents: sql<number>`count(*) filter (where ${safetyIncidents.status} not in ('RESOLVED', 'CLOSED'))::int`,
      })
      .from(safetyIncidents),
  ]);

  return {
    totalUsers: Number(userAggRows[0]?.totalUsers ?? 0),
    totalParents: Number(userAggRows[0]?.totalParents ?? 0),
    totalProviders: Number(providerAggRows[0]?.totalProviders ?? 0),
    totalCenters: Number(centerAggRows[0]?.totalCenters ?? 0),
    totalBookings: Number(bookingAggRows[0]?.totalBookings ?? 0),
    pendingVerifications: Number(
      verificationAggRows[0]?.pendingVerifications ?? 0
    ),
    openIncidents: Number(incidentAggRows[0]?.openIncidents ?? 0),
    activeSubscriptions: Number(providerAggRows[0]?.activeSubscriptions ?? 0),
  };
}

/**
 * Computes 6-month platform analytics using PostgreSQL `date_trunc` / `GROUP BY`
 * aggregates, `COUNT(*) FILTER`, and bounded center utilization projections.
 */
export async function getAdminDashboardAnalytics(options?: {
  now?: Date;
  centerLimit?: number;
}): Promise<DashboardAnalytics> {
  const now = options?.now ?? new Date();
  const centerLimit = clampLimit(options?.centerLimit, 50, 100);

  // Build deterministic 6-month UTC calendar window
  const monthBuckets: Array<{
    key: string;
    label: string;
    start: Date;
    end: Date;
  }> = [];

  for (let i = 5; i >= 0; i--) {
    const start = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1, 0, 0, 0, 0)
    );
    const end = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i + 1, 1, 0, 0, 0, 0)
    );
    const key = `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, "0")}`;
    const label = start.toLocaleString("en-US", {
      month: "short",
      timeZone: "UTC",
    });
    monthBuckets.push({ key, label, start, end });
  }

  const windowStart = monthBuckets[0]!.start;
  const windowEnd = monthBuckets[monthBuckets.length - 1]!.end;

  const userMonthExpr = sql<string>`to_char(date_trunc('month', ${users.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM')`;
  const providerMonthExpr = sql<string>`to_char(date_trunc('month', ${providers.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM')`;
  const bookingMonthExpr = sql<string>`to_char(date_trunc('month', ${bookings.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM')`;
  const liveOccupancyExpr = sql<number>`count(${bookings.id}) filter (where ${bookings.status} = 'CHECKED_IN')::int`;

  // Compute historical active-centre counts per month bucket without distorting
  // past months using only current listingStatus or pre-verification createdAt:
  // - Currently ACTIVE centres count starting from COALESCE(verified_at, created_at).
  // - Previously verified centres later SUSPENDED/INACTIVE remain counted for months
  //   strictly before their deactivation timestamp (updated_at).
  const activeCenterCountForMonthEnd = (bucketEnd: Date) =>
    sql<number>`count(*) filter (where (
      (${centers.listingStatus} = 'ACTIVE' and coalesce(${centers.verifiedAt}, ${centers.createdAt}) < ${bucketEnd})
      or (
        ${centers.listingStatus} in ('SUSPENDED', 'INACTIVE')
        and ${centers.verifiedAt} is not null
        and ${centers.verifiedAt} < ${bucketEnd}
        and ${centers.updatedAt} >= ${bucketEnd}
      )
    ))::int`;

  const [
    userMonthlyRows,
    providerMonthlyRows,
    bookingMonthlyRows,
    historicalActiveCenterRows,
    bookingStatusRows,
    providerRateRows,
    centerUtilRows,
  ] = await Promise.all([
    db
      .select({
        monthKey: userMonthExpr,
        count: sql<number>`count(*)::int`,
      })
      .from(users)
      .where(and(gte(users.createdAt, windowStart), lt(users.createdAt, windowEnd)))
      .groupBy(userMonthExpr),
    db
      .select({
        monthKey: providerMonthExpr,
        count: sql<number>`count(*)::int`,
      })
      .from(providers)
      .where(
        and(
          gte(providers.createdAt, windowStart),
          lt(providers.createdAt, windowEnd)
        )
      )
      .groupBy(providerMonthExpr),
    db
      .select({
        monthKey: bookingMonthExpr,
        count: sql<number>`count(*)::int`,
      })
      .from(bookings)
      .where(
        and(
          gte(bookings.createdAt, windowStart),
          lt(bookings.createdAt, windowEnd)
        )
      )
      .groupBy(bookingMonthExpr),
    db
      .select({
        m0: activeCenterCountForMonthEnd(monthBuckets[0]!.end),
        m1: activeCenterCountForMonthEnd(monthBuckets[1]!.end),
        m2: activeCenterCountForMonthEnd(monthBuckets[2]!.end),
        m3: activeCenterCountForMonthEnd(monthBuckets[3]!.end),
        m4: activeCenterCountForMonthEnd(monthBuckets[4]!.end),
        m5: activeCenterCountForMonthEnd(monthBuckets[5]!.end),
      })
      .from(centers),
    db
      .select({
        status: bookings.status,
        count: sql<number>`count(*)::int`,
      })
      .from(bookings)
      .groupBy(bookings.status),
    db
      .select({
        total: sql<number>`count(*)::int`,
        approved: sql<number>`count(*) filter (where ${providers.verificationStatus} = 'APPROVED')::int`,
        pending: sql<number>`count(*) filter (where ${providers.verificationStatus} = 'PENDING')::int`,
        underReview: sql<number>`count(*) filter (where ${providers.verificationStatus} = 'UNDER_REVIEW')::int`,
        rejected: sql<number>`count(*) filter (where ${providers.verificationStatus} = 'REJECTED')::int`,
        suspended: sql<number>`count(*) filter (where ${providers.verificationStatus} = 'SUSPENDED')::int`,
      })
      .from(providers),
    db
      .select({
        name: centers.name,
        city: centers.city,
        approvedCapacity: centers.approvedCapacity,
        currentOccupancy: liveOccupancyExpr,
      })
      .from(centers)
      .leftJoin(
        bookings,
        and(eq(bookings.centerId, centers.id), eq(bookings.status, "CHECKED_IN"))
      )
      .groupBy(
        centers.id,
        centers.name,
        centers.city,
        centers.approvedCapacity
      )
      .orderBy(desc(liveOccupancyExpr), asc(centers.name))
      .limit(centerLimit),
  ]);

  const userMonthlyMap = new Map(
    userMonthlyRows.map((r) => [r.monthKey, Number(r.count ?? 0)])
  );
  const providerMonthlyMap = new Map(
    providerMonthlyRows.map((r) => [r.monthKey, Number(r.count ?? 0)])
  );
  const bookingMonthlyMap = new Map(
    bookingMonthlyRows.map((r) => [r.monthKey, Number(r.count ?? 0)])
  );

  const histRow = historicalActiveCenterRows[0];
  const historicalActiveByMonth = [
    Number(histRow?.m0 ?? 0),
    Number(histRow?.m1 ?? 0),
    Number(histRow?.m2 ?? 0),
    Number(histRow?.m3 ?? 0),
    Number(histRow?.m4 ?? 0),
    Number(histRow?.m5 ?? 0),
  ];

  const monthlyActivity = monthBuckets.map((bucket, index) => ({
    month: bucket.label,
    userRegistrations: userMonthlyMap.get(bucket.key) ?? 0,
    providerOnboarding: providerMonthlyMap.get(bucket.key) ?? 0,
    bookings: bookingMonthlyMap.get(bucket.key) ?? 0,
    activeCenters: historicalActiveByMonth[index] ?? 0,
  }));

  const bookingStatusMap = new Map(
    bookingStatusRows.map((r) => [r.status, Number(r.count ?? 0)])
  );
  const bookingTrendsByStatus = DASHBOARD_BOOKING_STATUSES.map((status) => ({
    status,
    count: bookingStatusMap.get(status) ?? 0,
  }));

  const rateRow = providerRateRows[0];
  const approved = Number(rateRow?.approved ?? 0);
  const pending = Number(rateRow?.pending ?? 0);
  const underReview = Number(rateRow?.underReview ?? 0);
  const rejected = Number(rateRow?.rejected ?? 0);
  const suspended = Number(rateRow?.suspended ?? 0);
  const totalProviders = Number(rateRow?.total ?? 0);

  const centerCapacityUtilization = centerUtilRows.map((c) => ({
    centerName: c.name,
    city: c.city,
    approvedCapacity: c.approvedCapacity,
    currentOccupancy: c.currentOccupancy,
    utilizationPercent:
      c.approvedCapacity > 0
        ? Math.round((c.currentOccupancy / c.approvedCapacity) * 100)
        : 0,
  }));

  return {
    monthlyActivity,
    bookingTrendsByStatus,
    providerApprovalRates: {
      approved,
      pending,
      underReview,
      rejected,
      suspended,
      approvalRatePercent:
        totalProviders > 0 ? Math.round((approved / totalProviders) * 100) : 0,
    },
    centerCapacityUtilization,
  };
}

/**
 * Fetches bounded recent dashboard activity with minimal explicit column
 * projections and targeted indexed `IN (...)` lookups instead of scanning
 * full user, provider, centre, or document tables.
 */
export async function getAdminDashboardActivity(options?: {
  limit?: number;
  auditLimit?: number;
  notificationLimit?: number;
}): Promise<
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
> {
  const limit = clampLimit(options?.limit, 6, 25);
  const auditLimit = clampLimit(options?.auditLimit, 8, 50);
  const notificationLimit = clampLimit(options?.notificationLimit, 8, 50);

  const [
    recentProvidersRows,
    verificationsRows,
    recentBookingsRows,
    recentIncidentsRows,
    auditRows,
    notificationRows,
  ] = await Promise.all([
    db
      .select({
        id: providers.id,
        organizationName: providers.organizationName,
        city: providers.city,
        state: providers.state,
        verificationStatus: providers.verificationStatus,
        createdAt: providers.createdAt,
      })
      .from(providers)
      .orderBy(desc(providers.createdAt))
      .limit(limit),
    db
      .select({
        id: providerVerifications.id,
        providerId: providerVerifications.providerId,
        status: providerVerifications.status,
        submittedAt: providerVerifications.submittedAt,
      })
      .from(providerVerifications)
      .where(
        inArray(providerVerifications.status, ["PENDING", "UNDER_REVIEW"])
      )
      .orderBy(desc(providerVerifications.submittedAt))
      .limit(limit),
    db
      .select({
        id: bookings.id,
        bookingReference: bookings.bookingReference,
        centerId: bookings.centerId,
        parentId: bookings.parentId,
        careType: bookings.careType,
        status: bookings.status,
        totalAmount: bookings.totalAmount,
        startTime: bookings.startTime,
      })
      .from(bookings)
      .orderBy(desc(bookings.createdAt))
      .limit(limit),
    db
      .select({
        id: safetyIncidents.id,
        incidentReference: safetyIncidents.incidentReference,
        title: safetyIncidents.title,
        category: safetyIncidents.category,
        severity: safetyIncidents.severity,
        status: safetyIncidents.status,
        centerId: safetyIncidents.centerId,
        occurredAt: safetyIncidents.occurredAt,
      })
      .from(safetyIncidents)
      .orderBy(desc(safetyIncidents.occurredAt))
      .limit(limit),
    db
      .select({
        id: adminAuditLogs.id,
        adminEmail: adminAuditLogs.adminEmail,
        action: adminAuditLogs.action,
        entityType: adminAuditLogs.entityType,
        summary: adminAuditLogs.summary,
        createdAt: adminAuditLogs.createdAt,
      })
      .from(adminAuditLogs)
      .orderBy(desc(adminAuditLogs.createdAt))
      .limit(auditLimit),
    db
      .select({
        id: notifications.id,
        type: notifications.type,
        title: notifications.title,
        message: notifications.message,
        isRead: notifications.isRead,
        createdAt: notifications.createdAt,
      })
      .from(notifications)
      .orderBy(desc(notifications.createdAt))
      .limit(notificationLimit),
  ]);

  const verificationProviderIds = Array.from(
    new Set(verificationsRows.map((v) => v.providerId))
  );
  const neededCenterIds = Array.from(
    new Set([
      ...recentBookingsRows.map((b) => b.centerId),
      ...recentIncidentsRows.map((i) => i.centerId),
    ])
  );
  const neededParentIds = Array.from(
    new Set(recentBookingsRows.map((b) => b.parentId))
  );

  const [
    verificationProviderRows,
    docCountRows,
    centerRows,
    parentRows,
  ] = await Promise.all([
    verificationProviderIds.length > 0
      ? db
          .select({
            id: providers.id,
            organizationName: providers.organizationName,
          })
          .from(providers)
          .where(inArray(providers.id, verificationProviderIds))
      : Promise.resolve([]),
    verificationProviderIds.length > 0
      ? db
          .select({
            providerId: verificationDocuments.providerId,
            docCount: sql<number>`count(*)::int`,
          })
          .from(verificationDocuments)
          .where(inArray(verificationDocuments.providerId, verificationProviderIds))
          .groupBy(verificationDocuments.providerId)
      : Promise.resolve([]),
    neededCenterIds.length > 0
      ? db
          .select({
            id: centers.id,
            name: centers.name,
          })
          .from(centers)
          .where(inArray(centers.id, neededCenterIds))
      : Promise.resolve([]),
    neededParentIds.length > 0
      ? db
          .select({
            id: users.id,
            name: users.name,
          })
          .from(users)
          .where(inArray(users.id, neededParentIds))
      : Promise.resolve([]),
  ]);

  const providerNameMap = new Map(
    verificationProviderRows.map((p) => [p.id, p.organizationName])
  );
  const docCountMap = new Map(
    docCountRows
      .filter((d): d is { providerId: string; docCount: number } =>
        Boolean(d.providerId)
      )
      .map((d) => [d.providerId, Number(d.docCount ?? 0)])
  );
  const centerNameMap = new Map(centerRows.map((c) => [c.id, c.name]));
  const parentNameMap = new Map(parentRows.map((u) => [u.id, u.name]));

  return {
    recentProviders: recentProvidersRows.map((p) => ({
      id: p.id,
      organizationName: p.organizationName,
      city: p.city,
      state: p.state,
      verificationStatus: p.verificationStatus as VerificationStatus,
      createdAt: p.createdAt.toISOString(),
    })),
    pendingVerifications: verificationsRows.map((v) => ({
      id: v.id,
      providerId: v.providerId,
      organizationName:
        providerNameMap.get(v.providerId) ?? "Unknown Provider",
      status: v.status as VerificationStatus,
      submittedAt: v.submittedAt.toISOString(),
      documentCount: docCountMap.get(v.providerId) ?? 0,
    })),
    recentBookings: recentBookingsRows.map((b) => ({
      id: b.id,
      bookingReference: b.bookingReference,
      centerName: centerNameMap.get(b.centerId) ?? "Unknown Centre",
      parentName: parentNameMap.get(b.parentId) ?? "Registered Parent",
      careType: b.careType,
      status: b.status as BookingStatus,
      totalAmount: b.totalAmount,
      startTime: b.startTime.toISOString(),
    })),
    recentIncidents: recentIncidentsRows.map((inc) => ({
      id: inc.id,
      incidentReference: inc.incidentReference,
      title: inc.title,
      category: inc.category,
      severity: inc.severity as IncidentSeverity,
      status: inc.status as IncidentStatus,
      centerName: centerNameMap.get(inc.centerId) ?? "Unknown Centre",
      occurredAt: inc.occurredAt.toISOString(),
    })),
    recentAuditLogs: auditRows.map((log) => ({
      id: log.id,
      adminEmail: log.adminEmail,
      action: log.action,
      entityType: log.entityType,
      summary: log.summary,
      createdAt: log.createdAt.toISOString(),
    })),
    notifications: notificationRows.map((n) => ({
      id: n.id,
      type: n.type,
      title: n.title,
      message: n.message,
      isRead: n.isRead,
      createdAt: n.createdAt.toISOString(),
    })),
  };
}
