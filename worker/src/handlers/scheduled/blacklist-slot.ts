import { createRateLimiter } from "../../lib/evm-logs";
import { DEFAULT_BLACKLIST_SHARD_COUNT } from "../../lib/blacklist/sharding";
import { syncBlacklist } from "../../cron/sync-blacklist";
import type { ScheduledRuntimeContext } from "./context";
import { runSinglePropagatingScheduledJob } from "./slot-groups";

export async function runSixHourlyBlacklistSlot(runtime: ScheduledRuntimeContext) {
  const etherscanKey = runtime.env.ETHERSCAN_API_KEY ?? null;
  return runSinglePropagatingScheduledJob(runtime, {
    scheduleKey: "sixHourlyBlacklist",
    job: "sync-blacklist",
    run: (signal, reportProgress) => {
      const etherscanRL = createRateLimiter(4);
      return syncBlacklist({
        db: runtime.db,
        etherscanApiKey: etherscanKey,
        trongridApiKey: runtime.env.TRONGRID_API_KEY ?? null,
        drpcApiKey: runtime.env.DRPC_API_KEY ?? null,
        externalEtherscanRL: etherscanRL,
        signal,
        onProgress: reportProgress,
        chainRpcs: runtime.chainRpcs,
        dwellirNative: runtime.dwellirNative,
        shardCount: DEFAULT_BLACKLIST_SHARD_COUNT,
      });
    },
  });
}
