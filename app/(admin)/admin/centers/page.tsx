"use client";

import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Building2,
  CalendarOff,
  Clock,
  Eye,
  Globe,
  MapPin,
  Moon,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Users,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import type {
  AvailabilityExceptionType,
  CenterListingStatus,
} from "@/lib/admin/types";
import {
  type AdminCenterDetail,
  type AdminCenterListItem,
  caregiverScheduling as caregiverSchedulingApi,
  type CenterAvailabilityExceptionItem,
  type CenterCapacityUtilizationResponse,
  type CenterCaregiverCoverageResponse,
  centerCapacity as centerCapacityApi,
  centers as centersApi,
} from "@/lib/api/admin-api";
import { extractApiErrorMessage } from "@/lib/api/axios-client";
import { StatusPill } from "../_components/StatusBadges";

export default function AdminCentersPage() {
  const [items, setItems] = useState<AdminCenterListItem[]>([]);
  const [search, setSearch] = useState("");
  const [listingStatus, setListingStatus] = useState("");
  const [verificationStatus, setVerificationStatus] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [detailOpen, setDetailOpen] = useState(false);
  const [detailTab, setDetailTab] = useState("overview");
  const [selectedCenter, setSelectedCenter] =
    useState<AdminCenterDetail | null>(null);
  const [utilization, setUtilization] =
    useState<CenterCapacityUtilizationResponse | null>(null);
  const [exceptions, setExceptions] = useState<
    CenterAvailabilityExceptionItem[]
  >([]);
  const [coverage, setCoverage] =
    useState<CenterCaregiverCoverageResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [opsError, setOpsError] = useState<string | null>(null);
  const [opsSuccess, setOpsSuccess] = useState<string | null>(null);

  // Exception creation form
  const [excType, setExcType] =
    useState<AvailabilityExceptionType>("BLACKOUT");
  const [excStart, setExcStart] = useState("");
  const [excEnd, setExcEnd] = useState("");
  const [excReducedCap, setExcReducedCap] = useState("");
  const [excReason, setExcReason] = useState("");
  const [excSubmitting, setExcSubmitting] = useState(false);

  // Caregiver shift creation form
  const [shiftCaregiverId, setShiftCaregiverId] = useState("");
  const [shiftStart, setShiftStart] = useState("");
  const [shiftEnd, setShiftEnd] = useState("");
  const [shiftAgeGroups, setShiftAgeGroups] = useState("");
  const [shiftMaxChildren, setShiftMaxChildren] = useState("4");
  const [shiftSubmitting, setShiftSubmitting] = useState(false);

  const [statusModalOpen, setStatusModalOpen] = useState(false);
  const [targetCenter, setTargetCenter] = useState<AdminCenterListItem | null>(
    null
  );
  const [nextListingStatus, setNextListingStatus] =
    useState<CenterListingStatus>("SUSPENDED");
  const [statusReason, setStatusReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const loadCenters = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await centersApi.list({
        search: search || undefined,
        listingStatus: listingStatus || undefined,
        verificationStatus: verificationStatus || undefined,
      });
      setItems(data);
    } catch (err) {
      setError(extractApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [search, listingStatus, verificationStatus]);

  useEffect(() => {
    void Promise.resolve().then(loadCenters);
  }, [loadCenters]);

  const loadCenterPhase3Ops = useCallback(async (centerId: string) => {
    const now = new Date();
    const next24h = new Date(now.getTime() + 24 * 3600_000);
    const next7d = new Date(now.getTime() + 7 * 24 * 3600_000);
    const [utilRes, excRes, covRes] = await Promise.allSettled([
      centerCapacityApi.getUtilization(centerId, {
        startTime: now.toISOString(),
        endTime: next24h.toISOString(),
      }),
      centerCapacityApi.listExceptions(centerId),
      caregiverSchedulingApi.getCenterCoverage(centerId, {
        startTime: now.toISOString(),
        endTime: next7d.toISOString(),
      }),
    ]);

    if (utilRes.status === "fulfilled") setUtilization(utilRes.value);
    if (excRes.status === "fulfilled") setExceptions(excRes.value);
    if (covRes.status === "fulfilled") setCoverage(covRes.value);
  }, []);

  const openCenterDetails = async (centerId: string) => {
    setDetailOpen(true);
    setDetailTab("overview");
    setDetailLoading(true);
    setSelectedCenter(null);
    setUtilization(null);
    setExceptions([]);
    setCoverage(null);
    setOpsError(null);
    setOpsSuccess(null);
    try {
      const detail = await centersApi.getById(centerId);
      setSelectedCenter(detail);
      setShiftCaregiverId(detail.caregivers[0]?.id ?? "");
      setShiftAgeGroups((detail.ageGroupsSupported ?? []).join(", "));
      await loadCenterPhase3Ops(centerId);
    } catch (err) {
      setError(extractApiErrorMessage(err));
      setDetailOpen(false);
    } finally {
      setDetailLoading(false);
    }
  };

  const handleCreateException = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCenter || excSubmitting) return;
    setExcSubmitting(true);
    setOpsError(null);
    setOpsSuccess(null);
    try {
      await centerCapacityApi.createException(selectedCenter.id, {
        startTime: new Date(excStart).toISOString(),
        endTime: new Date(excEnd).toISOString(),
        exceptionType: excType,
        reason: excReason,
        reducedCapacity:
          excReducedCap.trim() !== "" ? Number(excReducedCap) : undefined,
      });
      setExcReason("");
      setExcReducedCap("");
      setOpsSuccess("Operational availability exception recorded.");
      await loadCenterPhase3Ops(selectedCenter.id);
    } catch (err) {
      setOpsError(extractApiErrorMessage(err));
    } finally {
      setExcSubmitting(false);
    }
  };

  const handleCreateShift = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCenter || !shiftCaregiverId || shiftSubmitting) return;
    setShiftSubmitting(true);
    setOpsError(null);
    setOpsSuccess(null);
    try {
      const groups = shiftAgeGroups
        .split(",")
        .map((g) => g.trim())
        .filter(Boolean);
      await caregiverSchedulingApi.createShift(shiftCaregiverId, {
        centerId: selectedCenter.id,
        shiftStart: new Date(shiftStart).toISOString(),
        shiftEnd: new Date(shiftEnd).toISOString(),
        supportedAgeGroups: groups,
        maxConcurrentChildren: Number(shiftMaxChildren) || 1,
      });
      setOpsSuccess("Verified caregiver shift scheduled.");
      await loadCenterPhase3Ops(selectedCenter.id);
    } catch (err) {
      setOpsError(extractApiErrorMessage(err));
    } finally {
      setShiftSubmitting(false);
    }
  };

  const handleCancelShift = async (shiftId: string) => {
    if (!selectedCenter) return;
    setOpsError(null);
    setOpsSuccess(null);
    try {
      await caregiverSchedulingApi.cancelShift(
        shiftId,
        "Cancelled via Admin Centre Scheduling panel"
      );
      setOpsSuccess(
        "Shift cancelled. Any affected confirmed bookings have been flagged for reassignment."
      );
      await loadCenterPhase3Ops(selectedCenter.id);
    } catch (err) {
      setOpsError(extractApiErrorMessage(err));
    }
  };

  const openListingStatusModal = (
    center: AdminCenterListItem,
    status: CenterListingStatus
  ) => {
    setTargetCenter(center);
    setNextListingStatus(status);
    setStatusReason("");
    setActionError(null);
    setStatusModalOpen(true);
  };

  const handleUpdateListingStatus = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetCenter) return;
    setSubmitting(true);
    setActionError(null);
    try {
      await centersApi.updateStatus(targetCenter.id, {
        listingStatus: nextListingStatus,
        reason: statusReason,
      });
      setStatusModalOpen(false);
      await loadCenters();
      if (selectedCenter?.id === targetCenter.id) {
        const refreshed = await centersApi.getById(targetCenter.id);
        setSelectedCenter(refreshed);
      }
    } catch (err) {
      setActionError(extractApiErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight text-[#0B3B3C] dark:text-teal-50">
            Daycare Centre & Capacity Management
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Oversee registered childcare centres, timezones, operating rules,
            availability exceptions, approved capacity, and verified caregiver
            shifts.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void loadCenters()}
          disabled={loading}
          className="rounded-xl"
        >
          <RefreshCw
            className={`mr-1.5 h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
          />
          Refresh Centres
        </Button>
      </div>

      {/* Filters */}
      <Card className="border-slate-200/80 dark:border-slate-800">
        <CardContent className="p-4">
          <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
            <div className="relative md:col-span-2">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search by centre name, city, or address..."
                className="pl-9"
              />
            </div>
            <select
              value={listingStatus}
              onChange={(e) => setListingStatus(e.target.value)}
              className="h-9 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-800 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
            >
              <option value="">All Listing Statuses</option>
              <option value="PENDING_APPROVAL">Pending Approval</option>
              <option value="ACTIVE">Active Listing</option>
              <option value="INACTIVE">Inactive Listing</option>
              <option value="SUSPENDED">Suspended Listing</option>
            </select>
            <select
              value={verificationStatus}
              onChange={(e) => setVerificationStatus(e.target.value)}
              className="h-9 rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-800 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
            >
              <option value="">All Verification Statuses</option>
              <option value="APPROVED">Approved</option>
              <option value="UNDER_REVIEW">Under Review</option>
              <option value="PENDING">Pending</option>
              <option value="REJECTED">Rejected</option>
              <option value="SUSPENDED">Suspended</option>
            </select>
          </div>
        </CardContent>
      </Card>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
          {error}
        </div>
      )}

      {/* Centres Grid */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {loading ? (
          <Card className="col-span-full border-slate-200/80 dark:border-slate-800">
            <CardContent className="p-8 text-center text-sm text-slate-500">
              Loading daycare centres...
            </CardContent>
          </Card>
        ) : items.length === 0 ? (
          <Card className="col-span-full border-slate-200/80 dark:border-slate-800">
            <CardContent className="p-8 text-center text-sm text-slate-500">
              No daycare centres match the current filter criteria.
            </CardContent>
          </Card>
        ) : (
          items.map((center) => {
            const occupancyPct =
              center.approvedCapacity > 0
                ? Math.round(
                    (center.currentOccupancy / center.approvedCapacity) * 100
                  )
                : 0;

            return (
              <Card
                key={center.id}
                className="border-slate-200/80 shadow-xs dark:border-slate-800"
              >
                <CardHeader className="pb-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <CardTitle className="text-base font-bold text-[#0B3B3C] dark:text-teal-50">
                          {center.name}
                        </CardTitle>
                        {center.overnightEnabled && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-[#EAF8F5] px-2 py-0.5 text-[10px] font-bold text-[#087F78] dark:bg-teal-950 dark:text-teal-300">
                            <Moon className="h-3 w-3" />
                            OVERNIGHT ENABLED
                          </span>
                        )}
                      </div>
                      <CardDescription className="mt-0.5 flex items-center gap-1.5 text-xs">
                        <Building2 className="h-3.5 w-3.5 text-[#087F78]" />
                        {center.providerName}
                      </CardDescription>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <StatusPill status={center.verificationStatus} />
                      <StatusPill status={center.listingStatus} />
                    </div>
                  </div>
                </CardHeader>

                <CardContent className="space-y-4 text-xs">
                  <div className="flex flex-wrap items-center gap-4 text-slate-600 dark:text-slate-400">
                    <span className="inline-flex items-center gap-1">
                      <MapPin className="h-3.5 w-3.5 text-slate-400" />
                      {center.address}, {center.city}, {center.state}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Globe className="h-3.5 w-3.5 text-slate-400" />
                      {center.timezone ?? "Timezone Unconfigured"}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Users className="h-3.5 w-3.5 text-slate-400" />
                      {center.caregiversCount} Eligible Caregiver(s)
                    </span>
                  </div>

                  {/* Age groups */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-medium text-slate-500">
                      Age Groups:
                    </span>
                    {center.ageGroupsSupported.map((group) => (
                      <span
                        key={group}
                        className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-300"
                      >
                        {group}
                      </span>
                    ))}
                  </div>

                  {/* Approved capacity & physical occupancy */}
                  <div className="rounded-xl border border-slate-100 bg-slate-50/70 p-3 dark:border-slate-800/80 dark:bg-slate-900/50">
                    <div className="mb-1.5 flex items-center justify-between">
                      <span className="font-semibold text-slate-700 dark:text-slate-300">
                        Physical Occupancy vs Approved Limit
                      </span>
                      <span className="font-bold text-[#0B3B3C] dark:text-teal-200">
                        {center.currentOccupancy} / {center.approvedCapacity}{" "}
                        children ({occupancyPct}%)
                      </span>
                    </div>
                    <div className="h-2 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                      <div
                        className={`h-full rounded-full ${
                          occupancyPct >= 90
                            ? "bg-rose-500"
                            : occupancyPct >= 75
                              ? "bg-amber-500"
                              : "bg-[#087F78]"
                        }`}
                        style={{ width: `${Math.min(100, occupancyPct)}%` }}
                      />
                    </div>
                  </div>

                  {center.openIncidentsCount > 0 && (
                    <div className="flex items-center gap-2 rounded-lg border border-rose-200 bg-rose-50/70 px-3 py-2 text-rose-700 dark:border-rose-900/50 dark:bg-rose-950/30 dark:text-rose-300">
                      <AlertTriangle className="h-4 w-4 shrink-0" />
                      <span>
                        {center.openIncidentsCount} open safety incident(s)
                      </span>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3 dark:border-slate-800">
                    <div className="text-slate-500">
                      Declared Rates:{" "}
                      <strong className="text-slate-800 dark:text-slate-200">
                        {center.currency ? `${center.currency} ` : ""}
                        {center.hourlyRate}/hr
                      </strong>{" "}
                      ·{" "}
                      <strong className="text-slate-800 dark:text-slate-200">
                        {center.currency ? `${center.currency} ` : ""}
                        {center.dailyRate}/day
                      </strong>
                    </div>

                    <div className="flex items-center gap-2">
                      <Button
                        variant="outline"
                        size="xs"
                        onClick={() => void openCenterDetails(center.id)}
                      >
                        <Eye className="mr-1 h-3.5 w-3.5" />
                        Schedule & Capacity
                      </Button>
                      {center.listingStatus === "ACTIVE" ? (
                        <Button
                          variant="destructive"
                          size="xs"
                          onClick={() =>
                            openListingStatusModal(center, "SUSPENDED")
                          }
                        >
                          Suspend
                        </Button>
                      ) : (
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={() =>
                            openListingStatusModal(center, "ACTIVE")
                          }
                          className="border-emerald-300 text-emerald-700 hover:bg-emerald-50 dark:border-emerald-800 dark:text-emerald-300"
                        >
                          Reactivate
                        </Button>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })
        )}
      </div>

      {/* INSPECT CENTRE CAPACITY, EXCEPTIONS & CAREGIVER SCHEDULING DIALOG */}
      <Dialog open={detailOpen} onOpenChange={setDetailOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>
              {selectedCenter?.name ?? "Daycare Centre Operations"}
            </DialogTitle>
            <DialogDescription>
              Capacity monitoring, age-group limits, operational blackout
              exceptions, and verified caregiver shift scheduling.
            </DialogDescription>
          </DialogHeader>

          {detailLoading || !selectedCenter ? (
            <div className="py-8 text-center text-sm text-slate-500">
              Loading centre schedule & capacity telemetry...
            </div>
          ) : (
            <div className="space-y-4 text-xs">
              {opsError && (
                <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-rose-700">
                  {opsError}
                </div>
              )}
              {opsSuccess && (
                <div className="rounded-lg border border-emerald-200 bg-[#EAF8F5] px-3 py-2 text-[#087F78]">
                  {opsSuccess}
                </div>
              )}

              <Tabs value={detailTab} onValueChange={setDetailTab}>
                <TabsList className="flex w-full flex-wrap justify-start gap-1">
                  <TabsTrigger value="overview" className="text-xs">
                    Overview & Capacity
                  </TabsTrigger>
                  <TabsTrigger value="exceptions" className="text-xs">
                    Exceptions & Blackouts ({exceptions.length})
                  </TabsTrigger>
                  <TabsTrigger value="caregivers" className="text-xs">
                    Caregiver Shifts ({coverage?.roster.length ?? 0})
                  </TabsTrigger>
                </TabsList>

                {/* TAB 1: OVERVIEW & CAPACITY UTILIZATION */}
                <TabsContent value="overview" className="space-y-4 pt-2">
                  <div className="grid grid-cols-2 gap-3 rounded-xl border border-slate-200 bg-slate-50/60 p-3.5 dark:border-slate-800 dark:bg-slate-900/50 sm:grid-cols-4">
                    <div>
                      <p className="text-slate-500">Timezone</p>
                      <p className="mt-1 font-bold">
                        {selectedCenter.timezone ?? "Not Configured"}
                      </p>
                    </div>
                    <div>
                      <p className="text-slate-500">Overnight Care</p>
                      <p className="mt-1 font-bold">
                        {selectedCenter.overnightEnabled
                          ? "Enabled"
                          : "Disabled"}
                      </p>
                    </div>
                    <div>
                      <p className="text-slate-500">24h Peak Reserved</p>
                      <p className="mt-1 font-bold text-[#087F78]">
                        {utilization
                          ? `${utilization.peakReservedUnits} / ${utilization.effectiveCenterCapacity}`
                          : "—"}
                      </p>
                    </div>
                    <div>
                      <p className="text-slate-500">Physically Present</p>
                      <p className="mt-1 font-bold">
                        {utilization?.physicallyPresentCount ??
                          selectedCenter.currentOccupancy}{" "}
                        / {selectedCenter.approvedCapacity}
                      </p>
                    </div>
                  </div>

                  {/* Age-Group Utilization & Ratios */}
                  <div>
                    <h4 className="mb-2 flex items-center gap-1.5 font-bold">
                      <ShieldCheck className="h-4 w-4 text-[#087F78]" />
                      Age-Group Capacity & Caregiver Ratios (Next 24h)
                    </h4>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {(utilization?.ageGroupBreakdown ?? []).map((grp) => (
                        <div
                          key={grp.ageGroup}
                          className="rounded-lg border border-slate-200/80 p-3 dark:border-slate-800"
                        >
                          <div className="flex items-center justify-between">
                            <span className="font-bold">{grp.ageGroup}</span>
                            <Badge variant="outline" className="text-[10px]">
                              Ratio {grp.caregiverRatio}
                            </Badge>
                          </div>
                          <p className="mt-1 text-slate-500">
                            Peak Reserved: {grp.peakAllocated} /{" "}
                            {grp.effectiveLimit} ({grp.remainingCapacity}{" "}
                            remaining)
                          </p>
                        </div>
                      ))}
                      {(!utilization ||
                        utilization.ageGroupBreakdown.length === 0) &&
                        selectedCenter.capacityRules.map((rule) => (
                          <div
                            key={rule.id}
                            className="flex items-center justify-between rounded-lg border border-slate-200/80 px-3 py-2 dark:border-slate-800"
                          >
                            <div>
                              <p className="font-semibold">{rule.ageGroup}</p>
                              <p className="text-slate-500">
                                Max {rule.maxChildren} children
                              </p>
                            </div>
                            <span className="rounded-md bg-[#EAF8F5] px-2 py-1 font-bold text-[#087F78]">
                              Ratio {rule.caregiverRatio}
                            </span>
                          </div>
                        ))}
                    </div>
                  </div>

                  {/* Declared Operating Hours */}
                  <div>
                    <h4 className="mb-2 flex items-center gap-1.5 font-bold">
                      <Clock className="h-4 w-4 text-[#087F78]" />
                      Declared Operating Hours
                    </h4>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                      {Object.entries(selectedCenter.operatingHours || {}).map(
                        ([day, hrs]) => (
                          <div
                            key={day}
                            className="rounded-lg border border-slate-200/80 px-2.5 py-2 dark:border-slate-800"
                          >
                            <p className="font-semibold capitalize">{day}</p>
                            <p className="text-slate-500">
                              {hrs.closed
                                ? "Closed"
                                : hrs.is24Hours
                                  ? "Open 24 Hours"
                                  : `${hrs.open} – ${hrs.close}`}
                            </p>
                          </div>
                        )
                      )}
                    </div>
                  </div>
                </TabsContent>

                {/* TAB 2: AVAILABILITY EXCEPTIONS & BLACKOUTS */}
                <TabsContent value="exceptions" className="space-y-4 pt-2">
                  <form
                    onSubmit={handleCreateException}
                    className="space-y-3 rounded-xl border border-slate-200 p-3.5 dark:border-slate-800"
                  >
                    <h4 className="flex items-center gap-1.5 font-bold text-[#087F78]">
                      <CalendarOff className="h-4 w-4" />
                      Create Operational Availability Exception
                    </h4>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label>Exception Type</Label>
                        <select
                          value={excType}
                          onChange={(e) =>
                            setExcType(
                              e.target.value as AvailabilityExceptionType
                            )
                          }
                          className="h-9 w-full rounded-lg border bg-white px-2.5 text-xs dark:bg-slate-900"
                        >
                          <option value="BLACKOUT">Blackout</option>
                          <option value="CLOSURE">Holiday / Closure</option>
                          <option value="REDUCED_CAPACITY">
                            Reduced Capacity
                          </option>
                          <option value="STAFFING_SHORTAGE">
                            Staffing Shortage
                          </option>
                          <option value="EMERGENCY">Emergency Closure</option>
                          <option value="SPECIAL_HOURS">Special Hours</option>
                        </select>
                      </div>
                      <div className="space-y-1">
                        <Label>
                          Reduced Capacity Cap (Max{" "}
                          {selectedCenter.approvedCapacity})
                        </Label>
                        <Input
                          type="number"
                          min={0}
                          max={selectedCenter.approvedCapacity}
                          value={excReducedCap}
                          onChange={(e) => setExcReducedCap(e.target.value)}
                          placeholder="Optional unless REDUCED_CAPACITY"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label>Start Time</Label>
                        <Input
                          type="datetime-local"
                          required
                          value={excStart}
                          onChange={(e) => setExcStart(e.target.value)}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label>End Time</Label>
                        <Input
                          type="datetime-local"
                          required
                          value={excEnd}
                          onChange={(e) => setExcEnd(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className="space-y-1">
                      <Label>Reason</Label>
                      <Input
                        required
                        minLength={5}
                        value={excReason}
                        onChange={(e) => setExcReason(e.target.value)}
                        placeholder="e.g. Facility maintenance / public holiday..."
                      />
                    </div>
                    <div className="flex justify-end">
                      <Button
                        type="submit"
                        size="xs"
                        disabled={excSubmitting}
                        className="bg-[#087F78] text-white hover:bg-[#06655F]"
                      >
                        <Plus className="mr-1 h-3.5 w-3.5" />
                        {excSubmitting ? "Saving..." : "Add Exception"}
                      </Button>
                    </div>
                  </form>

                  <div className="space-y-2">
                    {exceptions.length === 0 ? (
                      <p className="py-4 text-center text-slate-500">
                        No operational exceptions configured.
                      </p>
                    ) : (
                      exceptions.map((exc) => (
                        <div
                          key={exc.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/80 p-3 dark:border-slate-800"
                        >
                          <div>
                            <div className="flex items-center gap-2">
                              <StatusPill status={exc.exceptionType} />
                              {exc.reducedCapacity !== null && (
                                <Badge variant="outline" className="text-[10px]">
                                  Cap: {exc.reducedCapacity}
                                </Badge>
                              )}
                            </div>
                            <p className="mt-1 font-medium">{exc.reason}</p>
                            <p className="text-slate-500">
                              {new Date(exc.startTime).toLocaleString()} →{" "}
                              {new Date(exc.endTime).toLocaleString()}
                            </p>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </TabsContent>

                {/* TAB 3: CAREGIVER SCHEDULING & COVERAGE */}
                <TabsContent value="caregivers" className="space-y-4 pt-2">
                  {coverage && coverage.staffingFlaggedBookings.length > 0 && (
                    <div className="rounded-xl border border-rose-200 bg-rose-50/70 p-3 text-rose-800 dark:border-rose-900 dark:bg-rose-950/30 dark:text-rose-200">
                      <p className="font-bold">
                        {coverage.staffingFlaggedBookings.length} Confirmed
                        Booking(s) Require Caregiver Reassignment
                      </p>
                      <ul className="mt-1 list-disc pl-4">
                        {coverage.staffingFlaggedBookings.map((fb) => (
                          <li key={fb.id}>
                            <span className="font-mono font-bold">
                              {fb.bookingReference}
                            </span>
                            : {fb.staffingFlagReason}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <form
                    onSubmit={handleCreateShift}
                    className="space-y-3 rounded-xl border border-slate-200 p-3.5 dark:border-slate-800"
                  >
                    <h4 className="flex items-center gap-1.5 font-bold text-[#087F78]">
                      <Users className="h-4 w-4" />
                      Schedule Verified Caregiver Shift
                    </h4>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label>Caregiver</Label>
                        <select
                          required
                          value={shiftCaregiverId}
                          onChange={(e) => setShiftCaregiverId(e.target.value)}
                          className="h-9 w-full rounded-lg border bg-white px-2.5 text-xs dark:bg-slate-900"
                        >
                          <option value="">Select caregiver...</option>
                          {selectedCenter.caregivers.map((cg) => (
                            <option key={cg.id} value={cg.id}>
                              {cg.fullName} ({cg.backgroundCheckStatus})
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="space-y-1">
                        <Label>Max Concurrent Children</Label>
                        <Input
                          type="number"
                          min={1}
                          max={20}
                          required
                          value={shiftMaxChildren}
                          onChange={(e) => setShiftMaxChildren(e.target.value)}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label>Shift Start</Label>
                        <Input
                          type="datetime-local"
                          required
                          value={shiftStart}
                          onChange={(e) => setShiftStart(e.target.value)}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label>Shift End</Label>
                        <Input
                          type="datetime-local"
                          required
                          value={shiftEnd}
                          onChange={(e) => setShiftEnd(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className="space-y-1">
                      <Label>Supported Age Groups (comma-separated)</Label>
                      <Input
                        required
                        value={shiftAgeGroups}
                        onChange={(e) => setShiftAgeGroups(e.target.value)}
                        placeholder="Infant, Toddler, Preschool"
                      />
                    </div>
                    <div className="flex justify-end">
                      <Button
                        type="submit"
                        size="xs"
                        disabled={shiftSubmitting}
                        className="bg-[#087F78] text-white hover:bg-[#06655F]"
                      >
                        <Plus className="mr-1 h-3.5 w-3.5" />
                        {shiftSubmitting ? "Scheduling..." : "Schedule Shift"}
                      </Button>
                    </div>
                  </form>

                  <div className="space-y-2">
                    {(coverage?.roster ?? []).map((cg) => (
                      <div
                        key={cg.caregiverId}
                        className="space-y-2 rounded-xl border border-slate-200/80 p-3 dark:border-slate-800"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <p className="font-bold">
                              {cg.fullName} · {cg.roleTitle}
                            </p>
                            {!cg.eligibleForInterval &&
                              cg.ineligibilityReasons.length > 0 && (
                                <p className="text-[11px] text-rose-600">
                                  {cg.ineligibilityReasons.join(" ")}
                                </p>
                              )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <StatusPill status={cg.backgroundCheckStatus} />
                            <Badge variant="outline" className="text-[10px]">
                              {cg.activeAssignmentsCount} assigned
                            </Badge>
                          </div>
                        </div>

                        {cg.shifts.length === 0 ? (
                          <p className="text-[11px] text-slate-400">
                            No shifts scheduled in the next 7 days.
                          </p>
                        ) : (
                          <div className="space-y-1">
                            {cg.shifts.map((sh) => (
                              <div
                                key={sh.id}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 px-2.5 py-1.5 text-[11px] dark:bg-slate-900"
                              >
                                <span>
                                  {new Date(sh.shiftStart).toLocaleString()} →{" "}
                                  {new Date(sh.shiftEnd).toLocaleString()} (max{" "}
                                  {sh.maxConcurrentChildren})
                                </span>
                                <div className="flex items-center gap-1.5">
                                  <StatusPill status={sh.status} />
                                  {(sh.status === "SCHEDULED" ||
                                    sh.status === "ACTIVE") && (
                                    <Button
                                      size="xs"
                                      variant="ghost"
                                      className="h-6 text-[10px] text-rose-600"
                                      onClick={() =>
                                        void handleCancelShift(sh.id)
                                      }
                                    >
                                      Cancel
                                    </Button>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </TabsContent>
              </Tabs>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Update Listing Status Modal */}
      <Dialog open={statusModalOpen} onOpenChange={setStatusModalOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {nextListingStatus === "SUSPENDED"
                ? "Suspend Daycare Centre Listing"
                : "Reactivate Daycare Centre Listing"}
            </DialogTitle>
            <DialogDescription>
              Updating listing status for{" "}
              <strong>{targetCenter?.name}</strong>. Existing confirmed and
              checked-in bookings are never silently corrupted.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleUpdateListingStatus} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="center-status-select">Target Listing Status</Label>
              <select
                id="center-status-select"
                value={nextListingStatus}
                onChange={(e) =>
                  setNextListingStatus(e.target.value as CenterListingStatus)
                }
                className="h-9 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm dark:border-slate-800 dark:bg-slate-900"
              >
                <option value="ACTIVE">ACTIVE (Publicly bookable)</option>
                <option value="INACTIVE">INACTIVE (Paused new bookings)</option>
                <option value="SUSPENDED">
                  SUSPENDED (Compliance hold)
                </option>
              </select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="center-reason">
                Administrative Reason (Recorded in Audit Log)
              </Label>
              <Textarea
                id="center-reason"
                value={statusReason}
                onChange={(e) => setStatusReason(e.target.value)}
                placeholder="Provide a clear operational or compliance justification..."
                required
                minLength={5}
              />
            </div>

            {actionError && (
              <p className="text-xs font-medium text-rose-600">{actionError}</p>
            )}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setStatusModalOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={submitting || statusReason.trim().length < 5}
                className="bg-[#087F78] text-white hover:bg-[#06655F]"
              >
                {submitting ? "Saving..." : "Confirm Status Change"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
