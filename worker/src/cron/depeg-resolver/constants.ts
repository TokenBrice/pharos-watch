import { DAY_SECONDS as DAY, HOUR_SECONDS } from "@shared/lib/time-constants";
import { API_FRESHNESS_MAX_AGE_SEC, CACHE_FRESHNESS_LANES } from "@shared/lib/api-freshness";

export const TRAINING_WINDOW_SEC = 4 * 365 * DAY;
export const HISTORICAL_ROW_CAP = 60000;
/** Maximum closed events rebuilt per incomplete-corpus read in the resolver lane. */
export const TRAINING_ROLLUP_BACKFILL_EVENT_CAP = 250;
export { DAY };
export const CURRENT_PRICE_MAX_AGE_SEC = CACHE_FRESHNESS_LANES.stablecoins.producerIntervalSec;
export const DDR_SNAPSHOT_TTL_SEC = API_FRESHNESS_MAX_AGE_SEC.depegResolver;
export const DEWS_MAX_AGE_SEC = API_FRESHNESS_MAX_AGE_SEC.stressSignals;
export const DEX_LIQUIDITY_MAX_AGE_SEC = API_FRESHNESS_MAX_AGE_SEC.dexLiquidity;
export const REDEMPTION_BACKSTOP_MAX_AGE_SEC = API_FRESHNESS_MAX_AGE_SEC.redemptionBackstops;

/** Supply is evaluated as of exact instants. Mint/burn uses completed UTC hours before onset. */
export function incidentWindows(startedAt: number, evaluatedAt = startedAt) {
  const mintEnd = Math.floor(startedAt / HOUR_SECONDS) * HOUR_SECONDS;
  const week = 7 * DAY;
  return {
    onset: startedAt, weekBaseline: startedAt - week,
    current: evaluatedAt, monthBaseline: evaluatedAt - 30 * DAY,
    mintStart: mintEnd - week, mintEnd,
  };
}
