import {
  canonicalExitRouteChain,
  canonicalExitRouteScopedKey,
} from "@shared/types/exit-route-identity";
import type { LiquidityPoolSourceFamily } from "@shared/types/dex-liquidity";
import { isValidStagedPoolId } from "../dex-discovery/persistence";
import { DIRECT_POOL_REVIEW_VERSION, REVIEWED_DIRECT_POOL_TYPE_PATTERN, type StagedPool } from "../dex-discovery/types";
import { getQualityMultiplier } from "./pool-helpers";
import { normalizeProtocol } from "../../lib/dex-liquidity-pool-identity/normalize-protocol";
import { canonicalNativePoolId, isTrustworthyExactPoolId } from "../../lib/dex-liquidity-pool-identity/pool-identity";
import {
  checkedAeroWindowEnd,
  checkedCurveOverlap,
  checkedPancakeWindowEnd,
  checkedRegistryClock,
  isAeroNativeWriteback,
  isCurveWriteback,
  isNativeScoringWriteback,
  isPancakeV3Writeback,
} from "./registry-writeback-evidence";
import type { SourcePoolGraph } from "./types";

/**
 * Do not re-stamp a row the live lane refreshed within this window. The DO
 * UPDATE then matches no row, which D1 counts as zero rows written, so a
 * steady-state write-back costs roughly one statement per observed pool instead
 * of one per retained pool.
 */
export const STAGED_WRITEBACK_MIN_REFRESH_GAP_SEC = 4 * 60 * 60;

/**
 * Exhaustive: which retained source families the live-lane write-back owns.
 * Discovery owns its families outright — re-stamping a row that
 * `mergeStagedPools` backfilled would advance `refreshed_at` every hour and
 * make it immortal (see the pre-merge snapshot in `staging-merge.ts`).
 * Adding a family without a row fails this record's type.
 */
const LIVE_LANE_SOURCE_FAMILY: Record<LiquidityPoolSourceFamily, boolean> = {
  dl: true,
  direct_api: true,
  cg_onchain: false,
  gecko_terminal: false,
  dexscreener: false,
  cg_tickers: false,
  horizon: false,
  aquarius: false,
  tezos: false,
  "icon-balanced": false,
  "kava-swap": false,
  "osmosis-sqs": false,
  "noble-swap": false,
  sundaeswap: false,
};

const REMEMBERED_DL_PROTOCOLS: ReadonlySet<string> = new Set(["curve", "uniswap-v4"]);

export interface StagedPoolWriteback {
  /** This run's own live-lane observations, ready for `upsertStagedPools`. */
  pools: StagedPool[];
  /** Live-lane entries dropped because their id is not a trustworthy exact id. */
  skippedUntrustedIds: number;
}

/**
 * Snapshot this run's live-lane observations (DeFiLlama, direct API, subgraph)
 * for write-back into `dex_pool_registry`, so those pools survive a provider
 * outage the same way discovery-sourced pools do.
 *
 * MUST run before `mergeStagedPools`: entries the merge backfills keep
 * `extra.measurement.decayed` and are excluded here, so a row whose pool is
 * only ever backfilled ages out instead of renting a fresh `refreshed_at`
 * every hour.
 */
