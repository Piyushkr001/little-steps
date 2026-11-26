"use client";

import { useState } from "react";
import { AlertTriangle, CheckCircle2, KeyRound, Plus, ShieldCheck, XCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  type AdminAuthorizedPickupItem,
  pickupAuthorizations as pickupApi,
} from "@/lib/api/admin-api";
import { extractApiErrorMessage } from "@/lib/api/axios-client";
import { StatusPill } from "../../_components/StatusBadges";

interface PickupAuthorizationSectionProps {
  childId: string;
  centerId?: string | null;
  parentName?: string | null;
  items: AdminAuthorizedPickupItem[];
  onUpdated: () => Promise<void>;
}

export function PickupAuthorizationSection({
  childId,
  centerId,
  parentName,
  items,
  onUpdated,
}: PickupAuthorizationSectionProps) {
  const [adding, setAdding] = useState(false);
  const [pickupPersonName, setPickupPersonName] = useState("");
  const [relationship, setRelationship] = useState("Grandparent");
  const [contactPhone, setContactPhone] = useState("");
  const [guardianPin, setGuardianPin] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [challengeCode, setChallengeCode] = useState("");
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeReason, setRevokeReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const created = await pickupApi.createForChild(childId, {
        centerId: centerId ?? null,
        pickupPersonName,
        relationship,
        contactPhone: contactPhone || null,
        verificationMethod: guardianPin ? "GUARDIAN_PIN" : "GOVERNMENT_ID",
        guardianPin: guardianPin || null,
        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
      });
      setAdding(false);
      setPickupPersonName("");
      setContactPhone("");
      setGuardianPin("");
      setExpiresAt("");
      setFeedback(
        created.guardianConfirmationRequired
          ? "Pickup contact created in PENDING_GUARDIAN state. Registered parent must confirm the 6-digit verification code before delegate can collect child."
          : "Pickup contact registered."
      );
      await onUpdated();
    } catch (err) {
      setError(extractApiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmGuardian = async (pickupId: string) => {
    if (busy || challengeCode.trim().length !== 6) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await pickupApi.confirmGuardian(pickupId, {
        guardianVerificationCode: challengeCode.trim(),
      });
      setConfirmingId(null);
      setChallengeCode("");
      setFeedback("Guardian verification code confirmed; delegate is now ACTIVE.");
      await onUpdated();
    } catch (err) {
      setError(extractApiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (pickupId: string) => {
    if (busy || revokeReason.trim().length < 5) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await pickupApi.revoke(pickupId, { reason: revokeReason.trim() });
      setRevokingId(null);
      setRevokeReason("");
      setFeedback("Authorized pickup contact revoked immediately.");
      await onUpdated();
    } catch (err) {
      setError(extractApiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-slate-200/80 p-3 dark:border-slate-800 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <ShieldCheck className="h-4 w-4 text-[#087F78]" />
          <p className="font-bold text-slate-800 dark:text-slate-200">
            Authorized Child Pickup Registry ({items.length})
          </p>
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => {
            setAdding((v) => !v);
            setError(null);
          }}
        >
          <Plus className="mr-1 h-3 w-3" />
          {adding ? "Close" : "Register Delegate"}
        </Button>
      </div>

      <p className="text-[11px] text-slate-500">
        Primary Registered Parent:{" "}
        <span className="font-semibold text-slate-700 dark:text-slate-300">
          {parentName ?? "Registered Parent"}
        </span>{" "}
        (eligible with Government Photo ID). Third-party delegates require
        parent verification before becoming ACTIVE.
      </p>

      {feedback && (
        <div className="rounded-lg border border-[#BCE6DF] bg-[#EAF8F5] px-2.5 py-1.5 text-[11px] text-[#087F78] dark:border-teal-800 dark:bg-teal-950/40 dark:text-teal-200">
          {feedback}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
          {error}
        </div>
      )}

      {adding && (
        <form
          onSubmit={handleCreate}
          className="grid grid-cols-1 gap-2 rounded-lg border border-slate-200 bg-slate-50/70 p-3 sm:grid-cols-3 dark:border-slate-800 dark:bg-slate-900/50"
        >
          <div className="space-y-1">
            <Label className="text-[11px]">Full Name</Label>
            <Input
              required
              minLength={2}
              value={pickupPersonName}
              onChange={(e) => setPickupPersonName(e.target.value)}
              placeholder="Delegate full legal name"
            />
          </div>
          <div className="space-y-1">
            <Label className="text-[11px]">Relationship</Label>
            <Input
              required
              minLength={2}
              value={relationship}
              onChange={(e) => setRelationship(e.target.value)}
              placeholder="Grandparent / Aunt / Uncle"
            />
          </div>
          <div className="space-y-1">
            <Label className="text-[11px]">Phone</Label>
            <Input
              required
              minLength={7}
              value={contactPhone}
              onChange={(e) => setContactPhone(e.target.value)}
              placeholder="+1 555 010 2020"
            />
          </div>
          <div className="space-y-1">
            <Label className="text-[11px]">Guardian PIN (4-8 digits, opt)</Label>
            <Input
              type="password"
              maxLength={8}
              value={guardianPin}
              onChange={(e) => setGuardianPin(e.target.value)}
              placeholder="Optional PIN"
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label className="text-[11px]">Expires At (Optional)</Label>
            <Input
              type="datetime-local"
              value={expiresAt}
              onChange={(e) => setExpiresAt(e.target.value)}
            />
          </div>
          <div className="sm:col-span-3 flex justify-end gap-2 pt-1">
            <Button
              type="submit"
              size="xs"
              disabled={busy}
              className="bg-[#087F78] text-white hover:bg-[#06655F]"
            >
              {busy ? "Saving..." : "Send Guardian Verification Challenge"}
            </Button>
          </div>
        </form>
      )}

      {items.length > 0 && (
        <div className="space-y-1.5">
          {items.map((p) => (
            <div
              key={p.id}
              className="rounded-lg border border-slate-200/70 p-2.5 dark:border-slate-800"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex flex-wrap items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-100">
                    <span>{p.pickupPersonName}</span>
                    <span className="text-slate-400">({p.relationship})</span>
                    <StatusPill status={p.effectiveStatus} />
                    {p.hasGuardianPin && (
                      <Badge variant="outline" className="text-[10px]">
                        <KeyRound className="mr-1 h-2.5 w-2.5" />
                        PIN Set
                      </Badge>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-500">
                    Phone: {p.maskedContactPhone ?? "On file"} ·{" "}
                    {p.verificationMethod}
                    {p.expiresAt
                      ? ` · Expires ${new Date(p.expiresAt).toLocaleString()}`
                      : ""}
                  </p>
                  {p.effectiveStatus !== "ACTIVE" && (
                    <p className="mt-0.5 flex items-center gap-1 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                      <AlertTriangle className="h-3 w-3" />
                      {p.effectiveStatus === "PENDING_GUARDIAN"
                        ? "Awaiting parent 6-digit challenge confirmation before child release."
                        : p.effectiveStatus === "REVOKED"
                          ? `Revoked${p.revokedReason ? `: ${p.revokedReason}` : ""}`
                          : "Pickup authorization window has expired."}
                    </p>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  {p.effectiveStatus === "PENDING_GUARDIAN" && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        setConfirmingId(confirmingId === p.id ? null : p.id);
                        setChallengeCode("");
                      }}
                    >
                      <CheckCircle2 className="mr-1 h-3 w-3 text-[#087F78]" />
                      Verify Guardian OTP
                    </Button>
                  )}
                  {p.effectiveStatus !== "REVOKED" && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="text-rose-600 hover:text-rose-700"
                      onClick={() => {
                        setRevokingId(revokingId === p.id ? null : p.id);
                        setRevokeReason("");
                      }}
                    >
                      <XCircle className="mr-1 h-3 w-3" />
                      Revoke
                    </Button>
                  )}
                </div>
              </div>

              {confirmingId === p.id && (
                <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-2 dark:border-slate-800">
                  <Input
                    maxLength={6}
                    value={challengeCode}
                    onChange={(e) => setChallengeCode(e.target.value)}
                    placeholder="6-digit parent challenge code"
                    className="h-8 w-48 text-xs"
                  />
                  <Button
                    type="button"
                    size="xs"
                    disabled={busy || challengeCode.trim().length !== 6}
                    className="bg-[#087F78] text-white hover:bg-[#06655F]"
                    onClick={() => void handleConfirmGuardian(p.id)}
                  >
                    Activate Delegate
                  </Button>
                </div>
              )}

              {revokingId === p.id && (
                <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-2 dark:border-slate-800">
                  <Input
                    value={revokeReason}
                    onChange={(e) => setRevokeReason(e.target.value)}
                    placeholder="Revocation reason (min 5 chars)"
                    className="h-8 flex-1 text-xs"
                  />
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive"
                    disabled={busy || revokeReason.trim().length < 5}
                    onClick={() => void handleRevoke(p.id)}
                  >
                    Confirm Revocation
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
