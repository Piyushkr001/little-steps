"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Bell,
  Building2,
  CalendarCheck2,
  ClipboardCheck,
  RefreshCw,
  ShieldCheck,
  Users,
} from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { providerDashboardApi } from "@/lib/api/provider-api";
import { extractProviderApiError } from "@/lib/api/provider-axios-client";
import type { ProviderDashboardData } from "@/lib/provider/types";

export default function ProviderDashboardPage() {
  const [data, setData] = useState<ProviderDashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadDashboard = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await providerDashboardApi.getDashboard();
      setData(res.data);
    } catch (err) {
      setError(extractProviderApiError(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    providerDashboardApi
      .getDashboard()
      .then((res) => {
        if (!cancelled) setData(res.data);
      })
      .catch((err) => {
        if (!cancelled) setError(extractProviderApiError(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[1, 2, 3, 4].map((i) => (
            <Skeleton key={i} className="h-28 rounded-2xl" />
          ))}
        </div>
        <Skeleton className="h-64 rounded-2xl" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <Alert variant="destructive">
        <AlertTriangle className="size-4" />
        <AlertTitle>Unable to load provider dashboard</AlertTitle>
        <AlertDescription className="mt-2 flex items-center justify-between gap-4">
          <span>{error ?? "Unexpected dashboard loading error."}</span>
          <Button variant="outline" size="sm" onClick={loadDashboard}>
            Retry
          </Button>
        </AlertDescription>
      </Alert>
    );
  }

  const { stats } = data;

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-foreground">
            Operations Dashboard
          </h1>
          <p className="text-sm text-slate-600 dark:text-muted-foreground">
            Live database metrics for {data.provider.organizationName}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Badge className="gap-1 bg-[#EAF8F5] text-[#087F78] hover:bg-[#EAF8F5]">
            <ShieldCheck className="size-3.5" />
            Verification: {data.provider.verificationStatus}
          </Badge>
          <Button
            variant="outline"
            size="sm"
            onClick={loadDashboard}
            className="gap-1.5"
          >
            <RefreshCw className="size-3.5" />
            Refresh
          </Button>
        </div>
      </div>

      {stats.availabilityDegraded && (
        <Alert variant="destructive">
          <AlertTriangle className="size-4" />
          <AlertTitle>Future Availability Preview Partially Degraded</AlertTitle>
          <AlertDescription className="mt-1 flex flex-wrap items-center justify-between gap-3">
            <span>
              Future bookability could not be calculated for{" "}
              {stats.degradedAvailabilityCenters} centre(s) due to a temporary
              service error. Live physical occupancy remains accurate, and
              booking confirmations continue to enforce transactional capacity
              and staffing checks.
            </span>
            <Button variant="outline" size="sm" onClick={loadDashboard}>
              Retry Preview
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {/* Primary KPI Grid */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="rounded-2xl border-[#d7ece8]">
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-semibold tracking-wide text-slate-500 uppercase">
              Managed Centres
            </CardTitle>
            <Building2 className="size-4 text-[#087F78]" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-extrabold">{stats.totalCenters}</div>
            <p className="text-xs text-slate-500">
              {stats.activeCenters} active · {stats.approvedCapacity} approved
              capacity
            </p>
          </CardContent>
        </Card>

        <Card className="rounded-2xl border-[#d7ece8]">
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-semibold tracking-wide text-slate-500 uppercase">
              Active Caregivers
            </CardTitle>
            <Users className="size-4 text-[#087F78]" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-extrabold">
              {stats.activeCaregivers}
            </div>
            <p className="text-xs text-slate-500">
              {stats.verifiedCaregivers} verified &amp; shift-eligible
            </p>
          </CardContent>
        </Card>

        <Card className="rounded-2xl border-[#d7ece8]">
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-semibold tracking-wide text-slate-500 uppercase">
              Live Physical Occupancy
            </CardTitle>
            <ClipboardCheck className="size-4 text-[#087F78]" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-extrabold">
              {stats.currentOccupancy}{" "}
              <span className="text-sm font-medium text-slate-500">
                / {stats.approvedCapacity}
              </span>
            </div>
            <p className="text-xs text-slate-500">
              {stats.physicalFreeSpaces} physical spots unoccupied ·{" "}
              {stats.todayCheckIns} in / {stats.todayCheckOuts} out today
            </p>
            <p className="mt-1 text-[11px] font-medium text-[#087F78]">
              {stats.availabilityDegraded &&
              stats.degradedAvailabilityCenters === stats.totalCenters
                ? "Next window preview degraded — retry shortly"
                : `Next window bookable: ${stats.futureBookableCapacity} place(s)`}
              {stats.centersWithStaffingShortage > 0
                ? ` · ${stats.centersWithStaffingShortage} staffing-limited`
                : ""}
              {stats.degradedAvailabilityCenters > 0 &&
              stats.degradedAvailabilityCenters < stats.totalCenters
                ? ` · ${stats.degradedAvailabilityCenters} preview degraded`
                : ""}
            </p>
          </CardContent>
        </Card>

        <Card className="rounded-2xl border-[#d7ece8]">
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-xs font-semibold tracking-wide text-slate-500 uppercase">
              Upcoming Bookings
            </CardTitle>
            <CalendarCheck2 className="size-4 text-[#087F78]" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-extrabold">
              {stats.upcomingBookings}
            </div>
            <p className="text-xs text-slate-500">
              {stats.pendingBookingConfirmations} awaiting confirmation ·{" "}
              {stats.staffingFlaggedBookings} staffing flagged
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Pending Operational Actions */}
      {data.pendingActions.length > 0 && (
        <Card className="rounded-2xl border-amber-200 bg-amber-50/50 dark:border-amber-900/50 dark:bg-amber-950/20">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base font-bold text-amber-900 dark:text-amber-300">
              <AlertTriangle className="size-4" />
              Pending Operational Actions
            </CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3 md:grid-cols-2">
            {data.pendingActions.map((act, idx) => (
              <div
                key={`${act.type}-${idx}`}
                className="flex items-center justify-between gap-3 rounded-xl border bg-white p-3.5 dark:bg-card"
              >
                <div>
                  <p className="text-sm font-semibold text-slate-900 dark:text-foreground">
                    {act.title}
                  </p>
                  <p className="text-xs text-slate-600 dark:text-muted-foreground">
                    {act.description}
                  </p>
                </div>
                <Link
                  href={act.href}
                  className={buttonVariants({
                    size: "sm",
                    variant: "outline",
                    className: "shrink-0",
                  })}
                >
                  Open <ArrowRight className="ml-1 size-3.5" />
                </Link>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {/* Centre Occupancy + Notifications */}
      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="rounded-2xl border-[#d7ece8] lg:col-span-2">
          <CardHeader className="flex flex-row items-center justify-between">
            <div>
              <CardTitle className="text-base font-bold">
                Centre Occupancy &amp; Capacity
              </CardTitle>
              <CardDescription>
                Authoritative live checked-in occupancy per daycare centre
              </CardDescription>
            </div>
            <Link
              href="/provider/centers"
              className={buttonVariants({ size: "sm", variant: "outline" })}
            >
              Manage Centres
            </Link>
          </CardHeader>
          <CardContent className="space-y-3">
            {data.centersOverview.length === 0 ? (
              <p className="rounded-xl border border-dashed p-6 text-center text-sm text-slate-500">
                No daycare centres are linked to your provider organization yet.
              </p>
            ) : (
              data.centersOverview.map((c) => (
                <div
                  key={c.id}
                  className="flex flex-col gap-2 rounded-xl border p-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-slate-900 dark:text-foreground">
                        {c.name}
                      </span>
                      <Badge variant="secondary" className="text-[11px]">
                        {c.listingStatus}
                      </Badge>
                    </div>
                    <p className="text-xs text-slate-500">
                      {c.city} · Verification: {c.verificationStatus}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-sm font-bold text-[#087F78]">
                      {c.livePhysicalOccupancy} / {c.approvedCapacity} present (
                      {c.utilizationPercent}%)
                    </p>
                    <p className="text-xs text-slate-500">
                      {c.physicalFreeSpaces} unoccupied · Next window:{" "}
                      {c.futureAvailability.status === "ERROR" ||
                      c.futureAvailability.degraded ? (
                        <Badge variant="destructive" className="ml-1 text-[10px]">
                          Availability error
                        </Badge>
                      ) : (
                        <span className="font-semibold text-slate-700 dark:text-foreground">
                          {c.futureAvailability.status === "AVAILABLE"
                            ? `${c.futureAvailability.bookablePlaces} bookable`
                            : c.futureAvailability.status.replace(/_/g, " ")}
                        </span>
                      )}
                    </p>
                    {(c.futureAvailability.status === "ERROR" ||
                      c.futureAvailability.degraded) &&
                      c.futureAvailability.diagnosticMessage && (
                        <p className="mt-1 max-w-xs text-[11px] text-red-600 dark:text-red-400">
                          {c.futureAvailability.diagnosticMessage}
                        </p>
                      )}
                  </div>
                </div>
              ))
            )}
          </CardContent>
        </Card>

        <Card className="rounded-2xl border-[#d7ece8]">
          <CardHeader className="flex flex-row items-center justify-between">
            <div>
              <CardTitle className="flex items-center gap-2 text-base font-bold">
                <Bell className="size-4 text-[#087F78]" />
                Notifications
              </CardTitle>
              <CardDescription>
                {stats.unreadNotifications} unread alert(s)
              </CardDescription>
            </div>
            <Link
              href="/provider/notifications"
              className={buttonVariants({ size: "sm", variant: "ghost" })}
            >
              View all
            </Link>
          </CardHeader>
          <CardContent className="space-y-2.5">
            {data.notifications.length === 0 ? (
              <p className="rounded-xl border border-dashed p-5 text-center text-xs text-slate-500">
                No notifications yet.
              </p>
            ) : (
              data.notifications.slice(0, 5).map((n) => (
                <div
                  key={n.id}
                  className={`rounded-xl border p-3 text-xs ${
                    n.isRead
                      ? "bg-transparent"
                      : "border-teal-200 bg-[#EAF8F5]/60 dark:bg-teal-950/30"
                  }`}
                >
                  <p className="font-semibold text-slate-900 dark:text-foreground">
                    {n.title}
                  </p>
                  <p className="mt-0.5 text-slate-600 dark:text-muted-foreground">
                    {n.message}
                  </p>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>

      {/* Recent Bookings */}
      <Card className="rounded-2xl border-[#d7ece8]">
        <CardHeader className="flex flex-row items-center justify-between">
          <div>
            <CardTitle className="text-base font-bold">
              Recent Booking Activity
            </CardTitle>
            <CardDescription>
              Latest bookings across your organization&apos;s daycare centres
            </CardDescription>
          </div>
          <Link
            href="/provider/bookings"
            className={buttonVariants({ size: "sm", variant: "outline" })}
          >
            Open Bookings
          </Link>
        </CardHeader>
        <CardContent>
          {data.recentBookings.length === 0 ? (
            <p className="rounded-xl border border-dashed p-6 text-center text-sm text-slate-500">
              No bookings recorded yet.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b text-xs text-slate-500 uppercase">
                  <tr>
                    <th className="py-2 pr-4">Reference</th>
                    <th className="py-2 pr-4">Centre</th>
                    <th className="py-2 pr-4">Child / Parent</th>
                    <th className="py-2 pr-4">Schedule</th>
                    <th className="py-2">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {data.recentBookings.map((b) => (
                    <tr key={b.id}>
                      <td className="py-2.5 pr-4 font-mono text-xs font-semibold">
                        {b.bookingReference}
                      </td>
                      <td className="py-2.5 pr-4">{b.centerName}</td>
                      <td className="py-2.5 pr-4">
                        <div className="font-medium">{b.childFirstName}</div>
                        <div className="text-xs text-slate-500">
                          {b.parentName}
                        </div>
                      </td>
                      <td className="py-2.5 pr-4 text-xs text-slate-600">
                        {new Date(b.startTime).toLocaleString()}
                      </td>
                      <td className="py-2.5">
                        <Badge variant="outline">{b.status}</Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
