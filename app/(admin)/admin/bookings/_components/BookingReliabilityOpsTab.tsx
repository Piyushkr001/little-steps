"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  CheckCircle2,
  Clock,
  Database,
  MailWarning,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Trash2,
} from "lucide-react";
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
import {
  type AdminEmergencyPickupRequest,
  type AdminMaintenanceTelemetry,
  type AdminNotificationOutboxItem,
  bookings as bookingsApi,
  emergencyPickups as emergencyApi,
  type HistoricalBookingReconciliationReport,
} from "@/lib/api/admin-api";
import { extractApiErrorMessage } from "@/lib/api/axios-client";
import { StatusPill } from "../../_components/StatusBadges";

export function BookingReliabilityOpsTab({
  selectedCenterId,
}: {
  selectedCenterId?: string;
}) {
  const [outboxItems, setOutboxItems] = useState<AdminNotificationOutboxItem[]>(
    []
  );
  const [report, setReport] =
    useState<HistoricalBookingReconciliationReport | null>(null);
  const [maintenanceStatus, setMaintenanceStatus] =
    useState<AdminMaintenanceTelemetry | null>(null);
  const [pendingEmergencies, setPendingEmergencies] = useState<
    AdminEmergencyPickupRequest[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reconcileReason, setReconcileReason] = useState(
    "Scheduled Phase 3.2 booking allocation, eligibility, and staffing integrity reconciliation"
  );
  const [confirmLiveWrite, setConfirmLiveWrite] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [outbox, recReport, maint, pendingEm] = await Promise.all([
        bookingsApi.listNotificationOutbox({ limit: 30 }),
        bookingsApi.getReconciliationReport(),
        bookingsApi.getMaintenanceStatus().catch(() => null),
        emergencyApi
          .list({ status: "PENDING_SECOND_APPROVAL", limit: 20 })
          .catch(() => []),
      ]);
      setOutboxItems(outbox);
      setReport(recReport);
      setMaintenanceStatus(maint);
      setPendingEmergencies(pendingEm);
    } catch (err) {
      setError(extractApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void Promise.resolve().then(loadData);
  }, [loadData]);

  const handleRunMaintenance = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await bookingsApi.runMaintenanceCycle({
        outboxBatchSize: 50,
        holdBatchSize: 200,
      });
      setMessage(
        res.skippedOverlappingRun
          ? "Maintenance cycle skipped because another worker lease is currently active."
          : `Maintenance cycle finished in ${res.durationMs}ms: ${res.outbox.delivered} notification(s) delivered, ${res.holds.expiredHoldsCleaned} expired hold(s) cleaned, ${res.expiredEmergencyRequestsCleaned} expired emergency approval(s) transitioned.`
      );
      await loadData();
    } catch (err) {
      setError(extractApiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleProcessOutbox = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await bookingsApi.processNotificationOutbox({ batchSize: 25 });
      setMessage(
        `Outbox worker processed ${res.claimed} item(s): ${res.delivered} delivered, ${res.retryScheduled} retry scheduled, ${res.permanentlyFailed} permanently failed.`
      );
      await loadData();
    } catch (err) {
      setError(extractApiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRetryOutbox = async (id: string) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await bookingsApi.retryNotificationOutboxItem(id, {
        reason: "Manual operator retry from Admin Portal",
      });
      setMessage(
        "Outbox item retried cleanly (in-app notifications remain deduplicated)."
      );
      await loadData();
    } catch (err) {
      setError(extractApiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCleanupHolds = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await bookingsApi.cleanupExpiredHolds({
        centerId: selectedCenterId || undefined,
        batchSize: 250,
      });
      setMessage(
        `Expired hold maintenance completed: ${res.expiredAllocationIds.length} expired HELD allocation(s) transitioned safely (${res.preservedBookingIds.length} active booking(s) preserved).`
      );
      await loadData();
    } catch (err) {
      setError(extractApiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleReconcile = async (dryRun: boolean) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await bookingsApi.executeReconciliation({
        dryRun,
        confirmOperatorAuthorization: !dryRun && confirmLiveWrite,
        reason: reconcileReason,
      });
      setMessage(
        dryRun
          ? `Dry-run completed (0 rows written): ${res.plannedActionsCount} automated action(s) planned; ${res.manualReviewCount} item(s) flagged for manual operator review.`
          : `Controlled reconciliation applied: ${res.appliedAllocationsCreated} allocation(s) created, ${res.appliedAllocationsSynced} synced, ${res.appliedDuplicatesReleased} duplicate(s) released, ${res.appliedOrphanAssignmentsReleased} orphaned assignment(s) released${res.staleOrConflictingSkippedCount ? `, ${res.staleOrConflictingSkippedCount} stale/conflicting item(s) skipped during transactional revalidation` : ""}.`
      );
      setConfirmLiveWrite(false);
      await loadData();
    } catch (err) {
      setError(extractApiErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      {message && (
        <div className="rounded-xl border border-[#BCE6DF] bg-[#EAF8F5] p-3 text-xs font-medium text-[#087F78] dark:border-teal-800 dark:bg-teal-950/40 dark:text-teal-200">
          {message}
        </div>
      )}
      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-medium text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
          {error}
        </div>
      )}

      {/* Scheduled Maintenance & Operational Telemetry */}
      {maintenanceStatus && (
        <Card className="border-[#BCE6DF] dark:border-slate-800">
          <CardHeader className="flex flex-col gap-2 pb-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <CardTitle className="flex items-center gap-2 text-sm font-bold">
                <Clock className="h-4 w-4 text-[#087F78]" />
                Scheduled Maintenance & Safeguarding Queue Health
              </CardTitle>
              <CardDescription className="text-xs">
                Idempotent lease-protected maintenance covering notification
                retries, expired hold cleanup, and emergency approval expiry.
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                variant="outline"
                className={
                  maintenanceStatus.schedulerSecretConfigured
                    ? "border-[#BCE6DF] bg-[#EAF8F5] text-[10px] text-[#087F78]"
                    : "border-amber-300 bg-amber-50 text-[10px] text-amber-800"
                }
              >
                {maintenanceStatus.schedulerSecretConfigured
                  ? "CRON_MAINTENANCE_SECRET Configured"
                  : "CRON_MAINTENANCE_SECRET Unset"}
              </Badge>
              <Button
                type="button"
                size="xs"
                disabled={busy || loading}
                className="bg-[#087F78] text-white hover:bg-[#06655F]"
                onClick={() => void handleRunMaintenance()}
              >
                <Play className="mr-1 h-3 w-3" />
                Run Maintenance Cycle
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-2.5 text-xs">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
              <div className="rounded-lg border border-slate-200/80 p-2.5 dark:border-slate-800">
                <p className="text-[11px] text-slate-500">Pending Outbox</p>
                <p className="text-base font-extrabold">
                  {maintenanceStatus.pendingOutboxCount}
                </p>
              </div>
              <div className="rounded-lg border border-slate-200/80 p-2.5 dark:border-slate-800">
                <p className="text-[11px] text-slate-500">Retryable Failures</p>
                <p className="text-base font-extrabold text-amber-700">
                  {maintenanceStatus.retryableOutboxCount}
                </p>
              </div>
              <div className="rounded-lg border border-slate-200/80 p-2.5 dark:border-slate-800">
                <p className="text-[11px] text-slate-500">Permanently Failed</p>
                <p className="text-base font-extrabold text-rose-700">
                  {maintenanceStatus.permanentlyFailedOutboxCount}
                </p>
              </div>
              <div className="rounded-lg border border-slate-200/80 p-2.5 dark:border-slate-800">
                <p className="text-[11px] text-slate-500">Pending Guardian OTP</p>
                <p className="text-base font-extrabold text-[#087F78]">
                  {maintenanceStatus.pendingGuardianOtpCount}
                </p>
              </div>
              <div className="rounded-lg border border-slate-200/80 p-2.5 dark:border-slate-800">
                <p className="text-[11px] text-slate-500">Failed Guardian OTP</p>
                <p className="text-base font-extrabold text-rose-700">
                  {maintenanceStatus.failedGuardianOtpCount}
                </p>
              </div>
              <div className="rounded-lg border border-slate-200/80 p-2.5 dark:border-slate-800">
                <p className="text-[11px] text-slate-500">Last Holds Cleaned</p>
                <p className="text-base font-extrabold">
                  {maintenanceStatus.lastExpiredHoldsCleanedCount}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
              <span>
                Last Success:{" "}
                {maintenanceStatus.lastSuccessAt
                  ? `${new Date(maintenanceStatus.lastSuccessAt).toLocaleString()} (${maintenanceStatus.lastTriggerSource ?? "manual"})`
                  : "Not yet recorded"}
              </span>
              {maintenanceStatus.lastFailureAt && (
                <span className="text-rose-600">
                  Last Failure:{" "}
                  {new Date(maintenanceStatus.lastFailureAt).toLocaleString()}
                  {maintenanceStatus.lastErrorSummary
                    ? ` — ${maintenanceStatus.lastErrorSummary}`
                    : ""}
                </span>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Pending Second-Admin Emergency Approvals Banner */}
      {pendingEmergencies.length > 0 && (
        <Card className="border-amber-300 bg-amber-50/40 dark:border-amber-900 dark:bg-amber-950/20">
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm font-bold text-amber-900 dark:text-amber-200">
              <ShieldAlert className="h-4 w-4 text-[#F2A65A]" />
              Pending Second-Administrator Emergency Pickup Reviews (
              {pendingEmergencies.length})
            </CardTitle>
            <CardDescription className="text-xs">
              Open the corresponding booking in the Reservations or Attendance
              tab to independently review and approve or reject.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-1.5 text-xs">
            {pendingEmergencies.map((em) => (
              <div
                key={em.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-white px-3 py-2 dark:border-amber-900 dark:bg-slate-900"
              >
                <div>
                  <span className="font-mono font-bold">
                    {em.bookingReference ?? em.bookingId.slice(0, 8)}
                  </span>{" "}
                  · {em.pickupPersonName} ({em.pickupPersonRelationship}) ·
                  Requested by {em.requestingAdminName ?? em.requestingAdminEmail}
                </div>
                <span className="text-[11px] text-slate-500">
                  Expires {new Date(em.expiresAt).toLocaleString()}
                </span>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {/* Top Maintenance & Reconciliation Controls */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card className="border-slate-200/80 dark:border-slate-800">
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm font-bold">
              <Database className="h-4 w-4 text-[#087F78]" />
              Historical Booking Reconciliation & Hold Maintenance
            </CardTitle>
            <CardDescription className="text-xs">
              Execution revalidates booking status, centre/provider eligibility,
              child age bands, capacity exceptions, and caregiver ratios
              atomically inside PostgreSQL locks.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            {report && (
              <div className="grid grid-cols-2 gap-2 rounded-xl border border-slate-200 bg-slate-50/70 p-3 sm:grid-cols-3 dark:border-slate-800 dark:bg-slate-900/50">
                <div>
                  <p className="text-slate-500">Inspected Bookings</p>
                  <p className="text-base font-extrabold">
                    {report.totalExistingBookings}
                  </p>
                </div>
                <div>
                  <p className="text-slate-500">Safe Backfill Ready</p>
                  <p className="text-base font-extrabold text-[#087F78]">
                    {report.safeToBackfillCount}
                  </p>
                </div>
                <div>
                  <p className="text-slate-500">Manual Review Needed</p>
                  <p className="text-base font-extrabold text-amber-700">
                    {report.diagnostics.manualReviewRequiredBookingIds.length}
                  </p>
                </div>
              </div>
            )}

            <div className="space-y-2">
              <Input
                value={reconcileReason}
                onChange={(e) => setReconcileReason(e.target.value)}
                placeholder="Audit reason for reconciliation..."
                className="text-xs"
              />
              <label className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-400">
                <input
                  type="checkbox"
                  checked={confirmLiveWrite}
                  onChange={(e) => setConfirmLiveWrite(e.target.checked)}
                />
                Explicitly authorize controlled database backfill (leave unchecked
                for safe dry-run)
              </label>
            </div>

            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy || loading}
                onClick={() => void handleReconcile(true)}
              >
                <Activity className="mr-1 h-3.5 w-3.5 text-[#087F78]" />
                Run Dry-Run Plan
              </Button>
              <Button
                type="button"
                size="xs"
                disabled={busy || loading || !confirmLiveWrite}
                className="bg-[#087F78] text-white hover:bg-[#06655F]"
                onClick={() => void handleReconcile(false)}
              >
                <CheckCircle2 className="mr-1 h-3.5 w-3.5" />
                Execute Controlled Backfill
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy || loading}
                onClick={() => void handleCleanupHolds()}
              >
                <Trash2 className="mr-1 h-3.5 w-3.5 text-[#F2A65A]" />
                Cleanup Expired Holds
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* Outbox Worker Controls & Channel Health */}
        <Card className="border-slate-200/80 dark:border-slate-800">
          <CardHeader className="flex flex-row items-start justify-between gap-2 pb-2">
            <div>
              <CardTitle className="flex items-center gap-2 text-sm font-bold">
                <MailWarning className="h-4 w-4 text-[#F2A65A]" />
                Notification Outbox & Delivery Channels ({outboxItems.length})
              </CardTitle>
              <CardDescription className="text-xs">
                PostgreSQL <code>FOR UPDATE SKIP LOCKED</code> claiming with
                independent In-App (once-only) and Email (exponential backoff)
                delivery tracking.
              </CardDescription>
            </div>
            <div className="flex gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy || loading}
                onClick={() => void loadData()}
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </Button>
              <Button
                type="button"
                size="xs"
                disabled={busy || loading}
                className="bg-[#087F78] text-white hover:bg-[#06655F]"
                onClick={() => void handleProcessOutbox()}
              >
                Process Queue
              </Button>
            </div>
          </CardHeader>
          <CardContent className="max-h-72 space-y-2 overflow-y-auto text-xs">
            {loading ? (
              <p className="py-4 text-center text-slate-500">
                Loading notification outbox...
              </p>
            ) : outboxItems.length === 0 ? (
              <p className="py-4 text-center text-slate-500">
                No booking notification outbox records yet.
              </p>
            ) : (
              outboxItems.map((item) => (
                <div
                  key={item.id}
                  className="rounded-lg border border-slate-200/80 p-2.5 dark:border-slate-800"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="font-semibold text-slate-800 dark:text-slate-100">
                      {item.eventType.replace(/_/g, " ")}
                    </span>
                    <StatusPill status={item.status} />
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-slate-500">
                    <Badge variant="outline" className="text-[10px]">
                      In-App: {item.inAppStatus}
                    </Badge>
                    <Badge variant="outline" className="text-[10px]">
                      Email: {item.emailStatus}
                    </Badge>
                    <span>
                      Attempts: {item.attempts}/{item.maxAttempts}
                    </span>
                    {item.maskedRecipientEmail && (
                      <span>· {item.maskedRecipientEmail}</span>
                    )}
                  </div>
                  {item.lastError && (
                    <p className="mt-1 text-[11px] text-rose-600 dark:text-rose-400">
                      Last error: {item.lastError}
                    </p>
                  )}
                  {item.retryEligible && (
                    <div className="mt-1.5 flex justify-end">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void handleRetryOutbox(item.id)}
                      >
                        <RotateCcw className="mr-1 h-3 w-3" />
                        Retry Delivery
                      </Button>
                    </div>
                  )}
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
