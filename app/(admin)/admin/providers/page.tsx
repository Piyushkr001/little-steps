"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  ClipboardCheck,
  FileText,
  Globe,
  Mail,
  Phone,
  Plus,
  RefreshCw,
  Search,
} from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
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
  type AdminProviderListItem,
  providers,
} from "@/lib/api/admin-api";
import { StatusPill } from "../_components/StatusBadges";

export default function AdminProvidersPage() {
  const [items, setItems] = useState<AdminProviderListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("ALL");

  // Create Provider modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [ownerName, setOwnerName] = useState("");
  const [ownerEmail, setOwnerEmail] = useState("");
  const [contactPhone, setContactPhone] = useState("");
  const [organizationName, setOrganizationName] = useState("");
  const [registrationNumber, setRegistrationNumber] = useState("");
  const [address, setAddress] = useState("");
  const [city, setCity] = useState("");
  const [stateRegion, setStateRegion] = useState("");
  const [postalCode, setPostalCode] = useState("");
  const [website, setWebsite] = useState("");
  const [initialStatus, setInitialStatus] = useState<"PENDING" | "APPROVED">(
    "APPROVED"
  );
  const [approvalReason, setApprovalReason] = useState("");

  const loadProviders = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await providers.list({
        search: search || undefined,
        status: statusFilter !== "ALL" ? statusFilter : undefined,
      });
      setItems(data);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load providers."
      );
    } finally {
      setLoading(false);
    }
  }, [search, statusFilter]);

  useEffect(() => {
    void Promise.resolve().then(loadProviders);
  }, [loadProviders]);

  const resetCreateForm = () => {
    setOwnerName("");
    setOwnerEmail("");
    setContactPhone("");
    setOrganizationName("");
    setRegistrationNumber("");
    setAddress("");
    setCity("");
    setStateRegion("");
    setPostalCode("");
    setWebsite("");
    setInitialStatus("APPROVED");
    setApprovalReason("");
    setCreateError(null);
  };

  const handleCreateProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateError(null);
    setFeedback(null);
    setCreating(true);

    try {
      const res = await providers.create({
        ownerName: ownerName.trim(),
        email: ownerEmail.trim().toLowerCase(),
        contactPhone: contactPhone.trim(),
        organizationName: organizationName.trim(),
        registrationNumber: registrationNumber.trim(),
        address: address.trim(),
        city: city.trim(),
        state: stateRegion.trim(),
        postalCode: postalCode.trim(),
        website: website.trim() || null,
        initialVerificationStatus: initialStatus,
        approvalReason:
          initialStatus === "APPROVED" ? approvalReason.trim() : undefined,
      });
      setCreateOpen(false);
      resetCreateForm();
      setFeedback(
        res.message ??
          `Provider ${res.data.organizationName} created (${res.data.ownerEmail}).`
      );
      await loadProviders();
    } catch (err) {
      setCreateError(
        err instanceof Error ? err.message : "Failed to create provider."
      );
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <Card className="rounded-2xl">
        <CardHeader className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
          <div>
            <CardTitle className="text-lg font-bold">
              Childcare Provider Organizations
            </CardTitle>
            <CardDescription>
              Registered daycare operators, compliance statuses, and public
              listing eligibility
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={loadProviders}
              className="gap-1.5 rounded-full"
            >
              <RefreshCw className="size-3.5" />
              Refresh
            </Button>
            <Button
              size="sm"
              onClick={() => {
                setCreateError(null);
                setCreateOpen(true);
              }}
              className="gap-1.5 rounded-full bg-[#087F78] text-white hover:bg-[#066B65]"
            >
              <Plus className="size-3.5" />
              Create Provider
            </Button>
            <Button
              size="sm"
              variant="outline"
              nativeButton={false}
              render={<Link href="/admin/verifications" />}
              className="gap-1.5 rounded-full border-[#087F78] text-[#087F78] hover:bg-[#EAF8F5]"
            >
              <ClipboardCheck className="size-3.5" />
              Verification Queue
            </Button>
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          {error && (
            <Alert variant="destructive">
              <AlertTriangle className="size-4" />
              <AlertTitle>Error</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {feedback && (
            <Alert className="border-teal-200 bg-[#EAF8F5] text-[#087F78]">
              <CheckCircle2 className="size-4" />
              <AlertTitle>Provider Provisioned</AlertTitle>
              <AlertDescription>{feedback}</AlertDescription>
            </Alert>
          )}

          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-slate-400" />
              <Input
                placeholder="Search by organization name, registration #, email, or city..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="h-10 rounded-xl pl-9"
              />
            </div>

            <select
              aria-label="Filter by verification status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="h-10 rounded-xl border border-input bg-background px-3 text-xs font-medium"
            >
              <option value="ALL">All Verification Statuses</option>
              <option value="APPROVED">Approved</option>
              <option value="PENDING">Pending</option>
              <option value="UNDER_REVIEW">Under Review</option>
              <option value="REJECTED">Rejected</option>
              <option value="SUSPENDED">Suspended</option>
            </select>
          </div>

          {loading ? (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {Array.from({ length: 4 }).map((_, i) => (
                <Skeleton key={i} className="h-44 rounded-2xl" />
              ))}
            </div>
          ) : items.length === 0 ? (
            <div className="rounded-2xl border border-dashed py-12 text-center text-sm text-muted-foreground">
              No childcare providers found matching your filter criteria.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {items.map((p) => (
                <div
                  key={p.id}
                  className="flex flex-col justify-between gap-4 rounded-2xl border border-slate-200/80 bg-background p-5 shadow-2xs dark:border-border"
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <h3 className="text-base font-bold text-foreground">
                          {p.organizationName}
                        </h3>
                        <p className="text-xs text-muted-foreground">
                          Reg #{p.registrationNumber} • {p.city}, {p.state}{" "}
                          {p.postalCode}
                        </p>
                      </div>
                      <StatusPill status={p.verificationStatus} />
                    </div>

                    <div className="flex flex-wrap gap-3 pt-1 text-xs text-slate-600 dark:text-muted-foreground">
                      <span className="inline-flex items-center gap-1">
                        <Mail className="size-3.5 text-[#087F78]" />
                        {p.contactEmail}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <Phone className="size-3.5 text-[#087F78]" />
                        {p.contactPhone}
                      </span>
                      {p.website && (
                        <span className="inline-flex items-center gap-1">
                          <Globe className="size-3.5 text-[#087F78]" />
                          {p.website}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3 text-xs">
                    <div className="flex items-center gap-3">
                      <span className="inline-flex items-center gap-1 font-medium">
                        <Building2 className="size-3.5 text-[#087F78]" />
                        {p.centersCount} Centre{p.centersCount === 1 ? "" : "s"}
                      </span>
                      <span className="inline-flex items-center gap-1 font-medium">
                        <FileText className="size-3.5 text-[#F2A65A]" />
                        {p.documentsCount} Doc{p.documentsCount === 1 ? "" : "s"}
                      </span>
                      <span className="text-muted-foreground">
                        Publicly Listed:{" "}
                        <strong>{p.isPublished ? "Yes" : "No"}</strong>
                      </span>
                    </div>

                    <Button
                      variant="outline"
                      size="xs"
                      nativeButton={false}
                      render={
                        <Link
                          href={`/admin/verifications?search=${encodeURIComponent(p.organizationName)}`}
                        />
                      }
                      className="rounded-full text-[#087F78]"
                    >
                      Manage Verification
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Admin Create Provider Modal */}
      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          setCreateOpen(open);
          if (!open) resetCreateForm();
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Create Provider Account</DialogTitle>
            <DialogDescription>
              Provision a childcare provider using any normal email address
              (e.g. <span className="font-medium">abcd@gmail.com</span>). When
              set to <strong>APPROVED</strong>, the owner can sign in immediately
              via OTP at <code>/provider/login</code>.
            </DialogDescription>
          </DialogHeader>

          {createError && (
            <Alert variant="destructive">
              <AlertTriangle className="size-4" />
              <AlertTitle>Unable to Create Provider</AlertTitle>
              <AlertDescription>{createError}</AlertDescription>
            </Alert>
          )}

          <form onSubmit={handleCreateProvider} className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="cp-owner-name">Owner Full Name *</Label>
                <Input
                  id="cp-owner-name"
                  required
                  minLength={2}
                  placeholder="Aarav Patel"
                  value={ownerName}
                  onChange={(e) => setOwnerName(e.target.value)}
                  disabled={creating}
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="cp-owner-email">Owner Login Email *</Label>
                <Input
                  id="cp-owner-email"
                  type="email"
                  required
                  placeholder="abcd@gmail.com"
                  value={ownerEmail}
                  onChange={(e) => setOwnerEmail(e.target.value)}
                  disabled={creating}
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="cp-org">Organization Name *</Label>
                <Input
                  id="cp-org"
                  required
                  minLength={2}
                  placeholder="Little Sprouts Daycare"
                  value={organizationName}
                  onChange={(e) => setOrganizationName(e.target.value)}
                  disabled={creating}
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="cp-reg">Registration / License # *</Label>
                <Input
                  id="cp-reg"
                  required
                  minLength={3}
                  placeholder="LS-PRV-2026-201"
                  value={registrationNumber}
                  onChange={(e) => setRegistrationNumber(e.target.value)}
                  disabled={creating}
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="cp-phone">Contact Phone *</Label>
                <Input
                  id="cp-phone"
                  required
                  minLength={5}
                  placeholder="+1 (555) 123-4567"
                  value={contactPhone}
                  onChange={(e) => setContactPhone(e.target.value)}
                  disabled={creating}
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="cp-web">Website (Optional)</Label>
                <Input
                  id="cp-web"
                  type="url"
                  placeholder="https://littlesprouts.care"
                  value={website}
                  onChange={(e) => setWebsite(e.target.value)}
                  disabled={creating}
                />
              </div>

              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="cp-addr">Street Address *</Label>
                <Input
                  id="cp-addr"
                  required
                  minLength={5}
                  placeholder="120 Maple Street"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  disabled={creating}
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="cp-city">City *</Label>
                <Input
                  id="cp-city"
                  required
                  minLength={2}
                  placeholder="Austin"
                  value={city}
                  onChange={(e) => setCity(e.target.value)}
                  disabled={creating}
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label htmlFor="cp-state">State *</Label>
                  <Input
                    id="cp-state"
                    required
                    minLength={2}
                    placeholder="TX"
                    value={stateRegion}
                    onChange={(e) => setStateRegion(e.target.value)}
                    disabled={creating}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="cp-postal">Postal *</Label>
                  <Input
                    id="cp-postal"
                    required
                    minLength={3}
                    placeholder="78701"
                    value={postalCode}
                    onChange={(e) => setPostalCode(e.target.value)}
                    disabled={creating}
                  />
                </div>
              </div>
            </div>

            <div className="space-y-3 rounded-xl border bg-muted/30 p-3.5">
              <div className="space-y-1">
                <Label htmlFor="cp-status">Initial Verification Status</Label>
                <select
                  id="cp-status"
                  value={initialStatus}
                  onChange={(e) =>
                    setInitialStatus(e.target.value as "PENDING" | "APPROVED")
                  }
                  disabled={creating}
                  className="h-9 w-full rounded-lg border border-input bg-background px-3 text-sm"
                >
                  <option value="APPROVED">
                    APPROVED (Immediate Provider Portal OTP Login Enabled)
                  </option>
                  <option value="PENDING">
                    PENDING (Add to Verification Review Queue)
                  </option>
                </select>
              </div>

              {initialStatus === "APPROVED" && (
                <div className="space-y-1">
                  <Label htmlFor="cp-reason">
                    Approval Audit Reason * (min 5 chars)
                  </Label>
                  <Input
                    id="cp-reason"
                    required
                    minLength={5}
                    placeholder="Pre-vetted daycare partner onboarded by operations"
                    value={approvalReason}
                    onChange={(e) => setApprovalReason(e.target.value)}
                    disabled={creating}
                  />
                </div>
              )}
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setCreateOpen(false)}
                disabled={creating}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={creating}
                className="bg-[#087F78] text-white hover:bg-[#066B65]"
              >
                {creating ? "Creating..." : "Create Provider"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
