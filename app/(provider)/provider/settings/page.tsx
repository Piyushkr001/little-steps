"use client";

import { useEffect, useState } from "react";
import { AlertCircle, CheckCircle2, Save, Settings } from "lucide-react";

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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { providerCentersApi } from "@/lib/api/provider-api";
import { extractProviderApiError } from "@/lib/api/provider-axios-client";
import type { ProviderCenterSummary } from "@/lib/provider/types";
import {
  PROVIDER_POLICY_LIMITS,
  type ProviderSettingsField,
  validateProviderSettingsForm,
} from "@/lib/provider/validation";

export default function ProviderSettingsPage() {
  const [centersList, setCentersList] = useState<ProviderCenterSummary[]>([]);
  const [selectedCenterId, setSelectedCenterId] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<ProviderSettingsField, string>>
  >({});

  const clearFieldError = (field: ProviderSettingsField) => {
    setFieldErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  const [currency, setCurrency] = useState("USD");
  const [hourlyRate, setHourlyRate] = useState("25.00");
  const [fullDayRate, setFullDayRate] = useState("150.00");
  const [overnightRate, setOvernightRate] = useState("210.00");
  const [cancellationCutoffMinutes, setCancellationCutoffMinutes] =
    useState("120");
  const [modificationCutoffMinutes, setModificationCutoffMinutes] =
    useState("120");
  const [holdDurationMinutes, setHoldDurationMinutes] = useState("15");
  const [staffingMode, setStaffingMode] = useState(
    "ROSTER_RATIO_WITH_OPTIONAL_NAMED"
  );
  const [overnightVerified, setOvernightVerified] = useState(false);

  const applyPolicyToForm = (
    p: {
      currency: string;
      hourlyRate: string;
      fullDayRate: string;
      overnightRate: string;
      cancellationCutoffMinutes: number;
      modificationCutoffMinutes: number;
      holdDurationMinutes: number;
      staffingAssignmentMode: string;
      overnightSafetyPolicyVerified: boolean;
    } | null
  ) => {
    if (p) {
      setCurrency(p.currency);
      setHourlyRate(p.hourlyRate);
      setFullDayRate(p.fullDayRate);
      setOvernightRate(p.overnightRate);
      setCancellationCutoffMinutes(String(p.cancellationCutoffMinutes));
      setModificationCutoffMinutes(String(p.modificationCutoffMinutes));
      setHoldDurationMinutes(String(p.holdDurationMinutes));
      setStaffingMode(p.staffingAssignmentMode);
      setOvernightVerified(p.overnightSafetyPolicyVerified);
    } else {
      setCurrency("USD");
      setHourlyRate("25.00");
      setFullDayRate("150.00");
      setOvernightRate("210.00");
      setCancellationCutoffMinutes("120");
      setModificationCutoffMinutes("120");
      setHoldDurationMinutes("15");
      setStaffingMode("ROSTER_RATIO_WITH_OPTIONAL_NAMED");
      setOvernightVerified(false);
    }
  };

  const hydratePolicy = async (centerId: string) => {
    if (!centerId) return;
    setError(null);
    setFeedback(null);
    setFieldErrors({});
    try {
      const res = await providerCentersApi.getAvailabilityBundle(centerId);
      applyPolicyToForm(res.data.policy);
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
        const first = res.data[0]?.id ?? "";
        setSelectedCenterId(first);
        if (first) {
          const bundle = await providerCentersApi.getAvailabilityBundle(first);
          if (cancelled) return;
          const p = bundle.data.policy;
          if (p) {
            setCurrency(p.currency);
            setHourlyRate(p.hourlyRate);
            setFullDayRate(p.fullDayRate);
            setOvernightRate(p.overnightRate);
            setCancellationCutoffMinutes(String(p.cancellationCutoffMinutes));
            setModificationCutoffMinutes(String(p.modificationCutoffMinutes));
            setHoldDurationMinutes(String(p.holdDurationMinutes));
            setStaffingMode(p.staffingAssignmentMode);
            setOvernightVerified(p.overnightSafetyPolicyVerified);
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

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCenterId) return;
    setError(null);
    setFeedback(null);

    const validation = validateProviderSettingsForm({
      currency,
      hourlyRate,
      fullDayRate,
      overnightRate,
      holdDurationMinutes,
      cancellationCutoffMinutes,
      modificationCutoffMinutes,
      staffingAssignmentMode: staffingMode,
    });

    if (!validation.ok) {
      setFieldErrors(validation.fieldErrors);
      setError(
        "Please fix the highlighted booking policy validation errors before saving."
      );
      return;
    }

    setFieldErrors({});
    setSaving(true);
    try {
      await providerCentersApi.saveBookingPolicy(
        selectedCenterId,
        validation.payload
      );
      setFeedback("Centre booking policy updated.");
    } catch (err) {
      setError(extractProviderApiError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-foreground">
            Centre Policy &amp; Operational Settings
          </h1>
          <p className="text-sm text-slate-600 dark:text-muted-foreground">
            Configure booking rates, cutoffs, and staffing assignment mode per
            daycare centre.
          </p>
        </div>

        <select
          aria-label="Select centre for policy settings"
          value={selectedCenterId}
          onChange={(e) => {
            setSelectedCenterId(e.target.value);
            void hydratePolicy(e.target.value);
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

      {error && (
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertTitle>Save Failed</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {feedback && (
        <Alert className="border-teal-200 bg-[#EAF8F5] text-[#087F78]">
          <CheckCircle2 className="size-4" />
          <AlertTitle>Saved</AlertTitle>
          <AlertDescription>{feedback}</AlertDescription>
        </Alert>
      )}

      {loading ? (
        <Skeleton className="h-72 rounded-2xl" />
      ) : (
        <Card className="rounded-2xl border-[#d7ece8]">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="flex items-center gap-2 text-base font-bold">
                  <Settings className="size-4 text-[#087F78]" />
                  Booking &amp; Staffing Policy
                </CardTitle>
                <CardDescription>
                  Overnight safety certification is controlled exclusively by
                  Little Steps Admin.
                </CardDescription>
              </div>
              <Badge variant={overnightVerified ? "default" : "secondary"}>
                Overnight Safety:{" "}
                {overnightVerified ? "Admin Verified" : "Not Certified"}
              </Badge>
            </div>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSave} noValidate className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="pol-curr">Currency (ISO-4217)</Label>
                <Input
                  id="pol-curr"
                  maxLength={3}
                  value={currency}
                  aria-invalid={Boolean(fieldErrors.currency)}
                  aria-describedby={fieldErrors.currency ? "pol-curr-err" : undefined}
                  onChange={(e) => {
                    setCurrency(e.target.value);
                    clearFieldError("currency");
                  }}
                  required
                />
                {fieldErrors.currency && (
                  <p id="pol-curr-err" className="text-xs text-red-600 dark:text-red-400">
                    {fieldErrors.currency}
                  </p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pol-mode">Staffing Assignment Mode</Label>
                <select
                  id="pol-mode"
                  value={staffingMode}
                  aria-invalid={Boolean(fieldErrors.staffingAssignmentMode)}
                  onChange={(e) => {
                    setStaffingMode(e.target.value);
                    clearFieldError("staffingAssignmentMode");
                  }}
                  className="h-9 w-full rounded-lg border bg-white px-2.5 text-sm dark:bg-card"
                >
                  <option value="ROSTER_RATIO_WITH_OPTIONAL_NAMED">
                    Roster Ratio + Optional Named Caregiver
                  </option>
                  <option value="NAMED_SHIFT_REQUIRED">
                    Named Shift-Bound Caregiver Required
                  </option>
                </select>
                {fieldErrors.staffingAssignmentMode && (
                  <p className="text-xs text-red-600 dark:text-red-400">
                    {fieldErrors.staffingAssignmentMode}
                  </p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pol-hr">Hourly Rate</Label>
                <Input
                  id="pol-hr"
                  value={hourlyRate}
                  aria-invalid={Boolean(fieldErrors.hourlyRate)}
                  aria-describedby={fieldErrors.hourlyRate ? "pol-hr-err" : undefined}
                  onChange={(e) => {
                    setHourlyRate(e.target.value);
                    clearFieldError("hourlyRate");
                  }}
                  required
                />
                {fieldErrors.hourlyRate && (
                  <p id="pol-hr-err" className="text-xs text-red-600 dark:text-red-400">
                    {fieldErrors.hourlyRate}
                  </p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pol-fd">Full-Day Rate</Label>
                <Input
                  id="pol-fd"
                  value={fullDayRate}
                  aria-invalid={Boolean(fieldErrors.fullDayRate)}
                  aria-describedby={fieldErrors.fullDayRate ? "pol-fd-err" : undefined}
                  onChange={(e) => {
                    setFullDayRate(e.target.value);
                    clearFieldError("fullDayRate");
                  }}
                  required
                />
                {fieldErrors.fullDayRate && (
                  <p id="pol-fd-err" className="text-xs text-red-600 dark:text-red-400">
                    {fieldErrors.fullDayRate}
                  </p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pol-on">Overnight Rate</Label>
                <Input
                  id="pol-on"
                  value={overnightRate}
                  aria-invalid={Boolean(fieldErrors.overnightRate)}
                  aria-describedby={fieldErrors.overnightRate ? "pol-on-err" : undefined}
                  onChange={(e) => {
                    setOvernightRate(e.target.value);
                    clearFieldError("overnightRate");
                  }}
                  required
                />
                {fieldErrors.overnightRate && (
                  <p id="pol-on-err" className="text-xs text-red-600 dark:text-red-400">
                    {fieldErrors.overnightRate}
                  </p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pol-hold">
                  Hold Duration ({PROVIDER_POLICY_LIMITS.holdDurationMinutes.min}–
                  {PROVIDER_POLICY_LIMITS.holdDurationMinutes.max} minutes)
                </Label>
                <Input
                  id="pol-hold"
                  type="number"
                  step={1}
                  min={PROVIDER_POLICY_LIMITS.holdDurationMinutes.min}
                  max={PROVIDER_POLICY_LIMITS.holdDurationMinutes.max}
                  value={holdDurationMinutes}
                  aria-invalid={Boolean(fieldErrors.holdDurationMinutes)}
                  aria-describedby={
                    fieldErrors.holdDurationMinutes ? "pol-hold-err" : undefined
                  }
                  onChange={(e) => {
                    setHoldDurationMinutes(e.target.value);
                    clearFieldError("holdDurationMinutes");
                  }}
                />
                {fieldErrors.holdDurationMinutes && (
                  <p id="pol-hold-err" className="text-xs text-red-600 dark:text-red-400">
                    {fieldErrors.holdDurationMinutes}
                  </p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pol-cancel">
                  Cancellation Cutoff (
                  {PROVIDER_POLICY_LIMITS.cancellationCutoffMinutes.min}–
                  {PROVIDER_POLICY_LIMITS.cancellationCutoffMinutes.max} minutes)
                </Label>
                <Input
                  id="pol-cancel"
                  type="number"
                  step={1}
                  min={PROVIDER_POLICY_LIMITS.cancellationCutoffMinutes.min}
                  max={PROVIDER_POLICY_LIMITS.cancellationCutoffMinutes.max}
                  value={cancellationCutoffMinutes}
                  aria-invalid={Boolean(fieldErrors.cancellationCutoffMinutes)}
                  aria-describedby={
                    fieldErrors.cancellationCutoffMinutes
                      ? "pol-cancel-err"
                      : undefined
                  }
                  onChange={(e) => {
                    setCancellationCutoffMinutes(e.target.value);
                    clearFieldError("cancellationCutoffMinutes");
                  }}
                />
                {fieldErrors.cancellationCutoffMinutes && (
                  <p id="pol-cancel-err" className="text-xs text-red-600 dark:text-red-400">
                    {fieldErrors.cancellationCutoffMinutes}
                  </p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pol-mod">
                  Reschedule Cutoff (
                  {PROVIDER_POLICY_LIMITS.modificationCutoffMinutes.min}–
                  {PROVIDER_POLICY_LIMITS.modificationCutoffMinutes.max} minutes)
                </Label>
                <Input
                  id="pol-mod"
                  type="number"
                  step={1}
                  min={PROVIDER_POLICY_LIMITS.modificationCutoffMinutes.min}
                  max={PROVIDER_POLICY_LIMITS.modificationCutoffMinutes.max}
                  value={modificationCutoffMinutes}
                  aria-invalid={Boolean(fieldErrors.modificationCutoffMinutes)}
                  aria-describedby={
                    fieldErrors.modificationCutoffMinutes
                      ? "pol-mod-err"
                      : undefined
                  }
                  onChange={(e) => {
                    setModificationCutoffMinutes(e.target.value);
                    clearFieldError("modificationCutoffMinutes");
                  }}
                />
                {fieldErrors.modificationCutoffMinutes && (
                  <p id="pol-mod-err" className="text-xs text-red-600 dark:text-red-400">
                    {fieldErrors.modificationCutoffMinutes}
                  </p>
                )}
              </div>
              <div className="sm:col-span-2">
                <Button
                  type="submit"
                  disabled={saving || !selectedCenterId}
                  className="bg-[#087F78] text-white hover:bg-[#066963]"
                >
                  <Save className="mr-2 size-4" />
                  {saving ? "Saving..." : "Save Booking Policy"}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
