"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Search,
  UserCheck,
  XCircle,
} from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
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
import { Skeleton } from "@/components/ui/skeleton";
import {
  providerBookingsApi,
  providerCaregiversApi,
  providerCentersApi,
} from "@/lib/api/provider-api";
import { extractProviderApiError } from "@/lib/api/provider-axios-client";
import type {
  ProviderBookingListItem,
  ProviderBookingsPaginationMeta,
  ProviderCaregiverRecord,
  ProviderCenterSummary,
} from "@/lib/provider/types";

const BOOKINGS_PAGE_SIZE = 20;

function ProviderBookingsContent() {
  const searchParams = useSearchParams();
  const initialStatus = searchParams.get("status") ?? "ALL";
  const initialFlagged = searchParams.get("filter") === "flagged";

  const [centersList, setCentersList] = useState<ProviderCenterSummary[]>([]);
  const [bookingsList, setBookingsList] = useState<ProviderBookingListItem[]>(
    []
  );
  const [caregiversList, setCaregiversList] = useState<
    ProviderCaregiverRecord[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const [centerFilter, setCenterFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState(initialStatus);
  const [flaggedOnly, setFlaggedOnly] = useState(initialFlagged);
  const [search, setSearch] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [page, setPage] = useState(1);
  const [pagination, setPagination] =
    useState<ProviderBookingsPaginationMeta | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Action dialogs
  const [rejectTarget, setRejectTarget] =
    useState<ProviderBookingListItem | null>(null);
  const [cancelTarget, setCancelTarget] =
    useState<ProviderBookingListItem | null>(null);
  const [rescheduleTarget, setRescheduleTarget] =
    useState<ProviderBookingListItem | null>(null);
  const [assignTarget, setAssignTarget] =
    useState<ProviderBookingListItem | null>(null);
  const [actionReason, setActionReason] = useState("");
  const [newStart, setNewStart] = useState("");
  const [newEnd, setNewEnd] = useState("");
  const [selectedCaregiverId, setSelectedCaregiverId] = useState("");

  const fetchBookings = async (opts?: {
    centerId?: string;
    status?: string;
    flagged?: boolean;
    q?: string;
    from?: string;
    to?: string;
    nextPage?: number;
  }) => {
    setError(null);
    const effectiveFrom = opts?.from !== undefined ? opts.from : fromDate;
    const effectiveTo = opts?.to !== undefined ? opts.to : toDate;
    const targetPage = opts?.nextPage ?? page;

    let fromIso: string | undefined;
    let toIso: string | undefined;
    if (effectiveFrom) {
      const d = new Date(`${effectiveFrom}T00:00:00.000Z`);
      if (Number.isNaN(d.getTime())) {
        setError("Invalid 'From' date filter.");
        return;
      }
      fromIso = d.toISOString();
    }
    if (effectiveTo) {
      const d = new Date(`${effectiveTo}T23:59:59.999Z`);
      if (Number.isNaN(d.getTime())) {
        setError("Invalid 'To' date filter.");
        return;
      }
      toIso = d.toISOString();
    }
    if (fromIso && toIso && new Date(toIso) <= new Date(fromIso)) {
      setError("Date filter 'To' must be on or after 'From'.");
      return;
    }

    try {
      const res = await providerBookingsApi.list({
        centerId: (opts?.centerId ?? centerFilter) || undefined,
        status: opts?.status ?? statusFilter,
        flaggedOnly: opts?.flagged ?? flaggedOnly,
        search: (opts?.q ?? search).trim() || undefined,
        from: fromIso,
        to: toIso,
        limit: BOOKINGS_PAGE_SIZE,
        page: targetPage,
      });
      setBookingsList(res.data);
      setPagination(res.meta ?? null);
      setPage(res.meta?.page ?? targetPage);
    } catch (err) {
      setError(extractProviderApiError(err));
    }
  };

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      providerCentersApi.list(),
      providerCaregiversApi.list(),
      providerBookingsApi.list({
        status: initialStatus,
        flaggedOnly: initialFlagged,
        limit: BOOKINGS_PAGE_SIZE,
        page: 1,
      }),
    ])
      .then(([cRes, cgRes, bRes]) => {
        if (cancelled) return;
        setCentersList(cRes.data);
        setCaregiversList(cgRes.data);
        setBookingsList(bRes.data);
        setPagination(bRes.meta ?? null);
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
  }, [initialStatus, initialFlagged]);

  const handleConfirm = async (bk: ProviderBookingListItem) => {
    setBusyId(bk.id);
    setError(null);
    setFeedback(null);
    try {
      await providerBookingsApi.confirm(bk.id);
      setFeedback(`Booking ${bk.bookingReference} confirmed.`);
      await fetchBookings();
    } catch (err) {
      setError(extractProviderApiError(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleReject = async () => {
    if (!rejectTarget || actionReason.trim().length < 5) return;
    setBusyId(rejectTarget.id);
    setError(null);
    setFeedback(null);
    try {
      await providerBookingsApi.reject(rejectTarget.id, actionReason.trim());
      setFeedback(`Booking ${rejectTarget.bookingReference} declined.`);
      setRejectTarget(null);
      setActionReason("");
      await fetchBookings();
    } catch (err) {
      setError(extractProviderApiError(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleCancel = async () => {
    if (!cancelTarget || actionReason.trim().length < 5) return;
    setBusyId(cancelTarget.id);
    setError(null);
    setFeedback(null);
    try {
      await providerBookingsApi.cancel(cancelTarget.id, actionReason.trim());
      setFeedback(`Booking ${cancelTarget.bookingReference} cancelled.`);
      setCancelTarget(null);
      setActionReason("");
      await fetchBookings();
    } catch (err) {
      setError(extractProviderApiError(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleReschedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rescheduleTarget || actionReason.trim().length < 5) return;
    setError(null);
    setFeedback(null);
    const startDate = new Date(newStart);
    const endDate = new Date(newEnd);
    if (
      Number.isNaN(startDate.getTime()) ||
      Number.isNaN(endDate.getTime()) ||
      endDate <= startDate
    ) {
      setError("Rescheduled end time must be strictly after start time.");
      return;
    }
    setBusyId(rescheduleTarget.id);
    try {
      await providerBookingsApi.reschedule(rescheduleTarget.id, {
        newStartTime: startDate.toISOString(),
        newEndTime: endDate.toISOString(),
        reason: actionReason.trim(),
      });
      setFeedback(
        `Booking ${rescheduleTarget.bookingReference} rescheduled atomically.`
      );
      setRescheduleTarget(null);
      setActionReason("");
      setNewStart("");
      setNewEnd("");
      await fetchBookings();
    } catch (err) {
      setError(extractProviderApiError(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleAssignCaregiver = async () => {
    if (!assignTarget || !selectedCaregiverId) return;
    setBusyId(assignTarget.id);
    setError(null);
    setFeedback(null);
    try {
      await providerBookingsApi.assignCaregiver(assignTarget.id, {
        caregiverId: selectedCaregiverId,
        reason: "Provider operational staffing assignment",
      });
      setFeedback(
        `Assigned verified caregiver to ${assignTarget.bookingReference}.`
      );
      setAssignTarget(null);
      setSelectedCaregiverId("");
      await fetchBookings();
    } catch (err) {
      setError(extractProviderApiError(err));
    } finally {
      setBusyId(null);
    }
  };

  const eligibleCaregiversForAssign = assignTarget
    ? caregiversList.filter(
        (cg) =>
          cg.centerId === assignTarget.centerId && cg.eligibleForScheduling
      )
    : [];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-slate-900 dark:text-foreground">
          Bookings Management
        </h1>
        <p className="text-sm text-slate-600 dark:text-muted-foreground">
          Confirm, decline, reschedule, and assign verified caregivers using the
          transactional Little Steps booking engine.
        </p>
      </div>

      {/* Filters */}
      <Card className="rounded-2xl border-[#d7ece8]">
        <CardContent className="flex flex-wrap items-center gap-3 pt-5">
          <div className="relative min-w-50 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-slate-400" />
            <Input
              placeholder="Search reference, child, parent, centre..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void fetchBookings({ nextPage: 1 });
                }
              }}
              className="pl-9"
            />
          </div>

          <select
            aria-label="Filter by centre"
            value={centerFilter}
            onChange={(e) => {
              setCenterFilter(e.target.value);
              void fetchBookings({ centerId: e.target.value, nextPage: 1 });
            }}
            className="h-9 rounded-lg border bg-white px-3 text-sm dark:bg-card"
          >
            <option value="">All My Centres</option>
            {centersList.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by status"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              void fetchBookings({ status: e.target.value, nextPage: 1 });
            }}
            className="h-9 rounded-lg border bg-white px-3 text-sm dark:bg-card"
          >
            <option value="ALL">All Statuses</option>
            <option value="REQUESTED">Requested</option>
            <option value="CONFIRMED">Confirmed</option>
            <option value="CHECKED_IN">Checked In</option>
            <option value="COMPLETED">Completed</option>
            <option value="CANCELLED">Cancelled</option>
            <option value="REJECTED">Rejected</option>
          </select>

          <Input
            type="date"
            aria-label="Filter bookings from date"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
            className="h-9 w-36 text-xs"
          />

          <Input
            type="date"
            aria-label="Filter bookings to date"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
            className="h-9 w-36 text-xs"
          />

          <Button
            size="sm"
            variant={flaggedOnly ? "destructive" : "outline"}
            onClick={() => {
              const next = !flaggedOnly;
              setFlaggedOnly(next);
              void fetchBookings({ flagged: next, nextPage: 1 });
            }}
          >
            <AlertTriangle className="mr-1.5 size-3.5" />
            Staffing Flagged
          </Button>

          <Button
            size="sm"
            onClick={() => void fetchBookings({ nextPage: 1 })}
            className="bg-[#087F78] text-white hover:bg-[#066963]"
          >
            Apply
          </Button>
        </CardContent>
      </Card>

      {error && (
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertTitle>Booking Action Blocked</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {feedback && (
        <Alert className="border-teal-200 bg-[#EAF8F5] text-[#087F78]">
          <CheckCircle2 className="size-4" />
          <AlertTitle>Success</AlertTitle>
          <AlertDescription>{feedback}</AlertDescription>
        </Alert>
      )}

      {loading ? (
        <Skeleton className="h-72 rounded-2xl" />
      ) : bookingsList.length === 0 ? (
        <Card className="rounded-2xl border-dashed">
          <CardContent className="py-12 text-center text-sm text-slate-500">
            No bookings match the current filters.
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {bookingsList.map((bk) => (
            <Card key={bk.id} className="rounded-2xl border-[#d7ece8]">
              <CardHeader className="pb-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <CardTitle className="font-mono text-base font-bold">
                        {bk.bookingReference}
                      </CardTitle>
                      <Badge variant="outline">{bk.status}</Badge>
                      <Badge variant="secondary">{bk.careType}</Badge>
                      {bk.ageGroup && (
                        <Badge variant="outline">{bk.ageGroup}</Badge>
                      )}
                      {bk.staffingFlagged && (
                        <Badge variant="destructive" className="gap-1">
                          <AlertTriangle className="size-3" />
                          Staffing Reassignment Needed
                        </Badge>
                      )}
                    </div>
                    <CardDescription className="mt-1">
                      {bk.centerName} · Child: {bk.childFirstName} (
                      {bk.childAgeMonths} mo) · Parent: {bk.parentName}
                    </CardDescription>
                  </div>
                  <div className="text-right text-xs">
                    <p className="font-semibold text-slate-900 dark:text-foreground">
                      {bk.currency || "USD"} {bk.totalAmount}
                    </p>
                    <p className="text-slate-500">
                      {new Date(bk.startTime).toLocaleString()} –{" "}
                      {new Date(bk.endTime).toLocaleTimeString()}
                    </p>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-3">
                {bk.staffingFlagReason && (
                  <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                    {bk.staffingFlagReason}
                  </p>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                  <div>
                    Assigned Caregivers:{" "}
                    {bk.assignedCaregivers.length === 0 ? (
                      <span className="italic text-slate-400">
                        Roster ratio pool (no named caregiver yet)
                      </span>
                    ) : (
                      bk.assignedCaregivers
                        .map((a) => `${a.caregiverName} (${a.status})`)
                        .join(", ")
                    )}
                  </div>
                  <div>
                    Authorized Pickup Delegates:{" "}
                    <strong>
                      {bk.authorizedPickupsSummary.activeDelegatesCount} active
                    </strong>
                    {bk.authorizedPickupsSummary.pendingGuardianCount > 0 &&
                      ` · ${bk.authorizedPickupsSummary.pendingGuardianCount} awaiting guardian OTP`}
                  </div>
                </div>

                <div className="flex flex-wrap gap-2 pt-1">
                  {bk.status === "REQUESTED" && (
                    <>
                      <Button
                        size="sm"
                        disabled={busyId === bk.id}
                        onClick={() => void handleConfirm(bk)}
                        className="bg-[#087F78] text-white hover:bg-[#066963]"
                      >
                        <CheckCircle2 className="mr-1.5 size-3.5" />
                        Confirm Booking
                      </Button>
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={busyId === bk.id}
                        onClick={() => {
                          setRejectTarget(bk);
                          setActionReason("");
                        }}
                      >
                        <XCircle className="mr-1.5 size-3.5" />
                        Decline
                      </Button>
                    </>
                  )}

                  {(bk.status === "CONFIRMED" || bk.status === "REQUESTED") && (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyId === bk.id}
                        onClick={() => {
                          setRescheduleTarget(bk);
                          setActionReason("");
                        }}
                      >
                        <CalendarClock className="mr-1.5 size-3.5" />
                        Reschedule
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busyId === bk.id}
                        onClick={() => {
                          setAssignTarget(bk);
                          setSelectedCaregiverId("");
                        }}
                      >
                        <UserCheck className="mr-1.5 size-3.5" />
                        Assign Caregiver
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-red-600"
                        disabled={busyId === bk.id}
                        onClick={() => {
                          setCancelTarget(bk);
                          setActionReason("");
                        }}
                      >
                        Cancel
                      </Button>
                    </>
                  )}

                  {bk.status === "CHECKED_IN" && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busyId === bk.id}
                      onClick={() => {
                        setAssignTarget(bk);
                        setSelectedCaregiverId("");
                      }}
                    >
                      <UserCheck className="mr-1.5 size-3.5" />
                      Assign Replacement Caregiver
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>
          ))}

          {pagination && pagination.total > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#d7ece8] bg-white px-4 py-3 text-xs text-slate-600 dark:bg-card dark:text-muted-foreground">
              <span>
                Showing {pagination.offset + 1}–
                {Math.min(
                  pagination.offset + bookingsList.length,
                  pagination.total
                )}{" "}
                of <strong>{pagination.total}</strong> matching booking(s)
              </span>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={page <= 1}
                  onClick={() => void fetchBookings({ nextPage: page - 1 })}
                >
                  Previous
                </Button>
                <span className="font-medium">
                  Page {pagination.page} of {Math.max(1, pagination.totalPages)}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!pagination.hasMore}
                  onClick={() => void fetchBookings({ nextPage: page + 1 })}
                >
                  Next
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Reject Confirmation Dialog */}
      <Dialog
        open={Boolean(rejectTarget)}
        onOpenChange={(open) => {
          if (!open) setRejectTarget(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Decline Booking {rejectTarget?.bookingReference}
            </DialogTitle>
            <DialogDescription>
              Provide a clear operational reason. Capacity holds will be
              released atomically and the parent will be notified.
            </DialogDescription>
          </DialogHeader>
          <Input
            placeholder="Reason (min 5 characters)"
            value={actionReason}
            onChange={(e) => setActionReason(e.target.value)}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setRejectTarget(null)}>
              Back
            </Button>
            <Button
              variant="destructive"
              disabled={actionReason.trim().length < 5 || Boolean(busyId)}
              onClick={() => void handleReject()}
            >
              Confirm Decline
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Cancel Confirmation Dialog */}
      <Dialog
        open={Boolean(cancelTarget)}
        onOpenChange={(open) => {
          if (!open) setCancelTarget(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Cancel Booking {cancelTarget?.bookingReference}
            </DialogTitle>
            <DialogDescription>
              Centre cancellation cutoff policies are enforced automatically.
            </DialogDescription>
          </DialogHeader>
          <Input
            placeholder="Cancellation reason (min 5 characters)"
            value={actionReason}
            onChange={(e) => setActionReason(e.target.value)}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setCancelTarget(null)}>
              Back
            </Button>
            <Button
              variant="destructive"
              disabled={actionReason.trim().length < 5 || Boolean(busyId)}
              onClick={() => void handleCancel()}
            >
              Confirm Cancellation
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Reschedule Dialog */}
      <Dialog
        open={Boolean(rescheduleTarget)}
        onOpenChange={(open) => {
          if (!open) setRescheduleTarget(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Reschedule {rescheduleTarget?.bookingReference}
            </DialogTitle>
            <DialogDescription>
              Re-evaluates child age eligibility, capacity, and caregiver shifts
              inside a single PostgreSQL transaction.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleReschedule} className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="resched-start">New Start</Label>
              <Input
                id="resched-start"
                type="datetime-local"
                required
                value={newStart}
                onChange={(e) => setNewStart(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="resched-end">New End</Label>
              <Input
                id="resched-end"
                type="datetime-local"
                required
                value={newEnd}
                onChange={(e) => setNewEnd(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="resched-reason">Reason (min 5 chars)</Label>
              <Input
                id="resched-reason"
                required
                minLength={5}
                value={actionReason}
                onChange={(e) => setActionReason(e.target.value)}
              />
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setRescheduleTarget(null)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={Boolean(busyId)}
                className="bg-[#087F78] text-white"
              >
                Save Reschedule
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Assign Caregiver Dialog */}
      <Dialog
        open={Boolean(assignTarget)}
        onOpenChange={(open) => {
          if (!open) setAssignTarget(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Assign Verified Caregiver ({assignTarget?.bookingReference})
            </DialogTitle>
            <DialogDescription>
              Only active, verified caregivers with covering shifts and capacity
              within strict age-group ratios can be assigned.
            </DialogDescription>
          </DialogHeader>
          {eligibleCaregiversForAssign.length === 0 ? (
            <p className="text-sm text-amber-700">
              No verified active caregivers are available at this centre.
            </p>
          ) : (
            <select
              aria-label="Select verified caregiver"
              value={selectedCaregiverId}
              onChange={(e) => setSelectedCaregiverId(e.target.value)}
              className="h-10 w-full rounded-lg border bg-white px-3 text-sm dark:bg-card"
            >
              <option value="">Choose a verified caregiver...</option>
              {eligibleCaregiversForAssign.map((cg) => (
                <option key={cg.id} value={cg.id}>
                  {cg.fullName} ({cg.roleTitle})
                </option>
              ))}
            </select>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setAssignTarget(null)}>
              Cancel
            </Button>
            <Button
              disabled={!selectedCaregiverId || Boolean(busyId)}
              onClick={() => void handleAssignCaregiver()}
              className="bg-[#087F78] text-white"
            >
              Assign Caregiver
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function ProviderBookingsPage() {
  return (
    <Suspense fallback={<Skeleton className="h-72 rounded-2xl" />}>
      <ProviderBookingsContent />
    </Suspense>
  );
}
