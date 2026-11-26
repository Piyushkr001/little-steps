"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  CheckCircle2,
  Database,
  MailWarning,
  RefreshCw,
  RotateCcw,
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
  type AdminNotificationOutboxItem,
  bookings as bookingsApi,
  type HistoricalBookingReconciliationReport,
} from "@/lib/api/admin-api";
import { extractApiErrorMessage } from "@/lib/api/axios-client";
import { StatusPill } from "../../_components/StatusBadges";

export function BookingReliabilityOpsTab({
  selectedCenterId,
}: {
  selectedCenterId?: string;
}) {
  const [outboxItems, setOutboxItems] = useState<AdminNotificationOutboxItem[]>([]);
  const [report, setReport] =
    useState<HistoricalBookingReconciliationReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reconcileReason, setReconcileReason] = useState(
    "Scheduled Phase 3.1 booking allocation and staffing integrity reconciliation"
  );
  const [confirmLiveWrite, setConfirmLiveWrite] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [outbox, recReport] = await Promise.all([
        bookingsApi.listNotificationOutbox({ limit: 30 }),
        bookingsApi.getReconciliationReport(),
      ]);
      setOutboxItems(outbox);
      setReport(recReport);
    } catch (err) {
      setError(extractApiErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void Promise.resolve().then(loadData);
  }, [loadData]);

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
      setMessage("Outbox item retried cleanly (in-app notifications remain deduplicated).");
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
          : `Controlled reconciliation applied: ${res.appliedAllocationsCreated} allocation(s) created, ${res.appliedAllocationsSynced} synced, ${res.appliedDuplicatesReleased} duplicate(s) released, ${res.appliedOrphanAssignmentsReleased} orphaned assignment(s) released.`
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

      {/* Top Maintenance & Reconciliation Controls */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card className="border-slate-200/80 dark:border-slate-800">
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm font-bold">
              <Database className="h-4 w-4 text-[#087F78]" />
              Historical Booking Reconciliation & Hold Maintenance
            </CardTitle>
            <CardDescription className="text-xs">
              GET availability queries are strictly read-only. Run bounded
              expired-hold cleanup or dry-run/controlled historical backfill here.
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
