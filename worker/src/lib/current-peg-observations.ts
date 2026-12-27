import { hasComparablePegQuote } from "@shared/lib/current-peg-projection";
import { deriveCurrentPegObservationMap } from "@shared/lib/current-peg-observations";
import { hasPublishedDeviation } from "@shared/lib/depeg-signals";
import { currentAdmissionUnavailableReason } from "@shared/lib/reference-admission";
import { WORKER_TRACKED_META_BY_ID } from "@shared/lib/stablecoins/worker-runtime-registry";
import type { StablecoinData } from "@shared/types/supply";
export { deriveCurrentPegObservationMap, hasUsableCurrentPrice } from "@shared/lib/current-peg-observations";
export type {
  CurrentPegDexPriceMap,
  CurrentPegObservation,
  DexPriceCheckUnavailableReason,
} from "@shared/lib/current-peg-observations";
import {
  assessClockedCurveNavPayload,
  getDexAggregateObservedAt,
  getDexAggregateRejectionReason,
  getDexTrustPolicy,
  isTrustedDexPriceRow,
  parseDexPricePayload,
} from "./depeg-trust-policy";
import type {
  CurrentPegDexPrice,
  CurrentPegDexPriceMap,
  DexPriceCheckUnavailableReason,
} from "@shared/lib/current-peg-observations";

/** Older cache generations can precede the per-asset block. Derive their cohort just once. */
export function createCurrentPegReader(options: Parameters<typeof deriveCurrentPegObservationMap>[0]) {
  let observations: ReturnType<typeof deriveCurrentPegObservationMap> | undefined;
  return (asset: StablecoinData) => {
    const peg = asset.currentPeg;
    if (peg && (hasPublishedDeviation(peg) || options.fxReferenceObservations === undefined)) {
      if (!hasComparablePegQuote(asset)) {
        return { ...peg, currentDeviationBps: null, pegReference: null, pegReferenceUnavailable: true };
      }
      const admission = peg.referenceAdmission;
      const currency = WORKER_TRACKED_META_BY_ID.get(asset.id)?.flags.pegCurrency;
      if (options.now != null && admission?.status === "admitted" && currency && currency !== "USD" &&
          currentAdmissionUnavailableReason(admission, currency, asset.priceObservedAt, options.now)) {
        return { ...peg, currentDeviationBps: null, admittedDeviationBps: null, pegReferenceUnavailable: true };
      }
      return peg;
    }
    observations ??= deriveCurrentPegObservationMap(options);
    return observations.get(asset.id);
  };
}

export interface CurrentPegDexRow extends Omit<CurrentPegDexPrice, "expiresAt"> {
  stablecoin_id: string;
  updated_at: number;
  price_sources_json: string | null;
}

function mapDexRejectionToUnavailableReason(reason: string): DexPriceCheckUnavailableReason {
  if (reason === "insufficient-tvl" || reason === "tvl-invalid") return "below-tvl-floor";
  if (reason === "publication-stale" || reason === "aggregate-clock-stale") return "aggregate-clock-stale";
  return "aggregate-clock-unavailable";
}

/** UI cross-checks are display-scoped, not consensus votes, while keeping freshness & TVL floors. */
export function selectCurrentPegDexPrices(
  rows: CurrentPegDexRow[],
  now: number,
): Map<string, CurrentPegDexPrice> & CurrentPegDexPriceMap {
  const prices = new Map<string, CurrentPegDexPrice>();
  const unavailableReasons = new Map<string, DexPriceCheckUnavailableReason>();
  const uiPolicy = getDexTrustPolicy("ui");
  const uiMaxAgeSec = uiPolicy.maxAgeSec;
  for (const row of rows) {
    if (!Number.isFinite(row.dex_price_usd) || row.dex_price_usd <= 0) {
      unavailableReasons.set(row.stablecoin_id, "missing-price");
      continue;
    }
    if (!Number.isFinite(row.updated_at) || now - row.updated_at >= uiMaxAgeSec) {
      unavailableReasons.set(row.stablecoin_id, "aggregate-clock-stale");
      continue;
    }
    if (!Number.isFinite(row.source_total_tvl) || row.source_total_tvl < uiPolicy.minTvlUsd) {
      unavailableReasons.set(row.stablecoin_id, "below-tvl-floor");
      continue;
    }
    const pricePayload = parseDexPricePayload(row.price_sources_json);
    const clock = getDexAggregateObservedAt(pricePayload, now, "display");
    const rejectionReason = getDexAggregateRejectionReason(
      {
        ...row,
        pricePayload,
        aggregateObservedAt: clock.aggregateObservedAt,
        aggregateClockReason: clock.aggregateClockReason,
      },
      now,
      "ui",
    );
    if (rejectionReason != null) {
      unavailableReasons.set(row.stablecoin_id, mapDexRejectionToUnavailableReason(rejectionReason));
      continue;
    }
    const aggregateObservedAt = clock.aggregateObservedAt!;
    if (!isTrustedDexPriceRow({ ...row, pricePayload, aggregateObservedAt }, now, "ui")) {
      unavailableReasons.set(row.stablecoin_id, "aggregate-clock-unavailable");
      continue;
    }
    const curveNav = assessClockedCurveNavPayload(pricePayload, {
      nowSec: now,
      publicationUpdatedAt: row.updated_at,
      aggregateObservedAt,
    });
    const maxAgeSec = curveNav.isClockedCurveNav && curveNav.maxAgeSec != null
      ? Math.min(uiMaxAgeSec, curveNav.maxAgeSec)
      : uiMaxAgeSec;
    const clockFloor = curveNav.isClockedCurveNav && curveNav.earliestClockSec != null
      ? Math.min(row.updated_at, aggregateObservedAt, curveNav.earliestClockSec)
      : Math.min(row.updated_at, aggregateObservedAt);
    prices.set(row.stablecoin_id, {
      ...row,
      observedAtSec: aggregateObservedAt,
      expiresAt: clockFloor + maxAgeSec,
    });
  }
  return Object.assign(prices, { unavailableReasons });
}