export function buildStagedPoolWriteback(
  metrics: Map<string, SourcePoolGraph>,
  syncStartSec: number,
  postReadSec = syncStartSec,
): StagedPoolWriteback {
  const pools: StagedPool[] = [];
  const seen = new Set<string>();
  let skippedUntrustedIds = 0;

  for (const metric of metrics.values()) {
    for (const entry of metric.pools) {
      // `!== true` rather than truthiness: a persisted source string could name a
      // prototype member that plain Record indexing would return as a function.
      if (LIVE_LANE_SOURCE_FAMILY[entry.source] !== true) continue;
      if (entry.extra?.measurement?.decayed === true) continue;
      // Only the DeFiLlama rows that carried an exact id before the all-project
      // join are remembered. The rest would add about 3,000 rows per refresh, and
      // after a failed join each would stand beside its own opaque-id row.
      if (entry.source === "dl" && !REMEMBERED_DL_PROTOCOLS.has(normalizeProtocol(entry.project))) continue;

      const poolId = canonicalExitRouteScopedKey(entry.chain, entry.poolId);
      const separatorIndex = poolId.indexOf(":");
      const addressOrId = separatorIndex >= 0 ? poolId.slice(separatorIndex + 1) : poolId;
      // The merge reads these rows back through the same split, so a row is only
      // worth writing when the unscoped part is a trustworthy exact id and the
      // scoped form matches the persisted `chain:id` shape.
      const chain = canonicalExitRouteChain(entry.chain);
      const nativeId = canonicalNativePoolId(chain, entry.project, addressOrId);
      if ((nativeId == null && !isTrustworthyExactPoolId(addressOrId, entry.project)) || !isValidStagedPoolId(poolId)) {
        skippedUntrustedIds++;
        continue;
      }
      const dedupeKey = `${metric.stablecoinId}\u0000${poolId}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const rowIdentity = { source: entry.source, protocol: entry.project, dexId: entry.project, poolType: entry.poolType };
      const native = isNativeScoringWriteback(rowIdentity);
      // Native prices and bulk volumes can arrive mid-run. Their original
      // upstream clocks may precede the registry SELECT, never follow it.
      const nowSec = native ? postReadSec : syncStartSec;
      const isCurve = isCurveWriteback(rowIdentity);
      const isPancakeV3 = isPancakeV3Writeback(rowIdentity);
      const curvePriceObservedAtSec = isCurve ? checkedRegistryClock(entry.priceObservedAt, nowSec) : null;
      const curveBasePoolOverlap = isCurve ? checkedCurveOverlap(chain, poolId, entry.tvlUsd, entry.curveBasePoolOverlap) : undefined;
      const foreignDirectVolume =
        entry.source === "direct_api" &&
        entry.volumeReading?.volume24hSource != null &&
        entry.volumeReading.volume24hSource !== "direct_api";
      const directOwnClock = foreignDirectVolume
        ? entry.volumeReading?.directReading?.observedAtSec ?? null
        : entry.volumeReading?.observedAtSec;
      const directOwnVolume24h = foreignDirectVolume
        ? entry.volumeReading?.directReading?.volume24hUsd ?? null
        : entry.volumeUsd1d;
      const pancakeV3VolumeWindowEndSec = isPancakeV3
        ? checkedPancakeWindowEnd(directOwnClock, nowSec)
        : null;
      const isAeroNative = isAeroNativeWriteback(rowIdentity);
      const aeroVolumeWindowEndSec = isAeroNative
        ? checkedAeroWindowEnd(directOwnClock, nowSec)
        : null;
      const nativeVolumeObservedAtSec = native ? checkedRegistryClock(directOwnClock, nowSec) : null;
      const nativePriceObservedAtSec = native && entry.project === "uniswap-v3" && entry.reserveVerified &&
        entry.priceSource === "direct_api" ? checkedRegistryClock(entry.priceObservedAt, nowSec) : null;
      const priceClock = isCurve ? curvePriceObservedAtSec : nativePriceObservedAtSec;
      const needsClock = isCurve || native || (entry.priceSource ?? entry.source) === "direct_api";
      const measuredPrice = (!needsClock || priceClock != null) &&
        entry.extra?.measurement?.priceMeasured === true ? entry.price : undefined;
      const priceUsd = measuredPrice != null && Number.isFinite(measuredPrice) && measuredPrice > 0 ? measuredPrice : null;
      const pancakeVolume24h = foreignDirectVolume
        ? entry.volumeReading?.directReading?.volume24hUsd ?? null
        : entry.volumeReading?.volume24hUsd ?? null;
      const volume24h = isPancakeV3
        ? pancakeV3VolumeWindowEndSec != null ? pancakeVolume24h : null
        : (isAeroNative && aeroVolumeWindowEndSec == null) || (native && nativeVolumeObservedAtSec == null)
          ? null : directOwnVolume24h;
      const pair = native && entry.project === "uniswap-v3" ? entry.nativeV3Tokens : undefined;
      const rawEvidence = {
        ...(pair && entry.feeTierPips != null ? { feeTierPips: entry.feeTierPips } : {}),
        ...(volume24h != null && nativeVolumeObservedAtSec != null ? { nativeVolumeObservedAtSec } : {}),
        ...(priceUsd != null && nativePriceObservedAtSec != null ? { nativePriceObservedAtSec } : {}),
        ...(entry.reserveVerified === true && (isCurve || entry.source === "direct_api")
          ? { reserveVerified: true, reserveVerifiedTvlUsd: entry.tvlUsd } : {}),
        ...(priceUsd != null && curvePriceObservedAtSec != null ? { curvePriceObservedAtSec } : {}),
        ...(curveBasePoolOverlap ? { curveBasePoolOverlap } : {}),
        ...(volume24h != null && pancakeV3VolumeWindowEndSec != null ? { pancakeV3VolumeWindowEndSec } : {}),
        ...(entry.source === "direct_api" && REVIEWED_DIRECT_POOL_TYPE_PATTERN.test(entry.poolType)
          ? { identityReviewVersion: DIRECT_POOL_REVIEW_VERSION } : {}),
        ...(volume24h != null && aeroVolumeWindowEndSec != null ? { aeroVolumeWindowEndSec } : {}),
      };
      pools.push({
        poolId,
        stablecoinId: metric.stablecoinId,
        ...rowIdentity,
        chain,
        symbol: entry.symbol,
        tvlUsd: entry.tvlUsd,
        volume24h,
        qualityMultiplier: getQualityMultiplier(
          entry.poolType,
          entry.extra?.amplificationCoefficient,
        ),
        feeTier: entry.extra?.feeTier ?? null,
        balanceRatio: entry.extra?.balanceRatio ?? null,
        // Same stability rule the direct-API identity builder applies: a live
        // entry only ever encodes stability in its pool type.
        isStable: entry.poolType.includes("stable") || entry.poolType.includes("fluid"),
        baseToken: pair?.[0] ?? null,
        quoteToken: pair?.[1] ?? null,
        quoteSymbol: null,
        priceUsd,
        lockedLiqPct: entry.extra?.lockedLiquidityPct ?? null,
        rawJson: Object.keys(rawEvidence).length > 0 ? JSON.stringify(rawEvidence) : null,
        discoveredAt: nowSec,
        refreshedAt: nowSec,
      });
    }
  }

  return { pools, skippedUntrustedIds };
}
