import { isAmbiguousSupplyPerimeterDay, isEarlierSupplyPerimeter } from "./supply-perimeter-changes";
import { sumPegBucketsOrNull } from "./supply";
import type { SupplyCoverage } from "./supply-provenance";
import { DAY_SECONDS, HOUR_SECONDS } from "./time-constants";

// Editorial circuit breaker: a quarter of tracked supply needs independent
// confirmation; half the net allows daily snapshot timing/chain-coverage skew.
const LARGE_NET_SUPPLY_RATIO = 0.25;
const MIN_SUPPLY_CONFIRMATION_RATIO = 0.5;
const DIGEST_SUPPLY_WINDOW_TOLERANCE_SEC = 12 * HOUR_SECONDS;
export const MATERIAL_DIGEST_GAUGE_SHARE = 0.01;

export interface DigestFlowSupplySnapshot {
  snapshotDate: number;
  circulatingUsd: number | null;
  /** Chain coverage of the stored amount; omitted legacy rows have no recorded coverage. */
  coverage?: SupplyCoverage;
}

/** Null means admitted; unavailable evidence never confirms a large flow. */
export function getMintBurnPressureRejection(input: {
  stablecoinId: string;
  net24hUsd: number;
  gaugeWeightUsd: number | null;
  window: { start: number; end: number } | null;
  previous?: DigestFlowSupplySnapshot;
  current?: DigestFlowSupplySnapshot;
}): "supply-weight-unavailable" | "supply-unavailable" | "supply-window-mismatch" | "supply-unconfirmed" | null {
  const { net24hUsd, gaugeWeightUsd, window, previous, current } = input;
  if (gaugeWeightUsd == null || !Number.isFinite(gaugeWeightUsd) || gaugeWeightUsd < 0) {
    return "supply-weight-unavailable";
  }
  if (Number.isFinite(net24hUsd) && Math.abs(net24hUsd) < gaugeWeightUsd * LARGE_NET_SUPPLY_RATIO) return null;
  if (!window || window.end - window.start !== DAY_SECONDS || !previous || !current) return "supply-unavailable";
  // Daily history has UTC-day labels, not exact observation clocks. Only an
  // adjacent pair no more than half a day behind the closed-hour window counts.
  if (current.snapshotDate - previous.snapshotDate !== DAY_SECONDS
    || ![window.start - previous.snapshotDate, window.end - current.snapshotDate]
      .every((lag) => Number.isFinite(lag) && lag >= 0 && lag <= DIGEST_SUPPLY_WINDOW_TOLERANCE_SEC)) {
    return "supply-window-mismatch";
  }
  if (isAmbiguousSupplyPerimeterDay(input.stablecoinId, previous.snapshotDate)
    || isAmbiguousSupplyPerimeterDay(input.stablecoinId, current.snapshotDate)
    || isEarlierSupplyPerimeter(input.stablecoinId, previous.snapshotDate) !== isEarlierSupplyPerimeter(input.stablecoinId, current.snapshotDate)) {
    return "supply-unavailable";
  }
  const before = previous.circulatingUsd == null ? null : sumPegBucketsOrNull({ usd: previous.circulatingUsd });
  const after = current.circulatingUsd == null ? null : sumPegBucketsOrNull({ usd: current.circulatingUsd });
  if (before == null || after == null) return "supply-unavailable";
  // A recorded partial-chain remainder is an observed amount, not a complete
  // daily total: a coverage recovery must not confirm a flow as a supply change.
  if (previous.coverage === "partial" || current.coverage === "partial") return "supply-unavailable";
  const change = after - before;
  return Number.isFinite(net24hUsd) && change * Math.sign(net24hUsd) >= Math.abs(net24hUsd) * MIN_SUPPLY_CONFIRMATION_RATIO
    && change !== 0 ? null : "supply-unconfirmed";
}

export function isMaterialDigestGaugeShare(share: number | null | undefined): share is number {
  return share != null && Number.isFinite(share) && share >= MATERIAL_DIGEST_GAUGE_SHARE && share <= 1;
}

export function digestGaugeWeightFact(
  share: number | null | undefined,
  contributionPts?: number | null,
): string {
  if (share == null || !Number.isFinite(share) || share < 0 || share > 1) {
    return "Scored gauge weight share unavailable; do not attribute aggregate gauge movement";
  }
  const pct = (share * 100).toFixed(1);
  if (!isMaterialDigestGaugeShare(share)) {
    return `Scored gauge weight ${pct}% (below 1% materiality floor; omit weight from prose and do not attribute aggregate gauge movement)`;
  }
  if (contributionPts != null && Number.isFinite(contributionPts)) {
    const signed = `${contributionPts >= 0 ? "+" : ""}${contributionPts.toFixed(1)}`;
    return `Scored gauge weight ${pct}%, contributing ${signed} pts to the Bank Run Gauge`;
  }
  return `Scored gauge weight ${pct}%`;
}
