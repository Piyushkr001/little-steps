"use client";

import Link from "next/link";
import { useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Building2,
  CheckCircle2,
  Mail,
  ShieldCheck,
} from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { providerAuthApi } from "@/lib/api/provider-api";
import { extractProviderApiError } from "@/lib/api/provider-axios-client";

export default function ProviderRegisterPage() {
  const [ownerName, setOwnerName] = useState("");
  const [email, setEmail] = useState("");
  const [contactPhone, setContactPhone] = useState("");
  const [organizationName, setOrganizationName] = useState("");
  const [registrationNumber, setRegistrationNumber] = useState("");
  const [taxId, setTaxId] = useState("");
  const [website, setWebsite] = useState("");
  const [address, setAddress] = useState("");
  const [city, setCity] = useState("");
  const [stateRegion, setStateRegion] = useState("");
  const [postalCode, setPostalCode] = useState("");
  const [yearsInOperation, setYearsInOperation] = useState("1");

  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [submittedResult, setSubmittedResult] = useState<{
    organizationName: string;
    email: string;
    verificationStatus: string;
  } | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setSubmitting(true);

    try {
      const res = await providerAuthApi.register({
        ownerName: ownerName.trim(),
        email: email.trim().toLowerCase(),
        contactPhone: contactPhone.trim(),
        organizationName: organizationName.trim(),
        registrationNumber: registrationNumber.trim(),
        taxId: taxId.trim() || null,
        website: website.trim() || null,
        address: address.trim(),
        city: city.trim(),
        state: stateRegion.trim(),
        postalCode: postalCode.trim(),
        yearsInOperation: Number(yearsInOperation) || 0,
      });

      setSubmittedResult({
        organizationName: res.data.organizationName,
        email: res.data.email,
        verificationStatus: res.data.verificationStatus,
      });
    } catch (err) {
      setErrorMessage(extractProviderApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen w-full flex-col justify-between bg-[#F6FBF9] px-4 py-8 dark:bg-background sm:px-6 lg:px-8">
      <div className="mx-auto flex w-full max-w-6xl items-center justify-between gap-3">
        <Link
          href="/"
          className="inline-flex items-center gap-2 text-sm font-medium text-slate-600 transition-colors hover:text-[#087F78] dark:text-muted-foreground"
        >
          <ArrowLeft className="size-4" />
          Back to Little Steps
        </Link>

        <Badge className="gap-1.5 rounded-full bg-[#EAF8F5] px-3 py-1 text-xs font-semibold text-[#087F78] dark:bg-teal-950/70 dark:text-teal-300">
          <Building2 className="size-3.5" />
          Childcare Provider Onboarding
        </Badge>
      </div>

      <div className="mx-auto my-8 w-full max-w-4xl">
        {submittedResult ? (
          <Card className="mx-auto max-w-xl rounded-3xl border-[#d7ece8] shadow-lg">
            <CardHeader className="space-y-3 text-center">
              <div className="mx-auto flex size-14 items-center justify-center rounded-full bg-[#EAF8F5] text-[#087F78]">
                <CheckCircle2 className="size-8" />
              </div>
              <CardTitle className="text-2xl font-bold text-slate-900 dark:text-foreground">
                Application Submitted
              </CardTitle>
              <CardDescription className="text-sm">
                <strong>{submittedResult.organizationName}</strong> is now in{" "}
                <span className="font-semibold text-[#087F78]">
                  {submittedResult.verificationStatus}
                </span>{" "}
                review with Little Steps Safety Operations.
              </CardDescription>
            </CardHeader>

            <CardContent className="space-y-4 text-sm text-slate-600 dark:text-muted-foreground">
              <div className="rounded-2xl border border-[#d7ece8] bg-[#F6FBF9] p-4 dark:bg-muted/40">
                <p className="font-semibold text-slate-900 dark:text-foreground">
                  What happens next?
                </p>
                <ol className="mt-2 list-decimal space-y-1.5 pl-4 text-xs leading-relaxed">
                  <li>
                    An authorized Little Steps administrator reviews your
                    organization in the Verification Queue.
                  </li>
                  <li>
                    Once your status is marked <strong>APPROVED</strong>, visit
                    the Provider Portal Login page and enter{" "}
                    <strong className="text-slate-900 dark:text-foreground">
                      {submittedResult.email}
                    </strong>
                    .
                  </li>
                  <li>
                    A 6-digit one-time verification code will be emailed directly
                    to that address so you can access your Provider Dashboard.
                  </li>
                </ol>
              </div>
            </CardContent>

            <CardFooter className="flex flex-col gap-3 sm:flex-row sm:justify-center">
              <Link
                href="/provider/login"
                className={buttonVariants({
                  className:
                    "w-full bg-[#087F78] text-white hover:bg-[#066963] sm:w-auto",
                })}
              >
                Go to Provider Login
                <ArrowRight className="ml-2 size-4" />
              </Link>
              <Link
                href="/"
                className={buttonVariants({
                  variant: "outline",
                  className: "w-full sm:w-auto",
                })}
              >
                Return Home
              </Link>
            </CardFooter>
          </Card>
        ) : (
          <Card className="rounded-3xl border-[#d7ece8] shadow-lg">
            <CardHeader className="space-y-2 border-b pb-5">
              <div className="inline-flex w-fit items-center gap-2 rounded-full bg-[#EAF8F5] px-3 py-1 text-xs font-semibold text-[#087F78]">
                <ShieldCheck className="size-3.5" />
                Verified Childcare Network
              </div>
              <CardTitle className="text-2xl font-bold text-slate-900 dark:text-foreground">
                Register as a Childcare Provider
              </CardTitle>
              <CardDescription>
                Apply using any valid email address (for example{" "}
                <span className="font-medium text-foreground">
                  yourname@gmail.com
                </span>
                ). After Little Steps Safety Operations approves your
                organization, you will sign in passwordlessly using 6-digit OTP
                codes sent to that email.
              </CardDescription>
            </CardHeader>

            <CardContent className="pt-6">
              {errorMessage && (
                <Alert variant="destructive" className="mb-5">
                  <AlertCircle className="size-4" />
                  <AlertTitle>Registration Could Not Be Completed</AlertTitle>
                  <AlertDescription>{errorMessage}</AlertDescription>
                </Alert>
              )}

              <form onSubmit={handleSubmit} className="space-y-6">
                {/* Owner Account Details */}
                <div className="space-y-4">
                  <h2 className="text-sm font-bold tracking-wide text-[#087F78] uppercase">
                    1. Owner Account &amp; Sign-In Email
                  </h2>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="owner-name">Owner / Director Full Name *</Label>
                      <Input
                        id="owner-name"
                        required
                        minLength={2}
                        placeholder="Priya Sharma"
                        value={ownerName}
                        onChange={(e) => setOwnerName(e.target.value)}
                        disabled={submitting}
                      />
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor="owner-email">
                        Sign-In Email Address (OTP Inbox) *
                      </Label>
                      <div className="relative">
                        <Mail className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-slate-400" />
                        <Input
                          id="owner-email"
                          type="email"
                          required
                          autoComplete="email"
                          placeholder="yourname@gmail.com"
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                          className="pl-9"
                          disabled={submitting}
                        />
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor="contact-phone">Contact Phone *</Label>
                      <Input
                        id="contact-phone"
                        required
                        minLength={5}
                        placeholder="+1 (555) 234-5678"
                        value={contactPhone}
                        onChange={(e) => setContactPhone(e.target.value)}
                        disabled={submitting}
                      />
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor="years-op">Years in Operation</Label>
                      <Input
                        id="years-op"
                        type="number"
                        min={0}
                        max={200}
                        value={yearsInOperation}
                        onChange={(e) => setYearsInOperation(e.target.value)}
                        disabled={submitting}
                      />
                    </div>
                  </div>
                </div>

                {/* Organization & Licensing */}
                <div className="space-y-4 border-t pt-5">
                  <h2 className="text-sm font-bold tracking-wide text-[#087F78] uppercase">
                    2. Organization &amp; License Details
                  </h2>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="org-name">Organization Name *</Label>
                      <Input
                        id="org-name"
                        required
                        minLength={2}
                        placeholder="Sunrise Early Learning Center"
                        value={organizationName}
                        onChange={(e) => setOrganizationName(e.target.value)}
                        disabled={submitting}
                      />
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor="reg-num">
                        Registration / License Number *
                      </Label>
                      <Input
                        id="reg-num"
                        required
                        minLength={3}
                        placeholder="LIC-2026-8841"
                        value={registrationNumber}
                        onChange={(e) => setRegistrationNumber(e.target.value)}
                        disabled={submitting}
                      />
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor="tax-id">Tax ID / EIN (Optional)</Label>
                      <Input
                        id="tax-id"
                        placeholder="EIN-12-3456789"
                        value={taxId}
                        onChange={(e) => setTaxId(e.target.value)}
                        disabled={submitting}
                      />
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor="website">Website (Optional)</Label>
                      <Input
                        id="website"
                        type="url"
                        placeholder="https://sunrisecare.org"
                        value={website}
                        onChange={(e) => setWebsite(e.target.value)}
                        disabled={submitting}
                      />
                    </div>
                  </div>
                </div>

                {/* Location */}
                <div className="space-y-4 border-t pt-5">
                  <h2 className="text-sm font-bold tracking-wide text-[#087F78] uppercase">
                    3. Primary Organization Address
                  </h2>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="space-y-1.5 sm:col-span-2">
                      <Label htmlFor="address">Street Address *</Label>
                      <Input
                        id="address"
                        required
                        minLength={5}
                        placeholder="420 Evergreen Terrace, Suite 200"
                        value={address}
                        onChange={(e) => setAddress(e.target.value)}
                        disabled={submitting}
                      />
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor="city">City *</Label>
                      <Input
                        id="city"
                        required
                        minLength={2}
                        placeholder="Austin"
                        value={city}
                        onChange={(e) => setCity(e.target.value)}
                        disabled={submitting}
                      />
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <div className="space-y-1.5">
                        <Label htmlFor="state">State / Province *</Label>
                        <Input
                          id="state"
                          required
                          minLength={2}
                          placeholder="TX"
                          value={stateRegion}
                          onChange={(e) => setStateRegion(e.target.value)}
                          disabled={submitting}
                        />
                      </div>

                      <div className="space-y-1.5">
                        <Label htmlFor="postal">Postal Code *</Label>
                        <Input
                          id="postal"
                          required
                          minLength={3}
                          placeholder="78701"
                          value={postalCode}
                          onChange={(e) => setPostalCode(e.target.value)}
                          disabled={submitting}
                        />
                      </div>
                    </div>
                  </div>
                </div>

                <Button
                  type="submit"
                  size="lg"
                  disabled={submitting}
                  className="w-full bg-[#087F78] text-white hover:bg-[#066963]"
                >
                  {submitting
                    ? "Submitting Application..."
                    : "Submit Provider Application"}
                  <ArrowRight className="ml-2 size-4" />
                </Button>
              </form>
            </CardContent>

            <CardFooter className="flex flex-col items-center justify-between gap-2 border-t pt-4 text-xs text-slate-500 sm:flex-row">
              <span>
                Already have an approved provider account?{" "}
                <Link
                  href="/provider/login"
                  className="font-semibold text-[#087F78] hover:underline"
                >
                  Sign in with Email OTP
                </Link>
              </span>
              <span>All new applications undergo safety verification.</span>
            </CardFooter>
          </Card>
        )}
      </div>

      <p className="text-center text-xs text-slate-500">
        Little Steps · Trusted 24×7 Childcare Operations Platform
      </p>
    </div>
  );
}
