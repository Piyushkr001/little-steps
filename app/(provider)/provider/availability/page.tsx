"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import {
  AlertCircle,
  CalendarClock,
  CheckCircle2,
  Plus,
  Save,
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { providerCentersApi } from "@/lib/api/provider-api";
import { extractProviderApiError } from "@/lib/api/provider-axios-client";
import type { ProviderCenterSummary } from "@/lib/provider/types";

const DAY_LABELS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

interface EditableRule {
  dayOfWeek: number;
  openTime: string;
  closeTime: string;
  isClosed: boolean;
  supportsOvernight: boolean;
}

function ProviderAvailabilityContent() {
  const searchParams = useSearchParams();
  const initialCenterId = searchParams.get("centerId") ?? "";

  const [centersList, setCentersList] = useState<ProviderCenterSummary[]>([]);
  const [selectedCenterId, setSelectedCenterId] = useState(initialCenterId);
  const [loading, setLoading] = useState(true);
  const [savingRules, setSavingRules] = useState(false);
  const [savingException, setSavingException] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const [rules, setRules] = useState<EditableRule[]>(() =>
    DAY_LABELS.map((_, idx) => ({
      dayOfWeek: idx,
      openTime: "07:00",
      closeTime: "19:00",
      isClosed: false,
      supportsOvernight: false,
    }))
  );
  const [exceptions, setExceptions] = useState<
    Array<{
      id: string;
      startTime: string;
      endTime: string;
      exceptionType: string;
      reducedCapacity: number | null;
      reason: string;
    }>
  >([]);
  const [capacityRules, setCapacityRules] = useState<
    Array<{
      id: string;
      ageGroup: string;
      minAgeMonths: number;
      maxAgeMonths: number;
      maxChildren: number;
      caregiverRatio: string;
    }>
  >([]);

  // New exception form
  const [excStart, setExcStart] = useState("");
  const [excEnd, setExcEnd] = useState("");
  const [excType, setExcType] = useState<
    | "CLOSURE"
    | "BLACKOUT"
    | "REDUCED_CAPACITY"
    | "SPECIAL_HOURS"
    | "STAFFING_SHORTAGE"
    | "EMERGENCY"
  >("CLOSURE");
  const [excCapOverride, setExcCapOverride] = useState("");
  const [excReason, setExcReason] = useState("");

  const loadBundle = async (centerId: string) => {
    if (!centerId) return;
    setError(null);
    try {
      const res = await providerCentersApi.getAvailabilityBundle(centerId);
      const byDay = new Map(
        res.data.availabilityRules.map((r) => [r.dayOfWeek, r])
      );
      setRules(
        DAY_LABELS.map((_, idx) => {
          const found = byDay.get(idx);
          return {
            dayOfWeek: idx,
            openTime: found?.openTime ?? "07:00",
            closeTime: found?.closeTime ?? "19:00",
            isClosed: found?.isClosed ?? false,
            supportsOvernight: found?.supportsOvernight ?? false,
          };
        })
      );
      setExceptions(res.data.exceptions);
      setCapacityRules(res.data.capacityRules);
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
        const chosen =
          (initialCenterId &&
          res.data.some((c) => c.id === initialCenterId)
            ? initialCenterId
            : res.data[0]?.id) ?? "";
        setSelectedCenterId(chosen);
        if (chosen) {
          const bundle = await providerCentersApi.getAvailabilityBundle(chosen);
          if (cancelled) return;
          const byDay = new Map(
            bundle.data.availabilityRules.map((r) => [r.dayOfWeek, r])
          );
          setRules(
            DAY_LABELS.map((_, idx) => {
              const found = byDay.get(idx);
              return {
                dayOfWeek: idx,
                openTime: found?.openTime ?? "07:00",
                closeTime: found?.closeTime ?? "19:00",
                isClosed: found?.isClosed ?? false,
                supportsOvernight: found?.supportsOvernight ?? false,
              };
            })
          );
          setExceptions(bundle.data.exceptions);
          setCapacityRules(bundle.data.capacityRules);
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
  }, [initialCenterId]);

  const handleSaveRules = async () => {
    if (!selectedCenterId) return;
    setSavingRules(true);
    setError(null);
    setFeedback(null);
    try {
      await providerCentersApi.saveAvailabilityRules(
        selectedCenterId,
        rules.map((r) => ({
          dayOfWeek: r.dayOfWeek,
          openTime: r.openTime,
          closeTime: r.closeTime,
          isClosed: r.isClosed,
          supportsOvernight: r.supportsOvernight,
          supportedCareTypes: r.supportsOvernight
            ? ["HOURLY", "FULL_DAY", "OVERNIGHT"]
            : ["HOURLY", "FULL_DAY"],
        }))
      );
      setFeedback("Weekly operating rules saved.");
      await loadBundle(selectedCenterId);
    } catch (err) {
      setError(extractProviderApiError(err));
    } finally {
      setSavingRules(false);
    }
  };

  const handleAddException = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCenterId) return;
    setError(null);
    setFeedback(null);
    const startDate = new Date(excStart);
    const endDate = new Date(excEnd);
    if (
      Number.isNaN(startDate.getTime()) ||
      Number.isNaN(endDate.getTime()) ||
      endDate <= startDate
    ) {
      setError("Exception end time must be strictly after start time.");
      return;
    }
    setSavingException(true);
    try {
      await providerCentersApi.createAvailabilityException(selectedCenterId, {
        startTime: startDate.toISOString(),
        endTime: endDate.toISOString(),
        exceptionType: excType,
        reducedCapacity:
          excType === "REDUCED_CAPACITY" && excCapOverride
            ? Number(excCapOverride)
            : null,
        reason: excReason.trim(),
      });
      setExcStart("");
      setExcEnd("");
      setExcCapOverride("");
      setExcReason("");
      setFeedback("Operational exception added.");
      await loadBundle(selectedCenterId);
    } catch (err) {
      setError(extractProviderApiError(err));
    } finally {
      setSavingException(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-foreground">
            Availability &amp; Operating Schedule
          </h1>
          <p className="text-sm text-slate-600 dark:text-muted-foreground">
            Configure weekly operating windows and closures/blackouts for your
            centres.
          </p>
        </div>

        <select
          aria-label="Select daycare centre"
          value={selectedCenterId}
          onChange={(e) => {
            setSelectedCenterId(e.target.value);
            void loadBundle(e.target.value);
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
          <AlertTitle>Error</AlertTitle>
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
        <Skeleton className="h-80 rounded-2xl" />
      ) : (
        <div className="grid gap-6 lg:grid-cols-3">
          <Card className="rounded-2xl border-[#d7ece8] lg:col-span-2">
            <CardHeader className="flex flex-row items-center justify-between">
              <div>
                <CardTitle className="flex items-center gap-2 text-base font-bold">
                  <CalendarClock className="size-4 text-[#087F78]" />
                  Weekly Operating Rules
                </CardTitle>
                <CardDescription>
                  Local centre hours evaluated in the centre&apos;s IANA
                  timezone
                </CardDescription>
              </div>
              <Button
                size="sm"
                disabled={savingRules || !selectedCenterId}
                onClick={() => void handleSaveRules()}
                className="bg-[#087F78] text-white hover:bg-[#066963]"
              >
                <Save className="mr-1.5 size-3.5" />
                {savingRules ? "Saving..." : "Save Rules"}
              </Button>
            </CardHeader>
            <CardContent className="space-y-2.5">
              {rules.map((r, idx) => (
                <div
                  key={r.dayOfWeek}
                  className="grid grid-cols-1 items-center gap-3 rounded-xl border p-3 sm:grid-cols-12"
                >
                  <span className="text-sm font-semibold sm:col-span-3">
                    {DAY_LABELS[r.dayOfWeek]}
                  </span>
                  <div className="flex items-center gap-2 sm:col-span-4">
                    <Input
                      type="time"
                      disabled={r.isClosed}
                      value={r.openTime}
                      onChange={(e) =>
                        setRules((prev) =>
                          prev.map((item, i) =>
                            i === idx
                              ? { ...item, openTime: e.target.value }
                              : item
                          )
                        )
                      }
                      className="h-8 text-xs"
                    />
                    <span className="text-xs text-slate-400">–</span>
                    <Input
                      type="time"
                      disabled={r.isClosed}
                      value={r.closeTime}
                      onChange={(e) =>
                        setRules((prev) =>
                          prev.map((item, i) =>
                            i === idx
                              ? { ...item, closeTime: e.target.value }
                              : item
                          )
                        )
                      }
                      className="h-8 text-xs"
                    />
                  </div>
                  <div className="flex items-center gap-2 sm:col-span-2">
                    <Switch
                      checked={!r.isClosed}
                      onCheckedChange={(open) =>
                        setRules((prev) =>
                          prev.map((item, i) =>
                            i === idx ? { ...item, isClosed: !open } : item
                          )
                        )
                      }
                    />
                    <span className="text-xs">
                      {r.isClosed ? "Closed" : "Open"}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 sm:col-span-3">
                    <Switch
                      disabled={r.isClosed}
                      checked={r.supportsOvernight}
                      onCheckedChange={(val) =>
                        setRules((prev) =>
                          prev.map((item, i) =>
                            i === idx
                              ? { ...item, supportsOvernight: val }
                              : item
                          )
                        )
                      }
                    />
                    <span className="text-xs">Overnight</span>
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>

          <div className="space-y-6">
            <Card className="rounded-2xl border-[#d7ece8]">
              <CardHeader>
                <CardTitle className="text-base font-bold">
                  Approved Age-Group Ratios
                </CardTitle>
                <CardDescription>
                  Read-only capacity limits enforced by Little Steps
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-2">
                {capacityRules.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    No age-group capacity rules configured yet.
                  </p>
                ) : (
                  capacityRules.map((cr) => (
                    <div
                      key={cr.id}
                      className="flex items-center justify-between rounded-xl border p-2.5 text-xs"
                    >
                      <div>
                        <p className="font-semibold">{cr.ageGroup}</p>
                        <p className="text-slate-500">
                          {cr.minAgeMonths}–{cr.maxAgeMonths} months
                        </p>
                      </div>
                      <div className="text-right">
                        <Badge variant="outline">Max {cr.maxChildren}</Badge>
                        <p className="mt-0.5 text-[11px] text-slate-500">
                          Ratio {cr.caregiverRatio}
                        </p>
                      </div>
                    </div>
                  ))
                )}
              </CardContent>
            </Card>

            <Card className="rounded-2xl border-[#d7ece8]">
              <CardHeader>
                <CardTitle className="text-base font-bold">
                  Closures &amp; Exceptions
                </CardTitle>
                <CardDescription>
                  Schedule temporary blackouts or reduced capacity windows
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <form onSubmit={handleAddException} className="space-y-2.5">
                  <div className="space-y-1">
                    <Label htmlFor="exc-type" className="text-xs">
                      Type
                    </Label>
                    <select
                      id="exc-type"
                      value={excType}
                      onChange={(e) =>
                        setExcType(
                          e.target.value as
                            | "CLOSURE"
                            | "BLACKOUT"
                            | "REDUCED_CAPACITY"
                            | "SPECIAL_HOURS"
                            | "STAFFING_SHORTAGE"
                            | "EMERGENCY"
                        )
                      }
                      className="h-9 w-full rounded-lg border bg-white px-2.5 text-xs dark:bg-card"
                    >
                      <option value="CLOSURE">Closure</option>
                      <option value="BLACKOUT">Blackout</option>
                      <option value="REDUCED_CAPACITY">Reduced Capacity</option>
                      <option value="SPECIAL_HOURS">Special Hours</option>
                      <option value="STAFFING_SHORTAGE">Staffing Shortage</option>
                      <option value="EMERGENCY">Emergency</option>
                    </select>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <Input
                      type="datetime-local"
                      required
                      value={excStart}
                      onChange={(e) => setExcStart(e.target.value)}
                      className="text-xs"
                    />
                    <Input
                      type="datetime-local"
                      required
                      value={excEnd}
                      onChange={(e) => setExcEnd(e.target.value)}
                      className="text-xs"
                    />
                  </div>
                  {excType === "REDUCED_CAPACITY" && (
                    <Input
                      type="number"
                      min={0}
                      placeholder="Temporary capacity cap"
                      value={excCapOverride}
                      onChange={(e) => setExcCapOverride(e.target.value)}
                      className="text-xs"
                    />
                  )}
                  <Input
                    required
                    minLength={5}
                    placeholder="Reason (e.g. Scheduled safety inspection)"
                    value={excReason}
                    onChange={(e) => setExcReason(e.target.value)}
                    className="text-xs"
                  />
                  <Button
                    type="submit"
                    size="sm"
                    disabled={savingException || !selectedCenterId}
                    className="w-full bg-[#087F78] text-white"
                  >
                    <Plus className="mr-1.5 size-3.5" />
                    {savingException ? "Adding..." : "Add Exception"}
                  </Button>
                </form>

                <div className="space-y-2 border-t pt-3">
                  {exceptions.length === 0 ? (
                    <p className="text-center text-xs text-slate-500">
                      No scheduled exceptions.
                    </p>
                  ) : (
                    exceptions.slice(0, 6).map((ex) => (
                      <div key={ex.id} className="rounded-lg border p-2 text-xs">
                        <div className="flex items-center justify-between">
                          <Badge variant="secondary" className="text-[10px]">
                            {ex.exceptionType}
                          </Badge>
                          {ex.reducedCapacity !== null && (
                            <span>Cap: {ex.reducedCapacity}</span>
                          )}
                        </div>
                        <p className="mt-1 font-medium">{ex.reason}</p>
                        <p className="text-[11px] text-slate-500">
                          {new Date(ex.startTime).toLocaleDateString()} –{" "}
                          {new Date(ex.endTime).toLocaleDateString()}
                        </p>
                      </div>
                    ))
                  )}
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      )}
    </div>
  );
}

export default function ProviderAvailabilityPage() {
  return (
    <Suspense
      fallback={<Skeleton className="h-80 rounded-2xl" />}
    >
      <ProviderAvailabilityContent />
    </Suspense>
  );
}
