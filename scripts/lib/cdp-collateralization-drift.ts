import { parseIsoDateOrUtcInstantSec } from "@shared/types/date-primitives";
import type { SafetyScoreV9MechanismReviewOverlay } from "@shared/types/safety-score-v9-mechanism-overlays";

/** Default relative divergence (|live - recorded| / |recorded|) above which CDP ratios flag drift. */
export const DEFAULT_CDP_DRIFT_RELATIVE_THRESHOLD = 0.1;
/** Default measurement age in days at or above which a static CDP ratio is flagged stale. */
export const DEFAULT_CDP_STALE_AGE_DAYS = 90;

export type CdpCollateralizationDriftReason =
  | "ratio-divergence"
  | "unrecorded-live-ratio"
  | "stale-measurement";

export type CdpCollateralizationDateSource = "measured" | "reviewed";

export interface CdpCollateralizationDriftOptions {
  /** Maximum allowed relative divergence before flagging (default 0.10 = 10%). */
  relativeThreshold?: number;
  /** Minimum measurement age in whole days considered stale when `nowSec` is supplied (default 90). */
  staleAgeDays?: number;
  /** Optional UTC Unix timestamp in seconds; when omitted, age-based staleness checks are skipped. */
  nowSec?: number;
  /** Optional allowlist of active assetIds (e.g. to skip frozen/delisted overlays). */
  activeAssetIds?: ReadonlySet<string>;
}

export interface CdpCollateralizationDriftFinding {
  assetId: string;
  recordedRatio: number | null;
  liveRatio: number | null;
  relativeDivergence: number | null;
  measuredAt: string;
  dateSource: CdpCollateralizationDateSource;
  ageDays: number | null;
  reasons: CdpCollateralizationDriftReason[];
}

/**
 * Pure CDP collateralization-ratio drift detector comparing curated mechanism
 * overlays against live reserve-composition ratios and optional staleness age.
 */
export function detectCdpCollateralizationDrift(
  overlays: readonly SafetyScoreV9MechanismReviewOverlay[],
  liveRatioById: ReadonlyMap<string, number> = new Map(),
  opts: CdpCollateralizationDriftOptions = {},
): CdpCollateralizationDriftFinding[] {
  const relativeThreshold = opts.relativeThreshold ?? DEFAULT_CDP_DRIFT_RELATIVE_THRESHOLD;
  const staleAgeDays = opts.staleAgeDays ?? DEFAULT_CDP_STALE_AGE_DAYS;
  if (!Number.isFinite(relativeThreshold) || relativeThreshold < 0) {
    throw new RangeError(`relativeThreshold must be a finite non-negative number (got ${String(relativeThreshold)})`);
  }
  if (!Number.isFinite(staleAgeDays) || staleAgeDays <= 0) {
    throw new RangeError(`staleAgeDays must be a finite positive number (got ${String(staleAgeDays)})`);
  }
  if (opts.nowSec !== undefined && !Number.isFinite(opts.nowSec)) {
    throw new RangeError(`nowSec must be a finite number (got ${String(opts.nowSec)})`);
  }

  const findings: CdpCollateralizationDriftFinding[] = [];
  for (const overlay of overlays) {
    if (overlay.archetype !== "cdp") continue;
    if (opts.activeAssetIds && !opts.activeAssetIds.has(overlay.assetId)) continue;

    const recordedRatio = overlay.metrics.collateralizationRatio ?? null;
    const metricState = overlay.metricApplicability?.collateralizationRatio?.state ?? (recordedRatio !== null ? "measured" : null);
    const rawLive = liveRatioById.get(overlay.assetId);
    const liveRatio = typeof rawLive === "number" && Number.isFinite(rawLive) ? rawLive : null;
    const dateSource: CdpCollateralizationDateSource = overlay.metricsMeasuredAt !== undefined ? "measured" : "reviewed";
    const measuredAt = overlay.metricsMeasuredAt ?? overlay.reviewedAt;
    const measuredAtSec = parseIsoDateOrUtcInstantSec(measuredAt);
    const ageDays = opts.nowSec !== undefined && Number.isFinite(measuredAtSec)
      ? Math.floor((opts.nowSec - measuredAtSec) / 86_400)
      : null;
    const relativeDivergence = recordedRatio !== null && liveRatio !== null
      ? (recordedRatio === 0
        ? (liveRatio === 0 ? 0 : Infinity)
        : Math.abs(liveRatio - recordedRatio) / Math.abs(recordedRatio))
      : null;

    const reasons: CdpCollateralizationDriftReason[] = [];
    if (relativeDivergence !== null && relativeDivergence > relativeThreshold) {
      reasons.push("ratio-divergence");
    }
    if (recordedRatio === null && liveRatio !== null && metricState !== "not-applicable") {
      reasons.push("unrecorded-live-ratio");
    }
    if (recordedRatio !== null && ageDays !== null && ageDays >= staleAgeDays) {
      reasons.push("stale-measurement");
    }
    if (reasons.length > 0) {
      findings.push({
        assetId: overlay.assetId,
        recordedRatio,
        liveRatio,
        relativeDivergence,
        measuredAt,
        dateSource,
        ageDays,
        reasons,
      });
    }
  }
  return findings.sort((a, b) => (a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0));
}
