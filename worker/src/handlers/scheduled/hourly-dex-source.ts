/**
 * Hourly trigger (10 * * * *):
 *   sync-dex-liquidity-stage (4)
 *
 * Dedicated DEX source and pool-construction lane. The exact scoring input is
 * stored as bounded, generation-fenced D1 chunks for the 16/46 consumer.
 * Connection budget: 4/6 peak (Curve/subgraphs); serial price refresh peaks at 1.
 */
import { stageDexLiquidityScoring } from "../../cron/dex-liquidity/orchestrator";
import { dlYieldsDisabled } from "../../lib/dl-yields-policy";
import type { ScheduledRuntimeContext } from "./context";
import { runSingleScheduledJob } from "./slot-groups";

export async function runHourlyDexSourceSlot(runtime: ScheduledRuntimeContext) {
  return runSingleScheduledJob(runtime, "hourly dex source slot", {
    scheduleKey: "halfHourlyOffset",
    job: "sync-dex-liquidity-stage",
    run: (signal, reportProgress, deadlineMs) =>
      stageDexLiquidityScoring(
        runtime.db,
        runtime.env.GRAPH_API_KEY ?? null,
        signal,
        runtime.coingeckoApiKey,
        runtime.chainRpcs,
        reportProgress,
        runtime.slotStartedAt,
        runtime.deadline,
        undefined,
        deadlineMs,
        dlYieldsDisabled(runtime.env.DL_YIELDS_DISABLED),
      ),
  });
}
