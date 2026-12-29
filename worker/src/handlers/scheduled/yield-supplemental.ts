import { syncYieldSupplemental } from "../../cron/sync-yield-supplemental";
import { INDEPENDENT_SUPPLEMENTAL_SOURCE_FAMILY_KEYS } from "../../lib/yield-config/family-registry";
import type { ScheduledRuntimeContext } from "./context";
import { runSingleScheduledJob } from "./slot-groups";

export async function runYieldSupplementalSlot(runtime: ScheduledRuntimeContext) {
  return runSingleScheduledJob(runtime, "multi-hour yield slot", {
    scheduleKey: "fourHourlyYieldSupplemental",
    job: "sync-yield-supplemental",
    errorMessage: "[cron] sync-yield-supplemental failed in multi-hour yield slot:",
    run: (signal, reportProgress) =>
      syncYieldSupplemental(runtime.db, signal, runtime.chainRpcs, reportProgress, {
        families: INDEPENDENT_SUPPLEMENTAL_SOURCE_FAMILY_KEYS,
        pendleApiKey: runtime.env.PENDLE_API_KEY,
      }),
  });
}
