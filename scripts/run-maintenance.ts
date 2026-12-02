import "dotenv/config";
import { closeDatabasePool } from "../config/db";
import { sanitizeErrorForServerLog } from "../server/config/runtime-config";
import { runScheduledMaintenanceCycle } from "../server/services/scheduled-maintenance.service";

async function main() {
  try {
    const result = await runScheduledMaintenanceCycle({
      triggerSource: "CLI_WORKER",
    });

    console.log(
      JSON.stringify({
        ok: true,
        executed: result.executed,
        skippedOverlappingRun: result.skippedOverlappingRun,
        durationMs: result.durationMs,
        outbox: result.outbox,
        holds: result.holds,
        expiredEmergencyRequestsCleaned: result.expiredEmergencyRequestsCleaned,
        expiredIdempotencyRecordsCleaned: result.expiredIdempotencyRecordsCleaned,
      })
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        ok: false,
        error: sanitizeErrorForServerLog(error),
      })
    );
    process.exitCode = 1;
  } finally {
    await closeDatabasePool().catch(() => null);
  }
}

void main();
