"use client";

import { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ClipboardCheck,
  LogIn,
  LogOut,
  ShieldAlert,
  ShieldCheck,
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
  providerAttendanceApi,
  providerBookingsApi,
} from "@/lib/api/provider-api";
import { extractProviderApiError } from "@/lib/api/provider-axios-client";
import type { ProviderBookingListItem } from "@/lib/provider/types";

interface AuthorizedPickupItem {
  id: string;
  pickupPersonName: string;
  relationship: string;
  verificationMethod: string;
  authorizationStatus: string;
  effectiveStatus: string;
  hasGuardianPin: boolean;
  maskedContactPhone: string | null;
}

export default function ProviderAttendancePage() {
  const [centersList, setCentersList] = useState<
    Array<{ id: string; name: string }>
  >([]);
  const [selectedCenterId, setSelectedCenterId] = useState("");
  const [summary, setSummary] = useState<{
    centerId: string;
    centerName: string;
    approvedCapacity: number;
    physicalOccupancy: number;
    overdueChildrenCount: number;
    remainingPhysicalPlaces: number;
  } | null>(null);
  const [bookingsList, setBookingsList] = useState<ProviderBookingListItem[]>(
    []
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Check-In Dialog
  const [checkInTarget, setCheckInTarget] =
    useState<ProviderBookingListItem | null>(null);
  const [guardianName, setGuardianName] = useState("");
  const [guardianRel, setGuardianRel] = useState("Parent");
  const [notes, setNotes] = useState("");

  // Authorized Check-Out Dialog
  const [checkOutTarget, setCheckOutTarget] =
    useState<ProviderBookingListItem | null>(null);
  const [authorizedPickups, setAuthorizedPickups] = useState<
    AuthorizedPickupItem[]
  >([]);
  const [pickupLoadError, setPickupLoadError] = useState<string | null>(null);
  const [pickupMethod, setPickupMethod] = useState<
    "GOVERNMENT_ID" | "GUARDIAN_PIN" | "AUTHORIZED_PICKUP_LIST"
  >("GOVERNMENT_ID");
  const [selectedPickupId, setSelectedPickupId] = useState("");
  const [guardianPin, setGuardianPin] = useState("");

  const loadBoard = async (centerId?: string) => {
    setError(null);
    try {
      const res = await providerAttendanceApi.getOverview(centerId);
      setCentersList(res.data.centers);
      setSummary(res.data.selectedCenterSummary);
      setBookingsList(res.data.activeBookings);
      if (!centerId && res.data.centers[0]) {
        setSelectedCenterId(res.data.centers[0].id);
      }
    } catch (err) {
      setError(extractProviderApiError(err));
    }
  };

  useEffect(() => {
    let cancelled = false;
    providerAttendanceApi
      .getOverview()
      .then((res) => {
        if (cancelled) return;
        setCentersList(res.data.centers);
        setSummary(res.data.selectedCenterSummary);
        setBookingsList(res.data.activeBookings);
        if (res.data.centers[0]) {
          setSelectedCenterId(res.data.centers[0].id);
        }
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

  const openCheckOut = async (bk: ProviderBookingListItem) => {
    setCheckOutTarget(bk);
    setGuardianName(bk.parentName);
    setGuardianRel("Parent");
    setPickupMethod("GOVERNMENT_ID");
    setSelectedPickupId("");
    setGuardianPin("");
    setNotes("");
    setAuthorizedPickups([]);
    setPickupLoadError(null);
    try {
      const detail = await providerBookingsApi.getDetail(bk.id);
      setAuthorizedPickups(detail.data.authorizedPickups);
    } catch (err) {
      setPickupLoadError(
        `Unable to load registered pickup delegates: ${extractProviderApiError(err)}`
      );
    }
  };

  const handleCheckIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!checkInTarget) return;
    setSubmitting(true);
    setError(null);
    setFeedback(null);
    try {
      await providerAttendanceApi.checkIn(checkInTarget.id, {
        centerId: checkInTarget.centerId,
        childId: checkInTarget.childId,
        authorizedGuardianName: guardianName.trim(),
        authorizedGuardianRelationship: guardianRel.trim(),
        notes: notes.trim() || undefined,
      });
      setFeedback(
        `Checked in ${checkInTarget.childFirstName} (${checkInTarget.bookingReference}).`
      );
      setCheckInTarget(null);
      await loadBoard(selectedCenterId);
    } catch (err) {
      setError(extractProviderApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCheckOut = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!checkOutTarget) return;
    setSubmitting(true);
    setError(null);
    setFeedback(null);
    try {
      await providerAttendanceApi.checkOut(checkOutTarget.id, {
        centerId: checkOutTarget.centerId,
        childId: checkOutTarget.childId,
        authorizedGuardianName: guardianName.trim(),
        authorizedGuardianRelationship: guardianRel.trim(),
        pickupVerificationMethod: pickupMethod,
        pickupVerified: true,
        authorizedPickupId: selectedPickupId || null,
        guardianPin:
          pickupMethod === "GUARDIAN_PIN" ? guardianPin.trim() : null,
        notes: notes.trim() || undefined,
      });
      setFeedback(
        `Verified authorized checkout completed for ${checkOutTarget.childFirstName} (${checkOutTarget.bookingReference}).`
      );
      setCheckOutTarget(null);
      await loadBoard(selectedCenterId);
    } catch (err) {
      setError(extractProviderApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-foreground">
            Attendance &amp; Verified Child Pickup
          </h1>
          <p className="text-sm text-slate-600 dark:text-muted-foreground">
            Daily check-in, live physical occupancy tracking, and
            guardian-verified child release.
          </p>
        </div>

        <select
          aria-label="Select daycare centre for attendance"
          value={selectedCenterId}
          onChange={(e) => {
            setSelectedCenterId(e.target.value);
            void loadBoard(e.target.value);
          }}
          className="h-9 rounded-lg border bg-white px-3 text-sm dark:bg-card"
        >
          {centersList.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </div>

      {/* Mandatory Child Safeguarding Notice */}
      <Alert className="border-[#b5e0d8] bg-[#EAF8F5] text-slate-800 dark:border-teal-900 dark:bg-teal-950/40 dark:text-teal-100">
        <ShieldAlert className="size-4 text-[#087F78]" />
        <AlertTitle className="font-bold text-[#087F78] dark:text-teal-300">
          Child Safeguarding Release Policy
        </AlertTitle>
        <AlertDescription className="text-xs">
          Children may only be released to their registered parent or a
          guardian-confirmed <strong>ACTIVE</strong> authorized pickup delegate
          verified via government photo ID, guardian PIN, or authorized pickup
          list. Providers cannot override guardian authorization or approve
          emergency releases—for exceptional emergencies, escalate immediately
          to Little Steps Admin Safeguarding for independent two-administrator
          approval.
        </AlertDescription>
      </Alert>

      {error && (
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertTitle>Attendance Action Blocked</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {feedback && (
        <Alert className="border-teal-200 bg-[#EAF8F5] text-[#087F78]">
          <CheckCircle2 className="size-4" />
          <AlertTitle>Recorded</AlertTitle>
          <AlertDescription>{feedback}</AlertDescription>
        </Alert>
      )}

      {loading ? (
        <Skeleton className="h-72 rounded-2xl" />
      ) : (
        <>
          {summary && (
            <div className="grid gap-4 sm:grid-cols-3">
              <Card className="rounded-2xl border-[#d7ece8]">
                <CardHeader className="pb-2">
                  <CardTitle className="text-xs font-semibold text-slate-500 uppercase">
                    Physically Present Now
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <p className="text-2xl font-extrabold text-[#087F78]">
                    {summary.physicalOccupancy} / {summary.approvedCapacity}
                  </p>
                </CardContent>
              </Card>
              <Card className="rounded-2xl border-[#d7ece8]">
                <CardHeader className="pb-2">
                  <CardTitle className="text-xs font-semibold text-slate-500 uppercase">
                    Remaining Physical Places
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <p className="text-2xl font-extrabold">
                    {summary.remainingPhysicalPlaces}
                  </p>
                </CardContent>
              </Card>
              <Card className="rounded-2xl border-[#d7ece8]">
                <CardHeader className="pb-2">
                  <CardTitle className="text-xs font-semibold text-slate-500 uppercase">
                    Overdue Pickups
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <p
                    className={`text-2xl font-extrabold ${
                      summary.overdueChildrenCount > 0
                        ? "text-amber-600"
                        : "text-slate-900 dark:text-foreground"
                    }`}
                  >
                    {summary.overdueChildrenCount}
                  </p>
                </CardContent>
              </Card>
            </div>
          )}

          <Card className="rounded-2xl border-[#d7ece8]">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base font-bold">
                <ClipboardCheck className="size-4 text-[#087F78]" />
                Today&apos;s Scheduled &amp; Checked-In Children (
                {bookingsList.length})
              </CardTitle>
              <CardDescription>
                Live occupancy stays counted until authorized checkout completes
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {bookingsList.length === 0 ? (
                <p className="rounded-xl border border-dashed p-6 text-center text-sm text-slate-500">
                  No scheduled or checked-in bookings in the active 24-hour
                  attendance window for this centre.
                </p>
              ) : (
                bookingsList.map((bk) => (
                  <div
                    key={bk.id}
                    className="flex flex-col justify-between gap-3 rounded-xl border p-4 sm:flex-row sm:items-center"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold">
                          {bk.childFirstName} ({bk.childAgeMonths} mo)
                        </span>
                        <Badge variant="outline">{bk.bookingReference}</Badge>
                        <Badge
                          className={
                            bk.status === "CHECKED_IN"
                              ? "bg-[#087F78] text-white"
                              : ""
                          }
                          variant={
                            bk.status === "CHECKED_IN" ? "default" : "secondary"
                          }
                        >
                          {bk.status}
                        </Badge>
                      </div>
                      <p className="text-xs text-slate-500">
                        Parent: {bk.parentName} ·{" "}
                        {new Date(bk.startTime).toLocaleTimeString()} –{" "}
                        {new Date(bk.endTime).toLocaleTimeString()}
                      </p>
                      <p className="text-xs text-slate-500">
                        Authorized Pickup Delegates:{" "}
                        {bk.authorizedPickupsSummary.activeDelegatesCount} active
                        {bk.authorizedPickupsSummary.pendingGuardianCount > 0 &&
                          ` (${bk.authorizedPickupsSummary.pendingGuardianCount} pending guardian email OTP)`}
                      </p>
                    </div>

                    <div className="flex flex-wrap gap-2">
                      {bk.status === "CONFIRMED" && (
                        <Button
                          size="sm"
                          onClick={() => {
                            setCheckInTarget(bk);
                            setGuardianName(bk.parentName);
                            setGuardianRel("Parent");
                            setNotes("");
                          }}
                          className="bg-[#087F78] text-white hover:bg-[#066963]"
                        >
                          <LogIn className="mr-1.5 size-3.5" />
                          Check In
                        </Button>
                      )}
                      {bk.status === "CHECKED_IN" && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void openCheckOut(bk)}
                          className="border-[#087F78] text-[#087F78]"
                        >
                          <LogOut className="mr-1.5 size-3.5" />
                          Verified Check Out
                        </Button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </CardContent>
          </Card>
        </>
      )}

      {/* Check-In Dialog */}
      <Dialog
        open={Boolean(checkInTarget)}
        onOpenChange={(open) => {
          if (!open) setCheckInTarget(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              Check In {checkInTarget?.childFirstName} (
              {checkInTarget?.bookingReference})
            </DialogTitle>
            <DialogDescription>
              Record the guardian dropping off the child.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCheckIn} className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="ci-name">Drop-Off Guardian Name</Label>
              <Input
                id="ci-name"
                required
                value={guardianName}
                onChange={(e) => setGuardianName(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="ci-rel">Relationship</Label>
              <Input
                id="ci-rel"
                required
                value={guardianRel}
                onChange={(e) => setGuardianRel(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="ci-notes">Notes (Optional)</Label>
              <Input
                id="ci-notes"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setCheckInTarget(null)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={submitting}
                className="bg-[#087F78] text-white"
              >
                {submitting ? "Recording..." : "Confirm Check In"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Authorized Check-Out Dialog */}
      <Dialog
        open={Boolean(checkOutTarget)}
        onOpenChange={(open) => {
          if (!open) setCheckOutTarget(null);
        }}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShieldCheck className="size-4 text-[#087F78]" />
              Authorized Child Release — {checkOutTarget?.childFirstName}
            </DialogTitle>
            <DialogDescription>
              Verify identity against the registered parent or a
              guardian-confirmed ACTIVE pickup delegate.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleCheckOut} className="space-y-3">
            {pickupLoadError && (
              <Alert variant="destructive">
                <AlertCircle className="size-4" />
                <AlertTitle>Delegate List Unavailable</AlertTitle>
                <AlertDescription className="text-xs">
                  {pickupLoadError}
                </AlertDescription>
              </Alert>
            )}
            {authorizedPickups.length > 0 && (
              <div className="space-y-1.5 rounded-xl bg-[#F6FBF9] p-3 text-xs dark:bg-muted/40">
                <p className="font-semibold text-slate-700 dark:text-foreground">
                  Registered Pickup Delegates (Optional Selection)
                </p>
                <select
                  aria-label="Select registered authorized pickup delegate"
                  value={selectedPickupId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setSelectedPickupId(id);
                    const found = authorizedPickups.find((p) => p.id === id);
                    if (found) {
                      setGuardianName(found.pickupPersonName);
                      setGuardianRel(found.relationship);
                    }
                  }}
                  className="h-9 w-full rounded-lg border bg-white px-2.5 text-xs dark:bg-card"
                >
                  <option value="">
                    Registered Parent ({checkOutTarget?.parentName})
                  </option>
                  {authorizedPickups.map((p) => (
                    <option
                      key={p.id}
                      value={p.id}
                      disabled={p.effectiveStatus !== "ACTIVE"}
                    >
                      {p.pickupPersonName} ({p.relationship}) —{" "}
                      {p.effectiveStatus}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="co-name">Pickup Person Name</Label>
                <Input
                  id="co-name"
                  required
                  value={guardianName}
                  onChange={(e) => setGuardianName(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="co-rel">Relationship</Label>
                <Input
                  id="co-rel"
                  required
                  value={guardianRel}
                  onChange={(e) => setGuardianRel(e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor="co-method">Verification Method</Label>
              <select
                id="co-method"
                value={pickupMethod}
                onChange={(e) =>
                  setPickupMethod(
                    e.target.value as
                      | "GOVERNMENT_ID"
                      | "GUARDIAN_PIN"
                      | "AUTHORIZED_PICKUP_LIST"
                  )
                }
                className="h-9 w-full rounded-lg border bg-white px-2.5 text-sm dark:bg-card"
              >
                <option value="GOVERNMENT_ID">Government Photo ID</option>
                <option value="GUARDIAN_PIN">Guardian Pickup PIN</option>
                <option value="AUTHORIZED_PICKUP_LIST">
                  Guardian-Confirmed Pickup List
                </option>
              </select>
            </div>

            {pickupMethod === "GUARDIAN_PIN" && (
              <div className="space-y-1">
                <Label htmlFor="co-pin">Guardian Pickup PIN</Label>
                <Input
                  id="co-pin"
                  type="password"
                  required
                  value={guardianPin}
                  onChange={(e) => setGuardianPin(e.target.value)}
                />
              </div>
            )}

            <div className="space-y-1">
              <Label htmlFor="co-notes">Verification Notes (Optional)</Label>
              <Input
                id="co-notes"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setCheckOutTarget(null)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={submitting}
                className="bg-[#087F78] text-white"
              >
                {submitting ? "Verifying..." : "Complete Verified Check Out"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
