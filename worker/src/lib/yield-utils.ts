import { logWorkerEventArgs } from "./structured-log";
import { toErrorMessage } from "@shared/lib/error-utils";
import { isMonthlyEpochYieldSource, OPTIONAL_YIELD_SOURCES } from "@shared/lib/yield-source-cadence";
import { unwrapLinkedVariantSourceKey } from "@shared/lib/yield-source-history";
export function buildOnChainSourceKey(stablecoinId: string): string {
  return `onchain:${stablecoinId}`;
}

interface OnChainBootstrapYieldSeedRow {
  apy: number;
  apy_base?: number | null;
  data_source: string | null;
  exchange_rate?: number | null;
}

/**
 * B26 — a bootstrap seed is a first-observation row that carries an anchor but no
 * yield yet: `apy 0` with a non-null exchange rate and no base/reward split. Both
 * the Tier-1 `onchain` lane and the `protocol-api` NAV oracles (Ondo, Midas) write
 * this shape when the prior-anchor lookback window misses, so the predicate is not
 * lane-scoped: a zero that only means "no anchor yet" must never enter the
 * apy7d/apy30d windows or the variance samples.
 *
 * The name keeps its historical `onchain` spelling to avoid a cross-module rename;
 * the check itself covers every lane.
 */
export function isOnChainBootstrapYieldSeed(row: OnChainBootstrapYieldSeedRow): boolean {
  return row.exchange_rate != null
    && row.apy === 0
    && row.apy_base == null;
}

const TRAILING_SEVEN_DAY_RETURN_SOURCE_KEYS: ReadonlySet<string> = new Set([
  OPTIONAL_YIELD_SOURCES.ybold.sourceKey,
  OPTIONAL_YIELD_SOURCES.re.sourceKey,
]);

/**
 * True where a row's current APY already is the return over the last 7 days:
 * the on-chain share-price lane, Yearn's staked yBOLD figure, and Re Protocol's
 * 7-day NAV-compounded reUSD source. Averaging those observations would
 * describe about 14 days and lag the underlying NAV / share price.
 */
export function isTrailingSevenDayReturn(row: {
  dataSource: string;
  exchangeRate: number | null;
  apyReward: number | null;
  sourceKey: string;
  returnWindowDays?: number | null;
}): boolean {
  if (row.returnWindowDays != null && row.returnWindowDays !== 7) return false;
  if (isMonthlyEpochYieldSource(row.dataSource, row.sourceKey)) return false;
  return (row.dataSource === "onchain" && row.exchangeRate != null && !row.apyReward)
    || TRAILING_SEVEN_DAY_RETURN_SOURCE_KEYS.has(unwrapLinkedVariantSourceKey(row.sourceKey) ?? "");
}

/** The publisher stores empty warnings as SQL NULL in yield_data and yield_history; null output means malformed evidence. */
export function parseYieldWarningSignals(raw: unknown): string[] | null {
  if (raw == null) return [];
  if (typeof raw !== "string") return null;
  if (raw.trim() === "") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      logWorkerEventArgs("lib", "warn", "[yield-sync] warning_signals is not an array:", typeof parsed);
      return null;
    }
    return parsed.every((value): value is string => typeof value === "string") ? parsed : null;
  } catch (e) {
    logWorkerEventArgs("lib", "warn", "[yield-sync] failed to parse warning_signals:", toErrorMessage(e));
    return null;
  }
}
