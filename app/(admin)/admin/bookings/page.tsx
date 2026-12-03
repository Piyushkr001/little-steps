"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Bell,
  CalendarClock,
  CalendarDays,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardCheck,
  Clock,
  Eye,
  History,
  LogIn,
  LogOut,
  Moon,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  UserCheck,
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import type { AuthenticatedAdmin, CareType } from "@/lib/admin/types";
import {
  type AdminBookingDetail,
  type AdminBookingListItem,
  type AdminCenterListItem,
  type AdminEmergencyPickupRequest,
  adminAuth,
  attendance as attendanceApi,
  availability as availabilityApi,
  bookings as bookingsApi,
  caregiverScheduling as caregiverSchedulingApi,
  type CenterAttendanceSummaryResponse,
  type CenterAvailabilityResponse,
  centers as centersApi,
} from "@/lib/api/admin-api";
import { extractApiErrorMessage } from "@/lib/api/axios-client";
import { StatusPill } from "../_components/StatusBadges";
import { BookingReliabilityOpsTab } from "./_components/BookingReliabilityOpsTab";
import { EmergencyPickupApprovalSection } from "./_components/EmergencyPickupApprovalSection";
import { PickupAuthorizationSection } from "./_components/PickupAuthorizationSection";

function formatMoney(amount: string, currency?: string | null): string {
  return currency ? `${currency} ${amount}` : amount;
}

function toDateKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function addDays(base: Date, days: number): Date {
  const next = new Date(base);
  next.setDate(next.getDate() + days);
  return next;
}

function toLocalDatetimeInputValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function mintClientIdempotencyKey(prefix: string): string {
  return `${prefix}-${globalThis.crypto.randomUUID()}`;
}

