"use client";

import { useEffect, useState } from "react";
import {
  AlertCircle,
  CalendarPlus,
  CheckCircle2,
  ShieldCheck,
  UserPlus,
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
  providerCaregiversApi,
  providerCentersApi,
} from "@/lib/api/provider-api";
import { extractProviderApiError } from "@/lib/api/provider-axios-client";
import type {
  ProviderCaregiverRecord,
  ProviderCenterSummary,
} from "@/lib/provider/types";

interface ShiftRow {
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
}

export default function ProviderCaregiversPage() {
  const [centersList, setCentersList] = useState<ProviderCenterSummary[]>([]);
  const [selectedCenterId, setSelectedCenterId] = useState<string>("");
  const [caregiversList, setCaregiversList] = useState<
    ProviderCaregiverRecord[]
  >([]);
  const [shifts, setShifts] = useState<ShiftRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Add Caregiver Dialog
  const [addOpen, setAddOpen] = useState(false);
  const [cgFullName, setCgFullName] = useState("");
  const [cgEmail, setCgEmail] = useState("");
  const [cgPhone, setCgPhone] = useState("");
  const [cgRoleTitle, setCgRoleTitle] = useState("Lead Caregiver");
  const [cgCerts, setCgCerts] = useState("CPR, First Aid");
  const [cgYears, setCgYears] = useState("2");
  const [submitting, setSubmitting] = useState(false);

  // Schedule Shift Dialog
  const [shiftCaregiver, setShiftCaregiver] =
    useState<ProviderCaregiverRecord | null>(null);
  const [shiftStart, setShiftStart] = useState("");
  const [shiftEnd, setShiftEnd] = useState("");
  const [shiftAgeGroups, setShiftAgeGroups] = useState("Infant, Toddler");
  const [shiftMaxChildren, setShiftMaxChildren] = useState("4");

  // Cancel Shift Dialog
  const [cancelTargetShift, setCancelTargetShift] = useState<ShiftRow | null>(
    null
  );
  const [cancelReason, setCancelReason] = useState("");

  const refreshAll = async (centerId: string) => {
    setError(null);
    try {
      const [cgsRes, shiftsRes] = await Promise.all([
        providerCaregiversApi.list(centerId || undefined),
        centerId
          ? providerCaregiversApi.listShifts(centerId)
          : Promise.resolve({ data: [] as ShiftRow[] }),
      ]);
      setCaregiversList(cgsRes.data);
      setShifts(shiftsRes.data);
    } catch (err) {
      setError(extractProviderApiError(err));
    }
  };

  useEffect(() => {
    let cancelled = false;
    providerCentersApi
      .list()
      .then(async (res) => {
        if (cancelled) return;
        setCentersList(res.data);
        const firstId = res.data[0]?.id ?? "";
        setSelectedCenterId(firstId);
        if (firstId) {
          const [cgsRes, shiftsRes] = await Promise.all([
            providerCaregiversApi.list(firstId),
            providerCaregiversApi.listShifts(firstId),
          ]);
          if (!cancelled) {
            setCaregiversList(cgsRes.data);
            setShifts(shiftsRes.data);
          }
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

  const handleCenterChange = async (nextId: string) => {
    setSelectedCenterId(nextId);
    await refreshAll(nextId);
  };

  const handleCreateCaregiver = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCenterId) return;
    setSubmitting(true);
    setError(null);
    setFeedback(null);
    try {
      await providerCaregiversApi.create({
        centerId: selectedCenterId,
        fullName: cgFullName.trim(),
        email: cgEmail.trim(),
        phone: cgPhone.trim() || null,
        roleTitle: cgRoleTitle.trim(),
        certifications: cgCerts
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        yearsExperience: Number(cgYears) || 0,
      });
      setAddOpen(false);
      setCgFullName("");
      setCgEmail("");
      setCgPhone("");
      setFeedback(
        "Caregiver registered (NOT_VERIFIED). Background verification by Little Steps Admin is required before shift scheduling."
      );
      await refreshAll(selectedCenterId);
    } catch (err) {
      setError(extractProviderApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleActive = async (cg: ProviderCaregiverRecord) => {
    setError(null);
    setFeedback(null);
    try {
      await providerCaregiversApi.update(cg.id, { isActive: !cg.isActive });
      setFeedback(
        `${cg.fullName} marked ${!cg.isActive ? "active" : "inactive"}.`
      );
      await refreshAll(selectedCenterId);
    } catch (err) {
      setError(extractProviderApiError(err));
    }
  };

  const handleCreateShift = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!shiftCaregiver) return;
    setError(null);
    setFeedback(null);
    const startDate = new Date(shiftStart);
    const endDate = new Date(shiftEnd);
    if (
      Number.isNaN(startDate.getTime()) ||
      Number.isNaN(endDate.getTime()) ||
      endDate <= startDate
    ) {
      setError("Shift end time must be strictly after shift start time.");
      return;
    }
    const parsedAgeGroups = shiftAgeGroups
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parsedAgeGroups.length === 0) {
      setError("Specify at least one supported age group for the shift.");
      return;
    }
    setSubmitting(true);
    try {
      await providerCaregiversApi.createShift({
        caregiverId: shiftCaregiver.id,
        centerId: shiftCaregiver.centerId,
        shiftStart: startDate.toISOString(),
        shiftEnd: endDate.toISOString(),
        supportedAgeGroups: parsedAgeGroups,
        maxConcurrentChildren: Number(shiftMaxChildren) || 1,
      });
      setShiftCaregiver(null);
      setFeedback(`Scheduled verified shift for ${shiftCaregiver.fullName}.`);
      await refreshAll(selectedCenterId);
    } catch (err) {
      setError(extractProviderApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmCancelShift = async () => {
    if (!cancelTargetShift || cancelReason.trim().length < 5) return;
    setSubmitting(true);
    setError(null);
    try {
      await providerCaregiversApi.cancelShift(
        cancelTargetShift.id,
        cancelReason.trim()
      );
      setCancelTargetShift(null);
      setCancelReason("");
      setFeedback(
        "Shift cancelled. Any impacted confirmed bookings have been flagged for replacement coverage without being silently cancelled."
      );
      await refreshAll(selectedCenterId);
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
            Caregivers &amp; Shift Scheduling
          </h1>
          <p className="text-sm text-slate-600 dark:text-muted-foreground">
            Only active, Admin-verified caregivers with non-expired credentials
            can be scheduled for shifts or assigned to children.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Filter by daycare centre"
            value={selectedCenterId}
            onChange={(e) => void handleCenterChange(e.target.value)}
            className="h-9 rounded-lg border bg-white px-3 text-sm dark:bg-card"
          >
            {centersList.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>

          <Button
            size="sm"
            disabled={!selectedCenterId}
            onClick={() => setAddOpen(true)}
            className="bg-[#087F78] text-white hover:bg-[#066963]"
          >
            <UserPlus className="mr-1.5 size-4" />
            Register Caregiver
          </Button>
        </div>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertTitle>Action Blocked</AlertTitle>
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
        <Skeleton className="h-64 rounded-2xl" />
      ) : (
        <div className="grid gap-6 lg:grid-cols-3">
          <Card className="rounded-2xl border-[#d7ece8] lg:col-span-2">
            <CardHeader>
              <CardTitle className="text-base font-bold">
                Caregiver Directory ({caregiversList.length})
              </CardTitle>
              <CardDescription>
                Background verification status and shift eligibility per
                caregiver
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {caregiversList.length === 0 ? (
                <p className="rounded-xl border border-dashed p-6 text-center text-sm text-slate-500">
                  No caregivers registered for this centre yet.
                </p>
              ) : (
                caregiversList.map((cg) => (
                  <div
                    key={cg.id}
                    className="flex flex-col justify-between gap-3 rounded-xl border p-4 sm:flex-row sm:items-center"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-slate-900 dark:text-foreground">
                          {cg.fullName}
                        </span>
                        <Badge
                          variant={
                            cg.backgroundCheckStatus === "VERIFIED"
                              ? "default"
                              : "secondary"
                          }
                          className={
                            cg.backgroundCheckStatus === "VERIFIED"
                              ? "bg-[#087F78] text-white"
                              : ""
                          }
                        >
                          <ShieldCheck className="mr-1 size-3" />
                          {cg.backgroundCheckStatus}
                        </Badge>
                        {!cg.isActive && (
                          <Badge variant="destructive">INACTIVE</Badge>
                        )}
                      </div>
                      <p className="text-xs text-slate-500">
                        {cg.roleTitle} · {cg.email} · {cg.yearsExperience} yrs
                        exp
                      </p>
                      {cg.certifications.length > 0 && (
                        <div className="flex flex-wrap gap-1 pt-0.5">
                          {cg.certifications.map((cert) => (
                            <Badge
                              key={cert}
                              variant="outline"
                              className="text-[10px]"
                            >
                              {cert}
                            </Badge>
                          ))}
                        </div>
                      )}
                      {!cg.eligibleForScheduling &&
                        cg.ineligibilityReasons.length > 0 && (
                          <p className="text-xs text-amber-700 dark:text-amber-400">
                            {cg.ineligibilityReasons[0]}
                          </p>
                        )}
                    </div>

                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!cg.eligibleForScheduling}
                        onClick={() => setShiftCaregiver(cg)}
                      >
                        <CalendarPlus className="mr-1.5 size-3.5" />
                        Schedule Shift
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void handleToggleActive(cg)}
                      >
                        {cg.isActive ? "Deactivate" : "Reactivate"}
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </CardContent>
          </Card>

          <Card className="rounded-2xl border-[#d7ece8]">
            <CardHeader>
              <CardTitle className="text-base font-bold">
                Scheduled Shifts ({shifts.length})
              </CardTitle>
              <CardDescription>
                Active &amp; upcoming verified shift coverage
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {shifts.length === 0 ? (
                <p className="rounded-xl border border-dashed p-5 text-center text-xs text-slate-500">
                  No shifts scheduled for this centre.
                </p>
              ) : (
                shifts.slice(0, 12).map((sh) => (
                  <div key={sh.id} className="rounded-xl border p-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold">{sh.caregiverName}</span>
                      <Badge variant="outline" className="text-[10px]">
                        {sh.status}
                      </Badge>
                    </div>
                    <p className="mt-1 text-slate-600">
                      {new Date(sh.shiftStart).toLocaleString()} –{" "}
                      {new Date(sh.shiftEnd).toLocaleTimeString()}
                    </p>
                    <p className="mt-0.5 text-slate-500">
                      Max children: {sh.maxConcurrentChildren} ·{" "}
                      {sh.supportedAgeGroups.join(", ")}
                    </p>
                    {(sh.status === "SCHEDULED" || sh.status === "ACTIVE") && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="mt-2 h-7 px-2 text-xs text-red-600"
                        onClick={() => setCancelTargetShift(sh)}
                      >
                        <XCircle className="mr-1 size-3.5" />
                        Cancel Shift
                      </Button>
                    )}
                  </div>
                ))
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {/* Register Caregiver Dialog */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Register New Caregiver</DialogTitle>
            <DialogDescription>
              Caregivers begin as NOT_VERIFIED and must pass Little Steps Admin
              background verification before taking shifts.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateCaregiver} className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="cg-name">Full Name</Label>
              <Input
                id="cg-name"
                required
                value={cgFullName}
                onChange={(e) => setCgFullName(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="cg-email">Email</Label>
              <Input
                id="cg-email"
                type="email"
                required
                value={cgEmail}
                onChange={(e) => setCgEmail(e.target.value)}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label htmlFor="cg-phone">Phone</Label>
                <Input
                  id="cg-phone"
                  value={cgPhone}
                  onChange={(e) => setCgPhone(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="cg-years">Years Exp</Label>
                <Input
                  id="cg-years"
                  type="number"
                  min={0}
                  value={cgYears}
                  onChange={(e) => setCgYears(e.target.value)}
                />
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="cg-role">Role Title</Label>
              <Input
                id="cg-role"
                required
                value={cgRoleTitle}
                onChange={(e) => setCgRoleTitle(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="cg-certs">Certifications (comma-separated)</Label>
              <Input
                id="cg-certs"
                value={cgCerts}
                onChange={(e) => setCgCerts(e.target.value)}
              />
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setAddOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={submitting}
                className="bg-[#087F78] text-white"
              >
                {submitting ? "Registering..." : "Register Caregiver"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Schedule Shift Dialog */}
      <Dialog
        open={Boolean(shiftCaregiver)}
        onOpenChange={(open) => {
          if (!open) setShiftCaregiver(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Schedule Caregiver Shift</DialogTitle>
            <DialogDescription>
              {shiftCaregiver?.fullName} — Verified supervision ratios and shift
              conflict rules are enforced automatically.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreateShift} className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="sh-start">Shift Start (Local)</Label>
              <Input
                id="sh-start"
                type="datetime-local"
                required
                value={shiftStart}
                onChange={(e) => setShiftStart(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sh-end">Shift End (Local)</Label>
              <Input
                id="sh-end"
                type="datetime-local"
                required
                value={shiftEnd}
                onChange={(e) => setShiftEnd(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sh-ages">Supported Age Groups</Label>
              <Input
                id="sh-ages"
                required
                value={shiftAgeGroups}
                onChange={(e) => setShiftAgeGroups(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sh-max">Max Concurrent Children</Label>
              <Input
                id="sh-max"
                type="number"
                min={1}
                max={20}
                required
                value={shiftMaxChildren}
                onChange={(e) => setShiftMaxChildren(e.target.value)}
              />
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setShiftCaregiver(null)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={submitting}
                className="bg-[#087F78] text-white"
              >
                {submitting ? "Scheduling..." : "Save Shift"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Cancel Shift Confirmation Dialog */}
      <Dialog
        open={Boolean(cancelTargetShift)}
        onOpenChange={(open) => {
          if (!open) {
            setCancelTargetShift(null);
            setCancelReason("");
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Confirm Shift Cancellation</DialogTitle>
            <DialogDescription>
              Cancelling this shift will NOT silently cancel confirmed bookings;
              any affected bookings will be flagged for verified replacement
              coverage.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="cancel-shift-reason">
              Cancellation Reason (min 5 chars)
            </Label>
            <Input
              id="cancel-shift-reason"
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder="Caregiver medical leave; replacement requested"
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setCancelTargetShift(null)}
            >
              Keep Shift
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={submitting || cancelReason.trim().length < 5}
              onClick={() => void handleConfirmCancelShift()}
            >
              {submitting ? "Cancelling..." : "Cancel Shift"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
