import "dotenv/config";
import { closeDatabasePool } from "../config/db";
import { sanitizeErrorForServerLog } from "../server/config/runtime-config";
import {
  type ScheduledMaintenanceRunResult,
  runScheduledMaintenanceCycle,
} from "../server/services/scheduled-maintenance.service";

export interface MaintenanceCliReport {
  ok: boolean;
  exitCode: number;
  payload: Record<string, unknown>;
}

/**
 * Formats a scheduled maintenance run result for CLI cron runners.
 * Guarantees `ok: false` and nonzero exit code (`1`) whenever any maintenance
 * subtask failed (`partialFailure: true`), while preserving completed subtask
 * counts and sanitized error details for safe future retries.
 */
export function buildMaintenanceCliReport(
  result: ScheduledMaintenanceRunResult
): MaintenanceCliReport {
  const ok = !result.partialFailure;
  return {
    ok,
    exitCode: ok ? 0 : 1,
    payload: {
      ok,
      partialFailure: result.partialFailure,
      executed: result.executed,
      skippedOverlappingRun: result.skippedOverlappingRun,
      durationMs: result.durationMs,
      outbox: result.outbox,
      holds: result.holds,
      expiredEmergencyRequestsCleaned: result.expiredEmergencyRequestsCleaned,
      expiredIdempotencyRecordsCleaned: result.expiredIdempotencyRecordsCleaned,
      ...(result.partialFailure ? { stepErrors: result.stepErrors } : {}),
    },
  };
}

export async function runMaintenanceCli(
  runner: typeof runScheduledMaintenanceCycle = runScheduledMaintenanceCycle
): Promise<MaintenanceCliReport> {
  try {
    const result = await runner({
      triggerSource: "CLI_WORKER",
    });
    const report = buildMaintenanceCliReport(result);
    if (report.ok) {
      console.log(JSON.stringify(report.payload));
    } else {
      console.error(JSON.stringify(report.payload));
    }
    return report;
  } catch (error) {
    const payload = {
      ok: false,
      partialFailure: true,
      error: sanitizeErrorForServerLog(error),
    };
    console.error(JSON.stringify(payload));
    return { ok: false, exitCode: 1, payload };
  }
}

async function main() {
  try {
    const report = await runMaintenanceCli();
    if (report.exitCode !== 0) {
      process.exitCode = report.exitCode;
    }
  } finally {
    await closeDatabasePool().catch(() => null);
  }
}

if (
  typeof process !== "undefined" &&
  process.argv[1] &&
  process.argv[1].endsWith("run-maintenance.ts")
) {
  void main();
}