export default function AdminBookingsPage() {
  const [activeTab, setActiveTab] = useState("reservations");
  const [currentAdmin, setCurrentAdmin] = useState<AuthenticatedAdmin | null>(
    null
  );
  const [items, setItems] = useState<AdminBookingListItem[]>([]);
  const [centerList, setCenterList] = useState<AdminCenterListItem[]>([]);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [careTypeFilter, setCareTypeFilter] = useState("");
  const [selectedCenterId, setSelectedCenterId] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Calendar state (Day & Week views)
  const [calendarMode, setCalendarMode] = useState<"week" | "day">("week");
  const [calendarAnchor, setCalendarAnchor] = useState<Date>(() => new Date());

  // Attendance board state
  const [attendanceSummary, setAttendanceSummary] =
    useState<CenterAttendanceSummaryResponse | null>(null);
  const [attendanceLoading, setAttendanceLoading] = useState(false);

  // Detail & lifecycle dialog state
  const [detailOpen, setDetailOpen] = useState(false);
  const [selectedBooking, setSelectedBooking] =
    useState<AdminBookingDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [actionPanel, setActionPanel] = useState<
    | null
    | "confirm"
    | "reject"
    | "cancel"
    | "reschedule"
    | "reassign"
    | "checkin"
    | "checkout"
    | "noshow"
    | "correction"
  >(null);
  const [actionIdempotencyKey, setActionIdempotencyKey] = useState("");
  const [actionReason, setActionReason] = useState("");
  const [actionSubmitting, setActionSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Caregiver reassignment fields
  const [reassignCaregiverId, setReassignCaregiverId] = useState("");
  const [reassignShiftId, setReassignShiftId] = useState("");

  // Reschedule fields
  const [reschedStart, setReschedStart] = useState("");
  const [reschedEnd, setReschedEnd] = useState("");
  const [reschedCareType, setReschedCareType] = useState<CareType>("HOURLY");

  // Check-in / Check-out fields
  const [guardianName, setGuardianName] = useState("");
  const [guardianRelationship, setGuardianRelationship] = useState("Parent");
  const [pickupMethod, setPickupMethod] = useState<
    | "GOVERNMENT_ID"
    | "GUARDIAN_PIN"
    | "AUTHORIZED_PICKUP_LIST"
    | "ADMIN_VERIFIED_OVERRIDE"
  >("GOVERNMENT_ID");
  const [pickupVerified, setPickupVerified] = useState(false);
  const [selectedPickupId, setSelectedPickupId] = useState("");
  const [guardianPin, setGuardianPin] = useState("");
  const [selectedEmergencyRequestId, setSelectedEmergencyRequestId] =
    useState("");
  const [overrideIdDocVerified, setOverrideIdDocVerified] = useState(false);

  // Attendance correction fields
  const [correctionEventType, setCorrectionEventType] = useState<
    "CHECK_IN" | "CHECK_OUT" | "LATE_CHECK_IN" | "LATE_PICKUP" | "NO_SHOW"
  >("CHECK_OUT");
  const [correctionTime, setCorrectionTime] = useState("");

  // New Booking dialog state
  const [createOpen, setCreateOpen] = useState(false);
  const [createIdempotencyKey, setCreateIdempotencyKey] = useState("");
  const [newCenterId, setNewCenterId] = useState("");
  const [newParentId, setNewParentId] = useState("");
  const [newChildId, setNewChildId] = useState("");
  const [newAgeGroup, setNewAgeGroup] = useState("");
  const [newCareType, setNewCareType] = useState<CareType>("HOURLY");
  const [newStart, setNewStart] = useState("");
  const [newEnd, setNewEnd] = useState("");
  const [newNotes, setNewNotes] = useState("");
  const [confirmImmediately, setConfirmImmediately] = useState(false);
  const [availCheck, setAvailCheck] =
    useState<CenterAvailabilityResponse | null>(null);
  const [availChecking, setAvailChecking] = useState(false);
  const [createSubmitting, setCreateSubmitting] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const loadBookings = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [bookingsData, centersData, meData] = await Promise.all([
        bookingsApi.list({
          search: search || undefined,
          status: statusFilter || undefined,
          careType: careTypeFilter || undefined,
          centerId: selectedCenterId || undefined,
        }),
        centersApi.list(),
        adminAuth.getMe().catch(() => null),
      ]);
      if (meData) setCurrentAdmin(meData);
      setItems(bookingsData);
      setCenterList(centersData);
      if (!selectedCenterId && centersData.length > 0) {
        setNewCenterId((prev) => prev || centersData[0]!.id);
      }
    } catch (err) {
      setError(extractApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [search, statusFilter, careTypeFilter, selectedCenterId]);

  useEffect(() => {
    void Promise.resolve().then(loadBookings);
  }, [loadBookings]);

  const activeAttendanceCenterId = selectedCenterId || centerList[0]?.id || "";

  const loadAttendance = useCallback(async () => {
    if (!activeAttendanceCenterId) return;
    setAttendanceLoading(true);
    try {
      const summary = await attendanceApi.getCenterAttendance(
        activeAttendanceCenterId
      );
      setAttendanceSummary(summary);
    } catch (err) {
      setError(extractApiErrorMessage(err));
    } finally {
      setAttendanceLoading(false);
    }
  }, [activeAttendanceCenterId]);

  useEffect(() => {
    if (activeTab === "attendance" && activeAttendanceCenterId) {
      void Promise.resolve().then(loadAttendance);
    }
  }, [activeTab, activeAttendanceCenterId, loadAttendance]);

  const selectActionPanel = (
    panel: typeof actionPanel,
    bookingId?: string
  ) => {
    setActionPanel(panel);
    setActionError(null);
    if (panel) {
      setActionIdempotencyKey(
        mintClientIdempotencyKey(
          `${panel}-${bookingId ?? selectedBooking?.id ?? "bk"}`
        )
      );
    }
  };

  const openBookingDetail = async (
    id: string,
    defaultPanel: typeof actionPanel = null
  ) => {
    setDetailOpen(true);
    setDetailLoading(true);
    setSelectedBooking(null);
    selectActionPanel(defaultPanel, id);
    setActionReason("");
    setPickupVerified(false);
    setSelectedPickupId("");
    setGuardianPin("");
    setSelectedEmergencyRequestId("");
    setOverrideIdDocVerified(false);
    try {
      const detail = await bookingsApi.getById(id);
      setSelectedBooking(detail);
      setReschedStart(toLocalDatetimeInputValue(new Date(detail.startTime)));
      setReschedEnd(toLocalDatetimeInputValue(new Date(detail.endTime)));
      setReschedCareType(
        detail.careType === "HOURLY" ||
          detail.careType === "FULL_DAY" ||
          detail.careType === "OVERNIGHT"
          ? detail.careType
          : "HOURLY"
      );
      setGuardianName(detail.parent?.name ?? "");
      setGuardianRelationship("Parent");
      setCorrectionTime(toLocalDatetimeInputValue(new Date()));
    } catch (err) {
      setError(extractApiErrorMessage(err));
      setDetailOpen(false);
    } finally {
      setDetailLoading(false);
    }
  };

  const refreshAfterMutation = async (bookingId: string) => {
    const refreshed = await bookingsApi.getById(bookingId);
    setSelectedBooking(refreshed);
    setActionPanel(null);
    setActionReason("");
    setActionError(null);
    await loadBookings();
    if (activeTab === "attendance") {
      await loadAttendance();
    }
  };

  const handleLifecycleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedBooking || !actionPanel || actionSubmitting) return;
    setActionSubmitting(true);
    setActionError(null);
    const idempKey =
      actionIdempotencyKey ||
      mintClientIdempotencyKey(`${actionPanel}-${selectedBooking.id}`);

    try {
      if (actionPanel === "confirm") {
        await bookingsApi.confirm(selectedBooking.id, {
          reason: actionReason || "Confirmed via Admin Portal",
          idempotencyKey: idempKey,
        });
      } else if (actionPanel === "reject") {
        await bookingsApi.reject(selectedBooking.id, { reason: actionReason });
      } else if (actionPanel === "cancel") {
        await bookingsApi.cancel(
          selectedBooking.id,
          { reason: actionReason, bypassCutoff: true },
          idempKey
        );
      } else if (actionPanel === "reschedule") {
        await bookingsApi.reschedule(selectedBooking.id, {
          newStartTime: new Date(reschedStart).toISOString(),
          newEndTime: new Date(reschedEnd).toISOString(),
          newCareType: reschedCareType,
          reason: actionReason,
          bypassCutoff: true,
        });
      } else if (actionPanel === "reassign") {
        await caregiverSchedulingApi.assignToBooking(selectedBooking.id, {
          caregiverId: reassignCaregiverId.trim(),
          shiftId: reassignShiftId.trim() || undefined,
          reason: actionReason,
        });
      } else if (actionPanel === "checkin") {
        await attendanceApi.checkIn(selectedBooking.id, {
          centerId: selectedBooking.center?.id,
          childId: selectedBooking.childSummary?.id,
          authorizedGuardianName: guardianName,
          authorizedGuardianRelationship: guardianRelationship,
          notes: actionReason || undefined,
          idempotencyKey: idempKey,
        });
      } else if (actionPanel === "checkout") {
        await attendanceApi.checkOut(selectedBooking.id, {
          centerId: selectedBooking.center?.id,
          childId: selectedBooking.childSummary?.id,
          authorizedGuardianName: guardianName,
          authorizedGuardianRelationship: guardianRelationship,
          pickupVerificationMethod: pickupMethod,
          pickupVerified,
          authorizedPickupId: selectedPickupId || null,
          guardianPin:
            pickupMethod === "GUARDIAN_PIN" && guardianPin.trim()
              ? guardianPin.trim()
              : undefined,
          emergencyOverride:
            pickupMethod === "ADMIN_VERIFIED_OVERRIDE"
              ? {
                  emergencyRequestId: selectedEmergencyRequestId.trim(),
                  identityDocumentVerified: overrideIdDocVerified,
                }
              : undefined,
          notes: actionReason || undefined,
          idempotencyKey: idempKey,
        });
      } else if (actionPanel === "noshow") {
        await bookingsApi.transitionStatus(selectedBooking.id, {
          status: "NO_SHOW",
          reason: actionReason,
        });
      } else if (actionPanel === "correction") {
        await attendanceApi.recordCorrection(selectedBooking.id, {
          correctedEventType: correctionEventType,
          correctedTimestamp: new Date(correctionTime).toISOString(),
          reason: actionReason,
          authorizedGuardianName: guardianName || undefined,
        });
      }

      await refreshAfterMutation(selectedBooking.id);
    } catch (err) {
      setActionError(extractApiErrorMessage(err));
    } finally {
      setActionSubmitting(false);
    }
  };

  const handleCheckAvailability = async () => {
    if (!newCenterId || !newStart || !newEnd || !newAgeGroup.trim()) {
      setCreateError(
        "Select centre, age group, start time, and end time before checking availability."
      );
      return;
    }
    setAvailChecking(true);
    setCreateError(null);
    try {
      const res = await availabilityApi.checkCenter(newCenterId, {
        startTime: new Date(newStart).toISOString(),
        endTime: new Date(newEnd).toISOString(),
        careType: newCareType,
        ageGroup: newAgeGroup.trim(),
        ...(newChildId.trim() ? { childId: newChildId.trim() } : {}),
        childrenCount: 1,
      } as Parameters<typeof availabilityApi.checkCenter>[1]);
      setAvailCheck(res);
    } catch (err) {
      setCreateError(extractApiErrorMessage(err));
    } finally {
      setAvailChecking(false);
    }
  };

  const handleCreateBooking = async (e: React.FormEvent) => {
    e.preventDefault();
    if (createSubmitting) return;
    setCreateSubmitting(true);
    setCreateError(null);
    const idempKey =
      createIdempotencyKey || mintClientIdempotencyKey("admin-create");
    try {
      await bookingsApi.create(
        {
          parentId: newParentId.trim(),
          childId: newChildId.trim(),
          centerId: newCenterId,
          careType: newCareType,
          startTime: new Date(newStart).toISOString(),
          endTime: new Date(newEnd).toISOString(),
          notes: newNotes.trim() || undefined,
          confirmImmediately,
          idempotencyKey: idempKey,
        },
        idempKey
      );
      setCreateOpen(false);
      setAvailCheck(null);
      setNewNotes("");
      await loadBookings();
    } catch (err) {
      setCreateError(extractApiErrorMessage(err));
    } finally {
      setCreateSubmitting(false);
    }
  };

  // Calendar day columns (1 day in Day mode, 7 days in Week mode)
  const calendarDays = useMemo(() => {
    if (calendarMode === "day") {
      return [new Date(calendarAnchor)];
    }
    const startOfWeek = new Date(calendarAnchor);
    startOfWeek.setDate(startOfWeek.getDate() - startOfWeek.getDay());
    return Array.from({ length: 7 }, (_, i) => addDays(startOfWeek, i));
  }, [calendarAnchor, calendarMode]);

  const bookingsForCalendarDay = useCallback(
    (day: Date) => {
      const dayStart = new Date(day);
      dayStart.setHours(0, 0, 0, 0);
      const dayEnd = new Date(day);
      dayEnd.setHours(23, 59, 59, 999);
      return items.filter((bk) => {
        const s = new Date(bk.startTime);
        const e = new Date(bk.endTime);
        return s <= dayEnd && e > dayStart;
      });
    },
    [items]
  );

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight text-[#0B3B3C] dark:text-teal-50">
            Childcare Bookings, Calendar & Attendance
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">
            Transactional hourly, full-day, and overnight reservations with
            age-group capacity locking, caregiver staffing checks, and physical
            attendance tracking.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void loadBookings();
              if (activeTab === "attendance") void loadAttendance();
            }}
            disabled={loading}
            className="rounded-xl"
          >
            <RefreshCw
              className={`mr-1.5 h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
            />
            Refresh
          </Button>
          <Button
            size="sm"
            onClick={() => {
              setCreateError(null);
              setAvailCheck(null);
              setCreateIdempotencyKey(mintClientIdempotencyKey("admin-create"));
              setCreateOpen(true);
            }}
            className="rounded-xl bg-[#087F78] text-white hover:bg-[#06655F]"
          >
            <Plus className="mr-1.5 h-3.5 w-3.5" />
            New Booking
          </Button>
        </div>
      </div>

      {/* Filters */}
      <Card className="border-slate-200/80 dark:border-slate-800">
        <CardContent className="p-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <div className="relative sm:col-span-2">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search booking reference, parent, or centre..."
                className="pl-9"
              />
            </div>
            <select
              value={selectedCenterId}
              onChange={(e) => setSelectedCenterId(e.target.value)}
              className="h-9 rounded-lg border border-slate-200 bg-white px-3 text-xs text-slate-800 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
            >
              <option value="">All Daycare Centres</option>
              {centerList.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.city})
                </option>
              ))}
            </select>
            <select
              value={careTypeFilter}
              onChange={(e) => setCareTypeFilter(e.target.value)}
              className="h-9 rounded-lg border border-slate-200 bg-white px-3 text-xs text-slate-800 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
            >
              <option value="">All Care Types</option>
              <option value="HOURLY">Hourly Care</option>
              <option value="FULL_DAY">Full-Day Care</option>
              <option value="OVERNIGHT">Overnight Care</option>
            </select>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="h-9 rounded-lg border border-slate-200 bg-white px-3 text-xs text-slate-800 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
            >
              <option value="">All Statuses</option>
              <option value="REQUESTED">REQUESTED</option>
              <option value="CONFIRMED">CONFIRMED</option>
              <option value="CHECKED_IN">CHECKED IN</option>
              <option value="COMPLETED">COMPLETED</option>
              <option value="CANCELLED">CANCELLED</option>
              <option value="REJECTED">REJECTED</option>
              <option value="EXPIRED">EXPIRED</option>
              <option value="NO_SHOW">NO SHOW</option>
            </select>
          </div>
        </CardContent>
      </Card>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/40 dark:text-rose-300">
          {error}
        </div>
      )}

      <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-4">
        <TabsList className="flex w-full flex-wrap justify-start gap-1 rounded-xl bg-white p-1 border border-slate-200/80 dark:border-slate-800 dark:bg-card sm:w-fit">
          <TabsTrigger value="reservations" className="gap-1.5 text-xs">
            <CalendarClock className="h-3.5 w-3.5" />
            Reservations ({items.length})
          </TabsTrigger>
          <TabsTrigger value="calendar" className="gap-1.5 text-xs">
            <CalendarDays className="h-3.5 w-3.5" />
            Booking Calendar
          </TabsTrigger>
          <TabsTrigger value="attendance" className="gap-1.5 text-xs">
            <ClipboardCheck className="h-3.5 w-3.5" />
            Attendance & Occupancy
          </TabsTrigger>
          <TabsTrigger value="reliability" className="gap-1.5 text-xs">
            <Activity className="h-3.5 w-3.5" />
            Reliability & Reconciliation
          </TabsTrigger>
        </TabsList>

        {/* TAB 1: RESERVATIONS LIST (Table on desktop, Cards on mobile) */}
        <TabsContent value="reservations">
          <Card className="border-slate-200/80 shadow-xs dark:border-slate-800">
            <CardHeader className="pb-2">
              <CardTitle className="text-base font-bold">
                Platform Reservations ({items.length})
              </CardTitle>
              <CardDescription>
                Transactional capacity allocation and verified caregiver ratio
                enforcement on every confirmation and reschedule.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {/* Mobile & Small Tablet Cards */}
              <div className="space-y-3 md:hidden">
                {loading ? (
                  <p className="py-6 text-center text-sm text-slate-500">
                    Loading childcare bookings...
                  </p>
                ) : items.length === 0 ? (
                  <p className="py-6 text-center text-sm text-slate-500">
                    No bookings match the active filters.
                  </p>
                ) : (
                  items.map((bk) => (
                    <div
                      key={bk.id}
                      className="space-y-2.5 rounded-xl border border-slate-200/80 p-3.5 text-xs dark:border-slate-800"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <p className="font-mono font-bold text-[#0B3B3C] dark:text-teal-200">
                            {bk.bookingReference}
                          </p>
                          <p className="font-medium text-slate-800 dark:text-slate-100">
                            {bk.parentName} · {bk.childAgeGroup}
                          </p>
                        </div>
                        <StatusPill status={bk.status} />
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-slate-600 dark:text-slate-400">
                        <span>{bk.centerName}</span>
                        <span>·</span>
                        <Badge variant="secondary" className="text-[10px]">
                          {bk.careType.replace(/_/g, " ")}
                        </Badge>
                      </div>
                      <div className="text-[11px] text-slate-500">
                        {new Date(bk.startTime).toLocaleString()} →{" "}
                        {new Date(bk.endTime).toLocaleString()}
                      </div>
                      <div className="flex items-center justify-between border-t border-slate-100 pt-2 dark:border-slate-800">
                        <div className="font-bold">
                          {formatMoney(bk.totalAmount, bk.currency)} ·{" "}
                          <span className="font-normal text-slate-500">
                            {bk.paymentStatus}
                          </span>
                        </div>
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={() => void openBookingDetail(bk.id)}
                        >
                          <Eye className="mr-1 h-3.5 w-3.5" />
                          Manage
                        </Button>
                      </div>
                    </div>
                  ))
                )}
              </div>

              {/* Desktop Table */}
              <div className="hidden overflow-x-auto md:block">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Booking Reference</TableHead>
                      <TableHead>Parent & Age Group</TableHead>
                      <TableHead>Daycare Centre</TableHead>
                      <TableHead>Care Type & Window</TableHead>
                      <TableHead>Status & Alerts</TableHead>
                      <TableHead>Quote / Payment</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {loading ? (
                      <TableRow>
                        <TableCell
                          colSpan={7}
                          className="py-8 text-center text-sm text-slate-500"
                        >
                          Loading childcare bookings...
                        </TableCell>
                      </TableRow>
                    ) : items.length === 0 ? (
                      <TableRow>
                        <TableCell
                          colSpan={7}
                          className="py-8 text-center text-sm text-slate-500"
                        >
                          No bookings found matching the criteria.
                        </TableCell>
                      </TableRow>
                    ) : (
                      items.map((bk) => (
                        <TableRow key={bk.id}>
                          <TableCell className="font-mono text-xs font-bold text-[#0B3B3C] dark:text-teal-200">
                            {bk.bookingReference}
                          </TableCell>
                          <TableCell>
                            <div className="font-medium text-slate-800 dark:text-slate-100">
                              {bk.parentName}
                            </div>
                            <div className="text-xs text-slate-500">
                              {bk.parentEmail} · {bk.childAgeGroup}
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="font-medium text-slate-800 dark:text-slate-100">
                              {bk.centerName}
                            </div>
                            <div className="text-xs text-slate-500">
                              Physical: {bk.centerOccupancy}/{bk.centerCapacity}
                              {bk.centerTimezone
                                ? ` · ${bk.centerTimezone}`
                                : ""}
                            </div>
                          </TableCell>
                          <TableCell className="text-xs">
                            <div className="flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-300">
                              {bk.careType === "OVERNIGHT" && (
                                <Moon className="h-3.5 w-3.5 text-[#087F78]" />
                              )}
                              {bk.careType.replace(/_/g, " ")}
                            </div>
                            <div className="text-[11px] text-slate-500">
                              {new Date(bk.startTime).toLocaleString([], {
                                month: "short",
                                day: "numeric",
                                hour: "2-digit",
                                minute: "2-digit",
                              })}{" "}
                              –{" "}
                              {new Date(bk.endTime).toLocaleTimeString([], {
                                hour: "2-digit",
                                minute: "2-digit",
                              })}
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <StatusPill status={bk.status} />
                              {bk.staffingFlagged && (
                                <span className="inline-flex items-center gap-1 rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-700 dark:bg-rose-950 dark:text-rose-300">
                                  <Users className="h-3 w-3" />
                                  Staffing Flag
                                </span>
                              )}
                              {bk.disputesCount > 0 && (
                                <span className="inline-flex items-center gap-1 rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-700 dark:bg-rose-950 dark:text-rose-300">
                                  <ShieldAlert className="h-3 w-3" />
                                  Dispute ({bk.disputesCount})
                                </span>
                              )}
                              {(bk.hasConflict || bk.capacityWarning) && (
                                <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                                  <AlertTriangle className="h-3 w-3" />
                                  Conflict / Alert
                                </span>
                              )}
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="font-bold text-slate-800 dark:text-slate-100">
                              {formatMoney(bk.totalAmount, bk.currency)}
                            </div>
                            <StatusPill status={bk.paymentStatus} />
                          </TableCell>
                          <TableCell className="text-right">
                            <Button
                              variant="outline"
                              size="xs"
                              onClick={() => void openBookingDetail(bk.id)}
                            >
                              <Eye className="mr-1 h-3.5 w-3.5" />
                              Manage
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {/* TAB 2: RESPONSIVE BOOKING CALENDAR (DAY & WEEK VIEWS) */}
        <TabsContent value="calendar">
          <Card className="border-slate-200/80 shadow-xs dark:border-slate-800">
            <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <CardTitle className="text-base font-bold">
                  Real-Time Childcare Booking Calendar
                </CardTitle>
                <CardDescription>
                  Confirmed, pending, hourly, full-day, overnight, and
                  conflict-flagged reservations across day and week horizons.
                </CardDescription>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex rounded-lg border border-slate-200 p-0.5 dark:border-slate-800">
                  <Button
                    size="xs"
                    variant={calendarMode === "day" ? "default" : "ghost"}
                    className={
                      calendarMode === "day"
                        ? "bg-[#087F78] text-white"
                        : undefined
                    }
                    onClick={() => setCalendarMode("day")}
                  >
                    Day
                  </Button>
                  <Button
                    size="xs"
                    variant={calendarMode === "week" ? "default" : "ghost"}
                    className={
                      calendarMode === "week"
                        ? "bg-[#087F78] text-white"
                        : undefined
                    }
                    onClick={() => setCalendarMode("week")}
                  >
                    Week
                  </Button>
                </div>
                <Button
                  variant="outline"
                  size="icon-xs"
                  aria-label="Previous period"
                  onClick={() =>
                    setCalendarAnchor((d) =>
                      addDays(d, calendarMode === "day" ? -1 : -7)
                    )
                  }
                >
                  <ChevronLeft className="h-4 w-4" />
                </Button>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => setCalendarAnchor(new Date())}
                >
                  Today
                </Button>
                <Button
                  variant="outline"
                  size="icon-xs"
                  aria-label="Next period"
                  onClick={() =>
                    setCalendarAnchor((d) =>
                      addDays(d, calendarMode === "day" ? 1 : 7)
                    )
                  }
                >
                  <ChevronRight className="h-4 w-4" />
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              <div
                className={`grid gap-3 ${
                  calendarMode === "day"
                    ? "grid-cols-1"
                    : "grid-cols-1 sm:grid-cols-2 lg:grid-cols-7"
                }`}
              >
                {calendarDays.map((day) => {
                  const dayBookings = bookingsForCalendarDay(day);
                  const activeCount = dayBookings.filter((b) =>
                    ["CONFIRMED", "CHECKED_IN"].includes(b.status)
                  ).length;
                  const isToday = toDateKey(day) === toDateKey(new Date());

                  return (
                    <div
                      key={toDateKey(day)}
                      className={`flex min-h-48 flex-col rounded-xl border p-2.5 ${
                        isToday
                          ? "border-[#087F78] bg-[#EAF8F5]/30 dark:bg-teal-950/20"
                          : "border-slate-200/80 dark:border-slate-800"
                      }`}
                    >
                      <div className="mb-2 flex items-center justify-between border-b border-slate-100 pb-1.5 dark:border-slate-800">
                        <div>
                          <p className="text-[11px] font-bold uppercase text-[#087F78]">
                            {day.toLocaleDateString([], { weekday: "short" })}
                          </p>
                          <p className="text-sm font-extrabold text-slate-900 dark:text-slate-100">
                            {day.toLocaleDateString([], {
                              month: "short",
                              day: "numeric",
                            })}
                          </p>
                        </div>
                        <Badge variant="outline" className="text-[10px]">
                          {activeCount} active
                        </Badge>
                      </div>

                      <div className="flex flex-1 flex-col gap-1.5">
                        {dayBookings.length === 0 ? (
                          <p className="py-4 text-center text-[11px] text-slate-400">
                            No reservations
                          </p>
                        ) : (
                          dayBookings.map((bk) => (
                            <button
                              key={bk.id}
                              type="button"
                              onClick={() => void openBookingDetail(bk.id)}
                              className={`w-full rounded-lg border p-2 text-left text-[11px] transition hover:border-[#087F78] ${
                                bk.hasConflict || bk.staffingFlagged
                                  ? "border-rose-300 bg-rose-50/70 dark:border-rose-900 dark:bg-rose-950/30"
                                  : bk.careType === "OVERNIGHT"
                                    ? "border-indigo-200 bg-indigo-50/60 dark:border-indigo-900 dark:bg-indigo-950/30"
                                    : bk.status === "CONFIRMED" ||
                                        bk.status === "CHECKED_IN"
                                      ? "border-[#087F78]/30 bg-[#EAF8F5]/60 dark:border-teal-900 dark:bg-teal-950/30"
                                      : "border-amber-200 bg-amber-50/60 dark:border-amber-900 dark:bg-amber-950/20"
                              }`}
                            >
                              <div className="flex items-center justify-between gap-1">
                                <span className="truncate font-mono font-bold text-slate-900 dark:text-slate-100">
                                  {bk.bookingReference}
                                </span>
                                <span className="shrink-0 text-[9px] font-bold uppercase text-[#087F78]">
                                  {bk.careType.replace(/_/g, " ")}
                                </span>
                              </div>
                              <p className="truncate text-slate-700 dark:text-slate-300">
                                {bk.centerName} · {bk.childAgeGroup}
                              </p>
                              <div className="mt-1 flex items-center justify-between text-[10px] text-slate-500">
                                <span>
                                  {new Date(bk.startTime).toLocaleTimeString(
                                    [],
                                    { hour: "2-digit", minute: "2-digit" }
                                  )}
                                  –
                                  {new Date(bk.endTime).toLocaleTimeString([], {
                                    hour: "2-digit",
                                    minute: "2-digit",
                                  })}
                                </span>
                                <span className="font-semibold">
                                  {bk.status}
                                </span>
                              </div>
                            </button>
                          ))
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {/* TAB 3: ATTENDANCE & PHYSICAL OCCUPANCY */}
        <TabsContent value="attendance" className="space-y-4">
          {!activeAttendanceCenterId ? (
            <Card>
              <CardContent className="p-8 text-center text-sm text-slate-500">
                No daycare centre available to inspect attendance.
              </CardContent>
            </Card>
          ) : attendanceLoading || !attendanceSummary ? (
            <Card>
              <CardContent className="p-8 text-center text-sm text-slate-500">
                Loading centre attendance & physical occupancy...
              </CardContent>
            </Card>
          ) : (
            <>
              {/* Physical Occupancy KPI Strip */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Card className="border-[#087F78]/30 bg-[#EAF8F5]/50 dark:bg-teal-950/20">
                  <CardContent className="p-4">
                    <p className="text-xs font-semibold text-[#087F78]">
                      Physically Present Now
                    </p>
                    <p className="mt-1 text-2xl font-extrabold text-slate-900 dark:text-white">
                      {attendanceSummary.physicalOccupancy} /{" "}
                      {attendanceSummary.approvedCapacity}
                    </p>
                    <p className="text-[11px] text-slate-600 dark:text-slate-400">
                      {attendanceSummary.centerName}
                    </p>
                  </CardContent>
                </Card>
                <Card>
                  <CardContent className="p-4">
                    <p className="text-xs font-semibold text-slate-500">
                      Expected Arrivals (Confirmed)
                    </p>
                    <p className="mt-1 text-2xl font-extrabold text-slate-900 dark:text-white">
                      {attendanceSummary.expectedArrivalsCount}
                    </p>
                    <p className="text-[11px] text-slate-500">
                      Ready for verified check-in
                    </p>
                  </CardContent>
                </Card>
                <Card
                  className={
                    attendanceSummary.overdueCheckoutsCount > 0
                      ? "border-rose-300 bg-rose-50/70 dark:border-rose-900 dark:bg-rose-950/30"
                      : undefined
                  }
                >
                  <CardContent className="p-4">
                    <p className="text-xs font-semibold text-rose-700 dark:text-rose-300">
                      Overdue Checkouts (Still Present)
                    </p>
                    <p className="mt-1 text-2xl font-extrabold text-rose-800 dark:text-rose-200">
                      {attendanceSummary.overdueCheckoutsCount}
                    </p>
                    <p className="text-[11px] text-slate-600 dark:text-slate-400">
                      Occupancy stays active until authorized pickup
                    </p>
                  </CardContent>
                </Card>
                <Card>
                  <CardContent className="p-4">
                    <p className="text-xs font-semibold text-slate-500">
                      Late Pickups & Corrections
                    </p>
                    <p className="mt-1 text-2xl font-extrabold text-slate-900 dark:text-white">
                      {attendanceSummary.latePickups.length} /{" "}
                      {attendanceSummary.corrections.length}
                    </p>
                    <p className="text-[11px] text-slate-500">
                      No-shows: {attendanceSummary.noShows.length}
                    </p>
                  </CardContent>
                </Card>
              </div>

              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                {/* Physically Checked-In & Pending Checkouts */}
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="flex items-center gap-2 text-sm font-bold">
                      <UserCheck className="h-4 w-4 text-[#087F78]" />
                      Physically Checked-In Children (
                      {attendanceSummary.checkedIn.length})
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2 text-xs">
                    {attendanceSummary.checkedIn.length === 0 ? (
                      <p className="py-4 text-center text-slate-500">
                        No children currently checked in.
                      </p>
                    ) : (
                      attendanceSummary.checkedIn.map((row) => (
                        <div
                          key={row.bookingId}
                          className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border p-3 ${
                            row.overdueCheckout
                              ? "border-rose-300 bg-rose-50/50 dark:border-rose-900 dark:bg-rose-950/20"
                              : "border-slate-200/80 dark:border-slate-800"
                          }`}
                        >
                          <div>
                            <div className="flex items-center gap-1.5 font-bold">
                              <span className="font-mono">
                                {row.bookingReference}
                              </span>
                              <span>· Child {row.childInitial}</span>
                              {row.overdueCheckout && (
                                <Badge variant="destructive" className="text-[10px]">
                                  OVERDUE PICKUP
                                </Badge>
                              )}
                            </div>
                            <p className="text-slate-500">
                              Parent: {row.parentName} · {row.ageGroup} · Ends{" "}
                              {new Date(row.endTime).toLocaleTimeString([], {
                                hour: "2-digit",
                                minute: "2-digit",
                              })}
                            </p>
                          </div>
                          <Button
                            size="xs"
                            className="bg-[#087F78] text-white hover:bg-[#06655F]"
                            onClick={() =>
                              void openBookingDetail(row.bookingId, "checkout")
                            }
                          >
                            <LogOut className="mr-1 h-3.5 w-3.5" />
                            Check Out
                          </Button>
                        </div>
                      ))
                    )}
                  </CardContent>
                </Card>

                {/* Expected Arrivals */}
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="flex items-center gap-2 text-sm font-bold">
                      <Clock className="h-4 w-4 text-[#F2A65A]" />
                      Expected Arrivals ({attendanceSummary.expectedArrivals.length})
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2 text-xs">
                    {attendanceSummary.expectedArrivals.length === 0 ? (
                      <p className="py-4 text-center text-slate-500">
                        No confirmed arrivals awaiting check-in.
                      </p>
                    ) : (
                      attendanceSummary.expectedArrivals.map((row) => (
                        <div
                          key={row.bookingId}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200/80 p-3 dark:border-slate-800"
                        >
                          <div>
                            <div className="flex items-center gap-1.5 font-bold">
                              <span className="font-mono">
                                {row.bookingReference}
                              </span>
                              <span>· Child {row.childInitial}</span>
                              {row.noShowEligible && (
                                <Badge variant="outline" className="border-amber-300 text-amber-700 text-[10px]">
                                  Past Arrival Window
                                </Badge>
                              )}
                            </div>
                            <p className="text-slate-500">
                              Parent: {row.parentName} · {row.careType} · Starts{" "}
                              {new Date(row.startTime).toLocaleString([], {
                                month: "short",
                                day: "numeric",
                                hour: "2-digit",
                                minute: "2-digit",
                              })}
                            </p>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Button
                              size="xs"
                              className="bg-[#087F78] text-white hover:bg-[#06655F]"
                              onClick={() =>
                                void openBookingDetail(row.bookingId, "checkin")
                              }
                            >
                              <LogIn className="mr-1 h-3.5 w-3.5" />
                              Check In
                            </Button>
                            {row.noShowEligible && (
                              <Button
                                size="xs"
                                variant="outline"
                                onClick={() =>
                                  void openBookingDetail(
                                    row.bookingId,
                                    "noshow"
                                  )
                                }
                              >
                                No-Show
                              </Button>
                            )}
                          </div>
                        </div>
                      ))
                    )}
                  </CardContent>
                </Card>
              </div>
            </>
          )}
        </TabsContent>

        {/* TAB 4: NOTIFICATION OUTBOX, HOLD MAINTENANCE & HISTORICAL RECONCILIATION */}
        <TabsContent value="reliability">
          <BookingReliabilityOpsTab selectedCenterId={selectedCenterId} />
        </TabsContent>
      </Tabs>

      {/* BOOKING DETAIL, LIFECYCLE & ATTENDANCE DIALOG */}
      <Dialog open={detailOpen} onOpenChange={setDetailOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CalendarClock className="h-5 w-5 text-[#087F78]" />
              {selectedBooking?.bookingReference ?? "Booking Details"}
            </DialogTitle>
            <DialogDescription>
              Full transactional schedule, capacity allocations, caregiver
              assignments, locked price breakdown, and immutable attendance
              history.
            </DialogDescription>
          </DialogHeader>

          {detailLoading || !selectedBooking ? (
            <div className="py-8 text-center text-sm text-slate-500">
              Loading reservation details...
            </div>
          ) : (
            <div className="space-y-4 text-xs">
              {selectedBooking.staffingFlagged && (
                <div className="rounded-xl border border-rose-200 bg-rose-50/80 p-3 text-rose-800 dark:border-rose-900 dark:bg-rose-950/30 dark:text-rose-200">
                  <p className="font-bold">Staffing Reassignment Required</p>
                  <p className="mt-0.5">{selectedBooking.staffingFlagReason}</p>
                </div>
              )}

              {/* Summary Strip */}
              <div className="grid grid-cols-2 gap-3 rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 dark:border-slate-800 dark:bg-slate-900/50 sm:grid-cols-4">
                <div>
                  <p className="text-slate-500">Status</p>
                  <div className="mt-1">
                    <StatusPill status={selectedBooking.status} />
                  </div>
                </div>
                <div>
                  <p className="text-slate-500">Care Type</p>
                  <p className="mt-1 font-bold text-slate-900 dark:text-white">
                    {selectedBooking.careType.replace(/_/g, " ")}
                  </p>
                </div>
                <div>
                  <p className="text-slate-500">Total (Payment)</p>
                  <p className="mt-1 font-bold text-slate-900 dark:text-white">
                    {formatMoney(
                      selectedBooking.totalAmount,
                      selectedBooking.currency
                    )}{" "}
                    <span className="font-normal text-slate-500">
                      ({selectedBooking.paymentStatus})
                    </span>
                  </p>
                </div>
                <div>
                  <p className="text-slate-500">Child Summary</p>
                  <p className="mt-1 font-semibold text-slate-800 dark:text-slate-200">
                    {selectedBooking.childSummary?.displayInitial ?? "N/A"} (
                    {selectedBooking.ageGroup ??
                      selectedBooking.childSummary?.ageGroup ??
                      "N/A"}
                    )
                  </p>
                </div>
              </div>

              {/* Schedule & Stakeholders */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-slate-200/80 p-3 dark:border-slate-800">
                  <p className="font-bold text-slate-800 dark:text-slate-200">
                    Reserved Interval
                  </p>
                  <p className="mt-1 text-slate-600 dark:text-slate-400">
                    Start: {new Date(selectedBooking.startTime).toLocaleString()}
                  </p>
                  <p className="text-slate-600 dark:text-slate-400">
                    End: {new Date(selectedBooking.endTime).toLocaleString()}
                  </p>
                  {selectedBooking.center?.timezone && (
                    <p className="mt-0.5 text-[11px] text-[#087F78]">
                      Centre Timezone: {selectedBooking.center.timezone}
                    </p>
                  )}
                </div>
                <div className="rounded-xl border border-slate-200/80 p-3 dark:border-slate-800">
                  <p className="font-bold text-slate-800 dark:text-slate-200">
                    Parent & Daycare Centre
                  </p>
                  <p className="mt-1 text-slate-600 dark:text-slate-400">
                    {selectedBooking.parent?.name} ·{" "}
                    {selectedBooking.parent?.email}
                  </p>
                  <p className="text-slate-600 dark:text-slate-400">
                    {selectedBooking.center?.name} (Physical:{" "}
                    {selectedBooking.center?.currentOccupancy}/
                    {selectedBooking.center?.approvedCapacity})
                  </p>
                </div>
              </div>

              {/* Price Breakdown Snapshot */}
              {selectedBooking.pricingSnapshot && (
                <div className="rounded-xl border border-slate-200/80 p-3 dark:border-slate-800">
                  <div className="mb-1.5 flex items-center justify-between">
                    <p className="font-bold text-slate-800 dark:text-slate-200">
                      Locked Price Snapshot (Policy v
                      {selectedBooking.pricingSnapshot.policyVersion})
                    </p>
                    <Badge variant="outline" className="text-[10px]">
                      {selectedBooking.pricingSnapshot.currency}
                    </Badge>
                  </div>
                  <div className="space-y-1">
                    {selectedBooking.pricingSnapshot.lineItems.map((li) => (
                      <div
                        key={li.code}
                        className="flex items-center justify-between text-slate-600 dark:text-slate-300"
                      >
                        <span>{li.label}</span>
                        <span className="font-mono font-semibold">
                          {selectedBooking.pricingSnapshot!.currency} {li.amount}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Assigned Caregivers & Capacity Allocations */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-slate-200/80 p-3 dark:border-slate-800">
                  <div className="mb-1.5 flex items-center justify-between">
                    <p className="font-bold text-slate-800 dark:text-slate-200">
                      Assigned Caregivers (
                      {selectedBooking.assignedCaregivers?.length ?? 0})
                    </p>
                    {["CONFIRMED", "CHECKED_IN"].includes(
                      selectedBooking.status
                    ) && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => selectActionPanel("reassign")}
                      >
                        Assign / Reassign
                      </Button>
                    )}
                  </div>
                  {!selectedBooking.assignedCaregivers?.length ? (
                    <p className="text-slate-500">
                      Covered by scheduled centre ratio shift roster.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {selectedBooking.assignedCaregivers.map((cg) => (
                        <div
                          key={cg.assignmentId}
                          className="flex flex-wrap items-center justify-between gap-2"
                        >
                          <div>
                            <span className="font-medium">
                              {cg.fullName} ({cg.roleTitle})
                            </span>
                            <span className="ml-1.5 text-[10px] text-slate-400">
                              {cg.shiftId
                                ? `Shift ${cg.shiftId.slice(0, 8)}`
                                : "Unlinked shift"}
                            </span>
                          </div>
                          <StatusPill status={cg.status} />
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="rounded-xl border border-slate-200/80 p-3 dark:border-slate-800">
                  <p className="mb-1.5 font-bold text-slate-800 dark:text-slate-200">
                    Capacity Allocations (
                    {selectedBooking.allocations?.length ?? 0})
                  </p>
                  {!selectedBooking.allocations?.length ? (
                    <p className="text-slate-500">No active capacity rows.</p>
                  ) : (
                    <div className="space-y-1.5">
                      {selectedBooking.allocations.map((al) => (
                        <div
                          key={al.id}
                          className="flex items-center justify-between gap-2"
                        >
                          <span>
                            {al.ageGroup} ({al.capacityUnits} unit)
                          </span>
                          <StatusPill status={al.status} />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Phase 3.1: Validated Child Age Eligibility */}
              {selectedBooking.ageEligibility && (
                <div
                  className={`rounded-xl border p-3 ${
                    selectedBooking.ageEligibility.eligible
                      ? "border-[#BCE6DF] bg-[#EAF8F5]/40 dark:border-teal-900 dark:bg-teal-950/20"
                      : "border-rose-200 bg-rose-50/70 dark:border-rose-900 dark:bg-rose-950/30"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="font-bold text-slate-800 dark:text-slate-100">
                      Child Age Eligibility Verification
                    </p>
                    <StatusPill
                      status={
                        selectedBooking.ageEligibility.eligible
                          ? "VERIFIED"
                          : "REJECTED"
                      }
                    />
                  </div>
                  <p className="mt-1 text-slate-600 dark:text-slate-300">
                    Calculated Age:{" "}
                    <span className="font-semibold">
                      {selectedBooking.ageEligibility.calculatedAgeMonthsAtStart ??
                        "Unknown"}{" "}
                      mo at start
                      {selectedBooking.ageEligibility.calculatedAgeMonthsAtEnd !==
                      selectedBooking.ageEligibility.calculatedAgeMonthsAtStart
                        ? ` → ${selectedBooking.ageEligibility.calculatedAgeMonthsAtEnd ?? "?"} mo at end`
                        : ""}
                    </span>{" "}
                    · Basis:{" "}
                    <code>
                      {selectedBooking.ageEligibility.ageCalculationBasis}
                    </code>
                    {selectedBooking.ageEligibility.matchedAgeGroup
                      ? ` · Band: ${selectedBooking.ageEligibility.matchedAgeGroup}`
                      : ""}
                  </p>
                  {selectedBooking.ageEligibility.reasons.length > 0 && (
                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-rose-700 dark:text-rose-300">
                      {selectedBooking.ageEligibility.reasons.map(
                        (r, idx) => (
                          <li key={idx}>{r}</li>
                        )
                      )}
                    </ul>
                  )}
                  {selectedBooking.ageEligibility.warnings.length > 0 && (
                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-amber-700 dark:text-amber-300">
                      {selectedBooking.ageEligibility.warnings.map((w, idx) => (
                        <li key={idx}>{w}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {/* Phase 3.2: Authorized Pickup Contacts & Guardian OTP Delivery */}
              {selectedBooking.childSummary?.id && (
                <PickupAuthorizationSection
                  childId={selectedBooking.childSummary.id}
                  centerId={selectedBooking.center?.id}
                  parentName={selectedBooking.parent?.name}
                  parentEmailVerified={selectedBooking.parent?.emailVerified}
                  items={selectedBooking.authorizedPickups ?? []}
                  onUpdated={async () => {
                    const refreshed = await bookingsApi.getById(
                      selectedBooking.id
                    );
                    setSelectedBooking(refreshed);
                  }}
                />
              )}

              {/* Phase 3.2: Independent Two-Person Emergency Pickup Approvals */}
              <EmergencyPickupApprovalSection
                bookingId={selectedBooking.id}
                bookingReference={selectedBooking.bookingReference}
                bookingStatus={selectedBooking.status}
                centerId={selectedBooking.center?.id}
                childId={selectedBooking.childSummary?.id}
                currentAdmin={currentAdmin}
                requests={selectedBooking.emergencyPickupRequests ?? []}
                onUpdated={async () => {
                  const refreshed = await bookingsApi.getById(
                    selectedBooking.id
                  );
                  setSelectedBooking(refreshed);
                }}
                onSelectApprovedForCheckout={(
                  req: AdminEmergencyPickupRequest
                ) => {
                  setActionPanel("checkout");
                  setActionIdempotencyKey(
                    mintClientIdempotencyKey(`checkout-${selectedBooking.id}`)
                  );
                  setActionError(null);
                  setPickupMethod("ADMIN_VERIFIED_OVERRIDE");
                  setSelectedEmergencyRequestId(req.id);
                  setGuardianName(req.pickupPersonName);
                  setGuardianRelationship(req.pickupPersonRelationship);
                  setOverrideIdDocVerified(true);
                  setPickupVerified(true);
                }}
              />

              {/* Action Buttons */}
              <div className="flex flex-wrap gap-2 rounded-xl border border-slate-200 p-3 dark:border-slate-800">
                {selectedBooking.status === "REQUESTED" && (
                  <>
                    <Button
                      size="xs"
                      className="bg-[#087F78] text-white hover:bg-[#06655F]"
                      onClick={() => selectActionPanel("confirm")}
                    >
                      <CheckCircle2 className="mr-1 h-3.5 w-3.5" />
                      Confirm Transactionally
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => selectActionPanel("reschedule")}
                    >
                      Reschedule
                    </Button>
                    <Button
                      size="xs"
                      variant="destructive"
                      onClick={() => selectActionPanel("reject")}
                    >
                      Reject
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => selectActionPanel("cancel")}
                    >
                      Cancel
                    </Button>
                  </>
                )}
                {selectedBooking.status === "CONFIRMED" && (
                  <>
                    <Button
                      size="xs"
                      className="bg-[#087F78] text-white hover:bg-[#06655F]"
                      onClick={() => selectActionPanel("checkin")}
                    >
                      <LogIn className="mr-1 h-3.5 w-3.5" />
                      Check-In Child
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => selectActionPanel("reschedule")}
                    >
                      Reschedule Atomically
                    </Button>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => selectActionPanel("noshow")}
                    >
                      Mark No-Show
                    </Button>
                    <Button
                      size="xs"
                      variant="destructive"
                      onClick={() => selectActionPanel("cancel")}
                    >
                      Cancel Booking
                    </Button>
                  </>
                )}
                {selectedBooking.status === "CHECKED_IN" && (
                  <Button
                    size="xs"
                    className="bg-[#087F78] text-white hover:bg-[#06655F]"
                    onClick={() => selectActionPanel("checkout")}
                  >
                    <LogOut className="mr-1 h-3.5 w-3.5" />
                    Authorized Check-Out
                  </Button>
                )}
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => selectActionPanel("correction")}
                >
                  Append Attendance Correction
                </Button>
              </div>

              {/* Contextual Action Form */}
              {actionPanel && (
                <form
                  onSubmit={handleLifecycleSubmit}
                  className="space-y-3 rounded-xl border border-[#087F78]/30 bg-[#EAF8F5]/40 p-4 dark:border-teal-900 dark:bg-teal-950/20"
                >
                  <p className="font-bold uppercase tracking-wide text-[#087F78]">
                    Action: {actionPanel.replace(/_/g, " ")}
                  </p>

                  {actionPanel === "reschedule" && (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <div className="space-y-1">
                        <Label>New Care Type</Label>
                        <select
                          value={reschedCareType}
                          onChange={(e) =>
                            setReschedCareType(e.target.value as CareType)
                          }
                          className="h-9 w-full rounded-lg border bg-white px-2.5 text-xs dark:bg-slate-900"
                        >
                          <option value="HOURLY">HOURLY</option>
                          <option value="FULL_DAY">FULL_DAY</option>
                          <option value="OVERNIGHT">OVERNIGHT</option>
                        </select>
                      </div>
                      <div className="space-y-1">
                        <Label>New Start</Label>
                        <Input
                          type="datetime-local"
                          required
                          value={reschedStart}
                          onChange={(e) => setReschedStart(e.target.value)}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label>New End</Label>
                        <Input
                          type="datetime-local"
                          required
                          value={reschedEnd}
                          onChange={(e) => setReschedEnd(e.target.value)}
                        />
                      </div>
                    </div>
                  )}

                  {actionPanel === "reassign" && (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label>Verified Caregiver UUID</Label>
                        <Input
                          required
                          value={reassignCaregiverId}
                          onChange={(e) =>
                            setReassignCaregiverId(e.target.value)
                          }
                          placeholder="Eligible centre caregiver UUID"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label>Covering Shift UUID (Optional)</Label>
                        <Input
                          value={reassignShiftId}
                          onChange={(e) => setReassignShiftId(e.target.value)}
                          placeholder="Auto-resolved from active shift if omitted"
                        />
                      </div>
                    </div>
                  )}

                  {(actionPanel === "checkin" || actionPanel === "checkout") && (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      {actionPanel === "checkout" && (
                        <div className="space-y-1 sm:col-span-2">
                          <Label>Select Verified Pickup Person</Label>
                          <select
                            value={selectedPickupId}
                            onChange={(e) => {
                              const val = e.target.value;
                              setSelectedPickupId(val);
                              if (!val) {
                                setGuardianName(
                                  selectedBooking.parent?.name ?? ""
                                );
                                setGuardianRelationship("Parent");
                              } else {
                                const found =
                                  selectedBooking.authorizedPickups?.find(
                                    (p) => p.id === val
                                  );
                                if (found) {
                                  setGuardianName(found.pickupPersonName);
                                  setGuardianRelationship(found.relationship);
                                }
                              }
                            }}
                            className="h-9 w-full rounded-lg border bg-white px-2.5 text-xs dark:bg-slate-900"
                          >
                            <option value="">
                              Registered Parent (
                              {selectedBooking.parent?.name ?? "Parent"})
                            </option>
                            {(selectedBooking.authorizedPickups ?? []).map(
                              (p) => (
                                <option
                                  key={p.id}
                                  value={p.id}
                                  disabled={p.effectiveStatus !== "ACTIVE"}
                                >
                                  {p.pickupPersonName} ({p.relationship}) —{" "}
                                  {p.effectiveStatus}
                                  {p.effectiveStatus !== "ACTIVE"
                                    ? " [INELIGIBLE]"
                                    : ""}
                                </option>
                              )
                            )}
                          </select>
                        </div>
                      )}
                      <div className="space-y-1">
                        <Label>Authorized Guardian Name</Label>
                        <Input
                          required
                          minLength={2}
                          value={guardianName}
                          onChange={(e) => setGuardianName(e.target.value)}
                          placeholder="Full name of dropping/picking guardian"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label>Relationship</Label>
                        <Input
                          required
                          minLength={2}
                          value={guardianRelationship}
                          onChange={(e) =>
                            setGuardianRelationship(e.target.value)
                          }
                          placeholder="Parent / Authorized Guardian"
                        />
                      </div>
                      {actionPanel === "checkout" && (
                        <>
                          <div className="space-y-1">
                            <Label>Pickup Verification Method</Label>
                            <select
                              value={pickupMethod}
                              onChange={(e) =>
                                setPickupMethod(
                                  e.target.value as typeof pickupMethod
                                )
                              }
                              className="h-9 w-full rounded-lg border bg-white px-2.5 text-xs dark:bg-slate-900"
                            >
                              <option value="GOVERNMENT_ID">
                                Government Photo ID
                              </option>
                              <option value="GUARDIAN_PIN">Guardian PIN</option>
                              <option value="AUTHORIZED_PICKUP_LIST">
                                Authorized Pickup List
                              </option>
                              <option value="ADMIN_VERIFIED_OVERRIDE">
                                Emergency Dual-Admin Override
                              </option>
                            </select>
                          </div>
                          <label className="flex items-center gap-2 self-end rounded-lg border border-emerald-200 bg-white p-2.5 text-xs font-semibold dark:border-emerald-900 dark:bg-slate-900">
                            <input
                              type="checkbox"
                              checked={pickupVerified}
                              onChange={(e) =>
                                setPickupVerified(e.target.checked)
                              }
                            />
                            Identity & Pickup Authorization Verified
                          </label>

                          {pickupMethod === "GUARDIAN_PIN" && (
                            <div className="space-y-1 sm:col-span-2">
                              <Label>Guardian Pickup PIN</Label>
                              <Input
                                type="password"
                                required
                                minLength={4}
                                maxLength={8}
                                value={guardianPin}
                                onChange={(e) => setGuardianPin(e.target.value)}
                                placeholder="Enter registered 4-8 digit Guardian PIN"
                              />
                            </div>
                          )}

                          {pickupMethod === "ADMIN_VERIFIED_OVERRIDE" && (
                            <div className="grid grid-cols-1 gap-2 rounded-lg border border-amber-300 bg-amber-50/70 p-3 sm:col-span-2 dark:border-amber-900 dark:bg-amber-950/30">
                              <p className="text-[11px] font-semibold text-amber-800 dark:text-amber-200">
                                Two-Person Approved Emergency Release: Select an
                                independently approved, unexpired emergency
                                pickup request below. Entering another admin ID
                                without independent second-admin session approval
                                is blocked.
                              </p>
                              <div className="space-y-1">
                                <Label>Approved Emergency Request</Label>
                                <select
                                  required
                                  value={selectedEmergencyRequestId}
                                  onChange={(e) => {
                                    const reqId = e.target.value;
                                    setSelectedEmergencyRequestId(reqId);
                                    const found =
                                      selectedBooking.emergencyPickupRequests?.find(
                                        (r) => r.id === reqId
                                      );
                                    if (found) {
                                      setGuardianName(found.pickupPersonName);
                                      setGuardianRelationship(
                                        found.pickupPersonRelationship
                                      );
                                    }
                                  }}
                                  className="h-9 w-full rounded-lg border bg-white px-2.5 text-xs dark:bg-slate-900"
                                >
                                  <option value="">
                                    Select approved emergency request...
                                  </option>
                                  {(selectedBooking.emergencyPickupRequests ?? [])
                                    .filter(
                                      (r) => r.effectiveStatus === "APPROVED"
                                    )
                                    .map((r) => (
                                      <option key={r.id} value={r.id}>
                                        {r.pickupPersonName} (
                                        {r.pickupPersonRelationship}) — Approved
                                        by{" "}
                                        {r.secondAdminName ??
                                          r.secondAdminEmail ??
                                          "2nd Admin"}{" "}
                                        · Expires{" "}
                                        {new Date(
                                          r.expiresAt
                                        ).toLocaleTimeString()}
                                      </option>
                                    ))}
                                </select>
                              </div>
                              <label className="flex items-center gap-2 text-xs font-medium">
                                <input
                                  type="checkbox"
                                  required
                                  checked={overrideIdDocVerified}
                                  onChange={(e) =>
                                    setOverrideIdDocVerified(e.target.checked)
                                  }
                                />
                                Confirm physical government photo ID matches the
                                approved emergency pickup person at release
                              </label>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  {actionPanel === "correction" && (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label>Corrected Event Type</Label>
                        <select
                          value={correctionEventType}
                          onChange={(e) =>
                            setCorrectionEventType(
                              e.target.value as typeof correctionEventType
                            )
                          }
                          className="h-9 w-full rounded-lg border bg-white px-2.5 text-xs dark:bg-slate-900"
                        >
                          <option value="CHECK_IN">CHECK_IN</option>
                          <option value="LATE_CHECK_IN">LATE_CHECK_IN</option>
                          <option value="CHECK_OUT">CHECK_OUT</option>
                          <option value="LATE_PICKUP">LATE_PICKUP</option>
                          <option value="NO_SHOW">NO_SHOW</option>
                        </select>
                      </div>
                      <div className="space-y-1">
                        <Label>Corrected Timestamp</Label>
                        <Input
                          type="datetime-local"
                          required
                          value={correctionTime}
                          onChange={(e) => setCorrectionTime(e.target.value)}
                        />
                      </div>
                    </div>
                  )}

                  <div className="space-y-1">
                    <Label>
                      {actionPanel === "checkin" || actionPanel === "checkout"
                        ? "Attendance Notes (Optional)"
                        : "Recorded Audit Reason"}
                    </Label>
                    <Textarea
                      value={actionReason}
                      onChange={(e) => setActionReason(e.target.value)}
                      required={
                        !["checkin", "checkout", "confirm"].includes(
                          actionPanel
                        )
                      }
                      minLength={
                        !["checkin", "checkout", "confirm"].includes(
                          actionPanel
                        )
                          ? 5
                          : undefined
                      }
                      placeholder="Enter clear operational justification..."
                    />
                  </div>

                  {actionError && (
                    <p className="font-medium text-rose-600">{actionError}</p>
                  )}

                  <div className="flex justify-end gap-2">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => setActionPanel(null)}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="submit"
                      size="xs"
                      disabled={actionSubmitting}
                      className="bg-[#087F78] text-white hover:bg-[#06655F]"
                    >
                      {actionSubmitting ? "Processing..." : "Execute Action"}
                    </Button>
                  </div>
                </form>
              )}

              {/* Attendance Event History */}
              {selectedBooking.attendanceEvents &&
                selectedBooking.attendanceEvents.length > 0 && (
                  <div>
                    <h4 className="mb-2 flex items-center gap-1.5 font-bold text-slate-800 dark:text-slate-200">
                      <ClipboardCheck className="h-4 w-4 text-[#087F78]" />
                      Immutable Attendance Events (
                      {selectedBooking.attendanceEvents.length})
                    </h4>
                    <div className="space-y-1.5">
                      {selectedBooking.attendanceEvents.map((ev) => (
                        <div
                          key={ev.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/80 px-3 py-2 dark:border-slate-800"
                        >
                          <div>
                            <div className="flex items-center gap-1.5">
                              <StatusPill status={ev.eventType} />
                              {ev.authorizedGuardianName && (
                                <span className="font-medium">
                                  Guardian: {ev.authorizedGuardianName}
                                </span>
                              )}
                              {ev.pickupVerified && (
                                <Badge variant="outline" className="text-[10px]">
                                  Pickup Verified ({ev.pickupVerificationMethod})
                                </Badge>
                              )}
                            </div>
                            {ev.notes && (
                              <p className="mt-1 text-slate-600 dark:text-slate-400">
                                {ev.notes}
                              </p>
                            )}
                          </div>
                          <div className="text-right text-[11px] text-slate-500">
                            <div>{ev.performedByName}</div>
                            <div>
                              {new Date(ev.eventTimestamp).toLocaleString()}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

              {/* Notification Outbox Delivery Status */}
              {selectedBooking.notifications &&
                selectedBooking.notifications.length > 0 && (
                  <div>
                    <h4 className="mb-2 flex items-center gap-1.5 font-bold text-slate-800 dark:text-slate-200">
                      <Bell className="h-4 w-4 text-[#F2A65A]" />
                      Notification Outbox & Channel Delivery (
                      {selectedBooking.notifications.length})
                    </h4>
                    <div className="space-y-1.5">
                      {selectedBooking.notifications.map((ntf) => (
                        <div
                          key={ntf.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/80 px-3 py-2 dark:border-slate-800"
                        >
                          <div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-semibold">
                                {ntf.eventType.replace(/_/g, " ")}
                              </span>
                              <StatusPill status={ntf.status} />
                            </div>
                            <p className="mt-0.5 text-[11px] text-slate-500">
                              In-App: {ntf.inAppStatus} · Email:{" "}
                              {ntf.emailStatus} · Attempts: {ntf.attempts}/
                              {ntf.maxAttempts}
                            </p>
                            {ntf.lastError && (
                              <p className="mt-0.5 text-[11px] text-rose-600">
                                {ntf.lastError}
                              </p>
                            )}
                          </div>
                          {ntf.status !== "DELIVERED" && (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              onClick={async () => {
                                try {
                                  await bookingsApi.retryNotificationOutboxItem(
                                    ntf.id,
                                    { reason: "Manual booking detail retry" }
                                  );
                                  const refreshed = await bookingsApi.getById(
                                    selectedBooking.id
                                  );
                                  setSelectedBooking(refreshed);
                                } catch (err) {
                                  setActionError(extractApiErrorMessage(err));
                                }
                              }}
                            >
                              <RotateCcw className="mr-1 h-3 w-3" />
                              Retry
                            </Button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

              {/* Status History */}
              <div>
                <h4 className="mb-2 flex items-center gap-1.5 font-bold text-slate-800 dark:text-slate-200">
                  <History className="h-4 w-4 text-[#087F78]" />
                  Booking Lifecycle History ({selectedBooking.history.length})
                </h4>
                <div className="space-y-1.5">
                  {selectedBooking.history.map((item) => (
                    <div
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200/80 px-3 py-2 dark:border-slate-800"
                    >
                      <div>
                        <div className="flex items-center gap-1.5 font-semibold">
                          <span>{item.fromStatus ?? "INITIAL"}</span>
                          <ArrowRight className="h-3 w-3 text-slate-400" />
                          <StatusPill status={item.toStatus} />
                        </div>
                        <p className="mt-1 text-slate-600 dark:text-slate-400">
                          {item.reason}
                        </p>
                      </div>
                      <div className="text-right text-[11px] text-slate-500">
                        <div>{item.changedByName}</div>
                        <div>{new Date(item.createdAt).toLocaleString()}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* CREATE NEW BOOKING DIALOG WITH LIVE AVAILABILITY CHECK */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Create Transactional Childcare Booking</DialogTitle>
            <DialogDescription>
              Validate real-time interval availability, age-group limits,
              caregiver ratios, and approved centre pricing before reserving.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleCreateBooking} className="space-y-3 text-xs">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label>Daycare Centre</Label>
                <select
                  required
                  value={newCenterId}
                  onChange={(e) => setNewCenterId(e.target.value)}
                  className="h-9 w-full rounded-lg border bg-white px-2.5 text-xs dark:bg-slate-900"
                >
                  <option value="">Select centre...</option>
                  {centerList.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.city})
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <Label>Care Type</Label>
                <select
                  value={newCareType}
                  onChange={(e) => setNewCareType(e.target.value as CareType)}
                  className="h-9 w-full rounded-lg border bg-white px-2.5 text-xs dark:bg-slate-900"
                >
                  <option value="HOURLY">Hourly Care</option>
                  <option value="FULL_DAY">Full-Day Care</option>
                  <option value="OVERNIGHT">Overnight Care</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label>Parent UUID</Label>
                <Input
                  required
                  value={newParentId}
                  onChange={(e) => setNewParentId(e.target.value)}
                  placeholder="Registered parent user UUID"
                />
              </div>
              <div className="space-y-1">
                <Label>Child UUID</Label>
                <Input
                  required
                  value={newChildId}
                  onChange={(e) => setNewChildId(e.target.value)}
                  placeholder="Owned child profile UUID"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <Label>Child Age Group</Label>
                <Input
                  required
                  value={newAgeGroup}
                  onChange={(e) => setNewAgeGroup(e.target.value)}
                  placeholder="e.g. Toddler"
                />
              </div>
              <div className="space-y-1">
                <Label>Start Time</Label>
                <Input
                  type="datetime-local"
                  required
                  value={newStart}
                  onChange={(e) => setNewStart(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label>End Time</Label>
                <Input
                  type="datetime-local"
                  required
                  value={newEnd}
                  onChange={(e) => setNewEnd(e.target.value)}
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs font-medium">
                <input
                  type="checkbox"
                  checked={confirmImmediately}
                  onChange={(e) => setConfirmImmediately(e.target.checked)}
                />
                Confirm & allocate capacity immediately
              </label>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={availChecking}
                onClick={() => void handleCheckAvailability()}
              >
                {availChecking
                  ? "Checking..."
                  : "Check Availability & Quote"}
              </Button>
            </div>

            {availCheck && (
              <div
                className={`rounded-xl border p-3 ${
                  availCheck.available
                    ? "border-emerald-200 bg-[#EAF8F5]/70 dark:border-teal-900 dark:bg-teal-950/30"
                    : "border-amber-200 bg-amber-50/70 dark:border-amber-900 dark:bg-amber-950/30"
                }`}
              >
                <div className="flex items-center justify-between font-bold">
                  <span>
                    {availCheck.available
                      ? "Available (revalidated transactionally on submit)"
                      : "Interval Unavailable"}
                  </span>
                  <span>
                    Remaining: {availCheck.remainingEligibleCapacity}
                  </span>
                </div>
                {availCheck.quotePreview && (
                  <p className="mt-1 font-semibold text-[#087F78]">
                    Estimated Quote: {availCheck.quotePreview.currency}{" "}
                    {availCheck.quotePreview.totalAmount} (Policy v
                    {availCheck.quotePreview.policyVersion})
                  </p>
                )}
                {availCheck.unavailabilityReasons.length > 0 && (
                  <ul className="mt-1 list-disc space-y-0.5 pl-4 text-rose-700 dark:text-rose-300">
                    {availCheck.unavailabilityReasons.map((r, i) => (
                      <li key={i}>{r}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="space-y-1">
              <Label>Operational Notes (Optional)</Label>
              <Textarea
                value={newNotes}
                onChange={(e) => setNewNotes(e.target.value)}
                placeholder="Non-sensitive scheduling notes..."
              />
            </div>

            {createError && (
              <p className="font-medium text-rose-600">{createError}</p>
            )}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setCreateOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={createSubmitting}
                className="bg-[#087F78] text-white hover:bg-[#06655F]"
              >
                {createSubmitting ? "Creating..." : "Create Booking"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
