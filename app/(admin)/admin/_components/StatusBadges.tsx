import { Badge } from "@/components/ui/badge";

export function StatusPill({ status }: { status: string }) {
  const normalized = (status || "").toUpperCase();

  let colorClass =
    "bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300";

  if (
    [
      "ACTIVE",
      "APPROVED",
      "CONFIRMED",
      "COMPLETED",
      "RESOLVED",
      "VERIFIED",
      "PAID",
      "CLEAN",
      "SCHEDULED",
      "CHECK_IN",
      "CHECK_OUT",
      "ASSIGNED",
      "DELIVERED",
    ].includes(normalized)
  ) {
    colorClass =
      "bg-[#EAF8F5] text-[#087F78] border-[#BCE6DF] dark:bg-teal-950/60 dark:text-teal-300 dark:border-teal-800";
  } else if (
    [
      "PENDING",
      "PROCESSING",
      "PENDING_GUARDIAN",
      "RETRY_SCHEDULED",
      "SCANNING",
      "UNDER_REVIEW",
      "REQUESTED",
      "INVESTIGATING",
      "CHECKED_IN",
      "PENDING_APPROVAL",
      "NOT_VERIFIED",
      "UNPAID",
      "SUBMITTED",
      "MEDIUM",
      "OPEN",
      "HELD",
      "LATE_CHECK_IN",
      "LATE_PICKUP",
      "ATTENDANCE_CORRECTION",
      "REDUCED_CAPACITY",
      "SPECIAL_HOURS",
    ].includes(normalized)
  ) {
    colorClass =
      "bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800";
  } else if (
    [
      "REJECTED",
      "REVOKED",
      "FAILED",
      "PERMANENTLY_FAILED",
      "SUSPENDED",
      "DISABLED",
      "CANCELLED",
      "NO_SHOW",
      "EXPIRED",
      "HIGH",
      "CRITICAL",
      "DISPUTED",
      "INFECTED",
      "ERROR",
      "QUARANTINED",
      "ABSENT",
      "CLOSURE",
      "BLACKOUT",
      "EMERGENCY",
      "STAFFING_SHORTAGE",
      "REASSIGNMENT_REQUIRED",
    ].includes(normalized)
  ) {
    colorClass =
      "bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800";
  }

  return (
    <Badge
      variant="outline"
      className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold tracking-wide ${colorClass}`}
    >
      {normalized.replace(/_/g, " ")}
    </Badge>
  );
}
