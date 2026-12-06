"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Building2,
  CheckCircle2,
  Lock,
  Mail,
  ShieldCheck,
} from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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

function ProviderLoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const expiredNotice = searchParams.get("session") === "expired";

  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);

    const normalized = email.trim().toLowerCase();
    if (!normalized || !normalized.includes("@")) {
      setErrorMessage("Please enter your registered provider email address.");
      return;
    }

    setSubmitting(true);
    try {
      const response = await providerAuthApi.requestOtp(normalized);
      if (typeof window !== "undefined") {
        sessionStorage.setItem(
          "ls_pending_provider_email",
          response.data.email
        );
      }
      router.push(
        `/provider/verify-otp?email=${encodeURIComponent(response.data.email)}`
      );
    } catch (err) {
      setErrorMessage(extractProviderApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen w-full flex-col justify-between bg-[#F6FBF9] px-4 py-8 dark:bg-background sm:px-6 lg:px-8">
      <div className="mx-auto flex w-full max-w-6xl items-center justify-between">
        <Link
          href="/"
          className="inline-flex items-center gap-2 text-sm font-medium text-slate-600 transition-colors hover:text-[#087F78] dark:text-muted-foreground"
        >
          <ArrowLeft className="size-4" />
          Back to Little Steps Public Site
        </Link>

        <Badge className="gap-1.5 rounded-full bg-[#EAF8F5] px-3 py-1 text-xs font-semibold text-[#087F78] dark:bg-teal-950/70 dark:text-teal-300">
          <Building2 className="size-3.5" />
          Approved Childcare Providers
        </Badge>
      </div>

      <div className="mx-auto my-8 flex w-full max-w-5xl flex-col items-center gap-8 lg:flex-row lg:items-stretch lg:gap-10">
        <div className="flex flex-1 flex-col justify-between rounded-3xl bg-[#087F78] p-8 text-white shadow-xl sm:p-10">
          <div className="flex flex-col gap-6">
            <div className="inline-flex w-fit items-center gap-2 rounded-full bg-white/15 px-3.5 py-1.5 text-xs font-semibold tracking-wide text-white uppercase">
              <Lock className="size-3.5 text-[#F2A65A]" />
              Verified Provider Operations
            </div>

            <h1 className="text-3xl leading-tight font-extrabold tracking-tight sm:text-4xl">
              Little Steps
              <span className="mt-1 block text-[#F2A65A]">Provider Portal</span>
            </h1>

            <p className="text-sm leading-relaxed text-white/85 sm:text-base">
              Manage your approved daycare centres, verified caregivers, 24×7
              availability schedules, bookings, and guardian-verified daily
              attendance from a secure organization-scoped workspace.
            </p>
          </div>

          <div className="mt-8 space-y-3 rounded-2xl bg-white/10 p-5 text-xs text-white/90">
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-[#F2A65A]" />
              <span>
                Strict tenant isolation — only your organization&apos;s centres,
                staff, and bookings are accessible.
              </span>
            </div>
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-[#F2A65A]" />
              <span>
                Passwordless 6-digit email OTP verification with HttpOnly
                sessions and CSRF protection.
              </span>
            </div>
            <div className="flex items-start gap-2.5">
              <ShieldCheck className="mt-0.5 size-4 shrink-0 text-[#F2A65A]" />
              <span>
                Child safeguarding rules are enforced at every booking, shift,
                and pickup verification step.
              </span>
            </div>
          </div>
        </div>

        <Card className="w-full max-w-md flex-1 rounded-3xl border-[#d7ece8] shadow-lg">
          <CardHeader className="space-y-2 pb-4">
            <CardTitle className="text-2xl font-bold text-slate-900 dark:text-foreground">
              Provider Sign In
            </CardTitle>
            <CardDescription>
              Enter the email address registered for your approved Little Steps
              childcare provider account to receive a one-time sign-in code.
            </CardDescription>
          </CardHeader>

          <CardContent className="space-y-4">
            {expiredNotice && (
              <Alert variant="destructive">
                <AlertCircle className="size-4" />
                <AlertTitle>Session Expired</AlertTitle>
                <AlertDescription>
                  Your provider session expired. Please request a fresh
                  verification code to sign back in.
                </AlertDescription>
              </Alert>
            )}

            {errorMessage && (
              <Alert variant="destructive">
                <AlertCircle className="size-4" />
                <AlertTitle>Sign-In Blocked</AlertTitle>
                <AlertDescription>{errorMessage}</AlertDescription>
              </Alert>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="provider-email">Registered Provider Email</Label>
                <div className="relative">
                  <Mail className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-slate-400" />
                  <Input
                    id="provider-email"
                    type="email"
                    autoComplete="email"
                    required
                    placeholder="yourname@gmail.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="pl-10"
                    disabled={submitting}
                  />
                </div>
              </div>

              <Button
                type="submit"
                disabled={submitting}
                className="w-full bg-[#087F78] text-white hover:bg-[#066963]"
              >
                {submitting ? "Sending Code..." : "Send Verification Code"}
                <ArrowRight className="ml-2 size-4" />
              </Button>
            </form>
          </CardContent>

          <CardFooter className="flex flex-col items-start gap-2.5 border-t pt-4 text-xs text-slate-500">
            <p className="text-slate-700 dark:text-foreground">
              New childcare provider?{" "}
              <Link
                href="/provider/register"
                className="font-semibold text-[#087F78] hover:underline"
              >
                Register your organization →
              </Link>
            </p>
            <p>
              Only approved provider organizations can access the Provider
              Portal. Accounts awaiting verification cannot sign in until
              approved by Little Steps Safety Operations.
            </p>
          </CardFooter>
        </Card>
      </div>

      <p className="text-center text-xs text-slate-500">
        Little Steps · Trusted 24×7 Childcare Operations Platform
      </p>
    </div>
  );
}

export default function ProviderLoginPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-[#F6FBF9] text-sm text-[#087F78]">
          Loading Provider Portal sign-in...
        </div>
      }
    >
      <ProviderLoginForm />
    </Suspense>
  );
}
