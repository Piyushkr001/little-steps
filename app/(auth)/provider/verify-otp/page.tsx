"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  KeyRound,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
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

function ProviderVerifyOtpContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const emailFromQuery = searchParams.get("email")?.trim() ?? "";

  const [email] = useState(() => {
    if (emailFromQuery) return emailFromQuery;
    if (typeof window !== "undefined") {
      return sessionStorage.getItem("ls_pending_provider_email") ?? "";
    }
    return "";
  });
  const [otp, setOtp] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [cooldown, setCooldown] = useState(60);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setInterval(() => {
      setCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldown]);

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setInfoMessage(null);

    if (!email) {
      setErrorMessage("Missing email address. Please start sign-in again.");
      return;
    }

    const cleanOtp = otp.replace(/\D/g, "").slice(0, 6);
    if (cleanOtp.length !== 6) {
      setErrorMessage("Please enter the 6-digit verification code.");
      return;
    }

    setSubmitting(true);
    try {
      await providerAuthApi.verifyOtp(email, cleanOtp);
      if (typeof window !== "undefined") {
        sessionStorage.removeItem("ls_pending_provider_email");
      }
      router.replace("/provider/dashboard");
    } catch (err) {
      setErrorMessage(extractProviderApiError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleResend = async () => {
    if (!email || resending || cooldown > 0) return;
    setResending(true);
    setErrorMessage(null);
    setInfoMessage(null);
    try {
      const res = await providerAuthApi.resendOtp(email);
      setCooldown(res.data.resendCooldownSeconds || 60);
      setInfoMessage(
        "A fresh 6-digit verification code has been sent. Previous codes are now invalid."
      );
    } catch (err) {
      setErrorMessage(extractProviderApiError(err));
    } finally {
      setResending(false);
    }
  };

  return (
    <div className="flex min-h-screen w-full items-center justify-center bg-[#F6FBF9] px-4 py-10 dark:bg-background">
      <Card className="w-full max-w-md rounded-3xl border-[#d7ece8] shadow-xl">
        <CardHeader className="space-y-2">
          <div className="inline-flex w-fit items-center gap-1.5 rounded-full bg-[#EAF8F5] px-3 py-1 text-xs font-semibold text-[#087F78]">
            <ShieldCheck className="size-3.5" />
            Provider OTP Verification
          </div>
          <CardTitle className="text-2xl font-bold">
            Enter Verification Code
          </CardTitle>
          <CardDescription>
            {email
              ? `Enter the 6-digit single-use code sent to ${email}.`
              : "Enter the 6-digit verification code sent to your registered provider email."}
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-4">
          {errorMessage && (
            <Alert variant="destructive">
              <AlertCircle className="size-4" />
              <AlertTitle>Verification Failed</AlertTitle>
              <AlertDescription>{errorMessage}</AlertDescription>
            </Alert>
          )}

          {infoMessage && (
            <Alert className="border-teal-200 bg-[#EAF8F5] text-[#087F78]">
              <CheckCircle2 className="size-4" />
              <AlertTitle>Code Resent</AlertTitle>
              <AlertDescription>{infoMessage}</AlertDescription>
            </Alert>
          )}

          <form onSubmit={handleVerify} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="provider-otp">6-Digit Code</Label>
              <div className="relative">
                <KeyRound className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-slate-400" />
                <Input
                  id="provider-otp"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  placeholder="000000"
                  value={otp}
                  onChange={(e) =>
                    setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))
                  }
                  className="pl-10 text-center font-mono text-lg tracking-[0.4em]"
                  disabled={submitting}
                  required
                />
              </div>
            </div>

            <Button
              type="submit"
              disabled={submitting || otp.length !== 6}
              className="w-full bg-[#087F78] text-white hover:bg-[#066963]"
            >
              {submitting ? "Verifying..." : "Verify & Open Provider Portal"}
            </Button>
          </form>

          <div className="flex items-center justify-between pt-2 text-xs">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={resending || cooldown > 0 || !email}
              onClick={handleResend}
              className="gap-1.5 text-[#087F78]"
            >
              <RefreshCw
                className={`size-3.5 ${resending ? "animate-spin" : ""}`}
              />
              {cooldown > 0 ? `Resend in ${cooldown}s` : "Resend Code"}
            </Button>

            <Link
              href="/provider/login"
              className="inline-flex items-center gap-1 text-slate-600 hover:text-[#087F78]"
            >
              <ArrowLeft className="size-3.5" />
              Use another email
            </Link>
          </div>
        </CardContent>

        <CardFooter className="border-t pt-4 text-xs text-slate-500">
          Codes expire after 5 minutes and lock after 5 failed attempts.
        </CardFooter>
      </Card>
    </div>
  );
}

export default function ProviderVerifyOtpPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-[#F6FBF9] text-sm text-[#087F78]">
          Loading verification...
        </div>
      }
    >
      <ProviderVerifyOtpContent />
    </Suspense>
  );
}
