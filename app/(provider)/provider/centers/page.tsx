"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  AlertCircle,
  Building2,
  CalendarClock,
  CheckCircle2,
  Edit3,
  Save,
  ShieldCheck,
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
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { providerCentersApi } from "@/lib/api/provider-api";
import { extractProviderApiError } from "@/lib/api/provider-axios-client";
import type { ProviderCenterSummary } from "@/lib/provider/types";

export default function ProviderCentersPage() {
  const [centersList, setCentersList] = useState<ProviderCenterSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const [editingCenter, setEditingCenter] =
    useState<ProviderCenterSummary | null>(null);
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [timezone, setTimezone] = useState("");
  const [description, setDescription] = useState("");
  const [hourlyRate, setHourlyRate] = useState("");
  const [dailyRate, setDailyRate] = useState("");
  const [is24x7, setIs24x7] = useState(false);
  const [overnightEnabled, setOvernightEnabled] = useState(false);
  const [saving, setSaving] = useState(false);

  const loadCenters = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await providerCentersApi.list();
      setCentersList(res.data);
    } catch (err) {
      setError(extractProviderApiError(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    providerCentersApi
      .list()
      .then((res) => {
        if (!cancelled) setCentersList(res.data);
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

  const openEditor = (center: ProviderCenterSummary) => {
    setEditingCenter(center);
    setPhone(center.phone);
    setEmail(center.email);
    setTimezone(center.timezone ?? "");
    setDescription(center.description ?? "");
    setHourlyRate(center.hourlyRate);
    setDailyRate(center.dailyRate);
    setIs24x7(center.is24x7);
    setOvernightEnabled(center.overnightEnabled);
    setFeedback(null);
    setError(null);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingCenter) return;
    setSaving(true);
    setError(null);
    try {
      const res = await providerCentersApi.update(editingCenter.id, {
        phone: phone.trim(),
        email: email.trim(),
        timezone: timezone.trim() || undefined,
        description: description.trim() || null,
        hourlyRate,
        dailyRate,
        is24x7,
        overnightEnabled,
      });
      setCentersList((prev) =>
        prev.map((c) => (c.id === res.data.id ? res.data : c))
      );
      setEditingCenter(null);
      setFeedback(`Updated operational settings for ${res.data.name}.`);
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
            Daycare Centres
          </h1>
          <p className="text-sm text-slate-600 dark:text-muted-foreground">
            Manage operational details for centres owned by your provider
            organization. Verification status and approved capacity remain
            governed by Little Steps Admin.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={loadCenters}>
          Refresh Centres
        </Button>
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
          <AlertTitle>Updated</AlertTitle>
          <AlertDescription>{feedback}</AlertDescription>
        </Alert>
      )}

      {loading ? (
        <div className="grid gap-4 md:grid-cols-2">
          <Skeleton className="h-56 rounded-2xl" />
          <Skeleton className="h-56 rounded-2xl" />
        </div>
      ) : centersList.length === 0 ? (
        <Card className="rounded-2xl border-dashed">
          <CardContent className="py-12 text-center text-sm text-slate-500">
            No daycare centres are registered under your organization yet.
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-5 md:grid-cols-2">
          {centersList.map((c) => (
            <Card key={c.id} className="rounded-2xl border-[#d7ece8]">
              <CardHeader className="pb-3">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <CardTitle className="flex items-center gap-2 text-lg font-bold">
                      <Building2 className="size-4 text-[#087F78]" />
                      {c.name}
                    </CardTitle>
                    <CardDescription>
                      {c.address}, {c.city}, {c.state} {c.postalCode}
                    </CardDescription>
                  </div>
                  <div className="flex flex-col items-end gap-1">
                    <Badge className="gap-1 bg-[#EAF8F5] text-[#087F78] hover:bg-[#EAF8F5]">
                      <ShieldCheck className="size-3" />
                      {c.verificationStatus}
                    </Badge>
                    <Badge variant="outline" className="text-[11px]">
                      {c.listingStatus}
                    </Badge>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-4 text-sm">
                <div className="grid grid-cols-2 gap-3 rounded-xl bg-[#F6FBF9] p-3 text-xs dark:bg-muted/40">
                  <div>
                    <span className="text-slate-500">Live Occupancy</span>
                    <p className="font-bold text-[#087F78]">
                      {c.livePhysicalOccupancy} / {c.approvedCapacity} children
                    </p>
                  </div>
                  <div>
                    <span className="text-slate-500">Caregivers</span>
                    <p className="font-bold">
                      {c.verifiedCaregiversCount} verified /{" "}
                      {c.activeCaregiversCount} active
                    </p>
                  </div>
                  <div>
                    <span className="text-slate-500">Timezone</span>
                    <p className="font-medium">{c.timezone || "Not set"}</p>
                  </div>
                  <div>
                    <span className="text-slate-500">Rates</span>
                    <p className="font-medium">
                      {c.currency || "USD"} {c.hourlyRate}/hr · {c.dailyRate}
                      /day
                    </p>
                  </div>
                </div>

                {c.ageGroupsSupported.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {c.ageGroupsSupported.map((ag) => (
                      <Badge key={ag} variant="secondary" className="text-xs">
                        {ag}
                      </Badge>
                    ))}
                    {c.is24x7 && <Badge variant="outline">24×7</Badge>}
                    {c.overnightEnabled && (
                      <Badge variant="outline">Overnight</Badge>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap gap-2 pt-1">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => openEditor(c)}
                    className="gap-1.5"
                  >
                    <Edit3 className="size-3.5" />
                    Edit Operational Details
                  </Button>
                  <Link
                    href={`/provider/availability?centerId=${c.id}`}
                    className={buttonVariants({
                      size: "sm",
                      variant: "secondary",
                      className: "gap-1.5",
                    })}
                  >
                    <CalendarClock className="size-3.5" />
                    Availability &amp; Policy
                  </Link>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <Dialog
        open={Boolean(editingCenter)}
        onOpenChange={(open) => {
          if (!open) setEditingCenter(null);
        }}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Edit Centre Operational Details</DialogTitle>
            <DialogDescription>
              {editingCenter?.name} — Verification status and approved capacity
              can only be changed by Little Steps Admin.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSave} className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="center-phone">Phone</Label>
                <Input
                  id="center-phone"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="center-email">Contact Email</Label>
                <Input
                  id="center-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="center-tz">IANA Timezone</Label>
              <Input
                id="center-tz"
                placeholder="America/New_York"
                value={timezone}
                onChange={(e) => setTimezone(e.target.value)}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="center-hr">Hourly Rate</Label>
                <Input
                  id="center-hr"
                  value={hourlyRate}
                  onChange={(e) => setHourlyRate(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="center-dr">Daily Rate</Label>
                <Input
                  id="center-dr"
                  value={dailyRate}
                  onChange={(e) => setDailyRate(e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="center-desc">Description</Label>
              <Textarea
                id="center-desc"
                rows={3}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>

            <div className="flex items-center justify-between rounded-xl border p-3">
              <div>
                <p className="text-sm font-medium">24×7 Operation</p>
                <p className="text-xs text-slate-500">
                  Enable round-the-clock schedule eligibility
                </p>
              </div>
              <Switch checked={is24x7} onCheckedChange={setIs24x7} />
            </div>

            <div className="flex items-center justify-between rounded-xl border p-3">
              <div>
                <p className="text-sm font-medium">Overnight Care</p>
                <p className="text-xs text-slate-500">
                  Requires Admin-verified overnight safety policy to confirm
                  overnight bookings
                </p>
              </div>
              <Switch
                checked={overnightEnabled}
                onCheckedChange={setOvernightEnabled}
              />
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setEditingCenter(null)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={saving}
                className="bg-[#087F78] text-white hover:bg-[#066963]"
              >
                <Save className="mr-2 size-4" />
                {saving ? "Saving..." : "Save Changes"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
