"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Lock,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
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

interface GuardianChallengeContext {
  pickupId: string;
  childDisplayInitial: string;
  centerName: string;
  pickupPersonName: string;
  relationship: string;
  effectiveStatus: string;
  challengeVersion: number;
  isCurrentChallenge: boolean;
  isChallengeExpired: boolean;
  isChallengeLocked: boolean;
  attemptsRemaining: number;
  challengeExpiresAt: string | null;
  canResend: boolean;
}

function GuardianConfirmPickupContent() {
  const searchParams = useSearchParams();
  const token = searchParams.get("token")?.trim() ?? "";

  const [context, setContext] = useState<GuardianChallengeContext | null>(null);
  const [loading, setLoading] = useState(() => Boolean(token));
  const [otpCode, setOtpCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(() =>
    token ? null : "Guardian verification link token is missing or invalid."
  );

  const fetchChallengeContext = useCallback(async (challengeToken: string) => {
    const res = await fetch(
      `/api/v1/guardian/pickup-confirm?token=${encodeURIComponent(challengeToken)}`,
      { cache: "no-store" }
    );
    const json = (await res.json()) as {
      success: boolean;
      data?: GuardianChallengeContext;
      error?: { message?: string };
    };
    return { ok: res.ok && json.success && Boolean(json.data), json };
  }, []);

  const loadContext = useCallback(async () => {
    if (!token) {
      setError("Guardian verification link token is missing or invalid.");
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const { ok, json } = await fetchChallengeContext(token);
      if (!ok || !json.data) {
        setError(
          json.error?.message ||
            "This guardian verification link is invalid or expired."
        );
        setContext(null);
      } else {
        setContext(json.data);
        if (json.data.effectiveStatus === "ACTIVE") {
          setConfirmed(true);
        }
      }
    } catch {
      setError("Unable to verify this guardian confirmation link right now.");
    } finally {
      setLoading(false);
    }
  }, [fetchChallengeContext, token]);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    fetchChallengeContext(token)
      .then(({ ok, json }) => {
        if (cancelled) return;
        if (!ok || !json.data) {
          setError(
            json.error?.message ||
              "This guardian verification link is invalid or expired."
          );
          setContext(null);
        } else {
          setError(null);
          setContext(json.data);
          if (json.data.effectiveStatus === "ACTIVE") {
            setConfirmed(true);
          }
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError("Unable to verify this guardian confirmation link right now.");
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [fetchChallengeContext, token]);

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || submitting || otpCode.trim().length !== 6) return;
    setSubmitting(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await fetch("/api/v1/guardian/pickup-confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, otpCode: otpCode.trim() }),
      });
      const json = (await res.json()) as {
        success: boolean;
        message?: string;
        error?: { message?: string };
      };
      if (!res.ok || !json.success) {
        setError(
          json.error?.message || "Verification failed. Please check the 6-digit code."
        );
        await loadContext();
      } else {
        setConfirmed(true);
        setFeedback(
          json.message || "Authorized pickup delegate confirmed successfully."
        );
        setOtpCode("");
        await loadContext();
      }
    } catch {
      setError("Network error while confirming pickup authorization.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleResend = async () => {
    if (!token || resending) return;
    setResending(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await fetch("/api/v1/guardian/pickup-confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resend", token }),
      });
      const json = (await res.json()) as {
        success: boolean;
        message?: string;
        data?: { otpDispatched?: boolean };
        error?: { message?: string };
      };
      if (!res.ok || !json.success) {
        setError(json.error?.message || "Unable to send a fresh code right now.");
      } else if (json.data?.otpDispatched) {
        setFeedback(
          "A new 6-digit verification code and confirmation link have been sent to your verified email. Older codes are now invalid."
        );
      } else {
        setError(
          json.message ||
            "Could not deliver the new verification email right now. Please try again later."
        );
      }
      await loadContext();
    } catch {
      setError("Network error while requesting a fresh verification code.");
    } finally {
      setResending(false);
    }
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-[#EAF8F5] px-4 py-10">
      <Card className="w-full max-w-lg border-[#BCE6DF] shadow-md">
        <CardHeader className="space-y-2 border-b border-slate-100 bg-linear-to-r from-[#087F78] to-[#0B948C] text-white rounded-t-xl">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-teal-100">
            <ShieldCheck className="h-4 w-4" />
            Little Steps · Child Safeguarding
          </div>
          <CardTitle className="text-xl font-extrabold">
            Guardian Pickup Authorization
          </CardTitle>
          <CardDescription className="text-teal-50">
            Verify the exact pickup delegate details below and enter the 6-digit
            code sent to your verified guardian email.
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-4 p-6 text-sm">
          {loading ? (
            <p className="py-8 text-center text-slate-500">
              Checking your signed verification link...
            </p>
          ) : error && !context ? (
            <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-rose-700">
              <p className="font-semibold">Verification Link Unavailable</p>
              <p className="mt-1 text-xs">{error}</p>
            </div>
          ) : context ? (
            <>
              <div className="space-y-1.5 rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs">
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Child Profile</span>
                  <span className="font-bold text-slate-900">
                    Child {context.childDisplayInitial}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Proposed Pickup Person</span>
                  <span className="font-bold text-slate-900">
                    {context.pickupPersonName} ({context.relationship})
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Centre Scope</span>
                  <span className="font-semibold text-slate-800">
                    {context.centerName}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Status</span>
                  <span className="font-bold text-[#087F78]">
                    {context.effectiveStatus}
                  </span>
                </div>
                {context.challengeExpiresAt &&
                  context.effectiveStatus === "PENDING_GUARDIAN" && (
                    <div className="flex justify-between gap-2">
                      <span className="flex items-center gap-1 text-slate-500">
                        <Clock className="h-3.5 w-3.5" /> Code Expires
                      </span>
                      <span className="font-medium text-slate-700">
                        {new Date(context.challengeExpiresAt).toLocaleString()}
                      </span>
                    </div>
                  )}
              </div>

              {feedback && (
                <div className="rounded-xl border border-[#BCE6DF] bg-[#EAF8F5] p-3 text-xs font-medium text-[#087F78]">
                  {feedback}
                </div>
              )}

              {error && (
                <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-medium text-rose-700">
                  {error}
                </div>
              )}

              {confirmed || context.effectiveStatus === "ACTIVE" ? (
                <div className="flex items-start gap-3 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-emerald-800">
                  <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" />
                  <div>
                    <p className="font-bold">Pickup Delegate Confirmed</p>
                    <p className="mt-1 text-xs">
                      {context.pickupPersonName} ({context.relationship}) is
                      currently ACTIVE for child {context.childDisplayInitial}.
                      You may close this tab safely.
                    </p>
                  </div>
                </div>
              ) : context.effectiveStatus === "REVOKED" ? (
                <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-xs text-rose-700">
                  This pickup authorization has been revoked and can no longer be
                  activated.
                </div>
              ) : !context.isCurrentChallenge ||
                context.isChallengeExpired ||
                context.isChallengeLocked ? (
                <div className="space-y-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-900">
                  <div className="flex items-start gap-2">
                    <Lock className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
                    <div>
                      <p className="font-bold">
                        {context.isChallengeLocked
                          ? "Verification Code Locked"
                          : !context.isCurrentChallenge
                            ? "Newer Verification Code Issued"
                            : "Verification Code Expired"}
                      </p>
                      <p className="mt-1">
                        {context.isChallengeLocked
                          ? "Maximum failed verification attempts were reached. Request a fresh verification code below."
                          : !context.isCurrentChallenge
                            ? "A newer verification email has superseded this link. Open the latest email sent to you or request a new code."
                            : "This 15-minute verification code has expired. Request a fresh verification code below."}
                      </p>
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    disabled={resending || !context.canResend}
                    onClick={() => void handleResend()}
                    className="w-full bg-[#087F78] text-white hover:bg-[#06655F]"
                  >
                    <RefreshCw
                      className={`mr-1.5 h-3.5 w-3.5 ${resending ? "animate-spin" : ""}`}
                    />
                    {resending
                      ? "Sending New Verification Code..."
                      : context.canResend
                        ? "Send New Verification Code to My Email"
                        : "Please Wait Before Resending (60s Cooldown)"}
                  </Button>
                </div>
              ) : (
                <form onSubmit={handleConfirm} className="space-y-4">
                  <div className="space-y-1.5">
                    <Label htmlFor="guardian-otp" className="text-xs font-bold">
                      6-Digit Guardian Verification Code
                    </Label>
                    <Input
                      id="guardian-otp"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      maxLength={6}
                      required
                      value={otpCode}
                      onChange={(e) =>
                        setOtpCode(e.target.value.replace(/\D/g, "").slice(0, 6))
                      }
                      placeholder="Enter 6-digit code from email"
                      className="text-center font-mono text-lg tracking-[0.4em]"
                    />
                    <p className="text-[11px] text-slate-500">
                      Remaining attempts: {context.attemptsRemaining}
                    </p>
                  </div>

                  <Button
                    type="submit"
                    disabled={submitting || otpCode.trim().length !== 6}
                    className="w-full bg-[#087F78] text-white hover:bg-[#06655F]"
                  >
                    {submitting
                      ? "Confirming..."
                      : "Confirm Authorized Pickup Delegate"}
                  </Button>

                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={resending || !context.canResend}
                    onClick={() => void handleResend()}
                    className="w-full text-xs"
                  >
                    <RefreshCw
                      className={`mr-1.5 h-3.5 w-3.5 ${resending ? "animate-spin" : ""}`}
                    />
                    {context.canResend
                      ? "Request a New Verification Code"
                      : "Resend Available After 60s Cooldown"}
                  </Button>
                </form>
              )}

              <div className="flex items-start gap-2 rounded-xl border border-[#F2A65A]/50 bg-[#FFF7ED] p-3 text-[11px] text-amber-900">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#F2A65A]" />
                <p>
                  <strong>Did not expect this request?</strong> Never share your
                  verification code with anyone, including centre staff. Close
                  this page and contact your childcare centre immediately.
                </p>
              </div>
            </>
          ) : null}
        </CardContent>
      </Card>
    </main>
  );
}

export default function GuardianConfirmPickupPage() {
  return (
    <Suspense
      fallback={
        <main className="flex min-h-screen items-center justify-center bg-[#EAF8F5] px-4 py-10">
          <p className="text-sm text-slate-600">Loading guardian verification...</p>
        </main>
      }
    >
      <GuardianConfirmPickupContent />
    </Suspense>
  );
}
