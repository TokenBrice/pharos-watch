import { fetchTbillRate } from "../../cron/fetch-tbill-rate";
import { syncRpcProviderParity } from "../../cron/rpc-provider-parity";
import { syncYieldData } from "../../cron/sync-yield-data";
import { syncYieldSupplemental } from "../../cron/sync-yield-supplemental";
import { INDEPENDENT_SUPPLEMENTAL_SOURCE_FAMILY_KEYS } from "../../cron/yield-sync/family-registry";
import { CRON_SCHEDULE_CADENCES } from "@shared/lib/cron-cadences";
import type { ScheduledRuntimeContext } from "./context";
import { bindScheduledSlotPlan, runScheduledSlotGroups } from "./slot-groups";

/** A4: refresh the benchmark registry mid-day only once the daily slot is overdue. */
export const HOURLY_TBILL_MIN_REGISTRY_AGE_SEC = 24 * 3600;

function buildHourlyYieldSlotGroups(runtime: ScheduledRuntimeContext) {
  // YBH-3: the catch-up runs first in this serial chain. When it actually ran
  // (not a neutral cadence skip), a benchmark retry that can wait does, so the
  // two recovery legs only stack in front of the publication when a benchmark
  // would otherwise expire. The catch-up can run in every slot while a provider
  // is rate limited, so it must never decide the skip alone (#2808).
  let supplementalCatchUpRan = false;
  // Serially ordered on purpose: the catch-up and the benchmark refresh both
  // publish evidence the publication reads in the same slot.
  // The independent one-connection parity chain is included in the registry's
  // parallel-chain sum: catch-up 3 + parity 1 = 4 connections at peak.
  return bindScheduledSlotPlan("hourlyYieldSync", {
    chainLabels: ["post-V9 yield publication", "dwellir parity observation"],
    implementations: {
      "sync-yield-supplemental": async (signal, reportProgress) => {
        const result = await syncYieldSupplemental(runtime.db, signal, runtime.chainRpcs, reportProgress, {
          families: INDEPENDENT_SUPPLEMENTAL_SOURCE_FAMILY_KEYS,
          // C16: catch up only after the primary producer has missed one cadence.
          catchUpMinMarkerAgeSec: CRON_SCHEDULE_CADENCES.fourHourlyYieldSupplemental.intervalSec,
          pendleApiKey: runtime.env.PENDLE_API_KEY,
        });
        supplementalCatchUpRan = result.status !== "skipped_neutral";
        return result;
      },
      "fetch-tbill-rate": (signal) =>
        fetchTbillRate(runtime.db, signal, runtime.env, {
          minRegistryAgeSec: HOURLY_TBILL_MIN_REGISTRY_AGE_SEC,
          deferUnlessUrgent: supplementalCatchUpRan,
        }),
      "sync-yield-data": (signal, reportProgress) =>
        syncYieldData(
          runtime.db,
          signal,
          runtime.chainRpcs,
          runtime.coingeckoApiKey,
          runtime.env.ETHERSCAN_API_KEY ?? null,
          reportProgress,
        ),
      "observe-rpc-provider-parity": (signal, reportProgress) =>
        syncRpcProviderParity(runtime.db, runtime.env, signal, reportProgress),
    },
  });
}

export async function runHourlyYieldSlot(runtime: ScheduledRuntimeContext) {
  return runScheduledSlotGroups(runtime, "post-V9 yield slot", buildHourlyYieldSlotGroups(runtime));
}
