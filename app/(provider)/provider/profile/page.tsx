"use client";

import { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  FileCheck2,
  Save,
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { providerProfileApi } from "@/lib/api/provider-api";
import { extractProviderApiError } from "@/lib/api/provider-axios-client";
import type { ProviderProfileRecord } from "@/lib/provider/types";

export default function ProviderProfilePage() {
  const [profile, setProfile] = useState<ProviderProfileRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const [contactEmail, setContactEmail] = useState("");
  const [contactPhone, setContactPhone] = useState("");
  const [website, setWebsite] = useState("");
  const [address, setAddress] = useState("");
  const [city, setCity] = useState("");
  const [state, setState] = useState("");
  const [postalCode, setPostalCode] = useState("");
  const [yearsInOperation, setYearsInOperation] = useState("1");

  const hydrate = (p: ProviderProfileRecord) => {
    setProfile(p);
    setContactEmail(p.contactEmail);
    setContactPhone(p.contactPhone);
    setWebsite(p.website ?? "");
    setAddress(p.address);
    setCity(p.city);
    setState(p.state);
    setPostalCode(p.postalCode);
    setYearsInOperation(String(p.yearsInOperation ?? 1));
  };

  useEffect(() => {
    let cancelled = false;
    providerProfileApi
      .getProfile()
      .then((res) => {
        if (!cancelled) hydrate(res.data);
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
    setSaving(true);
    setError(null);
    setSuccess(null);
    try {
      const res = await providerProfileApi.updateProfile({
        contactEmail: contactEmail.trim(),
        contactPhone: contactPhone.trim(),
        website: website.trim() || null,
        address: address.trim(),
        city: city.trim(),
        state: state.trim(),
        postalCode: postalCode.trim(),
        yearsInOperation: Number(yearsInOperation) || 0,
      });
      hydrate(res.data);
      setSuccess("Organization contact details saved.");
    } catch (err) {
      setError(extractProviderApiError(err));
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return <Skeleton className="h-96 rounded-2xl" />;
  }

  if (!profile) {
    return (
      <Alert variant="destructive">
        <AlertCircle className="size-4" />
        <AlertTitle>Unable to load provider profile</AlertTitle>
        <AlertDescription>{error ?? "Profile unavailable."}</AlertDescription>
      </Alert>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-foreground">
            Organization Profile
          </h1>
          <p className="text-sm text-slate-600 dark:text-muted-foreground">
            {profile.organizationName} · Registration #{profile.registrationNumber}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge className="gap-1 bg-[#EAF8F5] text-[#087F78] hover:bg-[#EAF8F5]">
            <ShieldCheck className="size-3.5" />
            {profile.verificationStatus}
          </Badge>
          <Badge variant="outline">Tier: {profile.subscriptionTier}</Badge>
        </div>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertTitle>Update Failed</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {success && (
        <Alert className="border-teal-200 bg-[#EAF8F5] text-[#087F78]">
          <CheckCircle2 className="size-4" />
          <AlertTitle>Saved</AlertTitle>
          <AlertDescription>{success}</AlertDescription>
        </Alert>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="rounded-2xl border-[#d7ece8] lg:col-span-2">
          <CardHeader>
            <CardTitle className="text-base font-bold">
              Permitted Organization Details
            </CardTitle>
            <CardDescription>
              Verification status, registration numbers, and publication flags
              are controlled solely by Little Steps Safety Operations.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSave} className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="contactEmail">Contact Email</Label>
                <Input
                  id="contactEmail"
                  type="email"
                  value={contactEmail}
                  onChange={(e) => setContactEmail(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="contactPhone">Contact Phone</Label>
                <Input
                  id="contactPhone"
                  value={contactPhone}
                  onChange={(e) => setContactPhone(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="website">Website (Optional)</Label>
                <Input
                  id="website"
                  type="url"
                  placeholder="https://example.com"
                  value={website}
                  onChange={(e) => setWebsite(e.target.value)}
                />
              </div>
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="address">Headquarters Address</Label>
                <Input
                  id="address"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="city">City</Label>
                <Input
                  id="city"
                  value={city}
                  onChange={(e) => setCity(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="state">State / Region</Label>
                <Input
                  id="state"
                  value={state}
                  onChange={(e) => setState(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="postalCode">Postal Code</Label>
                <Input
                  id="postalCode"
                  value={postalCode}
                  onChange={(e) => setPostalCode(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="yearsInOperation">Years in Operation</Label>
                <Input
                  id="yearsInOperation"
                  type="number"
                  min={0}
                  max={200}
                  value={yearsInOperation}
                  onChange={(e) => setYearsInOperation(e.target.value)}
                />
              </div>
              <div className="sm:col-span-2">
                <Button
                  type="submit"
                  disabled={saving}
                  className="bg-[#087F78] text-white hover:bg-[#066963]"
                >
                  <Save className="mr-2 size-4" />
                  {saving ? "Saving..." : "Save Profile Changes"}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>

        <Card className="rounded-2xl border-[#d7ece8]">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base font-bold">
              <FileCheck2 className="size-4 text-[#087F78]" />
              Verification Documents
            </CardTitle>
            <CardDescription>
              Read-only compliance &amp; malware scan status
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2.5">
            {profile.documents.length === 0 ? (
              <p className="rounded-xl border border-dashed p-5 text-center text-xs text-slate-500">
                No compliance documents on file.
              </p>
            ) : (
              profile.documents.map((doc) => (
                <div key={doc.id} className="rounded-xl border p-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-semibold">
                      {doc.documentType}
                    </span>
                    <Badge variant="outline" className="text-[10px]">
                      {doc.verificationStatus}
                    </Badge>
                  </div>
                  <p className="mt-1 truncate text-slate-500">{doc.fileName}</p>
                  <p className="mt-1 text-[11px] text-slate-500">
                    Scope: {doc.scopeCategory} · Scan: {doc.malwareScanStatus}
                  </p>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
