import { syncDexDiscovery } from "../../cron/dex-discovery/orchestrator";
import type { ScheduledRuntimeContext } from "./context";
import { runSinglePropagatingScheduledJob } from "./slot-groups";

export async function runTwoHourlyDexDiscoverySlot(runtime: ScheduledRuntimeContext) {
  return runSinglePropagatingScheduledJob(runtime, {
    scheduleKey: "twoHourlyDexDiscovery",
    job: "sync-dex-discovery",
    run: (signal, reportProgress) =>
      syncDexDiscovery(runtime.db, runtime.env.COINGECKO_API_KEY ?? null, signal, reportProgress, runtime.chainRpcs),
  });
}
