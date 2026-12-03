"use client";

import { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  ShieldAlert,
  UserCheck,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
import { Textarea } from "@/components/ui/textarea";
import type { AuthenticatedAdmin } from "@/lib/admin/types";
import {
  type AdminEmergencyPickupRequest,
  emergencyPickups as emergencyApi,
} from "@/lib/api/admin-api";
import { extractApiErrorMessage } from "@/lib/api/axios-client";
import { StatusPill } from "../../_components/StatusBadges";

interface EmergencyPickupApprovalSectionProps {
  bookingId: string;
  bookingReference: string;
  bookingStatus: string;
  centerId?: string;
  childId?: string;
  currentAdmin: AuthenticatedAdmin | null;
  requests: AdminEmergencyPickupRequest[];
  onUpdated: () => Promise<void>;
  onSelectApprovedForCheckout: (request: AdminEmergencyPickupRequest) => void;
}

export function EmergencyPickupApprovalSection({
  bookingId,
  bookingReference,
  bookingStatus,
  centerId,
  childId,
  currentAdmin,
  requests,
  onUpdated,
  onSelectApprovedForCheckout,
}: EmergencyPickupApprovalSectionProps) {
  const [creating, setCreating] = useState(false);
  const [pickupPersonName, setPickupPersonName] = useState("");
  const [pickupPersonRelationship, setPickupPersonRelationship] = useState("");
  const [identityDocumentVerified, setIdentityDocumentVerified] = useState(false);
  const [identityVerificationNotes, setIdentityVerificationNotes] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Second-approver review dialog state
  const [reviewTarget, setReviewTarget] =
    useState<AdminEmergencyPickupRequest | null>(null);
  const [reviewDecision, setReviewDecision] = useState<"APPROVED" | "REJECTED">(
    "APPROVED"
  );
  const [reviewNotes, setReviewNotes] = useState("");
  const [stepUpOtp, setStepUpOtp] = useState("");

  const canCreateRequest =
    bookingStatus === "CHECKED_IN" &&
    Boolean(currentAdmin?.permissions.includes("attendance:override_pickup"));

  const canSecondApprove = Boolean(
    currentAdmin?.permissions.includes("attendance:approve_emergency_pickup")
  );

  const handleCreateRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !identityDocumentVerified) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await emergencyApi.createForBooking(bookingId, {
        centerId,
        childId,
        pickupPersonName: pickupPersonName.trim(),
        pickupPersonRelationship: pickupPersonRelationship.trim(),
        verificationMethod: "GOVERNMENT_ID",
        identityDocumentVerified: true,
        identityVerificationNotes: identityVerificationNotes.trim(),
        reason: reason.trim(),
      });
      setCreating(false);
      setPickupPersonName("");
      setPickupPersonRelationship("");
      setIdentityDocumentVerified(false);
      setIdentityVerificationNotes("");
      setReason("");
      setFeedback(
        "Emergency pickup request submitted (PENDING_SECOND_APPROVAL). A different administrator with second-person approval permission must review and approve before child release."
      );
      await onUpdated();
    } catch (err) {
      setError(extractApiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmReview = async () => {
    if (!reviewTarget || busy || reviewNotes.trim().length < 5) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await emergencyApi.review(reviewTarget.id, {
        decision: reviewDecision,
        reviewNotes: reviewNotes.trim(),
        stepUpOtp: stepUpOtp.trim() ? stepUpOtp.trim() : undefined,
      });
      setReviewTarget(null);
      setReviewNotes("");
      setStepUpOtp("");
      setFeedback(
        reviewDecision === "APPROVED"
          ? "Independent second-administrator approval recorded. The requester may now execute the single-use emergency checkout."
          : "Emergency pickup request rejected and logged."
      );
      await onUpdated();
    } catch (err) {
      setError(extractApiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-amber-200/80 bg-amber-50/30 p-3 dark:border-amber-900/60 dark:bg-amber-950/10 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <ShieldAlert className="h-4 w-4 text-[#F2A65A]" />
          <p className="font-bold text-slate-800 dark:text-slate-200">
            Two-Person Emergency Pickup Approvals ({requests.length})
          </p>
        </div>
        {canCreateRequest && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            className="border-amber-300 text-amber-800 hover:bg-amber-100/70 dark:border-amber-800 dark:text-amber-200"
            onClick={() => {
              setCreating((v) => !v);
              setError(null);
            }}
          >
            {creating ? "Close Request Form" : "Request Emergency Release"}
          </Button>
        )}
      </div>

      <p className="text-[11px] text-slate-600 dark:text-slate-400">
        Emergency child release requires two distinct authenticated
        administrators: (1) Requester creates a time-limited request after
        physical ID inspection, (2) Independent Second Approver reviews and
        approves via their own session, (3) Requester consumes the single-use
        approval during checkout.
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

      {/* Stage A — Requester Creation Form */}
      {creating && (
        <form
          onSubmit={handleCreateRequest}
          className="grid grid-cols-1 gap-2 rounded-lg border border-amber-200 bg-white p-3 sm:grid-cols-2 dark:border-amber-900 dark:bg-slate-900"
        >
          <div className="space-y-1">
            <Label className="text-[11px]">Proposed Pickup Full Name</Label>
            <Input
              required
              minLength={2}
              value={pickupPersonName}
              onChange={(e) => setPickupPersonName(e.target.value)}
              placeholder="Exact legal name from ID"
            />
          </div>
          <div className="space-y-1">
            <Label className="text-[11px]">Relationship to Child</Label>
            <Input
              required
              minLength={2}
              value={pickupPersonRelationship}
              onChange={(e) => setPickupPersonRelationship(e.target.value)}
              placeholder="Maternal Aunt / Emergency Delegate"
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label className="text-[11px]">
              Minimal Physical ID Verification Notes (no raw ID numbers/scans)
            </Label>
            <Input
              required
              minLength={5}
              value={identityVerificationNotes}
              onChange={(e) => setIdentityVerificationNotes(e.target.value)}
              placeholder="e.g. Verified state driver license in person; photo matches presenter"
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label className="text-[11px]">
              Emergency Justification (min 15 chars)
            </Label>
            <Textarea
              required
              minLength={15}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Document exact emergency circumstance and guardian contact efforts..."
            />
          </div>
          <label className="flex items-center gap-2 text-xs font-medium sm:col-span-2">
            <input
              type="checkbox"
              required
              checked={identityDocumentVerified}
              onChange={(e) => setIdentityDocumentVerified(e.target.checked)}
            />
            I attest that I physically inspected an original government photo ID
            for this person.
          </label>
          <div className="sm:col-span-2 flex justify-end gap-2">
            <Button
              type="submit"
              size="xs"
              disabled={busy || !identityDocumentVerified}
              className="bg-[#087F78] text-white hover:bg-[#06655F]"
            >
              {busy ? "Submitting..." : "Submit for Second-Admin Approval"}
            </Button>
          </div>
        </form>
      )}

      {/* Stage B & C — Request History, Independent Review, and Approved Execution */}
      {requests.length === 0 ? (
        <p className="text-[11px] text-slate-500">
          No emergency pickup requests recorded for {bookingReference}.
        </p>
      ) : (
        <div className="space-y-2">
          {requests.map((req) => {
            const isRequester = currentAdmin?.id === req.requestingAdminId;
            const canReviewThis =
              req.effectiveStatus === "PENDING_SECOND_APPROVAL" &&
              canSecondApprove &&
              !isRequester;

            return (
              <div
                key={req.id}
                className="rounded-lg border border-slate-200 bg-white p-2.5 dark:border-slate-800 dark:bg-slate-900/60 space-y-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-100">
                    <span>{req.pickupPersonName}</span>
                    <span className="text-slate-400">
                      ({req.pickupPersonRelationship})
                    </span>
                    <StatusPill status={req.effectiveStatus} />
                    {req.secondAdminStepUpVerified && (
                      <Badge variant="outline" className="text-[10px]">
                        OTP Step-Up Verified
                      </Badge>
                    )}
                  </div>
                  <span className="flex items-center gap-1 text-[10px] text-slate-500">
                    <Clock className="h-3 w-3" />
                    Expires {new Date(req.expiresAt).toLocaleString()}
                  </span>
                </div>

                <p className="text-[11px] text-slate-600 dark:text-slate-400">
                  <strong>Reason:</strong> {req.reason}
                </p>
                <p className="text-[11px] text-slate-600 dark:text-slate-400">
                  <strong>ID Evidence:</strong> {req.identityVerificationNotes}
                </p>
                <p className="text-[10px] text-slate-500">
                  Requested by:{" "}
                  <span className="font-semibold">
                    {req.requestingAdminName ?? req.requestingAdminEmail ?? req.requestingAdminId}
                  </span>
                  {req.secondAdminId
                    ? ` · Reviewed by: ${req.secondAdminName ?? req.secondAdminEmail ?? req.secondAdminId} (${req.reviewDecision})`
                    : ""}
                  {req.consumedAt
                    ? ` · Consumed ${new Date(req.consumedAt).toLocaleString()}`
                    : ""}
                </p>
                {req.reviewNotes && (
                  <p className="text-[11px] text-slate-700 dark:text-slate-300">
                    <strong>Second Approver Notes:</strong> {req.reviewNotes}
                  </p>
                )}

                <div className="flex flex-wrap items-center justify-end gap-1.5 pt-1">
                  {req.effectiveStatus === "PENDING_SECOND_APPROVAL" &&
                    isRequester && (
                      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                        <AlertTriangle className="h-3 w-3" />
                        Self-approval forbidden — awaiting an independent second
                        administrator
                      </span>
                    )}

                  {canReviewThis && (
                    <>
                      <Button
                        type="button"
                        size="xs"
                        className="bg-[#087F78] text-white hover:bg-[#06655F]"
                        onClick={() => {
                          setReviewTarget(req);
                          setReviewDecision("APPROVED");
                          setReviewNotes("");
                          setStepUpOtp("");
                        }}
                      >
                        <UserCheck className="mr-1 h-3 w-3" />
                        Approve as 2nd Admin
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="destructive"
                        onClick={() => {
                          setReviewTarget(req);
                          setReviewDecision("REJECTED");
                          setReviewNotes("");
                          setStepUpOtp("");
                        }}
                      >
                        <XCircle className="mr-1 h-3 w-3" />
                        Reject
                      </Button>
                    </>
                  )}

                  {req.effectiveStatus === "APPROVED" &&
                    bookingStatus === "CHECKED_IN" &&
                    canCreateRequest && (
                      <Button
                        type="button"
                        size="xs"
                        className="bg-[#087F78] text-white hover:bg-[#06655F]"
                        onClick={() => onSelectApprovedForCheckout(req)}
                      >
                        <CheckCircle2 className="mr-1 h-3 w-3" />
                        Execute Approved Release
                      </Button>
                    )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Explicit Confirmation Dialog for High-Risk Second-Admin Review */}
      <Dialog
        open={Boolean(reviewTarget)}
        onOpenChange={(open) => {
          if (!open) setReviewTarget(null);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <ShieldAlert className="h-5 w-5 text-[#F2A65A]" />
              {reviewDecision === "APPROVED"
                ? "Confirm Independent Emergency Pickup Approval"
                : "Confirm Emergency Pickup Rejection"}
            </DialogTitle>
            <DialogDescription>
              Verify every child, booking, and identity detail before submitting
              your independent second-administrator decision. This decision is
              permanently audited.
            </DialogDescription>
          </DialogHeader>

          {reviewTarget && (
            <div className="space-y-3 text-xs">
              <div className="space-y-1 rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-slate-900">
                <p>
                  <strong>Booking:</strong>{" "}
                  {reviewTarget.bookingReference ?? bookingReference} · Child{" "}
                  {reviewTarget.childDisplayInitial ?? "N/A"}
                </p>
                <p>
                  <strong>Proposed Pickup Person:</strong>{" "}
                  {reviewTarget.pickupPersonName} (
                  {reviewTarget.pickupPersonRelationship})
                </p>
                <p>
                  <strong>Requester:</strong>{" "}
                  {reviewTarget.requestingAdminName ??
                    reviewTarget.requestingAdminEmail}
                </p>
                <p>
                  <strong>ID Inspection Evidence:</strong>{" "}
                  {reviewTarget.identityVerificationNotes}
                </p>
                <p>
                  <strong>Emergency Reason:</strong> {reviewTarget.reason}
                </p>
              </div>

              <div className="space-y-1">
                <Label>Independent Review Comments (min 5 chars)</Label>
                <Textarea
                  required
                  minLength={5}
                  value={reviewNotes}
                  onChange={(e) => setReviewNotes(e.target.value)}
                  placeholder={
                    reviewDecision === "APPROVED"
                      ? "Confirm independent verification of emergency circumstances and ID notes..."
                      : "Document reason for rejecting emergency child release..."
                  }
                />
              </div>

              <div className="space-y-1">
                <Label>Fresh Step-Up OTP (Optional High-Assurance Re-Auth)</Label>
                <Input
                  maxLength={6}
                  inputMode="numeric"
                  value={stepUpOtp}
                  onChange={(e) =>
                    setStepUpOtp(e.target.value.replace(/\D/g, "").slice(0, 6))
                  }
                  placeholder="Optional 6-digit admin OTP"
                />
              </div>
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setReviewTarget(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              variant={reviewDecision === "REJECTED" ? "destructive" : "default"}
              className={
                reviewDecision === "APPROVED"
                  ? "bg-[#087F78] text-white hover:bg-[#06655F]"
                  : undefined
              }
              disabled={busy || reviewNotes.trim().length < 5}
              onClick={() => void handleConfirmReview()}
            >
              {busy
                ? "Recording..."
                : reviewDecision === "APPROVED"
                  ? "Confirm Approval"
                  : "Confirm Rejection"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
